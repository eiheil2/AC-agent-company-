import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createActionService } from '../src/ac-actions.mjs';
import { createTaskService } from '../src/ac-tasks.mjs';
import { createConsoleService } from '../src/ac-console.mjs';

const admin = Object.freeze({ principal_id: 'admin' });
const reader = Object.freeze({ principal_id: 'reader' });
const worker = Object.freeze({ principal_id: 'worker' });
const createTask = (tasks, taskId, projectId = 'demo') => tasks.createTask(admin, {
  taskId, projectId, assigneeAgentId: worker.principal_id, objective: 'sensitive task objective',
  acceptanceRef: 'sensitive acceptance reference', capabilityCeilingRef: 'sensitive tool ceiling', configVersion: 1,
});
const withRevision = task => ({ taskId: task.task_id, expectedRevision: task.revision });

function createFixture(t, { disk = false, ledger = true } = {}) {
  const directory = disk ? mkdtempSync(join(tmpdir(), 'ac-console-')) : null;
  const databasePath = directory ? join(directory, 'ac.db') : ':memory:';
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  t.after(() => {
    db.close();
    if (directory) {
      assert.equal(join(tmpdir(), 'ac-console-'), directory.slice(0, -6));
      rmSync(directory, { recursive: true, force: true });
    }
  });
  const state = { now: 100 };
  const tasks = createTaskService(db, {
    clock: () => state.now, authorize: () => true, verifyEvidence: () => true, recoveryBlockers: () => [],
  });
  const actions = ledger ? createActionService(db, {
    clock: () => state.now, authorize: () => true, verifyEvidence: () => true, onEvent: event => tasks.appendExternalEvent(event),
  }) : null;
  const createConsole = (authorize, hooks = {}) => createConsoleService(db, { clock: () => state.now, authorize, ...hooks });
  return { db, databasePath, state, tasks, actions, createConsole };
}

test('project listing and exact task reads recheck scoped policy and withhold denied records', t => {
  const { tasks, createConsole } = createFixture(t);
  createTask(tasks, 'task-a');
  createTask(tasks, 'task-b');
  createTask(tasks, 'private-task', 'secret-project');
  const denied = new Set(['task-b']);
  const consoleView = createConsole(({ actor, projectId, task }) =>
    actor === reader && projectId === 'demo' && !denied.has(task?.task_id));
  const page = consoleView.listTasks(reader, { projectId: 'demo' });
  assert.deepEqual(page.tasks.map(task => task.task_id), ['task-a']);
  assert.deepEqual(page.page_counts, { tasks: 1, by_state: { draft: 1 } });
  assert.equal(page.freshness.event_watermark, page.tasks[0].event_watermark);
  assert.equal(page.next_cursor, null);
  denied.add('task-a');
  assert.deepEqual(consoleView.listTasks(reader, { projectId: 'demo' }).tasks, []);
  for (const taskId of ['task-a', 'private-task', 'uncreated']) {
    assert.throws(() => consoleView.getTaskDetail(reader, { projectId: 'demo', taskId }), { code: 'UNAVAILABLE' });
  }
  assert.throws(() => consoleView.listTasks(reader, { projectId: 'secret-project' }), { code: 'UNAVAILABLE' });
  assert.throws(() => createConsole().listTasks(reader, { projectId: 'demo' }), { code: 'UNAVAILABLE' });
});

test('pagination bounds policy work and protects continuation positions across denied rows', t => {
  const { tasks, createConsole } = createFixture(t);
  for (let i = 0; i < 205; i++) createTask(tasks, `hidden-${String(i).padStart(3, '0')}`);
  createTask(tasks, 'readable-1');
  createTask(tasks, 'readable-2');
  let rowChecks = 0;
  const viewer = createConsole(({ action, task }) => {
    if (action === 'listTasks') return true;
    rowChecks++;
    return task.task_id.startsWith('readable-');
  });
  const first = viewer.listTasks(reader, { projectId: 'demo', limit: 1 });
  assert.equal(rowChecks, 200);
  assert.deepEqual(first.tasks, []);
  assert.equal(first.freshness.event_watermark, null);
  assert.ok(first.next_cursor);
  assert.ok(!first.next_cursor.includes('hidden-'));
  assert.throws(() => viewer.listTasks(admin, { projectId: 'demo', cursor: first.next_cursor }), { code: 'INVALID_CURSOR' });
  assert.throws(() => viewer.listTasks(reader, { projectId: 'elsewhere', cursor: first.next_cursor }), { code: 'INVALID_CURSOR' });
  const altered = `${first.next_cursor[0] === 'A' ? 'B' : 'A'}${first.next_cursor.slice(1)}`;
  assert.throws(() => viewer.listTasks(reader, { projectId: 'demo', cursor: altered }), { code: 'INVALID_CURSOR' });
  const second = viewer.listTasks(reader, { projectId: 'demo', cursor: first.next_cursor, limit: 1 });
  assert.deepEqual(second.tasks.map(task => task.task_id), ['readable-1']);
  assert.equal(second.next_cursor.length, first.next_cursor.length);
  const third = viewer.listTasks(reader, { projectId: 'demo', cursor: second.next_cursor, limit: 1 });
  assert.deepEqual(third.tasks.map(task => task.task_id), ['readable-2']);
  const exhausted = viewer.listTasks(reader, { projectId: 'demo', cursor: third.next_cursor, limit: 1 });
  assert.deepEqual(exhausted.tasks, []);
  assert.equal(exhausted.next_cursor, null);
  assert.throws(() => viewer.listTasks(reader, { projectId: 'demo', limit: 101 }), { code: 'INVALID' });
});

test('task detail reports event pages and the action ledger without exposing private payloads', t => {
  const { tasks, actions, state, createConsole } = createFixture(t);
  const task = createTask(tasks, 'the-task');
  const ready = tasks.refreshReadiness(admin, withRevision(task));
  const { task: leased, attempt } = tasks.lease(admin, {
    ...withRevision(ready), runtimeId: 'fixture-runtime', adapterVersion: '1', leaseMs: 25,
  });
  const binding = { attemptId: attempt.attempt_id, fence: attempt.fence };
  const running = tasks.start(worker, { ...withRevision(leased), ...binding });
  tasks.saveExecutionCheckpoint(worker, { ...withRevision(running), ...binding,
    eventWatermark: tasks.getTask(admin, { taskId: task.task_id }).event_watermark,
    recoveryRef: 'private-recovery-reference', artifactRefs: ['private-artifact-ref'],
  });
  const args = { privateValue: 'private-action-args' };
  const intent = logicalAction => actions.createIntent({ projectId: 'demo', taskId: task.task_id, logicalAction,
    targetScope: 'private-target-scope', args, requiredApproval: true, risk: 'normal', policyEpoch: 1, actor: worker });
  const first = intent('fixture-effect-one');
  const approval = actions.requestApproval({ intentId: first.intentId, expiresAt: 175, actor: worker });
  actions.approve({ approvalId: approval.approvalId, actor: admin });
  const ticket = actions.dispatch({ intentId: first.intentId, ...binding, invocationId: 'private-invocation',
    adapterRequestId: 'private-adapter-request', approvalId: approval.approvalId, args, actor: worker });
  const second = intent('fixture-effect-two');
  actions.requestApproval({ intentId: second.intentId, expiresAt: 110, actor: worker });
  const taskDetail = { projectId: 'demo', taskId: task.task_id, eventLimit: 2 };
  let allowLedger = true;
  const viewer = createConsole(({ action }) => action !== 'readActions' || allowLedger);
  const view = viewer.getTaskDetail(reader, taskDetail);
  assert.deepEqual(view.pending_actions.counts, { unknown: 1, pending: 0, partial: 0, postexecution_failed: 0 });
  assert.deepEqual(view.pending_actions.approvals, { pending: 1, approved_unconsumed: 0 });
  assert.equal(view.pending_actions.requires_reconciliation, true);
  assert.equal(view.attempt.lease_time_status, 'unexpired');
  assert.equal(view.gates[0].gate, 'acceptance');
  assert.ok(view.freshness.event_watermark > view.execution_checkpoint.event_watermark);
  assert.equal(view.events.entries.length, 2);
  assert.ok(view.counts.events > view.events.entries.length);
  assert.ok(view.events.next_after_seq > 0);
  assert.equal(view.cost.status, 'unknown');
  assert.equal(view.cost.total, null);
  assert.equal(view.actual_memory_usage.status, 'unknown');
  assert.equal(view.actual_memory_usage.references, null);
  for (const secret of ['private-', 'sensitive ', 'idempotency', 'observed_result', 'preset_id', 'role_id']) {
    assert.ok(!JSON.stringify(view).includes(secret), `Unexpected sensitive field: ${secret}`);
  }
  actions.recordReceipt({ actor: admin, dispatchId: ticket.dispatchId, providerOperationId: 'private-provider-op', evidenceRef: 'private-evidence' });
  const receipt = viewer.getTaskDetail(reader, { ...taskDetail, afterEventSeq: view.events.next_after_seq });
  assert.equal(receipt.pending_actions.counts.pending, 1);
  assert.ok(receipt.events.entries[0].seq > view.events.next_after_seq);
  actions.recordResult({ actor: admin, dispatchId: ticket.dispatchId, outcome: 'succeeded', evidenceRef: 'private-evidence' });
  state.now = 125;
  const complete = viewer.getTaskDetail(reader, taskDetail);
  assert.equal(complete.pending_actions.requires_reconciliation, false);
  assert.deepEqual(complete.pending_actions.approvals, { pending: 0, approved_unconsumed: 0 });
  assert.equal(complete.attempt.lease_time_status, 'expired');
  allowLedger = false;
  assert.equal(viewer.getTaskDetail(reader, taskDetail).pending_actions.status, 'unavailable');
});

test('several projection reads share a committed snapshot during a concurrent writer commit', t => {
  const { db, databasePath, tasks, createConsole } = createFixture(t, { disk: true });
  const writerDb = new DatabaseSync(databasePath);
  t.after(() => writerDb.close());
  const writer = createTaskService(writerDb, { clock: () => 101, authorize: () => true });
  const task = createTask(tasks, 'snapshot-task');
  let advanced = false;
  const viewer = createConsole(({ action }) => {
    if (action === 'readTask' && !advanced) {
      advanced = true;
      writer.refreshReadiness(admin, withRevision(task));
    }
    return true;
  });
  const args = { projectId: 'demo', taskId: task.task_id };
  const first = viewer.getTaskDetail(reader, args);
  assert.equal(first.task.state, 'draft');
  assert.equal(first.counts.events, 1);
  assert.equal(first.events.entries.at(-1).type, 'task_created');
  const second = viewer.getTaskDetail(reader, args);
  assert.equal(second.task.state, 'ready');
  assert.equal(second.counts.events, 2);
  assert.equal(second.events.entries.at(-1).type, 'readiness_changed');
  db.exec('BEGIN DEFERRED');
  try {
    assert.throws(() => viewer.getTaskDetail(reader, args), { code: 'CONSOLE_TRANSACTION' });
    assert.equal(db.isTransaction, true);
  } finally {
    db.exec('ROLLBACK');
  }
});

test('missing ledger is unknown and asynchronous or throwing authorization fails closed', async t => {
  const { db, tasks, createConsole } = createFixture(t, { ledger: false });
  const task = createTask(tasks, 'no-ledger-task');
  const args = { projectId: 'demo', taskId: task.task_id };
  const view = createConsole(() => true).getTaskDetail(reader, args);
  assert.deepEqual(view.scheduling, { status: 'unknown', blockers: null });
  assert.equal(view.pending_actions.status, 'unknown');
  assert.equal(view.pending_actions.counts, null);
  tasks.emergencyStop(admin, { reason: 'private operational reason' });
  const withScheduling = createConsoleService(db, { authorize: () => true,
    inspectScheduling: ({ actor, taskId }) => tasks.getTask(actor, { taskId }).scheduling_blockers });
  assert.deepEqual(withScheduling.getTaskDetail(reader, args).scheduling,
    { status: 'observed', blockers: ['emergency_stop'] });
  for (const hook of [async () => true, () => Promise.reject(new Error('reject')), () => { throw new Error('failure'); }]) {
    assert.throws(() => createConsole(hook).getTaskDetail(reader, args), { code: 'UNAVAILABLE' });
    assert.equal(db.isTransaction, false);
  }
  await new Promise(resolve => setImmediate(resolve));
});

test('console reports authorized measured cost without treating unknown amounts as zero', t => {
  const { tasks, createConsole } = createFixture(t);
  const task = createTask(tasks, 'measured-task');
  const scope = { projectId: 'demo', taskId: task.task_id };
  let permitted = true;
  const view = createConsole(() => true, {
    inspectUsage({ actor, projectId, rootTaskId }) {
      assert.equal(actor, reader);
      assert.equal(projectId, scope.projectId);
      assert.equal(rootTaskId, scope.taskId);
      if (!permitted) throw new Error('Usage grant revoked');
      return { costStatus: 'unknown', records: 3, unknownCostRecords: 1, knownMicrosByCurrency: { USD: '50123' } };
    },
  });
  assert.deepEqual(view.getTaskDetail(reader, scope).cost, {
    status: 'unknown', records: 3, unknown_records: 1, known_micros_by_currency: { USD: '50123' },
  });
  permitted = false;
  assert.deepEqual(view.getTaskDetail(reader, scope).cost, {
    status: 'unknown', total: null, currency: null, reason: 'cost_source_unavailable',
  });
});

test('console context references are bounded, metadata-only pages under a separate live grant', t => {
  const { tasks, createConsole } = createFixture(t);
  const task = createTask(tasks, 'context-observed');
  const scope = { projectId: 'demo', taskId: task.task_id };
  const reference = { memoryId: 'memory-1', revision: 2, contentHash: 'a'.repeat(64),
    messageId: 'message-1', messageHash: 'b'.repeat(64), content: 'private-memory-body' };
  const observations = Array.from({ length: 51 }, (_, index) => ({ seq: index + 1, attempt_id: 'attempt-1',
    invocation_id: `invocation-${index + 1}`, phase: 'prepared', at: 100, references: [reference],
    prompt: 'private-model-prompt', evidence_ref: 'private-proof' }));
  let allowed = true;
  let inspections = 0;
  const viewer = createConsole(({ action }) => action !== 'readContextUsage' || allowed, {
    inspectContextReferences({ actor, projectId, taskId, after }) {
      inspections++;
      assert.equal(actor, reader);
      assert.equal(projectId, scope.projectId);
      assert.equal(taskId, scope.taskId);
      return observations.filter(entry => entry.seq > after).slice(0, 50);
    },
  });
  const first = viewer.getTaskDetail(reader, scope).memory_reference_page;
  assert.equal(first.status, 'observed');
  assert.equal(first.entries.length, 50);
  assert.equal(first.next_after_seq, 50);
  assert.equal(first.entries[0].references[0].memoryId, reference.memoryId);
  assert.equal(first.entries[0].references[0].revision, 2);
  assert.deepEqual(first.freshness, { source: 'context_usage_observations', generated_at: 100, validity: 'authorized_at_read' });
  for (const value of ['private-memory-body', 'private-model-prompt', 'private-proof']) {
    assert.ok(!JSON.stringify(first).includes(value));
  }
  const second = viewer.getTaskDetail(reader, { ...scope, afterContextSeq: first.next_after_seq }).memory_reference_page;
  assert.deepEqual(second.entries.map(entry => entry.seq), [51]);
  assert.equal(second.next_after_seq, null);
  allowed = false;
  assert.deepEqual(viewer.getTaskDetail(reader, scope).memory_reference_page,
    { status: 'unavailable', entries: null, next_after_seq: null });
  assert.equal(inspections, 2, 'denied reference views do not invoke the source');
  assert.throws(() => viewer.getTaskDetail(reader, { ...scope, afterContextSeq: -1 }), { code: 'INVALID' });
});

test('console withholds malformed, oversized and asynchronous reference sources', async t => {
  const { tasks, createConsole } = createFixture(t);
  const task = createTask(tasks, 'malformed-context');
  const scope = { projectId: 'demo', taskId: task.task_id };
  const entry = { seq: 1, attempt_id: 'attempt', invocation_id: 'invocation', phase: 'retrieved', at: 100,
    references: [{ memoryId: 'memory', revision: 1, contentHash: 'a'.repeat(64) }] };
  const sources = [() => Array(51).fill(entry), () => [{ ...entry, seq: 0 }], () => [entry, entry],
    () => [{ ...entry, phase: 'model_saw_this' }], () => [{ ...entry, references: [{ ...entry.references[0], memoryId: '<unsafe>' }] }],
    () => [{ ...entry, references: [{ ...entry.references[0], contentHash: 'bad' }] }],
    () => [{ ...entry, phase: 'prepared' }], () => Promise.reject(new Error('not available'))];
  for (const inspectContextReferences of sources) {
    const page = createConsole(() => true, { inspectContextReferences }).getTaskDetail(reader, scope).memory_reference_page;
    assert.deepEqual(page, { status: 'unavailable', entries: null, next_after_seq: null });
  }
  await new Promise(resolve => setImmediate(resolve));
});
