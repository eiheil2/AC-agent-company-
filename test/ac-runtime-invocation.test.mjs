import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCompanyControl } from '../src/ac-company.mjs';
import { createRuntimeInvocationService } from '../src/ac-runtime-invocation.mjs';

const admin = { principal_id: 'admin' };
const worker = { principal_id: 'worker', agentId: 'worker' };
const route = { provider: 'fixture', model: 'fixture-text', runtimeId: 'open-code', adapterVersion: '1' };

function fixture(t, sendTask) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let time = 10;
  const control = createCompanyControl(db, { verifyActionEvidence: ctx => ctx.observation.evidenceRef === 'fixture:receipt',
    authorize: ({ actor, action }) => actor === admin || actor === worker || action === 'assignee_eligible', clock: () => time });
  const { tasks } = control;
  const taskId = 'review';
  const created = tasks.createTask(admin, { taskId, projectId: 'project', assigneeAgentId: worker.agentId,
    objective: 'Review check', acceptanceRef: 'test', capabilityCeilingRef: 'text-only', configVersion: 1 });
  const ready = tasks.refreshReadiness(admin, { taskId, expectedRevision: created.revision });
  const { task, attempt } = tasks.lease(admin, { taskId, expectedRevision: ready.revision,
    runtimeId: route.runtimeId, adapterVersion: route.adapterVersion, leaseMs: 20 });
  const binding = { taskId, attemptId: attempt.attempt_id, fence: attempt.fence };
  tasks.start(worker, { ...binding, expectedRevision: task.revision });
  const input = { ...binding, step: 'independent-review', invocationId: 'invoke-1', adapterRequestId: 'request-1', prompt: 'Review exact constraints.' };
  const service = createRuntimeInvocationService(control, { getPolicyEpoch: () => 1, resolveAdapter: () => ({ route, adapter: { sendTask } }),
    attestReceipt: () => 'fixture:receipt' });
  return { control, service, input, expire() { time = 40; } };
}

test('model dispatch only occurs after a durable intent and returns untrusted response data', async t => {
  let calls = 0;
  const f = fixture(t, ({ model, prompt }) => {
    calls++;
    assert.equal(model, route.model);
    assert.equal(prompt, 'Review exact constraints.');
    assert.equal(f.control.actions.recoveryBlockers('review')[0].state, 'unknown');
    return { model, text: 'A bounded response', cost: null };
  });
  const output = await f.service.invoke(worker, f.input);
  assert.equal(output.state, 'observed');
  assert.equal(output.result.content_is_untrusted_data, true);
  assert.equal(output.result.cost, null);
  assert.equal(f.control.actions.recoveryBlockers('review').length, 0);
  await assert.rejects(f.service.invoke(worker, { ...f.input, adapterRequestId: 'request-distinct', invocationId: 'invoke-distinct' }));
  assert.equal(calls, 1);
  assert.equal(f.control.tasks.getTask(admin, { taskId: 'review' }).state, 'running');
});

test('errors keep an unknown action and a late successful response cannot advance the task', async t => {
  const ambiguous = fixture(t, () => { throw new Error('transport dropped'); });
  await assert.rejects(ambiguous.service.invoke(worker, ambiguous.input), { code: 'RUNTIME_RECONCILIATION_REQUIRED' });
  assert.equal(ambiguous.control.actions.recoveryBlockers('review')[0].state, 'unknown');
  const late = fixture(t, ({ model }) => {
    late.expire();
    return { model, text: 'Late receipt' };
  });
  const output = await late.service.invoke(worker, late.input);
  assert.equal(output.state, 'expired');
  assert.equal(output.result, null);
  assert.equal(late.control.actions.recoveryBlockers('review').length, 0);
  assert.equal(late.control.tasks.getTask(admin, { taskId: 'review' }).state, 'running');
});
