import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createTaskService } from '../src/ac-tasks.mjs';
import { createCompanyHost } from '../src/ac-host.mjs';

function makeHost(t, executeTask) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const operator = { principal_id: 'scheduler' };
  const worker = { principal_id: 'worker' };
  const tasks = createTaskService(db, {
    authorize: ({ actor, action }) => actor === operator || actor === worker || action === 'assignee_eligible',
    verifyEvidence: ({ operation, artifactRefs }) => operation === 'submit' && artifactRefs?.[0] === 'verified:report',
    recoveryBlockers: () => [],
  });
  const projectId = 'local';
  for (const taskId of ['first', 'second']) tasks.createTask(operator, { taskId, projectId, assigneeAgentId: worker.principal_id,
    objective: 'Check host supervision', acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'fixture' });
  const host = createCompanyHost({ tasks, executeTask,
    resolveRoute: () => ({ runtimeId: 'fixture', adapterVersion: '1' }), bindWorker: () => worker });
  return { tasks, host, operator, projectId };
}

test('host leases work, executes with a live fence, and submits evidence for review', async t => {
  const fixture = makeHost(t, ({ task, binding }) => {
    assert.equal(task.state, 'running');
    assert.ok(fixture.tasks.verifyLiveAttempt(binding));
    return { artifactRefs: ['verified:report'] };
  });
  const result = await fixture.host.runOnce(fixture.operator, { projectId: fixture.projectId });
  assert.equal(result.status, 'waiting_review');
  assert.equal(fixture.tasks.getTask(fixture.operator, { taskId: 'first' }).state, 'waiting_review');
});

test('shutdown fences a late result and leaves the host stopping until the executor settles', async t => {
  const started = Promise.withResolvers();
  const completion = Promise.withResolvers();
  const fixture = makeHost(t, ({ signal }) => {
    started.resolve(signal);
    return completion.promise;
  });
  const controller = new AbortController();
  const result = fixture.host.runOnce(fixture.operator, { projectId: fixture.projectId, signal: controller.signal });
  const executorSignal = await started.promise;
  controller.abort();
  assert.equal((await result).status, 'unknown');
  assert.equal(executorSignal.aborted, true);
  assert.equal((await fixture.host.runOnce(fixture.operator, { projectId: fixture.projectId })).status, 'stopping');
  assert.equal(fixture.tasks.getTask(fixture.operator, { taskId: 'second' }).state, 'draft');
  completion.resolve({ artifactRefs: ['verified:report'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.tasks.getTask(fixture.operator, { taskId: 'first' }).state, 'unknown');
});

test('host recovery uses a dedicated executor and verified checkpoint for an explicit task revision', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const operator = { principal_id: 'operator' };
  const worker = { principal_id: 'worker' };
  const nextWorker = { principal_id: 'next-worker' };
  let time = 100;
  let pending = false;
  const tasks = createTaskService(db, {
    clock: () => time,
    authorize: ({ action, actor }) => action === 'assignee_eligible' || [operator, worker, nextWorker].includes(actor),
    verifyEvidence: () => true,
    recoveryBlockers: () => pending ? [{ state: 'unknown' }] : [],
  });
  const scope = { projectId: 'local', taskId: 'recover' };
  const route = { runtimeId: 'fixture', adapterVersion: '1', leaseMs: 10 };
  const task = tasks.createTask(operator, { ...scope, assigneeAgentId: worker.principal_id, objective: 'Verify host recovery',
    acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'fixture' });
  const ready = tasks.refreshReadiness(operator, { taskId: scope.taskId, expectedRevision: task.revision });
  const leased = tasks.lease(operator, { taskId: scope.taskId, ...route, expectedRevision: ready.revision });
  const firstBinding = { taskId: scope.taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const active = tasks.start(worker, { ...firstBinding, expectedRevision: leased.task.revision });
  const current = tasks.getTask(operator, { taskId: scope.taskId });
  const saved = tasks.saveExecutionCheckpoint(worker, { ...firstBinding, expectedRevision: active.revision,
    eventWatermark: current.event_watermark, recoveryRef: 'verified:runtime-state' });
  const host = createCompanyHost({ tasks, resolveRoute: () => route, bindWorker: () => nextWorker,
    executeTask() { assert.fail('Initial execution must not run during recovery'); },
    resumeTask({ worker: actor, binding, recovery }) {
      assert.equal(actor, nextWorker);
      assert.equal(recovery.checkpointId, saved.checkpointId);
      assert.equal(recovery.snapshot.recoveryRef, 'verified:runtime-state');
      assert.equal(tasks.verifyLiveAttempt(firstBinding), false);
      assert.equal(tasks.verifyLiveAttempt(binding), true);
      return { artifactRefs: ['verified:recovered-report'] };
    },
  });
  time = 110;
  const resume = { ...scope, expectedRevision: saved.task.revision, nextAgentId: nextWorker.principal_id };
  pending = true;
  await assert.rejects(host.resumeOnce(operator, resume), { code: 'RECONCILIATION_REQUIRED' });
  pending = false;
  assert.equal((await host.resumeOnce(operator, resume)).status, 'waiting_review');
  assert.deepEqual(tasks.getTask(operator, { taskId: scope.taskId }).result_artifacts, ['verified:recovered-report']);
});
