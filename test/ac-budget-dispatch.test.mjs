import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';

const projectId = 'project';
const taskId = 'budget-task';
const reason = 'Verify transactional action reservation';

test('action admission reserves budget atomically and refuses overcommit before dispatch', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { policy, control } = createManagedCompany(db, {
    clock: () => 10, verifyCapabilityCeiling: ({ request }) => request.intent.targetScope === 'local:fixture',
    estimateActionBudget: () => ({ rootTaskId: taskId, category: 'model', currency: 'USD', estimatedMicros: 60 }),
  });
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: 'worker', kind: 'agent', reason });
  policy.setMembership(admin, { projectId, principalId: 'worker', active: true, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant('admin', 'tasks', ['create', 'schedule', 'lease', 'attempt_config']);
  grant('admin', 'usage', ['setBudget', 'checkBudget']);
  grant('worker', 'tasks', ['start']);
  grant('worker', 'usage', ['reserveBudget']);
  grant('worker', 'actions', ['createIntent', 'dispatch']);
  const task = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'budget-evidence', configVersion: 1, capabilityCeilingRef: 'fixture' });
  const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: task.revision });
  const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, runtimeId: 'test', adapterVersion: '1' });
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const actor = policy.bindActor('worker', binding);
  control.tasks.start(actor, { ...binding, expectedRevision: leased.task.revision });
  const scope = { rootTaskId: taskId, projectId };
  control.usage.setBudget(admin, { ...scope, currency: 'USD', hardMicros: 100, expectedRevision: 0 });
  const dispatch = n => {
    const args = { n };
    const input = { actor, projectId, taskId, logicalAction: `fixture-${n}`, targetScope: 'local:fixture', args,
      requiredApproval: false, risk: 'normal', policyEpoch: policy.getEpoch() };
    const intent = control.actions.createIntent(input);
    return control.actions.dispatch({ ...binding, intentId: intent.intentId, actor, args,
      invocationId: `invocation-${n}`, adapterRequestId: `request-${n}` });
  };
  assert.ok(dispatch(1).dispatchId);
  assert.throws(() => dispatch(2), error => error.cause?.code === 'BUDGET_BLOCKED');
  assert.equal(control.actions.recoveryBlockers(taskId).length, 1);
  assert.equal(control.usage.checkBudget(admin, scope).reservedMicros, '60');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ac_usage_reservation').get().n, 1);
});
