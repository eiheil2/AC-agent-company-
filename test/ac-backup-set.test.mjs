import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBackupSetService } from '../src/ac-backup-set.mjs';
import { createControlBackupService, assertWritableControlDatabase } from '../src/ac-control-backup.mjs';
import { exportMemoryRecoveryJournal } from '../src/ac-recovery-journal.mjs';
import { createActionService } from '../src/ac-actions.mjs';
import { stable } from '../src/core.mjs';
import { GovernedStore } from '../src/governance.mjs';

const admin = Object.freeze({ principal_id: 'operator', task_id: 'operator' });
const author = Object.freeze({ principal_id: 'fixture-author', task_id: 'fixture-author' });
const reviewer = Object.freeze({ principal_id: 'fixture-reviewer', task_id: 'fixture-reviewer' });
const scope = 'project:backup-set';
const memoryPath = saved => join(saved.directory, 'memory', saved.manifest.memory.backupId);
const start = service => service.createBackup(admin, { reason: 'Isolated combined backup drill' });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ac-backup-set-test-'));
  const setDirectory = join(root, 'sets');
  const controlBackupDirectory = join(root, 'control-backups');
  mkdirSync(setDirectory, { mode: 0o700 });
  mkdirSync(controlBackupDirectory, { mode: 0o700 });
  const controlDb = new DatabaseSync(join(root, 'control.db'));
  const memory = new GovernedStore({ directory: join(root, 'live-memory') });
  let live = true;
  const close = () => {
    if (!live) return;
    live = false;
    controlDb.close();
    memory.close();
  };
  t.after(() => {
    close();
    assert.equal(dirname(root), tmpdir());
    assert.match(basename(root), /^ac-backup-set-test-/u);
    rmSync(root, { recursive: true, force: true });
  });
  controlDb.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE ac_task (id TEXT PRIMARY KEY, description TEXT NOT NULL);
    CREATE TABLE ac_task_event (seq INTEGER PRIMARY KEY);
    CREATE TABLE ac_task_control (singleton INTEGER PRIMARY KEY, stopped INTEGER NOT NULL);
    CREATE TABLE ac_policy_clock (singleton INTEGER PRIMARY KEY, epoch INTEGER NOT NULL);
    INSERT INTO ac_task VALUES ('t1', 'Fixture task');
    INSERT INTO ac_task_control VALUES (1, 0);
    INSERT INTO ac_policy_clock VALUES (1, 1);
    INSERT INTO ac_task_event VALUES (1);`);
  const actions = createActionService(controlDb, { clock: () => 100, authorize: () => true });
  const intent = actions.createIntent({ actor: admin, projectId: 'demo', taskId: 't1', logicalAction: 'fixture-action',
    targetScope: 'fixture', args: {}, risk: 'standard', requiredApproval: false, policyEpoch: 1 });
  const ticket = actions.dispatch({ intentId: intent.intentId, actor: admin, attemptId: 'fixture-attempt', args: {},
    fence: 1, invocationId: 'fixture-invocation', adapterRequestId: 'fixture-request' });

  memory.registerPrincipal({ id: admin.principal_id, kind: 'human', admin: true });
  const capabilities = ['read', 'write', 'review', 'delete'];
  for (const actor of [author, reviewer]) {
    memory.registerPrincipal({ id: actor.principal_id, kind: 'agent' });
    memory.grant({ principal_id: actor.principal_id, scope, actions: capabilities });
    memory.configureTask({ principal_id: actor.principal_id, task_id: actor.task_id, project_id: 'backup-set',
      read_scopes: [scope], write_scope: scope, capabilities });
  }
  const note = memory.remember(author, { title: 'Fixture memo', content: 'Project-only evidence', visibility: 'project',
    idempotency_key: 'memo', reason: 'Fixture memo' });
  memory.review(reviewer, { memory_id: note.memory_id, revision: note.revision, decision: 'approve',
    idempotency_key: 'review', reason: 'Fixture review' });
  const controlKey = randomBytes(32);
  const manifestKey = randomBytes(32);
  const journalKey = randomBytes(32);
  const recoveryKeyPath = memory.recoveryKeyPath;
  const state = { locked: false, captureCount: 0, trustedHead: null };
  const makeControl = (db = undefined) => createControlBackupService({ db, key: controlKey,
    backupDirectory: controlBackupDirectory, authorize: ({ actor }) => actor === admin, clock: () => 400 });
  const makeService = (overrides = {}) => createBackupSetService({ setDirectory, controlBackupDirectory,
    controlBackup: makeControl(controlDb), memoryStore: memory, manifestKey, journalKey, recoveryKeyPath,
    authorize: ({ actor }) => actor === admin, clock: () => 500,
    withMaintenance(request, capture) {
      assert.equal(request.actor, admin);
      assert.equal(state.locked, false);
      state.locked = true;
      try { state.captureCount += 1; capture(); return true; }
      finally { state.locked = false; }
    },
    verifyMemoryHead: ({ expectedHead }) => stable(expectedHead) === state.trustedHead,
    ...overrides,
  });
  const trust = checkpoint => { state.trustedHead = stable(checkpoint); return checkpoint; };
  const latest = saved => exportMemoryRecoveryJournal(memory, admin, { backupPath: memoryPath(saved), journalKey });
  const deleteNote = () => memory.requestDelete(author, { memory_id: note.memory_id, expected_revision: note.revision,
    idempotency_key: 'delete-note', reason: 'Deletion after set capture' });
  return { root, setDirectory, controlBackupDirectory, controlDb, memory, manifestKey, state, makeControl, makeService,
    close, trust, latest, deleteNote, note, ticket, actions };
}

function restore(service, f, saved, { directory = 'restored', expectedHead = saved.manifest.journal.checkpoint, journal } = {}) {
  return service.verifyRestore(admin, { setId: saved.setId, targetDirectory: join(f.root, directory), expectedHead, journal });
}

test('a captured set restores offline after replaying newer memory deletions and revocations', t => {
  const f = fixture(t);
  const control = f.makeControl(f.controlDb);
  const service = f.makeService({ controlBackup: { ...control, createBackup(actor, options) {
    assert.equal(f.state.locked, true);
    return control.createBackup(actor, options);
  } } });
  const saved = start(service);
  assert.equal(f.state.captureCount, 1);
  assert.equal(f.state.locked, false);
  assert.equal(saved.manifest.memory.backupId, saved.manifest.journal.checkpoint.backupId);
  assert.equal(saved.manifest.journal.checkpoint.throughSequence, saved.manifest.memory.securityWatermark);
  assert.equal(saved.manifest.control.manifestSha256.length, 64);
  assert.equal(saved.manifest.memory.manifestSha256.length, 64);
  const deletion = f.deleteNote();
  f.memory.revoke({ principal_id: reviewer.principal_id, scope });
  const latest = f.latest(saved);
  f.trust(latest.checkpoint);
  f.controlDb.exec('UPDATE ac_policy_clock SET epoch=2; INSERT INTO ac_task_event VALUES (2)');
  const offlineService = f.makeService({ memoryStore: undefined, controlBackup: f.makeControl(), withMaintenance: undefined });
  f.close();
  const result = restore(offlineService, f, saved, { expectedHead: latest.checkpoint, journal: latest.journal });
  assert.equal(result.activationAllowed, false);
  assert.equal(result.mode, 'inspection-only');
  assert.equal(result.manifestSha256, saved.manifestSha256);
  assert.equal(result.memory.replayedEvents, 2);
  assert.equal(result.memory.securityWatermark, latest.checkpoint.throughSequence);
  assert.equal(result.control.policyFreshness, 'unverified');
  assert.equal(result.control.externalActionFreshness, 'unverified');
  const report = JSON.parse(readFileSync(join(result.targetDirectory, 'inspection.json'), 'utf8'));
  assert.equal(report.authentication.length, 64);
  assert.equal(report.payload.memory.checkpoint.journalHash, latest.checkpoint.journalHash);
  const controlTarget = join(result.targetDirectory, 'control');
  const restoredControl = new DatabaseSync(join(controlTarget, 'ac.db'), { readOnly: true });
  const restoredMemory = new DatabaseSync(join(result.targetDirectory, 'memory', 'ac.db'), { readOnly: true });
  try {
    assert.throws(() => assertWritableControlDatabase(restoredControl), { code: 'RESTORE_ISOLATED' });
    assert.throws(() => assertWritableControlDatabase(restoredMemory), { code: 'RESTORE_ISOLATED' });
    assert.equal(restoredControl.prepare('SELECT stopped FROM ac_task_control').get().stopped, 1);
    assert.equal(restoredControl.prepare('SELECT epoch FROM ac_policy_clock').get().epoch, 1);
    assert.equal(restoredMemory.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(f.note.memory_id), undefined);
    assert.equal(restoredMemory.prepare('SELECT status FROM tombstone WHERE tombstone_id=?').get(deletion.tombstone_id).status, 'active');
    assert.equal(restoredMemory.prepare('SELECT active FROM grants WHERE principal_id=? AND scope=?').get(reviewer.principal_id, scope).active, 0);
  } finally { restoredControl.close(); restoredMemory.close(); }
  assert.throws(() => new GovernedStore({ directory: join(result.targetDirectory, 'memory') }), { code: 'RESTORE_ISOLATED' });
});

test('a trusted baseline head can use the bundled journal and newer heads cannot reuse the bundled bytes', t => {
  const f = fixture(t);
  const service = f.makeService();
  const saved = start(service);
  assert.throws(() => restore(service, f, saved), { code: 'BACKUP_SET_HEAD' });
  assert.equal(existsSync(join(f.root, 'restored')), false);
  f.trust(saved.manifest.journal.checkpoint);
  const result = restore(service, f, saved, { directory: 'baseline' });
  assert.equal(result.memory.replayedEvents, 0);
  f.deleteNote();
  const latest = f.latest(saved);
  f.trust(latest.checkpoint);
  assert.throws(() => restore(service, f, saved), { code: 'BACKUP_SET_HEAD' });
  assert.throws(() => restore(service, f, saved, { expectedHead: latest.checkpoint }), { code: 'BACKUP_SET_HEAD' });
  const changed = Buffer.from(latest.journal);
  changed[0] ^= 1;
  assert.throws(() => restore(service, f, saved, { expectedHead: latest.checkpoint, journal: changed }), { code: 'BACKUP_SET_HEAD' });
  assert.equal(existsSync(join(f.root, 'restored')), false);
});

test('binds exact component manifests, authenticated set and journal before creating a restore target', t => {
  const f = fixture(t);
  const service = f.makeService();
  const saved = start(service);
  f.trust(saved.manifest.journal.checkpoint);
  const setPath = join(saved.directory, 'manifest.json');
  const memoryManifest = join(memoryPath(saved), 'manifest.json');
  const controlManifest = join(f.controlBackupDirectory, saved.manifest.control.backupId, 'manifest.json');
  const journalPath = join(saved.directory, 'memory-security-journal.enc');
  for (const [path, change] of [
    [setPath, data => { const value = JSON.parse(data); value.payload.createdAt += 1; return JSON.stringify(value); }],
    [memoryManifest, data => Buffer.concat([data, Buffer.from('\n')])],
    [controlManifest, data => Buffer.concat([data, Buffer.from('\n')])],
    [journalPath, data => { data[0] ^= 1; return data; }],
  ]) {
    const original = readFileSync(path);
    chmodSync(path, 0o600);
    writeFileSync(path, change(Buffer.from(original)));
    assert.throws(() => restore(service, f, saved), { code: 'BACKUP_SET_INTEGRITY' });
    assert.equal(existsSync(join(f.root, 'restored')), false);
    writeFileSync(path, original);
  }
  assert.throws(() => restore(f.makeService({ manifestKey: randomBytes(32) }), f, saved), { code: 'BACKUP_SET_INTEGRITY' });
  assert.throws(() => restore(f.makeService({ verifyMemoryHead: async () => true }), f, saved), { code: 'BACKUP_SET_HEAD' });
  assert.throws(() => service.verifyRestore(author, { setId: saved.setId, targetDirectory: join(f.root, 'restored') }), { code: 'DENIED' });
});

test('an interrupted or invalid maintenance capture issues no signed set manifest', t => {
  const f = fixture(t);
  assert.throws(() => start(f.makeService({ withMaintenance: () => true })), { code: 'BACKUP_SET_MAINTENANCE' });
  assert.throws(() => start(f.makeService({ withMaintenance: (_request, capture) => { capture(); return false; } })),
    { code: 'BACKUP_SET_MAINTENANCE' });
  assert.throws(() => start(f.makeService({ withMaintenance: (_request, capture) => {
    capture();
    try { capture(); } catch (error) { assert.equal(error.code, 'BACKUP_SET_MAINTENANCE'); }
    return true;
  } })), { code: 'BACKUP_SET_MAINTENANCE' });
  let laterCapture;
  assert.throws(() => start(f.makeService({ withMaintenance: async (_request, capture) => { laterCapture = capture; } })),
    { code: 'BACKUP_SET_MAINTENANCE' });
  assert.throws(() => laterCapture(), { code: 'BACKUP_SET_MAINTENANCE' });
  const backupMemory = f.memory.backup.bind(f.memory);
  f.memory.backup = (...args) => {
    const result = backupMemory(...args);
    f.memory.revoke({ principal_id: reviewer.principal_id, scope });
    return result;
  };
  assert.throws(() => start(f.makeService()), { code: 'BACKUP_SET_MAINTENANCE' });
  for (const id of readdirSync(f.setDirectory)) assert.equal(existsSync(join(f.setDirectory, id, 'manifest.json')), false);
});

test('retains a partial restore in inspection mode and retries into a fresh isolated target', t => {
  const f = fixture(t);
  const service = f.makeService();
  const saved = start(service);
  f.trust(saved.manifest.journal.checkpoint);
  const dbFile = join(memoryPath(saved), 'database.enc');
  const pristine = readFileSync(dbFile);
  const corrupt = Buffer.from(pristine);
  corrupt[100] ^= 1;
  writeFileSync(dbFile, corrupt);
  assert.throws(() => restore(service, f, saved), error => {
    assert.equal(error.code, 'BACKUP_SET_PARTIAL_RESTORE');
    assert.match(error.message, /during memory/u);
    assert.equal(error.cause.code, 'INTEGRITY');
    return true;
  });
  const target = join(f.root, 'restored');
  assert.equal(JSON.parse(readFileSync(join(target, 'RESTORE_ISOLATED'), 'utf8')).activationAllowed, false);
  assert.equal(existsSync(join(target, 'control', 'RESTORE_ISOLATED')), true);
  assert.equal(existsSync(join(target, 'inspection.json')), false);
  writeFileSync(dbFile, pristine);
  assert.throws(() => restore(service, f, saved), { code: 'BACKUP_SET_PATH' });
  assert.equal(restore(service, f, saved, { directory: 'fresh-target' }).mode, 'inspection-only');
  assert.equal(f.actions.recoveryBlockers('t1')[0].dispatchId, f.ticket.dispatchId);
});

test('refuses symlinked directories, in-store targets, and recovery key reuse', t => {
  const f = fixture(t);
  const service = f.makeService();
  const saved = start(service);
  f.trust(saved.manifest.journal.checkpoint);
  const linked = join(f.root, 'linked');
  symlinkSync(f.setDirectory, linked);
  assert.throws(() => start(f.makeService({ setDirectory: linked })), { code: 'BACKUP_SET_PATH' });
  assert.throws(() => service.verifyRestore(admin, { setId: saved.setId, targetDirectory: join(f.memory.directory, 'restore'),
    expectedHead: saved.manifest.journal.checkpoint }), { code: 'BACKUP_SET_PATH' });
  assert.throws(() => start(f.makeService({ manifestKey: f.memory.recoveryKey })), { code: 'BACKUP_SET_CONFIG' });
  assert.throws(() => f.makeService({ journalKey: f.manifestKey }), { code: 'BACKUP_SET_CONFIG' });
});
