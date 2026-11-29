import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createActionService } from '../src/ac-actions.mjs';
import { createAccountAuth } from '../src/ac-account-auth.mjs';
import { assertWritableControlDatabase, CONTROL_RESTORE_MARKER, createControlBackupService } from '../src/ac-control-backup.mjs';

const operator = Object.freeze({ principal_id: 'operator' });
const other = Object.freeze({ principal_id: 'worker' });
const secret = 'fixture task private description 407831';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-control-backup-test-'));
  const backupDirectory = join(directory, 'backups');
  mkdirSync(backupDirectory, { mode: 0o700 });
  const source = join(directory, 'source.db');
  const db = new DatabaseSync(source);
  t.after(() => {
    db.close();
    if (dirname(directory) === tmpdir() && basename(directory).startsWith('ac-control-backup-test-')) {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE ac_task (id TEXT PRIMARY KEY, description TEXT NOT NULL);
    CREATE TABLE ac_task_event (seq INTEGER PRIMARY KEY);
    CREATE TABLE ac_task_control (singleton INTEGER PRIMARY KEY, stopped INTEGER NOT NULL);
    CREATE TABLE ac_policy_clock (singleton INTEGER PRIMARY KEY, epoch INTEGER NOT NULL);
    INSERT INTO ac_task_control VALUES(1,0);
    INSERT INTO ac_policy_clock VALUES(1,7);
    INSERT INTO ac_task_event VALUES(10);`);
  db.prepare('INSERT INTO ac_task VALUES(?,?)').run('t1', secret);
  const actions = createActionService(db, { authorize: () => true, verifyEvidence: () => true, clock: () => 100 });
  const createIntent = (name) => actions.createIntent({ actor: operator, projectId: 'p1', taskId: 't1', logicalAction: name,
    targetScope: 'fixture', args: {}, risk: 'standard', requiredApproval: false, policyEpoch: 7 });
  const dispatch = (intent, n) => actions.dispatch({ intentId: intent.intentId, actor: operator, attemptId: 'attempt-1',
    args: {}, fence: 1, invocationId: `inv${n}`, adapterRequestId: `request${n}` });
  const key = randomBytes(32);
  const makeService = (overrides = {}) => createControlBackupService({ db, backupDirectory, key,
    authorize: ({ actor }) => actor === operator, clock: () => 100, ...overrides });
  return { directory, db, source, backupDirectory, makeService, actions, createIntent, dispatch };
}
const backup = service => service.createBackup(operator, { reason: 'Isolated SQLite recovery exercise' });

test('WAL backup captures committed state and restores a fenced copy with historical action and policy watermarks', t => {
  const f = fixture(t);
  const original = f.dispatch(f.createIntent('original'), 1);
  f.actions.requestApproval({ intentId: f.createIntent('approval').intentId, expiresAt: 150, actor: operator });
  const service = f.makeService();
  const saved = backup(service);
  assert.deepEqual(readdirSync(saved.directory).sort(), ['database.enc', 'manifest.json']);
  assert.equal(readFileSync(join(saved.directory, 'database.enc')).includes(Buffer.from(secret)), false);
  assert.equal(statSync(join(saved.directory, 'database.enc')).mode & 0o777, 0o600);
  assert.equal(saved.manifest.snapshot.policyEpoch, 7);
  assert.equal(saved.manifest.snapshot.taskEventWatermark, 10);
  assert.equal(saved.manifest.snapshot.actionDispatchWatermark, 1);
  assert.equal(saved.manifest.snapshot.actionObservationWatermark, 0);
  assert.equal(saved.manifest.snapshot.unconsumedApprovals, 1);
  assert.equal(saved.manifest.snapshot.reconciliation.unknown, 1);

  f.db.exec('UPDATE ac_policy_clock SET epoch=8; INSERT INTO ac_task_event VALUES(11)');
  f.actions.recordResult({ actor: operator, dispatchId: original.dispatchId, outcome: 'succeeded', evidenceRef: 'verified:1' });
  f.dispatch(f.createIntent('new-after-backup'), 2);
  const targetDirectory = join(f.directory, 'restore');
  const offline = f.makeService({ db: undefined });
  const result = offline.verifyRestore(operator, { backupId: saved.backupId, targetDirectory });
  assert.equal(result.mode, 'inspection-only');
  assert.deepEqual(result.freshness, { policy: 'unverified', externalActions: 'unverified' });
  assert.deepEqual(result.snapshot, saved.manifest.snapshot);
  assert.deepEqual(offline.inspectRestored(operator, { targetDirectory }), result);
  assert.equal(f.actions.recoveryBlockers('t1').length, 1);
  assert.equal(f.actions.recoveryBlockers('t1')[0].adapterRequestId, 'request2');
  assert.equal(f.db.prepare('SELECT epoch FROM ac_policy_clock').get().epoch, 8);
  assert.equal(statSync(join(targetDirectory, CONTROL_RESTORE_MARKER)).mode & 0o777, 0o400);

  const restoredPath = join(targetDirectory, 'ac.db');
  const copyPath = join(f.directory, 'standalone-copy.db');
  copyFileSync(restoredPath, copyPath);
  chmodSync(copyPath, 0o600);
  const copied = new DatabaseSync(copyPath);
  try {
    assert.throws(() => assertWritableControlDatabase(copied), { code: 'RESTORE_ISOLATED' });
    assert.equal(copied.prepare('SELECT stopped FROM ac_task_control').get().stopped, 1);
    assert.equal(copied.prepare('SELECT description FROM ac_task').get().description, secret);
    assert.throws(() => copied.exec('DELETE FROM ac_control_restore_isolation'), /RESTORE_ISOLATED/);
    assert.throws(() => copied.exec('UPDATE ac_task_control SET stopped=0'), /RESTORE_ISOLATED/);
    const copiedActions = createActionService(copied, { authorize: () => true, clock: () => 100 });
    assert.throws(() => copiedActions.createIntent({ actor: operator, projectId: 'p1', taskId: 't1', logicalAction: 'retry',
      targetScope: 'fixture', args: {}, risk: 'standard', requiredApproval: false, policyEpoch: 7 }), /RESTORE_ISOLATED/);
  } finally { copied.close(); }
});

test('an old snapshot with no reconciliation blockers cannot dispatch an action added after backup', t => {
  const f = fixture(t);
  const service = f.makeService();
  const intent = f.createIntent('existing-undispatched');
  const saved = backup(service);
  assert.equal(saved.manifest.snapshot.reconciliation.unknown, 0);
  f.dispatch(intent, 1);
  const targetDirectory = join(f.directory, 'restore');
  const restored = service.verifyRestore(operator, { backupId: saved.backupId, targetDirectory });
  assert.equal(restored.snapshot.reconciliation.unknown, 0);
  assert.equal(restored.freshness.externalActions, 'unverified');
  assert.equal(f.actions.recoveryBlockers('t1').length, 1);
  const path = join(targetDirectory, 'ac.db');
  chmodSync(path, 0o600);
  const raw = new DatabaseSync(path);
  try {
    const historicalActions = createActionService(raw, { authorize: () => true });
    assert.throws(() => historicalActions.dispatch({ intentId: intent.intentId, args: {}, attemptId: 'historical',
      fence: 1, invocationId: 'historical-1', adapterRequestId: 'historical-1', actor: operator }), /RESTORE_ISOLATED/);
  } finally { raw.close(); }
});

test('a restored control backup contains no live account sessions or step-up material', async t => {
  const f = fixture(t);
  const api = createAccountAuth(f.db, {
    authorize: ({ actor }) => actor === operator,
    isAccountActive: ({ accountId }) => accountId === 'reviewer',
    clock: () => 100,
  });
  const password = 'Test account backup credential';
  await api.setPassword({ actor: operator, accountId: 'reviewer', password, reason: 'Fixture enrollment' });
  const { sessionToken } = await api.login({ accountId: 'reviewer', password, source: 'local-test' });
  api.requestStepUp({ sessionToken, action: 'backup-check', targetHash: 'a'.repeat(64) });
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM ac_account_auth_challenge').get().count, 1);

  const service = f.makeService();
  const saved = backup(service);
  const targetDirectory = join(f.directory, 'account-restore');
  const result = service.verifyRestore(operator, { backupId: saved.backupId, targetDirectory });
  assert.equal(result.mode, 'inspection-only');
  const restored = new DatabaseSync(join(targetDirectory, 'ac.db'), { readOnly: true });
  try {
    assert.equal(restored.prepare('SELECT count(*) AS count FROM ac_account_auth_password').get().count, 1);
    assert.equal(restored.prepare('SELECT count(*) AS count FROM ac_account_auth_session').get().count, 0);
    assert.equal(restored.prepare('SELECT count(*) AS count FROM ac_account_auth_challenge').get().count, 0);
    assert.equal(restored.prepare('SELECT count(*) AS count FROM ac_account_auth_proof').get().count, 0);
  } finally { restored.close(); }
  assert.equal(api.authenticate({ sessionToken }).accountId, 'reviewer');
});

test('manifest and ciphertext tampering or a wrong key fail before writing a target', t => {
  const f = fixture(t);
  const service = f.makeService();
  const targetDirectory = join(f.directory, 'restore');
  const saved = backup(service);
  function verify(by = service) { return by.verifyRestore(operator, { backupId: saved.backupId, targetDirectory }); }
  assert.throws(() => verify(f.makeService({ key: randomBytes(32) })), { code: 'BACKUP_INTEGRITY' });
  const manifestPath = join(saved.directory, 'manifest.json');
  const original = readFileSync(manifestPath);
  const altered = JSON.parse(original);
  altered.manifest.snapshot.policyEpoch += 1;
  writeFileSync(manifestPath, JSON.stringify(altered));
  assert.throws(() => verify(), { code: 'BACKUP_INTEGRITY' });
  writeFileSync(manifestPath, original);
  const ciphertext = join(saved.directory, 'database.enc');
  const payload = readFileSync(ciphertext);
  payload[35] ^= 1;
  writeFileSync(ciphertext, payload);
  assert.throws(() => verify(), { code: 'BACKUP_INTEGRITY' });
  assert.equal(existsSync(targetDirectory), false);
});

test('authorization, source scope, transaction admission and destination boundaries fail closed', t => {
  const f = fixture(t);
  const service = f.makeService();
  assert.throws(() => service.createBackup(other, { reason: 'Denied' }), { code: 'DENIED' });
  assert.throws(() => backup(f.makeService({ authorize: async () => true })), { code: 'DENIED' });
  assert.throws(() => backup(f.makeService({ maxBytes: 4096 })), { code: 'BACKUP_SIZE' });
  f.db.exec('BEGIN; INSERT INTO ac_task_event VALUES(11)');
  assert.throws(() => backup(service), { code: 'BACKUP_SOURCE' });
  f.db.exec('ROLLBACK');
  const otherDir = join(f.directory, 'open');
  mkdirSync(otherDir, { mode: 0o755 });
  assert.throws(() => backup(f.makeService({ backupDirectory: otherDir })), { code: 'BACKUP_PATH' });
  const saved = backup(service);
  const target = join(f.directory, 'restore');
  assert.throws(() => service.verifyRestore(other, { backupId: saved.backupId, targetDirectory: target }), { code: 'DENIED' });
  assert.throws(() => service.verifyRestore(operator, { backupId: '../anything', targetDirectory: target }), { code: 'BACKUP_PATH' });
  assert.throws(() => service.verifyRestore(operator, { backupId: saved.backupId, targetDirectory: join(f.backupDirectory, 'inner') }), { code: 'BACKUP_PATH' });
  assert.throws(() => service.verifyRestore(operator, { backupId: saved.backupId, targetDirectory: otherDir }), { code: 'BACKUP_PATH' });
  const link = join(f.directory, 'link');
  symlinkSync(otherDir, link);
  assert.throws(() => service.verifyRestore(operator, { backupId: saved.backupId, targetDirectory: join(link, 'inner') }), { code: 'BACKUP_PATH' });
  f.db.exec('CREATE TABLE principals (id TEXT)');
  assert.throws(() => backup(service), { code: 'BACKUP_SCOPE' });
  assert.equal(readdirSync(f.backupDirectory).length, 1);
});

test('inspection authenticates the fenced restore and rejects subsequent database replacement', t => {
  const f = fixture(t);
  const service = f.makeService();
  const targetDirectory = join(f.directory, 'restore');
  service.verifyRestore(operator, { backupId: backup(service).backupId, targetDirectory });
  assert.throws(() => service.inspectRestored(other, { targetDirectory }), { code: 'DENIED' });
  const database = join(targetDirectory, 'ac.db');
  const data = readFileSync(database);
  data[data.length - 1] ^= 1;
  chmodSync(database, 0o600);
  writeFileSync(database, data);
  chmodSync(database, 0o400);
  assert.throws(() => service.inspectRestored(operator, { targetDirectory }), { code: 'BACKUP_INTEGRITY' });
});
