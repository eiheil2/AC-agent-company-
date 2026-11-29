import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCompanyControl } from '../src/ac-company.mjs';
import { createConsoleService } from '../src/ac-console.mjs';
import { createPolicyService, migratePolicy } from '../src/ac-policy.mjs';

const reason = 'Local policy test';
const input = (taskId, projectId) => ({ taskId, projectId, assigneeAgentId: 'worker', objective: 'Record test evidence',
  acceptanceRef: 'criteria:test', configVersion: 1, capabilityCeilingRef: 'tools:fixture' });

function fixture(t, options) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const policy = createPolicyService(db, options);
  policy.bootstrapAdmin({ principalId: 'operator', reason });
  const admin = policy.bindActor('operator');
  const company = createCompanyControl(db, { authorize: policy.authorize });
  function register(principalId, kind, accountRole) {
    policy.registerPrincipal(admin, { principalId, kind, accountRole, reason });
    return policy.bindActor(principalId);
  }
  function project(projectId) { policy.createProject(admin, { projectId, reason }); }
  function member(projectId, principalId, active = true) {
    return policy.setMembership(admin, { projectId, principalId, active, reason });
  }
  function grant(projectId, principalId, action, { domain = 'tasks', taskId, allow = true } = {}) {
    return policy.setGrant(admin, { projectId, principalId, domain, action, taskId, allow, reason });
  }
  return { db, policy, company, admin, register, project, member, grant };
}

test('E01 direct task IDs require active project membership plus exact grants for each account', t => {
  const { company, policy, admin, register, project, member, grant } = fixture(t);
  project('alpha');
  project('beta');
  const worker = register('worker', 'agent');
  const betaWorker = register('beta-worker', 'agent');
  const reviewer = register('reviewer', 'human', 'user');
  const guest = register('visitor', 'human', 'guest');
  for (const projectId of ['alpha', 'beta']) {
    grant(projectId, 'operator', 'create');
    company.tasks.createTask(admin, input(`${projectId}-1`, projectId));
  }
  company.tasks.createTask(admin, input('alpha-2', 'alpha'));
  grant('alpha', 'operator', 'read');
  assert.throws(() => company.tasks.getTask(admin, { taskId: 'beta-1' }), { code: 'DENIED' });
  member('alpha', 'worker');
  member('beta', 'beta-worker');
  grant('alpha', 'worker', 'read');
  grant('beta', 'beta-worker', 'read');
  assert.equal(company.tasks.getTask(worker, { taskId: 'alpha-1' }).project_id, 'alpha');
  assert.equal(company.tasks.getTask(betaWorker, { taskId: 'beta-1' }).project_id, 'beta');
  assert.throws(() => company.tasks.getTask(worker, { taskId: 'beta-1' }), { code: 'DENIED' });
  assert.throws(() => company.tasks.getTask(betaWorker, { taskId: 'alpha-1' }), { code: 'DENIED' });
  member('alpha', 'reviewer');
  grant('alpha', 'reviewer', 'read');
  assert.equal(company.tasks.getTask(reviewer, { taskId: 'alpha-1' }).task_id, 'alpha-1');
  assert.throws(() => company.tasks.getTask(reviewer, { taskId: 'beta-1' }), { code: 'DENIED' });
  assert.throws(() => company.tasks.listEvents(reviewer, { taskId: 'alpha-1' }), { code: 'DENIED' });
  member('alpha', 'visitor');
  grant('alpha', 'visitor', 'read', { taskId: 'alpha-1' });
  assert.equal(company.tasks.getTask(guest, { taskId: 'alpha-1' }).task_id, 'alpha-1');
  assert.throws(() => company.tasks.getTask(guest, { taskId: 'alpha-2' }), { code: 'DENIED' });
  assert.throws(() => grant('alpha', 'visitor', 'create'), { code: 'DENIED' });
  assert.throws(() => grant('alpha', 'visitor', 'read', { taskId: 'beta-1' }), { code: 'UNAVAILABLE' });
  assert.throws(() => company.tasks.getTask(JSON.parse(JSON.stringify(reviewer)), { taskId: 'alpha-1' }), { code: 'DENIED' });
  assert.throws(() => company.tasks.getTask({ ...reviewer, principal_id: 'operator', agentId: 'operator' }, { taskId: 'alpha-1' }), { code: 'DENIED' });
  assert.equal(policy.authorize({ actor: reviewer, domain: 'tasks', action: 'read', task: { task_id: 'beta-1', project_id: 'alpha' } }), false);
});

test('task work binds to the current authenticated assignee and fence', t => {
  const { company, policy, admin, register, project, member, grant } = fixture(t, { clock: () => 20 });
  project('alpha');
  const worker = register('worker', 'agent');
  register('other', 'agent');
  for (const action of ['create', 'schedule', 'lease', 'attempt_config']) grant('alpha', 'operator', action);
  let task = company.tasks.createTask(admin, input('alpha-1', 'alpha'));
  task = company.tasks.refreshReadiness(admin, { taskId: task.task_id, expectedRevision: task.revision });
  assert.equal(task.state, 'blocked');
  member('alpha', 'worker');
  member('alpha', 'other');
  grant('alpha', 'worker', 'start', { taskId: 'alpha-1' });
  grant('alpha', 'other', 'start');
  task = company.tasks.refreshReadiness(admin, { taskId: task.task_id, expectedRevision: task.revision });
  assert.equal(task.state, 'ready');
  const lease = company.tasks.lease(admin, { taskId: task.task_id, expectedRevision: task.revision, runtimeId: 'test', adapterVersion: 'test' });
  const binding = { taskId: task.task_id, attemptId: lease.attempt.attempt_id, fence: lease.attempt.fence };
  const startArgs = { ...binding, expectedRevision: lease.task.revision };
  assert.throws(() => company.tasks.start(worker, startArgs), { code: 'DENIED' });
  assert.throws(() => company.tasks.start(policy.bindActor('worker', { ...binding, fence: binding.fence + 1 }), startArgs), { code: 'DENIED' });
  assert.throws(() => company.tasks.start(policy.bindActor('other', binding), startArgs), { code: 'DENIED' });
  const workerSession = policy.bindActor('worker', binding);
  assert.equal(company.tasks.start(workerSession, startArgs).state, 'running');
  grant('alpha', 'worker', 'renew_lease');
  const revoked = member('alpha', 'worker', false);
  assert.throws(() => company.tasks.renewLease(workerSession, { ...binding, leaseMs: 1000 }), { code: 'DENIED' });
  assert.equal(policy.listAudit(admin, { afterEpoch: revoked.epoch - 1 })[0].event_type, 'membership_revoked');
  member('alpha', 'worker');
  assert.throws(() => company.tasks.renewLease(workerSession, { ...binding, leaseMs: 1000 }), { code: 'DENIED' });
});

test('human administration and approval cannot be impersonated by trusted review agents', t => {
  const { db, policy, admin, register, project, member, grant } = fixture(t);
  project('alpha');
  const worker = register('worker', 'agent');
  const otherAdmin = register('backup', 'human', 'admin');
  member('alpha', 'worker');
  grant('alpha', 'worker', 'gate:acceptance');
  assert.throws(() => grant('alpha', 'worker', 'approve', { domain: 'actions' }), { code: 'DENIED' });
  assert.throws(() => policy.createProject(worker, { projectId: 'bypass', reason }), { code: 'DENIED' });
  assert.equal(policy.authorize({ domain: 'tasks', actor: worker, action: 'emergency_stop' }), false);
  assert.equal(policy.authorize({ domain: 'tasks', actor: admin, action: 'emergency_stop' }), true);
  const before = policy.getEpoch();
  assert.equal(grant('alpha', 'worker', 'gate:acceptance').epoch, before);
  const revoke = grant('alpha', 'worker', 'gate:acceptance', { allow: false });
  assert.equal(revoke.epoch, before + 1);
  assert.equal(policy.listAudit(admin, { afterEpoch: before })[0].event_type, 'grant_revoked');
  assert.throws(() => db.exec('DELETE FROM ac_policy_audit'));
  policy.deactivatePrincipal(otherAdmin, { principalId: 'operator', reason });
  assert.throws(() => policy.listAudit(admin), { code: 'DENIED' });
  assert.throws(() => policy.registerPrincipal(otherAdmin, { principalId: 'operator', kind: 'human', accountRole: 'admin', reason }), { code: 'CONFLICT' });
  assert.throws(() => policy.deactivatePrincipal(otherAdmin, { principalId: 'backup', reason }), { code: 'DENIED' });
  const reopenedService = createPolicyService(db);
  assert.equal(reopenedService.getEpoch(), revoke.epoch + 1);
  assert.equal(reopenedService.authorize({ domain: 'tasks', actor: otherAdmin, action: 'emergency_stop' }), false);
});

test('side effects require the current epoch and evidence that parameters fit the task ceiling', t => {
  const { company, policy, admin, project, grant } = fixture(t, {
    verifyCapabilityCeiling: ({ request, task }) => task?.capability_ceiling_ref === 'tools:fixture' && request.args?.allowed === true,
  });
  project('alpha');
  grant('alpha', 'operator', 'create');
  grant('alpha', 'operator', 'createIntent', { domain: 'actions' });
  company.tasks.createTask(admin, input('alpha-1', 'alpha'));
  const intent = { taskId: 'alpha-1', projectId: 'alpha', logicalAction: 'test', targetScope: 'fixture', risk: 'normal',
    args: { allowed: true }, requiredApproval: false, policyEpoch: policy.getEpoch(), actor: admin };
  assert.throws(() => company.actions.createIntent({ ...intent, args: { allowed: false } }));
  assert.equal(company.actions.createIntent(intent).state, 'ready');
  const priorEpoch = policy.getEpoch();
  grant('alpha', 'operator', 'read');
  assert.ok(policy.getEpoch() > priorEpoch);
  assert.throws(() => company.actions.createIntent({ ...intent, logicalAction: 'stale' }));
});

test('console applies separate listing and row grants and rechecks old handles after revocation', t => {
  const { db, company, policy, admin, register, project, member, grant } = fixture(t);
  const consoleService = createConsoleService(db, { authorize: request => policy.authorize({ domain: 'console', ...request }) });
  const guest = register('visitor', 'human', 'guest');
  project('alpha');
  project('beta');
  member('alpha', 'visitor');
  for (const projectId of ['alpha', 'beta']) grant(projectId, 'operator', 'create');
  company.tasks.createTask(admin, input('alpha-1', 'alpha'));
  company.tasks.createTask(admin, input('alpha-2', 'alpha'));
  company.tasks.createTask(admin, input('beta-1', 'beta'));
  grant('alpha', 'visitor', 'readTask', { domain: 'console', taskId: 'alpha-2' });
  assert.equal(policy.isAuthenticated(guest), true);
  assert.equal(policy.isAuthenticated({ principal_id: 'visitor' }), false);
  assert.throws(() => consoleService.listTasks(guest, { projectId: 'alpha' }), { code: 'UNAVAILABLE' });
  grant('alpha', 'visitor', 'listTasks', { domain: 'console' });
  assert.deepEqual(consoleService.listTasks(guest, { projectId: 'alpha' }).tasks.map(task => task.task_id), ['alpha-2']);
  assert.throws(() => consoleService.getTaskDetail(guest, { projectId: 'alpha', taskId: 'alpha-1' }), { code: 'UNAVAILABLE' });
  assert.throws(() => consoleService.getTaskDetail(guest, { projectId: 'beta', taskId: 'beta-1' }), { code: 'UNAVAILABLE' });
  grant('alpha', 'visitor', 'readTask', { domain: 'console', taskId: 'alpha-2', allow: false });
  assert.equal(consoleService.listTasks(guest, { projectId: 'alpha' }).tasks.length, 0);
});

test('evidence and usage policy resolve canonical task scopes from their callbacks', t => {
  const { company, policy, admin, project, grant } = fixture(t);
  project('alpha');
  project('beta');
  for (const projectId of ['alpha', 'beta']) {
    grant(projectId, 'operator', 'create');
    company.tasks.createTask(admin, input(`${projectId}-1`, projectId));
  }
  grant('alpha', 'operator', 'verify', { domain: 'evidence', taskId: 'alpha-1' });
  grant('alpha', 'operator', 'getReport', { domain: 'usage', taskId: 'alpha-1' });
  const evidence = { domain: 'evidence', operation: 'verify', actor: admin, binding: { projectId: 'alpha', taskId: 'alpha-1' } };
  const usage = { domain: 'usage', operation: 'getReport', actor: admin, rootTaskId: 'alpha-1', projectId: 'alpha' };
  assert.equal(policy.authorize(evidence), true);
  assert.equal(policy.authorize({ ...evidence, binding: { ...evidence.binding, taskId: 'beta-1' } }), false);
  assert.equal(policy.authorize(usage), true);
  assert.equal(policy.authorize({ ...usage, rootTaskId: 'beta-1' }), false);
});

test('policy migration participates in caller rollback and bootstrap requires durable audit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('BEGIN');
  migratePolicy(db);
  db.exec('ROLLBACK');
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ac_policy_principal'").get(), undefined);
  const policy = createPolicyService(db, { clock: () => -1 });
  assert.throws(() => policy.bootstrapAdmin({ principalId: 'operator', reason }), { code: 'INVALID_CLOCK' });
  assert.equal(policy.getEpoch(), 0);
  assert.throws(() => policy.bindActor('operator'), { code: 'DENIED' });
});
