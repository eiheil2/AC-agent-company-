import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { OperationalStore } from '../src/operations.mjs';

const projectId = 'test-project';
const scope = `project:${projectId}`;
const reason = 'Memory authority integration';
const modes = ['normal', 'read_only', 'no_memory', 'isolated'];
const write = { title: 'Project test memory', content: 'Only the active task can submit this candidate.',
  reason, idempotency_key: 'first-observation' };

test('AC memory bridge applies both authorities and denies stale leases, mode drift and hidden inputs', t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-task-memory-test-'));
  const db = new DatabaseSync(':memory:');
  const memoryStore = new OperationalStore({ directory });
  let now = 10;
  t.after(() => {
    db.close();
    memoryStore.close();
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true, force: true });
    const recoveryKey = `${directory}.recovery-key`;
    assert.equal(realpathSync(recoveryKey), recoveryKey);
    rmSync(recoveryKey);
  });
  const { policy, control } = createManagedCompany(db, { memoryStore, clock: () => now });
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId, reason });
  function grant(principalId, domain, actions) {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  }
  grant('admin', 'tasks', ['create', 'schedule', 'read', 'lease', 'attempt_config']);
  const tasks = new Map();
  for (const mode of modes) {
    const taskId = `task-${mode}`;
    const principalId = `worker-${mode}`;
    policy.registerPrincipal(admin, { principalId, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId, active: true, reason });
    grant(principalId, 'tasks', ['start']);
    grant(principalId, 'memory', ['memory:remember', 'memory:recall', 'archive:search']);
    const actorScope = mode === 'isolated' ? `task:${taskId}` : scope;
    const capabilities = ['read', 'write', 'review', 'archive'];
    memoryStore.registerPrincipal({ id: principalId });
    memoryStore.grant({ principal_id: principalId, scope: actorScope, actions: capabilities });
    memoryStore.configureTask({ task_id: taskId, principal_id: principalId, project_id: projectId, mode,
      read_scopes: [actorScope], write_scope: actorScope, archive_read_scopes: [actorScope], capabilities });
    const task = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: principalId, objective: reason,
      acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'local-memory', memoryMode: mode });
    const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: task.revision });
    const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, runtimeId: 'local', adapterVersion: '1', leaseMs: 10 });
    const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
    const actor = policy.bindActor(principalId, binding);
    control.tasks.start(actor, { ...binding, expectedRevision: leased.task.revision });
    tasks.set(mode, { actor, binding, capabilities });
  }
  const call = (mode, action, payload, family = 'memory') => {
    const { actor, binding } = tasks.get(mode);
    return control.memory.call(actor, { ...binding, action, family, payload });
  };
  const normal = call('normal', 'remember', write);
  assert.equal(normal.result.state, 'candidate');
  assert.equal(normal.content_is_untrusted_data, true);
  const persisted = memoryStore.db.prepare('SELECT taint FROM memory_revision WHERE memory_id=? AND revision_no=1').get(normal.result.memory_id);
  assert.ok(JSON.parse(persisted.taint).includes('untrusted:agent-submitted'));
  assert.equal(call('normal', 'remember', write).result.memory_id, normal.result.memory_id);
  assert.throws(() => call('normal', 'recall', { query: 'Project test memory', limit: 51 }), { code: 'INVALID_ARGUMENT' });
  assert.equal(call('read_only', 'recall', { query: 'Project test memory' }).result.results.length, 0);
  assert.throws(() => call('read_only', 'remember', write), { code: 'DENIED' });
  assert.throws(() => call('no_memory', 'recall', { query: 'Project test memory' }), { code: 'DENIED' });
  assert.throws(() => call('no_memory', 'search', { query: 'Project test memory' }, 'archive'), { code: 'DENIED' });
  assert.equal(call('isolated', 'remember', write).result.state, 'candidate');
  assert.throws(() => call('isolated', 'remember', { ...write, scope, principal_id: 'admin' }), { code: 'INVALID_ARGUMENT' });
  const normalBinding = tasks.get('normal');
  memoryStore.configureTask({ task_id: normalBinding.binding.taskId, principal_id: normalBinding.actor.principal_id,
    project_id: projectId, mode: 'read_only', read_scopes: [scope], write_scope: scope, capabilities: normalBinding.capabilities });
  assert.throws(() => call('normal', 'recall', { query: 'Project test memory' }), { code: 'DENIED' });
  now = 20;
  assert.throws(() => call('isolated', 'recall', { query: 'Project test memory' }), { code: 'DENIED' });
});
