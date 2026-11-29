import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertWritableControlDatabase } from '../src/ac-control-backup.mjs';
import { exportMemoryRecoveryJournal, restoreMemoryRecoveryJournal } from '../src/ac-recovery-journal.mjs';
import { migrateTasks } from '../src/ac-tasks.mjs';
import { hash, stable } from '../src/core.mjs';
import { GovernedStore } from '../src/governance.mjs';

const admin = { principal_id: 'admin', task_id: 'operator' };
const author = { principal_id: 'fixture-author', task_id: 'author' };
const reviewer = { principal_id: 'fixture-reviewer', task_id: 'reviewer' };
const offlineOperator = { principal_id: 'offline-recovery', task_id: 'approved-drill' };
const scope = 'project:backup-test';
const actions = ['read', 'write', 'review', 'delete', 'artifact', 'share'];
const text = 'zebra research note';

function fixture(t, { withControlTables = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ac-memory-journal-test-'));
  const store = new GovernedStore({ directory: join(root, 'live') });
  let closed = false;
  const close = () => { if (!closed) store.close(); closed = true; };
  t.after(() => {
    close();
    assert.ok(root.startsWith(join(tmpdir(), 'ac-memory-journal-test-')));
    rmSync(root, { recursive: true, force: true });
  });
  store.registerPrincipal({ id: admin.principal_id, kind: 'human', admin: true });
  for (const actor of [author, reviewer]) {
    store.registerPrincipal({ id: actor.principal_id, kind: 'agent' });
    store.grant({ principal_id: actor.principal_id, scope, actions });
    store.configureTask({ principal_id: actor.principal_id, task_id: actor.task_id, project_id: 'backup-test',
      read_scopes: [scope], write_scope: scope, capabilities: actions });
  }
  const candidate = store.remember(author, { title: 'Zebra research', content: text, visibility: 'project',
    idempotency_key: 'new-memory', reason: 'Fixture content' });
  store.review(reviewer, { memory_id: candidate.memory_id, revision: candidate.revision, decision: 'approve',
    idempotency_key: 'review-memory', reason: 'Independent fixture review' });
  const artifact = store.putArtifact(author, { content: 'evidence kept in the old snapshot',
    idempotency_key: 'snapshot-evidence', reason: 'Fixture artifact' });
  if (withControlTables) migrateTasks(store.db);
  const backup = store.backup(admin, { reason: 'Baseline offline recovery fixture' });
  const journalKey = randomBytes(32);
  const memoryId = candidate.memory_id;
  const deleteMemory = () => store.requestDelete(author, { memory_id: memoryId, expected_revision: candidate.revision,
    idempotency_key: 'delete-memory', reason: 'Remove memory after the baseline snapshot' });
  const exportJournal = (backupPath = backup.path) => exportMemoryRecoveryJournal(store, admin, { backupPath, journalKey });
  const recoveryKeyPath = join(root, 'offline-key');
  writeFileSync(recoveryKeyPath, readFileSync(store.recoveryKeyPath), { flag: 'wx', mode: 0o600 });
  return { store, root, close, backup, journalKey, recoveryKeyPath, memoryId, artifact, deleteMemory, exportJournal };
}

function request(f, checkpoint, journal, overrides = {}) {
  // The immutable checkpoint is pinned by the simulated independent recovery authority.
  const trustedHead = stable(checkpoint);
  const targetDirectory = join(f.root, 'restored');
  return { actor: offlineOperator, backupPath: f.backup.path, journalKey: f.journalKey,
    recoveryKeyPath: f.recoveryKeyPath, targetDirectory, journal, expectedHead: checkpoint,
    authorizeRestore: input => input.actor === offlineOperator && stable(input.expectedHead) === trustedHead &&
      input.targetDirectory === targetDirectory,
    ...overrides };
}

function encryptEvents(events, checkpoint, journalKey) {
  const { journalHash: ignored, ...anchor } = checkpoint;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', journalKey, iv);
  cipher.setAAD(Buffer.from(stable(anchor)));
  const journal = Buffer.concat([iv, cipher.update(stable(events)), cipher.final(), cipher.getAuthTag()]);
  return { journal, checkpoint: { ...anchor, journalHash: hash(journal) } };
}

test('restores from transported snapshot and independent head without reviving deleted memory or revoked ACLs', t => {
  const f = fixture(t, { withControlTables: true });
  const deletion = f.deleteMemory();
  f.store.revoke({ principal_id: reviewer.principal_id, scope });
  const { journal, checkpoint } = f.exportJournal();
  assert.equal(checkpoint.fromSequence, f.backup.security_watermark);
  assert.equal(checkpoint.throughSequence, f.backup.security_watermark + 2);
  assert.equal(checkpoint.journalHash, hash(journal));
  assert.ok(!journal.includes(Buffer.from(f.memoryId)));
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM audit_event WHERE action='backup.security_journal_exported'").get().n, 1);
  const transportCopy = join(f.root, 'transported-backup');
  cpSync(f.backup.path, transportCopy, { recursive: true });
  f.close();

  const input = request(f, checkpoint, journal, { backupPath: transportCopy });
  const replay = restoreMemoryRecoveryJournal(input);
  assert.deepEqual(replay, { verified: true, isolated: true, activationAllowed: false, sourceFreshness: 'unknown',
    backupId: f.backup.backup_id, targetDirectory: input.targetDirectory, replayedEvents: 2,
    securityWatermark: checkpoint.throughSequence, indexRebuilt: true });
  assert.throws(() => new GovernedStore({ directory: input.targetDirectory }), { code: 'RESTORE_ISOLATED' });
  assert.equal(JSON.parse(readFileSync(join(input.targetDirectory, 'RESTORE_ISOLATED'), 'utf8')).activation_allowed, false);
  const restored = new GovernedStore({ directory: input.targetDirectory, recoveryKeyPath: f.recoveryKeyPath, allowIsolated: true });
  try {
    assert.throws(() => assertWritableControlDatabase(restored.db), { code: 'RESTORE_ISOLATED' });
    assert.equal(restored.db.prepare('SELECT stopped FROM ac_task_control WHERE singleton=1').get().stopped, 1);
    assert.throws(() => restored.db.exec('UPDATE ac_task_control SET stopped=0'), /RESTORE_ISOLATED/);
    assert.throws(() => exportMemoryRecoveryJournal(restored, admin, { backupPath: transportCopy, journalKey: f.journalKey }), { code: 'RESTORE_ISOLATED' });
    assert.throws(() => restored.get(author, { memory_id: f.memoryId }), { code: 'NOT_FOUND' });
    assert.equal(restored.db.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(f.memoryId), undefined);
    assert.equal(restored.db.prepare('SELECT status FROM tombstone WHERE tombstone_id=?').get(deletion.tombstone_id).status, 'active');
    assert.equal(restored.db.prepare('SELECT active FROM grants WHERE principal_id=? AND scope=?').get(reviewer.principal_id, scope).active, 0);
    assert.equal(restored.getArtifact(author, { artifact_id: f.artifact.artifact_id }).content, 'evidence kept in the old snapshot');
    assert.throws(() => restored.getArtifact(reviewer, { artifact_id: f.artifact.artifact_id }), { code: 'DENIED' });
    assert.equal(restored.db.prepare("SELECT 1 FROM outbox_job WHERE state IN ('pending','leased','running')").get(), undefined);
  } finally { restored.close(); }
});

test('requires an independently approved checkpoint and rejects a valid older journal', t => {
  const f = fixture(t);
  const older = f.exportJournal();
  f.deleteMemory();
  const latest = f.exportJournal();
  const input = request(f, latest.checkpoint, latest.journal);
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, expectedHead: undefined }), { code: 'CHECKPOINT_REQUIRED' });
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, journal: older.journal }), { code: 'CHECKPOINT_MISMATCH' });
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, ...older, expectedHead: older.checkpoint }), { code: 'DENIED' });
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, authorizeRestore: async () => false }), { code: 'DENIED' });
  assert.throws(() => exportMemoryRecoveryJournal(f.store, author, { backupPath: f.backup.path, journalKey: f.journalKey }), { code: 'DENIED' });
  assert.throws(() => exportMemoryRecoveryJournal(f.store, admin, { backupPath: f.backup.path, journalKey: f.store.recoveryKey }), { code: 'INVALID_RECOVERY_KEY' });
  assert.equal(existsSync(input.targetDirectory), false);
});

test('rejects substituted backup, modified journal, wrong journal key, and forged sequence before creating a target', t => {
  const f = fixture(t);
  f.deleteMemory();
  const { journal, checkpoint } = f.exportJournal();
  const anotherBackup = f.store.backup(admin);
  const input = request(f, checkpoint, journal);
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, backupPath: anotherBackup.path }), { code: 'CHECKPOINT_MISMATCH' });
  const tampered = Buffer.from(journal);
  tampered[tampered.length - 1] ^= 0x80;
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, journal: tampered }), { code: 'CHECKPOINT_MISMATCH' });
  assert.throws(() => restoreMemoryRecoveryJournal({ ...input, journalKey: randomBytes(32) }), { code: 'INTEGRITY' });
  const event = f.store.db.prepare('SELECT * FROM security_log WHERE seq=?').get(checkpoint.throughSequence);
  const sequenceGap = encryptEvents([{ ...event, seq: event.seq + 1 }], checkpoint, f.journalKey);
  assert.throws(() => restoreMemoryRecoveryJournal(request(f, sequenceGap.checkpoint, sequenceGap.journal)), { code: 'SECURITY_GAP' });
  const absent = encryptEvents([], checkpoint, f.journalKey);
  assert.throws(() => restoreMemoryRecoveryJournal(request(f, absent.checkpoint, absent.journal)), { code: 'SECURITY_GAP' });
  const encryptedDatabase = join(f.backup.path, 'database.enc');
  const changedDatabase = readFileSync(encryptedDatabase);
  changedDatabase[20] ^= 0x80;
  writeFileSync(encryptedDatabase, changedDatabase);
  assert.throws(() => restoreMemoryRecoveryJournal(input), { code: 'INTEGRITY' });
  assert.equal(existsSync(input.targetDirectory), false);
});

test('fails closed on a gap in source history and on unsupported events during replay', t => {
  const f = fixture(t);
  f.deleteMemory();
  const { checkpoint } = f.exportJournal();
  const row = f.store.db.prepare('SELECT * FROM security_log WHERE seq=?').get(checkpoint.throughSequence);
  const broken = encryptEvents([{ ...row, kind: 'unknown_kind' }], checkpoint, f.journalKey);
  const input = request(f, broken.checkpoint, broken.journal);
  assert.throws(() => restoreMemoryRecoveryJournal(input), { code: 'INVALID' });
  assert.throws(() => new GovernedStore({ directory: input.targetDirectory }), { code: 'RESTORE_ISOLATED' });
  f.store.db.prepare('DELETE FROM security_log WHERE seq=?').run(checkpoint.throughSequence);
  assert.throws(() => f.exportJournal(), { code: 'SECURITY_GAP' });
});
