import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTaskService } from '../src/ac-tasks.mjs';
import { createTaskScheduler } from '../src/ac-scheduler.mjs';

const admin = { principal_id: 'controller', project: 'demo' };
const agent = { principal_id: 'worker-a', project: 'demo' };
const review = { principal_id: 'reviewer', project: 'demo' };
const input = (taskId = 'task1', extra = {}) => ({ taskId, projectId: 'demo', assigneeAgentId: agent.principal_id,
  objective: 'Build the result', acceptanceRef: 'criteria:1', configVersion: 1, capabilityCeilingRef: 'tools:1', ...extra });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-task-fixture-'));
  const path = join(directory, 'ac.db');
  let db;
  function close() { if (db) db.close(); db = undefined; }
  t.after(() => { close(); rmSync(directory, { recursive: true, force: true }); });
  const state = { now: 100, eligible: true, blockers: [], validEvidence: true };
  function reopen() {
    close();
    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return createTaskService(db, {
      authorize: ({ action, actor, task }) => action === 'assignee_eligible' ? state.eligible :
        (task ? task.project_id === actor.project : actor === admin),
      verifyEvidence: () => state.validEvidence,
      verifyRuntimePause: ({ evidenceRef }) => evidenceRef === 'runtime:quiesced',
      clock: () => state.now, recoveryBlockers: () => state.blockers,
    });
  }
  return { service: reopen(), reopen, state };
}
const withRevision = task => ({ taskId: task.task_id, expectedRevision: task.revision });
const read = (service, taskId = 'task1') => service.getTask(admin, { taskId });
const lease = (service, task, extra = {}) => service.lease(admin, { ...withRevision(task), runtimeId: 'adapter', adapterVersion: '1', ...extra });
function start(service, taskId = 'task1', extra = {}) {
  const { task, attempt } = lease(service, read(service, taskId), extra);
  assert.equal(service.hasAttempt({ taskId, attemptId: attempt.attempt_id, agentId: attempt.agent_id }), true);
  const binding = { taskId, attemptId: attempt.attempt_id, fence: attempt.fence };
  const running = service.start(agent, { ...withRevision(task), ...binding });
  return { running, binding };
}
const decide = (service, actor, task, gate, decision) => service.decideGate(actor, { ...withRevision(task), gate, decision, evidenceRef: 'evidence:1' });

test('ready requires authorized assignee, start Gates and accepted predecessor artifacts', t => {
  const { service, state } = fixture(t);
  const predecessor = service.createTask(admin, input());
  const successor = service.createTask(admin, input('task2', { startGates: ['budget'] }));
  assert.throws(() => service.getTask({ principal_id: 'other', project: 'other' }, { taskId: 'task1' }), { code: 'DENIED' });
  const blocked = service.addDependency(admin, { ...withRevision(successor), predecessorId: 'task1', requiredArtifacts: ['artifact:required'] });
  assert.equal(blocked.state, 'blocked');
  assert.equal(decide(service, review, blocked, 'budget', 'approved').state, 'blocked');
  assert.throws(() => service.addDependency(admin, { ...withRevision(predecessor), predecessorId: 'task2' }), { code: 'CYCLE' });
  service.refreshReadiness(admin, withRevision(predecessor));
  const { running, binding } = start(service);
  const waiting = service.submitForReview(agent, { ...withRevision(running), ...binding, artifactRefs: ['artifact:required'] });
  assert.equal(read(service, 'task2').state, 'blocked');
  assert.throws(() => decide(service, agent, waiting, 'acceptance', 'approved'), { code: 'INDEPENDENCE' });
  const completed = decide(service, review, waiting, 'acceptance', 'approved');
  const oldReady = read(service, 'task2');
  assert.equal(oldReady.state, 'ready');
  state.eligible = false;
  assert.throws(() => lease(service, oldReady), { code: 'GATE' });
  state.eligible = true;
  decide(service, review, completed, 'acceptance', 'revoked');
  assert.equal(read(service, 'task2').state, 'blocked');
  assert.throws(() => lease(service, oldReady), { code: 'CONFLICT' });
});

test('restart preserves task identity and checkpoints but rechecks ambiguity and assigns a higher fence', t => {
  let { service, state, reopen } = fixture(t);
  const task = service.createTask(admin, input());
  service.refreshReadiness(admin, withRevision(task));
  const { binding, running } = start(service, 'task1', { leaseMs: 40 });
  const args = { ...withRevision(running), ...binding, recoveryRef: 'recovery:1', artifactRefs: ['artifact:checkpoint'] };
  assert.throws(() => service.saveExecutionCheckpoint(agent, { ...args, eventWatermark: 1 }), { code: 'CONFLICT' });
  const saved = service.saveExecutionCheckpoint(agent, { ...args, eventWatermark: read(service).event_watermark });
  state.now = 140;
  service = reopen();
  assert.equal(service.verifyLiveAttempt(binding), false);
  for (const actionState of ['pending', 'unknown', 'partial']) {
    state.blockers = [{ state: actionState }];
    assert.throws(() => lease(service, read(service), { nextAgentId: 'worker-b' }), { code: 'RECONCILIATION_REQUIRED' });
  }
  state.blockers = [];
  state.validEvidence = false;
  assert.throws(() => lease(service, read(service)), { code: 'EVIDENCE' });
  state.validEvidence = true;
  const handedOff = lease(service, read(service), { nextAgentId: 'worker-b' });
  assert.equal(handedOff.task.task_id, task.task_id);
  assert.equal(handedOff.attempt.agent_id, 'worker-b');
  assert.equal(handedOff.attempt.recovered_checkpoint_id, saved.checkpointId);
  assert.notEqual(handedOff.attempt.attempt_id, binding.attemptId);
  assert.ok(handedOff.attempt.fence > binding.fence);
  assert.throws(() => service.renewLease(agent, { ...binding, leaseMs: 50 }), { code: 'STALE_ATTEMPT' });
  assert.equal(service.listEvents(admin, { taskId: 'task1' }).at(-1).type, 'task_handoff');
});

test('emergency stop invalidates live fences across reopen and blocks pending handoffs', t => {
  let { service, state, reopen } = fixture(t);
  const first = service.createTask(admin, input());
  const second = service.createTask(admin, input('task2'));
  service.refreshReadiness(admin, withRevision(first));
  service.refreshReadiness(admin, withRevision(second));
  const { binding, running } = start(service);
  service.saveExecutionCheckpoint(agent, { ...withRevision(running), ...binding, eventWatermark: read(service).event_watermark, recoveryRef: 'recovery:1' });
  assert.equal(service.emergencyStop(admin, { reason: 'operator stop' }).affected, 2);
  service = reopen();
  assert.equal(read(service).state, 'unknown');
  assert.equal(service.verifyLiveAttempt(binding), false);
  assert.throws(() => lease(service, read(service, 'task2')), { code: 'STOPPED' });
  service.clearEmergency(admin, { reason: 'inspected environment' });
  state.blockers = [{ state: 'pending' }];
  assert.throws(() => lease(service, read(service)), { code: 'RECONCILIATION_REQUIRED' });
});

test('default authorization and evidence callbacks deny and an external event needs a live transaction', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const service = createTaskService(db);
  assert.throws(() => service.createTask(admin, input()), { code: 'DENIED' });
  assert.throws(() => service.appendExternalEvent({ taskId: 'task1' }), { code: 'STATE' });
});

test('persisted due time survives restart and a scheduler leases only the eligible revision', t => {
  let { service, state, reopen } = fixture(t);
  const task = service.createTask(admin, input());
  const scheduled = service.schedule(admin, { ...withRevision(task), eligibleAt: 145, reason: 'Wait for project window' });
  assert.equal(scheduled.state, 'blocked');
  assert.equal(scheduled.next_eligible_at, 145);
  assert.deepEqual(read(service).scheduling_blockers, ['not_due']);
  service = reopen();
  const scheduler = createTaskScheduler(service, { resolveRoute: () => ({ runtimeId: 'local', adapterVersion: '1' }) });
  state.now = 144;
  assert.equal(scheduler.tick(admin, { projectId: 'demo' }).leased.length, 0);
  state.now = 145;
  const result = scheduler.tick(admin, { projectId: 'demo' });
  assert.equal(result.leased.length, 1);
  assert.equal(result.leased[0].task.state, 'leased');
  assert.equal(scheduler.tick(admin, { projectId: 'demo' }).leased.length, 0);
});

test('pause request stops dispatch, and cancellation preserves unresolved action handling', t => {
  const { service, state } = fixture(t);
  const task = service.createTask(admin, input());
  service.refreshReadiness(admin, withRevision(task));
  const { running, binding } = start(service);
  const pausing = service.requestPause(admin, { ...binding, ...withRevision(running), reason: 'Finish local state capture' });
  assert.equal(pausing.state, 'pausing');
  assert.equal(service.verifyLiveAttempt(binding), false);
  const saved = service.saveExecutionCheckpoint(agent, { ...binding, ...withRevision(pausing),
    eventWatermark: read(service).event_watermark, recoveryRef: 'quiescent:1' });
  assert.throws(() => service.pause(admin, { ...binding, ...withRevision(saved.task), runtimeEvidenceRef: 'unverified' }), { code: 'EVIDENCE' });
  state.now += 60_000;
  assert.throws(() => lease(service, read(service)), { code: 'STATE' });
  const paused = service.pause(admin, { ...binding, ...withRevision(saved.task), runtimeEvidenceRef: 'runtime:quiesced' });
  assert.equal(paused.state, 'paused');
  state.blockers = [{ state: 'unknown' }];
  assert.throws(() => lease(service, paused), { code: 'RECONCILIATION_REQUIRED' });
  const cancelled = service.cancel(admin, { ...withRevision(paused), reason: 'Stop this task' });
  assert.equal(cancelled.task.state, 'cancelled');
  assert.equal(cancelled.requiresReconciliation, true);
  assert.throws(() => lease(service, cancelled.task), { code: 'STATE' });
});

test('configured review and merge gates must pass in order and are invalidated after upstream revocation', t => {
  const { service } = fixture(t);
  const task = service.createTask(admin, input('task1', { finishGates: ['review', 'merge'] }));
  service.refreshReadiness(admin, withRevision(task));
  const { running, binding } = start(service);
  const waiting = service.submitForReview(agent, { ...binding, ...withRevision(running), artifactRefs: ['artifact:report'] });
  assert.throws(() => decide(service, review, waiting, 'acceptance', 'approved'), { code: 'GATE' });
  const reviewed = decide(service, review, waiting, 'review', 'approved');
  assert.equal(reviewed.state, 'waiting_review');
  assert.throws(() => decide(service, review, reviewed, 'merge', 'approved'), { code: 'GATE' });
  const accepted = decide(service, review, reviewed, 'acceptance', 'approved');
  assert.equal(accepted.state, 'waiting_review');
  const merged = decide(service, admin, accepted, 'merge', 'approved');
  assert.equal(merged.state, 'completed');
  const revoked = decide(service, review, merged, 'review', 'revoked');
  assert.equal(revoked.state, 'waiting_review');
  assert.deepEqual(service.listEvents(admin, { taskId: 'task1' }).at(-1).details.invalidated.sort(), ['acceptance', 'merge']);
  const reapproved = decide(service, review, revoked, 'review', 'approved');
  assert.equal(reapproved.state, 'waiting_review');
  assert.throws(() => decide(service, admin, reapproved, 'merge', 'approved'), { code: 'GATE' });
});
