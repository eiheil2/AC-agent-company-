import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';

const projectId = 'project';
const taskId = 'work';
const reason = 'Verify operating restrictions';

test('maintenance atomically fences work, survives service reopen, and preserves the task memory mode', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { policy, control } = createManagedCompany(db, { clock: () => 10 });
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: 'worker', kind: 'agent', reason });
  policy.setMembership(admin, { projectId, principalId: 'worker', active: true, reason });
  const grant = (principalId, domain, action) => policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  for (const action of ['create', 'read', 'schedule', 'lease', 'attempt_config', 'handoff']) grant('admin', 'tasks', action);
  grant('worker', 'tasks', 'start');
  const created = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'fixture', memoryMode: 'read_only' });
  const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: created.revision });
  const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, runtimeId: 'local', adapterVersion: '1' });
  const tuple = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const worker = policy.bindActor('worker', tuple);
  assert.equal(control.tasks.verifyLiveAttempt(tuple), true);
  assert.throws(() => control.operating.set(worker, { mode: 'maintenance', expectedRevision: 0, reason }), { code: 'DENIED' });
  control.operating.set(admin, { mode: 'maintenance', expectedRevision: 0, reason });
  assert.equal(control.tasks.verifyLiveAttempt(tuple), false);
  const isolated = control.tasks.getTask(admin, { taskId });
  assert.equal(isolated.state, 'unknown');
  assert.equal(isolated.memory_mode, 'read_only');
  assert.ok(isolated.scheduling_blockers.includes('operating_mode'));
  assert.throws(() => control.tasks.lease(admin, { taskId, expectedRevision: isolated.revision, runtimeId: 'local', adapterVersion: '1' }), { code: 'DENIED' });
  const restarted = createManagedCompany(db, { clock: () => 10 });
  const rebound = restarted.policy.bindActor('admin');
  assert.equal(restarted.control.operating.current(rebound).mode, 'maintenance');
  assert.throws(() => restarted.control.operating.set(rebound, { mode: 'normal', expectedRevision: 0, reason }), { code: 'CONFLICT' });
  restarted.control.operating.set(rebound, { mode: 'efficiency', expectedRevision: 1, reason });
  assert.equal(restarted.control.tasks.verifyLiveAttempt(tuple), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ac_operating_mode_audit').get().count, 2);
});
