import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCompanyControl } from '../src/ac-company.mjs';
import { sha256ActionObservation, sha256EvidenceValue } from '../src/ac-evidence.mjs';
import { OperationalStore } from '../src/operations.mjs';

const operator = { principal_id: 'operator' };
const worker = { principal_id: 'worker-a', agentId: 'worker-a' };
const taskId = 'sample-task';
const projectId = 'example';
const current = control => control.tasks.getTask(operator, { taskId });
const revision = task => ({ taskId, expectedRevision: task.revision });
const taskInput = { taskId, projectId, assigneeAgentId: worker.agentId, objective: 'Sample objective',
  acceptanceRef: 'criteria:1', configVersion: 1, capabilityCeilingRef: 'tools:1' };

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const time = { value: 100 };
  const control = createCompanyControl(db, {
    authorize: ({ domain, action, actor }) => (domain === 'tasks' && action === 'assignee_eligible') || actor === operator || actor === worker,
    verifyTaskEvidence: () => true,
    verifyActionEvidence: ({ observation }) => observation.evidenceRef === 'provider:verified',
    clock: () => time.value,
  });
  const task = control.tasks.createTask(operator, taskInput);
  control.tasks.refreshReadiness(operator, revision(task));
  return { control, time };
}
const lease = (control, extra = {}) => control.tasks.lease(operator, { ...revision(current(control)),
  runtimeId: 'local', adapterVersion: '1', leaseMs: 50, ...extra });
function start(control, leased) {
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  control.tasks.start(worker, { ...revision(leased.task), ...binding });
  return binding;
}

test('lease transaction pins exact preset role and route and excludes UI from a live model request', t => {
  const { control, time } = fixture(t);
  const presetId = 'developers';
  const roleId = 'captain';
  control.presets.createPreset(operator, { presetId, captainRoleId: roleId, teamPrompt: 'Coordinate changes',
    roles: [{ roleId, prompt: 'Review the patch', ui: { label: 'Code review' } }], ui: { notes: 'never rendered to model' } });
  const bind = runtimeId => control.presets.bindLocalRoute(operator, { presetId, version: 1, roleId,
    route: { runtimeId, provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' } });
  bind('wrong-runtime');
  assert.throws(() => lease(control, { presetId, roleId }), { code: 'ATTEMPT_CONFIG' });
  assert.equal(current(control).state, 'ready');
  bind('local');
  const leased = lease(control, { presetId, roleId });
  const binding = start(control, leased);
  bind('replacement-runtime');
  const instance = control.presets.getAgentInstance(operator, { attemptId: binding.attemptId });
  assert.equal(instance.route.runtimeId, 'local');
  const context = control.modelContext(worker, binding);
  assert.deepEqual(context.prompts, { team: 'Coordinate changes', role: 'Review the patch' });
  assert.ok(!JSON.stringify(context).includes('never rendered to model'));
  time.value += 50;
  assert.throws(() => control.modelContext(worker, binding), { code: 'DENIED' });
  assert.equal(control.presets.getAgentInstance(operator, { attemptId: binding.attemptId }).route.runtimeId, 'local');
});

test('late dispatch is fenced and an ambiguous durable action blocks same-task handoff until verified reconciliation', t => {
  const { control, time } = fixture(t);
  const binding = start(control, lease(control));
  control.tasks.saveExecutionCheckpoint(worker, { ...binding, ...revision(current(control)),
    eventWatermark: current(control).event_watermark, recoveryRef: 'recovery:checkpoint' });
  const args = { value: 1 };
  const intent = control.actions.createIntent({ projectId, taskId, logicalAction: 'synthetic-side-effect', targetScope: 'fixture',
    args, requiredApproval: false, policyEpoch: 1, risk: 'normal', actor: worker });
  const dispatch = { actor: worker, intentId: intent.intentId, args, attemptId: binding.attemptId,
    fence: binding.fence, invocationId: 'invocation', adapterRequestId: 'request-1' };
  assert.throws(() => control.actions.dispatch({ ...dispatch, fence: binding.fence + 1 }));
  const ticket = control.actions.dispatch(dispatch);
  assert.equal(ticket.idempotencyKey, intent.idempotencyKey);
  assert.equal(control.tasks.listEvents(operator, { taskId }).at(-1).type, 'action.dispatched');
  time.value += 50;
  assert.throws(() => lease(control, { nextAgentId: 'worker-b' }), { code: 'RECONCILIATION_REQUIRED' });
  control.actions.recordResult({ actor: operator, dispatchId: ticket.dispatchId, outcome: 'succeeded', evidenceRef: 'provider:verified' });
  const recovered = lease(control, { nextAgentId: 'worker-b' });
  assert.equal(recovered.task.task_id, taskId);
  assert.ok(recovered.attempt.fence > binding.fence);
  assert.equal(control.actions.recoveryBlockers(taskId).length, 0);
});

test('the memory plugin rebuilds authorized context without advancing task facts and refuses an expired execution fence', t => {
  const { control, time } = fixture(t);
  const binding = start(control, lease(control));
  const task = current(control);
  const checkpoint = control.tasks.saveExecutionCheckpoint(worker, { ...binding, ...revision(task),
    eventWatermark: task.event_watermark, recoveryRef: 'recovery:current' });
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-company-context-'));
  const verifier = control.bindContextVerifier(worker, binding);
  const memory = new OperationalStore({ directory, executionCheckpointVerifier: verifier });
  t.after(() => {
    memory.close();
    if (realpathSync(directory) === directory) rmSync(directory, { recursive: true, force: true });
  });
  const identity = { principal_id: worker.principal_id, task_id: taskId };
  const scope = `project:${projectId}`;
  const capabilities = ['read', 'write', 'context'];
  memory.registerPrincipal({ id: worker.principal_id });
  memory.grant({ principal_id: worker.principal_id, scope, actions: capabilities });
  memory.configureTask({ ...identity, project_id: projectId, mode: 'normal',
    read_scopes: [scope], write_scope: scope, capabilities });
  const view = memory.createContextCheckpoint(identity, { idempotency_key: 'context-1', reason: 'Context rebuild integration',
    execution_checkpoint_id: checkpoint.checkpointId, execution_checkpoint_hash: checkpoint.checkpointHash });
  const modelInput = { context_checkpoint_id: view.context_checkpoint_id, budget_tokens: 100 };
  const before = current(control);
  assert.equal(memory.rebuildContext(identity, modelInput).send_eligible, false);
  assert.deepEqual(current(control), before);
  time.value += 50;
  assert.throws(() => memory.rebuildContext(identity, modelInput), { code: 'CHECKPOINT_UNVERIFIED' });
  assert.deepEqual(current(control), before);
});

test('a revoked acceptance attestation blocks a previously ready successor', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const reviewer = { principal_id: 'independent-reviewer' };
  const control = createCompanyControl(db, {
    clock: () => 100,
    authorize: ({ actor, action }) => action === 'assignee_eligible' || [operator, worker, reviewer].includes(actor),
    authorizeNormalized: ({ actor, action }) => actor.principal_id === reviewer.principal_id && ['gate:acceptance', 'reattest'].includes(action),
  });
  const created = control.tasks.createTask(operator, taskInput);
  const successor = control.tasks.createTask(operator, { ...taskInput, taskId: 'successor' });
  control.tasks.addDependency(operator, { taskId: 'successor', expectedRevision: successor.revision,
    predecessorId: taskId, requiredArtifacts: ['test-report'] });
  control.tasks.refreshReadiness(operator, revision(created));
  const binding = start(control, lease(control));
  const files = [{ name: 'proof.txt', content: 'verified evidence' }];
  const scope = { projectId, taskId, attemptId: binding.attemptId };
  const artifactRefs = ['test-report'];
  control.evidence.record(operator, { files, binding: { ...scope, kind: 'artifact_manifest',
    fence: binding.fence, taskRevision: current(control).revision, manifestHash: sha256EvidenceValue(artifactRefs) } });
  const waiting = control.tasks.submitForReview(worker, { ...binding, ...revision(current(control)), artifactRefs });
  const evidenceBinding = { ...scope, kind: 'gate', taskRevision: waiting.revision, gate: 'acceptance', decision: 'approved' };
  const { evidenceRef } = control.evidence.record(reviewer, { files, binding: evidenceBinding });
  const accepted = control.tasks.decideGate(reviewer, { ...revision(waiting), gate: 'acceptance', decision: 'approved', evidenceRef });
  assert.equal(accepted.state, 'completed');
  const prior = control.tasks.getTask(operator, { taskId: 'successor' });
  assert.equal(prior.state, 'ready');
  control.evidence.revoke(reviewer, { evidenceRef, binding: evidenceBinding, reason: 'Result evidence was withdrawn' });
  assert.throws(() => control.tasks.lease(operator, { taskId: 'successor', expectedRevision: prior.revision,
    runtimeId: 'local', adapterVersion: '1' }), { code: 'GATE' });
  assert.deepEqual(control.tasks.getTask(operator, { taskId: 'successor' }).scheduling_blockers, ['dependency']);
});

test('handoff carries pending approvals and reattests settled actions before the next attempt starts', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const time = { value: 100 };
  const nextWorker = { principal_id: 'worker-b', agentId: 'worker-b' };
  const control = createCompanyControl(db, { clock: () => time.value,
    authorize: ({ actor, action }) => action === 'assignee_eligible' || [operator, worker, nextWorker].includes(actor) });
  const { tasks, actions, evidence } = control;
  tasks.refreshReadiness(operator, revision(tasks.createTask(operator, taskInput)));
  const binding = start(control, lease(control));
  const args = { fixture: true };
  const draft = (logicalAction, requiredApproval) => actions.createIntent({ actor: worker, projectId,
    taskId, logicalAction, targetScope: 'fixture', args, risk: 'normal', requiredApproval, policyEpoch: 1 });
  const approval = actions.requestApproval({ actor: worker, intentId: draft('await approval', true).intentId, expiresAt: 500 });
  const intent = draft('reconcile request', false);
  const dispatch = actions.dispatch({ actor: worker, ...binding, intentId: intent.intentId, args,
    invocationId: 'invoke-1', adapterRequestId: 'request-1' });
  const checkpointInput = { ...binding, ...revision(current(control)), eventWatermark: current(control).event_watermark,
    recoveryRef: 'fixture:runtime-state' };
  const prepared = tasks.prepareExecutionCheckpoint(worker, checkpointInput);
  assert.equal(prepared.snapshot.execution.ledger.pendingCalls[0].dispatchId, dispatch.dispatchId);
  assert.equal(prepared.snapshot.execution.ledger.pendingApprovals[0].approvalId, approval.approvalId);
  const files = [{ name: 'test-evidence.txt', content: 'Trusted recovery fixture' }];
  evidence.record(operator, { files, binding: { kind: 'execution_checkpoint', projectId, taskId, attemptId: binding.attemptId,
    eventWatermark: checkpointInput.eventWatermark, checkpointHash: sha256EvidenceValue(prepared.snapshot) } });
  const saved = tasks.saveExecutionCheckpoint(worker, { ...checkpointInput, checkpointHash: prepared.checkpointHash });
  time.value = 150;
  assert.throws(() => lease(control, { nextAgentId: 'worker-b' }), { code: 'RECONCILIATION_REQUIRED' });
  const observation = { state: 'succeeded', observedResult: { saved: true } };
  const resultProof = { kind: 'action', projectId, taskId, attemptId: binding.attemptId, fence: binding.fence,
    intentId: intent.intentId, dispatchId: dispatch.dispatchId, observationHash: sha256ActionObservation(observation) };
  const receipt = evidence.record(operator, { files, binding: resultProof });
  actions.recordResult({ actor: operator, dispatchId: dispatch.dispatchId, outcome: observation.state,
    observedResult: observation.observedResult, evidenceRef: receipt.evidenceRef });
  const handedOff = lease(control, { nextAgentId: 'worker-b' });
  const nextBinding = { taskId, attemptId: handedOff.attempt.attempt_id, fence: handedOff.attempt.fence };
  const handoff = tasks.readHandoffCheckpoint(nextWorker, nextBinding);
  assert.equal(handoff.checkpointId, saved.checkpointId);
  assert.deepEqual(handoff.currentLedger.pendingCalls, []);
  assert.equal(handoff.currentLedger.pendingApprovals[0].approvalId, approval.approvalId);
  assert.equal(actions.getApproval(approval.approvalId).state, 'pending');
  assert.equal(handoff.sendEligible, false);
  evidence.revoke(operator, { evidenceRef: receipt.evidenceRef, binding: resultProof, reason: 'Withdraw receipt' });
  assert.throws(() => tasks.start(nextWorker, { ...nextBinding, expectedRevision: handedOff.task.revision }), { code: 'EVIDENCE' });
  assert.equal(current(control).state, 'leased');
});

test('an expired unstarted handoff keeps the original execution checkpoint for the next worker', t => {
  const { control, time } = fixture(t);
  const binding = start(control, lease(control));
  const before = current(control);
  const checkpoint = control.tasks.saveExecutionCheckpoint(worker, { ...binding, ...revision(before),
    eventWatermark: before.event_watermark, recoveryRef: 'fixture:serial-handoff' });
  time.value += 50;
  const second = lease(control, { nextAgentId: 'worker-b' });
  assert.equal(second.attempt.recovered_checkpoint_id, checkpoint.checkpointId);
  time.value += 50;
  const third = lease(control, { nextAgentId: 'worker-c' });
  assert.equal(third.attempt.recovered_checkpoint_id, checkpoint.checkpointId);
  const thirdBinding = { taskId, attemptId: third.attempt.attempt_id, fence: third.attempt.fence };
  assert.equal(control.tasks.readHandoffCheckpoint(operator, thirdBinding).snapshot.attemptId, binding.attemptId);
  assert.equal(control.tasks.start(operator, { ...thirdBinding, expectedRevision: third.task.revision }).state, 'running');
});
