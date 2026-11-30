import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { makeRuntimeMemoryMessage } from '../src/ac-context-usage.mjs';
import { sha256EvidenceValue } from '../src/ac-evidence.mjs';
import { hash } from '../src/core.mjs';
import { OperationalStore } from '../src/operations.mjs';

const projectId = 'context-project';
const taskId = 'context-task';
const scope = { projectId, taskId };
const workerId = 'context-worker';
const reviewerId = 'memory-reviewer';
const scopeName = `project:${projectId}`;
const reason = 'Verify task-authorized model context';
const route = { runtimeId: 'fixture-context', adapterVersion: '1', provider: 'fixture-provider', model: 'fixture-model' };

function setUp(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ac-runtime-context-'));
  const db = new DatabaseSync(join(root, 'control.db'));
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  let executionAttestor;
  const store = new OperationalStore({ directory: join(root, 'memory'), executionCheckpointVerifier: ref => executionAttestor?.(ref) === true });
  t.after(() => {
    db.close();
    store.close();
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true, force: true });
  });
  const author = { principal_id: workerId, task_id: taskId };
  const reviewer = { principal_id: reviewerId, task_id: 'review-memory' };
  const capabilities = ['read', 'write', 'review', 'context', 'delete'];
  for (const actor of [author, reviewer]) {
    store.registerPrincipal({ id: actor.principal_id, kind: 'agent' });
    store.grant({ principal_id: actor.principal_id, scope: scopeName, actions: capabilities });
    store.configureTask({ ...actor, project_id: projectId, mode: 'normal', read_scopes: [scopeName], write_scope: scopeName, capabilities });
  }
  const candidate = store.remember(author, { title: 'Project source requirement',
    content: 'After a source revision changes, invalidate navigation derived from the previous revision.',
    memory_type: 'decision', visibility: 'project', idempotency_key: 'memory-source-v1', reason });
  store.review(reviewer, { memory_id: candidate.memory_id, revision: candidate.revision,
    decision: 'approve', idempotency_key: 'memory-source-review-v1', reason });
  const stored = store.get(author, { memory_id: candidate.memory_id, revision: candidate.revision });
  let withdrawOnMeasure = false;
  let beforeMeasure;
  let allowHandoffObservation = true;
  let sends = 0;
  let passedRequest;
  const { policy, control } = createManagedCompany(db, {
    memoryStore: store,
    verifyCapabilityCeiling: ({ request }) => request.domain === 'actions' && request.intent?.targetScope === `runtime:${route.provider}:${route.model}`,
    verifyContextReference({ actor, ref }) {
      if (actor.principal_id !== workerId) return false;
      try { return store.get(author, { memory_id: ref.memoryId, revision: ref.revision }).content_hash === ref.contentHash; }
      catch { return false; }
    },
    verifyContextObservation: ({ actor, phase, evidenceRef }) => actor.principal_id === workerId && evidenceRef === `fixture:${phase}` &&
      (phase !== 'handed_to_transport' || allowHandoffObservation),
    verifyActionEvidence: ({ operation, observation }) => operation === 'recordResult' && observation.evidenceRef === 'fixture:receipt',
    runtimeInvocation: {
      resolveAdapter: () => ({ route, adapter: { async sendContext(request) {
        assert.ok(Object.isFrozen(request));
        assert.equal(control.actions.recoveryBlockers(taskId)[0]?.state, 'unknown');
        assert.equal(db.prepare('SELECT phase FROM ac_context_usage_observation').get()?.phase, 'prepared');
        sends++;
        passedRequest = request;
        return { model: route.model, text: 'Invalidate stale navigation.' };
      } } }),
      measureContext(request) {
        beforeMeasure?.();
        if (withdrawOnMeasure) store.requestDelete(author, { memory_id: stored.memory_id, expected_revision: stored.revision,
          idempotency_key: 'withdraw-before-send', reason });
        return { input_tokens: JSON.stringify(request).length, context_window: 16_384, safety_tokens: 512 };
      },
      attestReceipt: () => 'fixture:receipt',
    },
  });
  policy.bootstrapAdmin({ principalId: 'operator', reason });
  const operator = policy.bindActor('operator');
  policy.createProject(operator, { projectId, reason });
  policy.registerPrincipal(operator, { principalId: workerId, kind: 'agent', reason });
  policy.setMembership(operator, { projectId, principalId: workerId, active: true, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(operator, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant('operator', 'tasks', ['create', 'read', 'schedule', 'lease', 'attempt_config', 'events']);
  grant('operator', 'evidence', ['record']);
  grant(workerId, 'tasks', ['read', 'start', 'execution_checkpoint', 'context_execution']);
  grant(workerId, 'actions', ['createIntent', 'dispatch', 'recordResult']);
  grant(workerId, 'context_usage', ['record', 'read']);
  grant(workerId, 'console', ['readTask', 'readContextUsage']);
  grant(workerId, 'memory', ['memory:get']);
  grant(workerId, 'evidence', ['reattest']);
  const { tasks, evidence } = control;
  const created = tasks.createTask(operator, { ...scope, assigneeAgentId: workerId,
    objective: reason, acceptanceRef: 'context-output', configVersion: 1, capabilityCeilingRef: 'fixed-model', memoryMode: 'normal' });
  const ready = tasks.refreshReadiness(operator, { taskId, expectedRevision: created.revision });
  const leased = tasks.lease(operator, { taskId, expectedRevision: ready.revision, ...route, leaseMs: 120_000 });
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const worker = policy.bindActor(workerId, binding);
  const running = tasks.start(worker, { ...binding, expectedRevision: leased.task.revision });
  const execution = { ...binding, expectedRevision: running.revision, eventWatermark: tasks.getTask(operator, { taskId }).event_watermark,
    recoveryRef: 'fixture:before-model' };
  const prepared = tasks.prepareExecutionCheckpoint(worker, execution);
  evidence.record(operator, { binding: { kind: 'execution_checkpoint', ...scope, attemptId: binding.attemptId,
    eventWatermark: execution.eventWatermark, checkpointHash: sha256EvidenceValue(prepared.snapshot) },
    files: [{ name: 'checkpoint.json', content: JSON.stringify(prepared.snapshot) }] });
  const checkpoint = tasks.saveExecutionCheckpoint(worker, { ...execution, checkpointHash: prepared.checkpointHash });
  executionAttestor = control.bindContextVerifier(worker, binding);
  const message = makeRuntimeMemoryMessage(stored, 'memory-message');
  const request = { provider: route.provider, model: route.model, messages: [message], tools: [], maxTokens: 160 };
  const reference = { memoryId: stored.memory_id, revision: stored.revision, contentHash: stored.content_hash,
    messageId: message.id, messageHash: hash(message) };
  const contextCheckpoint = store.createCanonicalContextCheckpoint(author, {
    checkpoint_kind: 'manual', attempt_id_observed: binding.attemptId, model_profile_version: 'fixture-context-v1',
    execution_checkpoint_id: checkpoint.checkpointId, execution_checkpoint_hash: prepared.checkpointHash,
    context_budget_tokens: 16_384, pinned_items: [{ message_id: message.id, message_hash: hash(message) }],
    memory_revision_refs: [{ memory_id: stored.memory_id, revision: stored.revision, content_hash: stored.content_hash }],
    idempotency_key: 'context-source-v1', reason,
  });
  const input = { ...binding, step: 'context-review', invocationId: 'context-call-1', adapterRequestId: 'context-request-1',
    context: { contextCheckpointId: contextCheckpoint.context_checkpoint_id, request, references: [reference],
      preparedEvidence: 'fixture:prepared', handoffEvidence: 'fixture:handed_to_transport' } };
  return { db, control, worker, operator, input, reference, request,
    withdrawOnMeasure() { withdrawOnMeasure = true; },
    revokePermissionOnMeasure() {
      beforeMeasure = () => policy.setGrant(operator, { projectId, principalId: workerId,
        domain: 'memory', action: 'memory:get', allow: false, reason });
    },
    disableMemoryOnMeasure() {
      beforeMeasure = () => store.configureTask({ ...author, project_id: projectId, mode: 'no_memory',
        read_scopes: [scopeName], write_scope: scopeName, capabilities });
    },
    withdraw() { store.requestDelete(author, { memory_id: stored.memory_id, expected_revision: stored.revision,
      idempotency_key: 'withdraw-after-send', reason }); },
    denyHandoffObservation() { allowHandoffObservation = false; },
    revokeContextView() { policy.setGrant(operator, { projectId, principalId: workerId,
      domain: 'console', action: 'readContextUsage', allow: false, reason }); },
    revokeUsageRead() { policy.setGrant(operator, { projectId, principalId: workerId,
      domain: 'context_usage', action: 'read', allow: false, reason }); },
    get sends() { return sends; }, get passedRequest() { return passedRequest; } };
}

test('real memory and control databases record an exact context handoff without inferring provider confirmation', async t => {
  const f = setUp(t);
  const result = await f.control.runtime.invoke(f.worker, f.input);
  assert.equal(result.state, 'observed');
  assert.equal(result.result.content_is_untrusted_data, true);
  assert.equal(result.receipt.state, 'succeeded');
  assert.equal(f.sends, 1);
  assert.deepEqual(f.passedRequest, f.request);
  assert.deepEqual(f.control.contextUsage.summary(f.worker, scope).invocation_counts,
    { retrieved: 0, prepared: 1, handed_to_transport: 1, provider_confirmed: 0 });
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope).map(item => item.references), [[f.reference], [f.reference]]);
  assert.equal(f.control.tasks.getTask(f.operator, { taskId }).state, 'running');
});

test('a mismatched source or a source withdrawn while measuring stops dispatch with no handoff record', async t => {
  const mismatch = setUp(t);
  const altered = structuredClone(mismatch.input);
  altered.context.references[0].contentHash = '0'.repeat(64);
  await assert.rejects(mismatch.control.runtime.invoke(mismatch.worker, altered), error =>
    error.code === 'ACTION_NOT_AUTHORIZED' && error.cause?.code === 'CONTEXT_USAGE_UNVERIFIED');
  const withdrawn = setUp(t);
  withdrawn.withdrawOnMeasure();
  await assert.rejects(withdrawn.control.runtime.invoke(withdrawn.worker, withdrawn.input), { code: 'NOT_FOUND' });
  for (const f of [mismatch, withdrawn]) {
    assert.equal(f.sends, 0);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_action_dispatches').get().count, 0);
    assert.deepEqual(f.control.contextUsage.list(f.worker, scope), []);
  }
});

test('a failed dispatch commit rolls back prepared context and permits a first real send after repair', async t => {
  const f = setUp(t);
  f.db.exec(`CREATE TEMP TRIGGER reject_context_dispatch BEFORE INSERT ON main.ac_action_dispatches
    BEGIN SELECT RAISE(ABORT,'fixture context dispatch failure'); END`);
  await assert.rejects(f.control.runtime.invoke(f.worker, f.input), /fixture context dispatch failure/);
  assert.equal(f.sends, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_action_dispatches').get().count, 0);
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope), []);
  f.db.exec('DROP TRIGGER temp.reject_context_dispatch');
  assert.equal((await f.control.runtime.invoke(f.worker, f.input)).state, 'observed');
  assert.equal(f.sends, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_action_dispatches').get().count, 1);
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope).map(item => item.phase), ['prepared', 'handed_to_transport']);
});

test('revoking AC permission during measurement invalidates an already prepared action intent', async t => {
  const f = setUp(t);
  f.revokePermissionOnMeasure();
  await assert.rejects(f.control.runtime.invoke(f.worker, f.input), { code: 'ACTION_NOT_AUTHORIZED' });
  assert.equal(f.sends, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_action_dispatches').get().count, 0);
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope), []);
  assert.equal(f.control.tasks.getTask(f.operator, { taskId }).state, 'running');
});

test('a memory policy changed to no_memory during measurement cannot reuse the old context checkpoint', async t => {
  const f = setUp(t);
  f.disableMemoryOnMeasure();
  await assert.rejects(f.control.runtime.invoke(f.worker, f.input), { code: 'DENIED' });
  assert.equal(f.sends, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_action_dispatches').get().count, 0);
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope), []);
  assert.equal(f.control.tasks.getTask(f.operator, { taskId }).state, 'running');
});

test('readback hides withdrawn memory references without rewriting historical handoff facts', async t => {
  const f = setUp(t);
  await f.control.runtime.invoke(f.worker, f.input);
  const before = f.control.contextUsage.list(f.worker, scope);
  assert.equal(before.length, 2);
  f.withdraw();
  const after = f.control.contextUsage.list(f.worker, scope);
  assert.deepEqual(after.map(item => item.seq), before.map(item => item.seq));
  assert.deepEqual(after.map(item => item.references), [[], []]);
  assert.equal(f.control.contextUsage.summary(f.worker, scope).invocation_counts.provider_confirmed, 0);
  assert.equal(f.sends, 1);
});

test('failure to save a handoff observation leaves the sent action unknown instead of permitting a retry', async t => {
  const f = setUp(t);
  f.denyHandoffObservation();
  await assert.rejects(f.control.runtime.invoke(f.worker, f.input), error =>
    error.code === 'RUNTIME_RECONCILIATION_REQUIRED' && error.cause?.code === 'CONTEXT_USAGE_UNVERIFIED');
  assert.equal(f.sends, 1);
  assert.equal(f.control.actions.recoveryBlockers(taskId)[0]?.state, 'unknown');
  assert.deepEqual(f.control.contextUsage.list(f.worker, scope).map(item => item.phase), ['prepared']);
  await assert.rejects(f.control.runtime.invoke(f.worker, { ...f.input, invocationId: 'another-call', adapterRequestId: 'another-request' }));
  assert.equal(f.sends, 1);
});

test('console reference readback rechecks both source permission and its own scoped grants', async t => {
  const f = setUp(t);
  await f.control.runtime.invoke(f.worker, f.input);
  const before = f.control.console.getTaskDetail(f.worker, scope).memory_reference_page;
  assert.equal(before.status, 'observed');
  assert.deepEqual(before.entries.map(entry => entry.references), [[f.reference], [f.reference]]);
  assert.deepEqual(before.entries.map(entry => entry.phase), ['prepared', 'handed_to_transport']);
  assert.ok(!JSON.stringify(before).includes('invalidate navigation'));
  f.withdraw();
  const after = f.control.console.getTaskDetail(f.worker, scope).memory_reference_page;
  assert.deepEqual(after.entries.map(entry => entry.seq), before.entries.map(entry => entry.seq));
  assert.deepEqual(after.entries.map(entry => entry.references), [[], []]);
  f.revokeContextView();
  assert.deepEqual(f.control.console.getTaskDetail(f.worker, scope).memory_reference_page,
    { status: 'unavailable', entries: null, next_after_seq: null });

  const noUsage = setUp(t);
  await noUsage.control.runtime.invoke(noUsage.worker, noUsage.input);
  noUsage.revokeUsageRead();
  const denied = noUsage.control.console.getTaskDetail(noUsage.worker, scope);
  assert.equal(denied.actual_memory_usage.status, 'unknown');
  assert.equal(denied.memory_reference_page.status, 'unavailable');
  assert.equal(denied.memory_reference_page.entries, null);
});
