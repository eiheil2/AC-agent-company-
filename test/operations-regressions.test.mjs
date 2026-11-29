import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OperationalStore } from '../src/operations.mjs';

function fixture(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-memory-regression-'));
  const store = new OperationalStore({ directory, ...options });
  const capabilities = ['read','write','history','review','delete','archive','artifact','context','export'];
  for (const who of ['alice','bob']) {
    store.registerPrincipal({ id: who, kind: 'agent', organization_id: 'local' });
    store.grant({ principal_id: who, scope: 'project:p', actions: capabilities });
    store.configureTask({ task_id: who, principal_id: who, project_id: 'p', mode: 'normal', read_scopes: ['project:p'], write_scope: 'project:p', archive_read_scopes: [], export_scopes: ['project:p'], capabilities });
  }
  store.registerPrincipal({ id: 'admin', kind: 'human', admin: true, organization_id: 'local' });
  return { store, directory, alice: { principal_id: 'alice', task_id: 'alice' }, bob: { principal_id: 'bob', task_id: 'bob' }, admin: { principal_id: 'admin', task_id: 'control' } };
}
function fact(s, a, b) {
  const c = s.remember(a, { title: 'Test evidence', content: 'Authorized project fact', visibility: 'project', idempotency_key: 'fact', reason: 'Fixture' });
  s.review(b, { memory_id: c.memory_id, revision: c.revision, decision: 'approve', idempotency_key: 'review', reason: 'Independent verification' });
  return c;
}

test('artifact audit failure rolls back DB and removes only newly created objects', () => {
  const { store, alice, directory } = fixture();
  try {
    const audit = store.audit;
    store.audit = function (...args) { if (args[1] === 'artifact.created') throw Error('Injected audit disk failure'); return audit.apply(this, args); };
    assert.throws(() => store.putArtifact(alice, { content: 'not committed', idempotency_key: 'fail', reason: 'Fault injection' }), /disk failure/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM artifact').get().n, 0);
    assert.deepEqual(readdirSync(join(directory, 'objects')), []);
    store.audit = audit;
    const good = store.putArtifact(alice, { content: 'committed', idempotency_key: 'ok', reason: 'Save' });
    store.audit = function (...args) { if (args[1] === 'artifact.created') throw Error('Injected audit disk failure'); return audit.apply(this, args); };
    assert.throws(() => store.putArtifact(alice, { content: 'committed', idempotency_key: 'same-bytes-new-request', reason: 'Duplicate data fault' }));
    store.audit = audit;
    assert.equal(store.getArtifact(alice, { artifact_id: good.artifact_id }).content, 'committed');
  } finally { store.close(); }
});

test('artifact idempotency binds taint and context checkpoints are idempotent', () => {
  const { store, alice } = fixture();
  try {
    store.putArtifact(alice, { content: 'same bytes', taint: ['sensitive'], idempotency_key: 'object', reason: 'Save' });
    assert.throws(() => store.putArtifact(alice, { content: 'same bytes', taint: [], idempotency_key: 'object', reason: 'Save' }), /Idempotency/i);
    const args = { tool_groups: [], idempotency_key: 'cp', reason: 'Checkpoint' };
    assert.deepEqual(store.createContextCheckpoint(alice, args), store.createContextCheckpoint(alice, args));
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM context_checkpoint_history').get().n, 1);
    assert.throws(() => store.createContextCheckpoint(alice, { ...args, pinned_items: ['changed'] }), /same key/i);
  } finally { store.close(); }
});

test('context budgets reject invalid counters and pending approvals stay pinned', () => {
  const { store, alice } = fixture({ executionCheckpointVerifier: () => true });
  try {
    assert.throws(() => store.createContextCheckpoint(alice, { protected_token_estimate: -1, tool_groups: [], idempotency_key: 'negative', reason: 'Invalid' }), /nonnegative/);
    const object = store.putArtifact(alice, { content: 'Saved tool evidence', idempotency_key: 'evidence', reason: 'Save' });
    const cp = store.createContextCheckpoint(alice, { execution_checkpoint_id: 'verified', execution_checkpoint_hash: 'hash', idempotency_key: 'cp', reason: 'Preserve', tool_groups: [{ tool_group_id: 'g', group_state: 'complete', token_estimate: 1000, retrievable: true, pending_approvals: ['approval-pending'], artifact_refs: [object] }] });
    assert.throws(() => store.rebuildContext(alice, { context_checkpoint_id: cp.context_checkpoint_id, budget_tokens: 100, keep_recent_groups: -1 }), /nonnegative/);
    assert.throws(() => store.rebuildContext(alice, { context_checkpoint_id: cp.context_checkpoint_id, budget_tokens: 100, keep_recent_groups: 0 }), /exceeds budget/);
  } finally { store.close(); }
});

test('cancelled deletion replays its final legal state and old export tokens are revoked on restore', () => {
  const { store, alice, bob, admin, directory } = fixture();
  try {
    const c = fact(store, alice, bob);
    const plan = store.exportProject(alice, { project_id: 'p' });
    store.approveExport(admin, { actor_id: alice.principal_id, task_id: alice.task_id, plan_hash: plan.plan_hash, reason: 'Export plan' });
    const backup = store.backup(admin);
    store.requestDelete(alice, { memory_id: c.memory_id, expected_revision: c.revision, idempotency_key: 'delete', reason: 'Pending request' });
    store.cancelDelete(alice, { memory_id: c.memory_id, idempotency_key: 'cancel', reason: 'Withdraw pending request' });
    const target = `${directory}-restore`;
    assert.equal(store.verifyRestore(admin, { backup_path: backup.path, target_directory: target }).verified, true);
    const restored = new OperationalStore({ directory: target, recoveryKeyPath: store.recoveryKeyPath, allowIsolated: true });
    try {
      assert.equal(restored.get(alice, { memory_id: c.memory_id }).content, 'Authorized project fact');
      assert.equal(restored.db.prepare('SELECT count(*) AS n FROM export_approval WHERE used=0').get().n, 0);
    } finally { restored.close(); }
  } finally { store.close(); }
});

test('backup expiry is explicit and cannot remove a set before its retention deadline', () => {
  let time = new Date('2026-11-19T00:00:00.000Z');
  const { store, admin } = fixture({ clock: () => time.toISOString() });
  try {
    const backup = store.backup(admin, { retention_days: 1 });
    assert.throws(() => store.expireBackup(admin, { backup_id: backup.backup_id, reason: 'Too early' }), /not expired/);
    time = new Date('2026-11-21T00:00:00.000Z');
    assert.equal(store.expireBackup(admin, { backup_id: backup.backup_id, reason: 'Retention deadline reached' }).expired, true);
    assert.equal(existsSync(backup.path), false);
    assert.equal(store.expireBackup(admin, { backup_id: backup.backup_id, reason: 'Retry expiration' }).expired, true);
  } finally { store.close(); }
});
