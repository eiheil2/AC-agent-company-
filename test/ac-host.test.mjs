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
