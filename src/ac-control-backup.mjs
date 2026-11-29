import {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual,
} from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync,
  realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const CONTROL_RESTORE_MARKER = 'RESTORE_ISOLATED';
const RESTORE_TABLE = 'ac_control_restore_isolation';
const FORMAT = 'ac-control-backup-v1';
const DB_MEMBER = 'database.enc';
const DB_FILE = 'ac.db';
const MANIFEST_MEMBER = 'manifest.json';
const MANIFEST_LIMIT = 16 * 1024;
const DEFAULT_LIMIT = 64 * 1024 * 1024;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const HEX_DIGEST = /^[a-f0-9]{64}$/u;
const BACKUP_ID = /^control-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const DB_MAGIC = Buffer.from('SQLite format 3\0');
const defaultFreshness = Object.freeze({ policy: 'unverified', externalActions: 'unverified' });

export class ControlBackupError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ControlBackupError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new ControlBackupError(code, message, { cause });
}

function requireAbsolute(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) {
    fail('BACKUP_PATH', 'An absolute path is required');
  }
  return resolve(value);
}

function checkOwner(stat, privateOnly) {
  if (!privateOnly) return;
  if ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) {
    fail('BACKUP_PATH', 'Backup and restore data must be private and owned by the current OS user');
  }
}

function realDirectory(path, privateOnly = true) {
  let stat;
  try {
    stat = lstatSync(path);
    if (!stat.isDirectory() || realpathSync(path) !== path) fail('BACKUP_PATH', 'Directory must be real and must not traverse a symlink');
  } catch (error) {
    if (error instanceof ControlBackupError) throw error;
    fail('BACKUP_PATH', 'Cannot access backup directory', error);
  }
  checkOwner(stat, privateOnly);
  return path;
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function createDirectory(path) {
  realDirectory(dirname(path), false);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { fail('BACKUP_PATH', 'Backup or restore destination must be a new directory', error); }
  realDirectory(path);
  syncDirectory(dirname(path));
}

function writeExclusive(path, bytes, mode = 0o600) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function readMember(path, limit) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    checkOwner(stat, true);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > limit) {
      fail('BACKUP_INTEGRITY', 'Invalid or oversized backup member');
    }
    // Read the prevalidated size, excluding any newly appended data.
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) fail('BACKUP_INTEGRITY', 'Backup member was truncated');
      offset += count;
    }
    if (fstatSync(fd).size !== stat.size) fail('BACKUP_INTEGRITY', 'Backup member changed during read');
    return bytes;
  } catch (error) {
    if (error instanceof ControlBackupError) throw error;
    fail('BACKUP_INTEGRITY', 'Cannot access backup or restore member', error);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function decodeJson(bytes) {
  try { return JSON.parse(bytes.toString('utf8')); }
  catch (error) { fail('BACKUP_INTEGRITY', 'Invalid JSON metadata', error); }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sign(manifest, key, purpose = 'backup') {
  return createHmac('sha256', key).update(`${purpose}\0`).update(JSON.stringify(manifest)).digest('hex');
}

function authenticated(payload, signature, key, purpose) {
  return payload && typeof signature === 'string' && HEX_DIGEST.test(signature) &&
    timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(payload, key, purpose), 'hex'));
}

function keys(rootKey, backupId) {
  return {
    encryption: Buffer.from(hkdfSync('sha256', rootKey, backupId, `${FORMAT}:encryption`, 32)),
    manifest: Buffer.from(hkdfSync('sha256', rootKey, backupId, `${FORMAT}:manifest`, 32)),
  };
}

function encrypt(bytes, key, backupId) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(`${FORMAT}:${backupId}:${DB_MEMBER}`));
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(bytes, key, backupId) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(`${FORMAT}:${backupId}:${DB_MEMBER}`));
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
  } catch (error) {
    fail('BACKUP_INTEGRITY', 'Backup database authentication failed', error);
  }
}

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name=? AND type='table'").get(name);
}

/** Call before any writable initialization and before opening a dispatcher on this database. */
export function assertWritableControlDatabase(db) {
  if (db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=? COLLATE NOCASE').get(RESTORE_TABLE)) {
    fail('RESTORE_ISOLATED', 'A restored control database is permanently inspection-only');
  }
  if (db.prepare('PRAGMA query_only').get().query_only) fail('RESTORE_ISOLATED', 'Control database connection is read-only');
}

function controlTables(db) {
  const rows = db.prepare("SELECT name,type FROM pragma_table_list WHERE schema='main' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
  if (!hasTable(db, 'ac_task') || rows.some(({ name, type }) => !/^ac_[a-z0-9_]+$/u.test(name) || !['table', 'view'].includes(type))) {
    fail('BACKUP_SCOPE', 'Control backups require a standalone AC control SQLite database');
  }
  return rows.filter(({ type }) => type === 'table').map(({ name }) => name);
}

function metadata(db, at) {
  const metric = (table, sql) => hasTable(db, table) ? db.prepare(sql).get().value : null;
  const actionTables = ['ac_action_intents', 'ac_action_approvals', 'ac_action_dispatches', 'ac_action_observations'];
  const present = actionTables.filter(table => hasTable(db, table));
  if (present.length !== 0 && present.length !== actionTables.length) fail('BACKUP_SCOPE', 'The action ledger schema is incomplete');
  const blockers = present.length === 0 ? null : { unknown: 0, pending: 0, partial: 0, postexecution_failed: 0 };
  if (blockers) {
    const states = db.prepare(`SELECT COALESCE(o.state,'unknown') AS state, COUNT(*) AS n
      FROM ac_action_intents i JOIN ac_action_dispatches d ON d.dispatch_seq=(
        SELECT MAX(dispatch_seq) FROM ac_action_dispatches WHERE intent_id=i.intent_id)
      LEFT JOIN ac_action_observations o ON o.observation_seq=(
        SELECT MAX(observation_seq) FROM ac_action_observations WHERE dispatch_id=d.dispatch_id)
      GROUP BY 1`).all();
    for (const { state, n } of states) if (Object.hasOwn(blockers, state)) blockers[state] = n;
  }
  return {
    taskEventWatermark: metric('ac_task_event', 'SELECT COALESCE(MAX(seq),0) AS value FROM ac_task_event'),
    policyEpoch: metric('ac_policy_clock', 'SELECT epoch AS value FROM ac_policy_clock WHERE singleton=1'),
    actionDispatchWatermark: metric('ac_action_dispatches', 'SELECT COALESCE(MAX(dispatch_seq),0) AS value FROM ac_action_dispatches'),
    actionObservationWatermark: metric('ac_action_observations', 'SELECT COALESCE(MAX(observation_seq),0) AS value FROM ac_action_observations'),
    unconsumedApprovals: blockers ? db.prepare(`SELECT COUNT(*) AS value FROM ac_action_approvals
      WHERE expires_at>? AND revoked_at IS NULL AND consumed_at IS NULL`).get(at).value : null,
    reconciliation: blockers,
    sqliteUserVersion: db.prepare('PRAGMA user_version').get().user_version,
  };
}

function checkIntegrity(db) {
  const check = db.prepare('PRAGMA main.integrity_check(1)').get();
  if (check?.integrity_check !== 'ok' || db.prepare('PRAGMA main.foreign_key_check').get()) {
    fail('BACKUP_INTEGRITY', 'Control SQLite integrity or foreign-key validation failed');
  }
}

function deserialize(bytes) {
  if (bytes.length < 100 || !bytes.subarray(0, DB_MAGIC.length).equals(DB_MAGIC) ||
      ![1, 2].includes(bytes[18]) || bytes[18] !== bytes[19]) fail('BACKUP_INTEGRITY', 'Invalid SQLite snapshot header');
  const db = new DatabaseSync(':memory:');
  try {
    // SQLite documents using rollback header bytes with deserialize, which cannot open WAL journals.
    bytes[18] = 1;
    bytes[19] = 1;
    db.deserialize(bytes);
    checkIntegrity(db);
    return db;
  } catch (error) {
    db.close();
    if (error instanceof ControlBackupError) throw error;
    fail('BACKUP_INTEGRITY', 'Cannot read SQLite snapshot', error);
  }
}

function capture(db, maxBytes) {
  if (!db || db.isTransaction) fail('BACKUP_SOURCE', 'A control database outside a caller transaction is required');
  // The first read establishes a committed snapshot before filesize and serialization are checked.
  db.exec('BEGIN DEFERRED');
  try {
    assertWritableControlDatabase(db);
    controlTables(db);
    const pageCount = db.prepare('PRAGMA main.page_count').get().page_count;
    const pageSize = db.prepare('PRAGMA main.page_size').get().page_size;
    if (pageCount * pageSize > maxBytes) fail('BACKUP_SIZE', 'Control snapshot exceeds the configured byte limit');
    const bytes = Buffer.from(db.serialize());
    if (bytes.length > maxBytes) fail('BACKUP_SIZE', 'Control snapshot exceeds the configured byte limit');
    db.exec('COMMIT');
    return bytes;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function fenceDatabase(db, tables, backupId, createdAt) {
  db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  try {
    if (hasTable(db, 'ac_task_control')) db.exec('UPDATE ac_task_control SET stopped=1');
    if (hasTable(db, 'ac_device_auth_config')) db.exec('UPDATE ac_device_auth_config SET enabled=0');
    // Recovered databases retain enrolled identities but never retain usable sessions or proofs.
    for (const table of ['ac_account_auth_proof', 'ac_account_auth_challenge', 'ac_account_auth_session',
      'ac_device_request_replay', 'ac_device_challenge', 'ac_device_session']) {
      if (hasTable(db, table)) db.exec(`DELETE FROM ${table}`);
    }
    db.exec(`CREATE TABLE ${RESTORE_TABLE} (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), backup_id TEXT NOT NULL, created_at INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK(mode='inspection-only')
    ) STRICT`);
    db.prepare(`INSERT INTO ${RESTORE_TABLE} VALUES(1,?,?,'inspection-only')`).run(backupId, createdAt);
    for (const [index, table] of [...tables, RESTORE_TABLE].entries()) {
      for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER ac_restore_fence_${index}_${operation} BEFORE ${operation} ON "${table}"
          BEGIN SELECT RAISE(ABORT,'RESTORE_ISOLATED'); END`);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function report(manifest, directory) {
  return { backupId: manifest.backupId, targetDirectory: directory, mode: 'inspection-only',
    integrityVerified: true, freshness: defaultFreshness, snapshot: manifest.snapshot };
}

/** Host-local operations. Recovered data is inspection-only and can never issue a dispatch ticket. */
export function createControlBackupService({ db, backupDirectory, key, authorize = () => false,
  clock = Date.now, maxBytes = DEFAULT_LIMIT } = {}) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32 || typeof authorize !== 'function' || typeof clock !== 'function' ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 4096 || maxBytes > 256 * 1024 * 1024) {
    fail('BACKUP_CONFIG', 'Expected a separate 32-byte key, synchronous host hooks, and a bounded backup size');
  }
  const rootKey = Buffer.from(key);
  const directory = requireAbsolute(backupDirectory);
  function gate(action, actor, details) {
    if (typeof actor?.principal_id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u.test(actor.principal_id)) {
      fail('DENIED', 'Backup operations require an authenticated local principal');
    }
    const allowed = authorize({ action, actor, ...details });
    if (allowed instanceof Promise) allowed.catch(() => {});
    if (allowed !== true) fail('DENIED', 'Backup operation is not authorized');
  }
  const now = () => {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) fail('BACKUP_CONFIG', 'Invalid backup clock');
    return at;
  };

  function verifiedBackup(backupId) {
    if (typeof backupId !== 'string' || !BACKUP_ID.test(backupId)) fail('BACKUP_PATH', 'Invalid control backup ID');
    realDirectory(directory);
    const folder = realDirectory(join(directory, backupId));
    const envelope = decodeJson(readMember(join(folder, MANIFEST_MEMBER), MANIFEST_LIMIT));
    const { manifest, authentication } = envelope ?? {};
    const derived = keys(rootKey, backupId);
    if (!authenticated(manifest, authentication, derived.manifest)) {
      fail('BACKUP_INTEGRITY', 'Control backup manifest authentication failed');
    }
    const member = manifest.database;
    if (manifest.format !== FORMAT || manifest.backupId !== backupId || manifest.scope !== 'control-only' ||
        !Number.isSafeInteger(manifest.createdAt) || manifest.createdAt < 0 || !manifest.snapshot ||
        member?.name !== DB_MEMBER || !Number.isSafeInteger(member.size) || member.size < 100 + NONCE_BYTES + TAG_BYTES ||
        member.size > maxBytes + NONCE_BYTES + TAG_BYTES || typeof member.sha256 !== 'string' || !HEX_DIGEST.test(member.sha256)) {
      fail('BACKUP_INTEGRITY', 'Invalid control backup manifest');
    }
    const payload = readMember(join(folder, DB_MEMBER), member.size);
    if (payload.length !== member.size || sha256(payload) !== member.sha256) fail('BACKUP_INTEGRITY', 'Backup database checksum differs from its manifest');
    return { manifest, plaintext: decrypt(payload, derived.encryption, backupId) };
  }

  return Object.freeze({
    createBackup(actor, { reason } = {}) {
      if (typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 512) fail('INVALID', 'A bounded backup reason is required');
      gate('createBackup', actor, { reason });
      realDirectory(directory);
      const backupId = `control-${randomUUID()}`;
      const createdAt = now();
      const captured = capture(db, maxBytes);
      const memoryDb = deserialize(captured);
      let snapshot;
      try { snapshot = metadata(memoryDb, createdAt); }
      finally { memoryDb.close(); }
      const { encryption, manifest: manifestKey } = keys(rootKey, backupId);
      const encrypted = encrypt(captured, encryption, backupId);
      captured.fill(0);
      const manifest = { format: FORMAT, scope: 'control-only', backupId, createdAt, createdBy: actor.principal_id,
        encryption: 'AES-256-GCM', authentication: 'HMAC-SHA256', snapshot,
        database: { name: DB_MEMBER, size: encrypted.length, sha256: sha256(encrypted) } };
      const folder = join(directory, backupId);
      createDirectory(folder);
      writeExclusive(join(folder, DB_MEMBER), encrypted);
      // An authenticated manifest exists only after the database member was flushed.
      writeExclusive(join(folder, MANIFEST_MEMBER), JSON.stringify({ manifest, authentication: sign(manifest, manifestKey) }));
      syncDirectory(folder);
      return { backupId, directory: folder, manifest };
    },
    verifyRestore(actor, { backupId, targetDirectory } = {}) {
      const target = requireAbsolute(targetDirectory);
      gate('verifyRestore', actor, { backupId, targetDirectory: target });
      const targetFromBackup = relative(directory, target);
      if (targetFromBackup === '' || (targetFromBackup !== '..' && !targetFromBackup.startsWith(`..${sep}`))) {
        fail('BACKUP_PATH', 'Restore target must be outside the backup directory');
      }
      const { manifest, plaintext } = verifiedBackup(backupId);
      const restored = deserialize(plaintext);
      let fenced;
      try {
        assertWritableControlDatabase(restored);
        const tables = controlTables(restored);
        if (JSON.stringify(metadata(restored, manifest.createdAt)) !== JSON.stringify(manifest.snapshot)) {
          fail('BACKUP_INTEGRITY', 'Snapshot watermarks differ from the authenticated manifest');
        }
        fenceDatabase(restored, tables, backupId, manifest.createdAt);
        checkIntegrity(restored);
        fenced = Buffer.from(restored.serialize());
        if (fenced.length > maxBytes) {
          fenced.fill(0);
          fail('BACKUP_SIZE', 'Fenced restore exceeds the configured byte limit');
        }
      } finally {
        restored.close();
        plaintext.fill(0);
      }
      try {
        createDirectory(target);
        const marker = { backupId, scope: FORMAT, mode: 'inspection-only', size: fenced.length, databaseHash: sha256(fenced) };
        const authentication = sign(marker, keys(rootKey, backupId).manifest, 'restore');
        writeExclusive(join(target, CONTROL_RESTORE_MARKER), JSON.stringify({ marker, authentication }), 0o400);
        syncDirectory(target);
        writeExclusive(join(target, DB_FILE), fenced, 0o400);
        syncDirectory(target);
      } finally { fenced.fill(0); }
      return report(manifest, target);
    },
    inspectRestored(actor, { targetDirectory } = {}) {
      const target = requireAbsolute(targetDirectory);
      gate('inspectRestored', actor, { targetDirectory: target });
      realDirectory(target);
      const envelope = decodeJson(readMember(join(target, CONTROL_RESTORE_MARKER), 2048));
      const { marker, authentication } = envelope ?? {};
      if (marker?.scope !== FORMAT || marker.mode !== 'inspection-only' || typeof marker.backupId !== 'string' ||
          !BACKUP_ID.test(marker.backupId) || !Number.isSafeInteger(marker.size) || marker.size < 100 || marker.size > maxBytes ||
          !authenticated(marker, authentication, keys(rootKey, marker.backupId).manifest, 'restore')) {
        fail('BACKUP_INTEGRITY', 'Invalid or unauthenticated control restore marker');
      }
      const dbPath = join(target, DB_FILE);
      const dbStat = lstatSync(dbPath);
      if (!dbStat.isFile() || dbStat.mode & 0o222) fail('BACKUP_INTEGRITY', 'Restored database is not a protected read-only file');
      const bytes = readMember(dbPath, marker.size);
      if (bytes.length !== marker.size || sha256(bytes) !== marker.databaseHash) fail('BACKUP_INTEGRITY', 'Restored database has changed');
      const restored = deserialize(bytes);
      try {
        const fence = restored.prepare(`SELECT backup_id,mode,created_at FROM ${RESTORE_TABLE} WHERE singleton=1`).get();
        if (fence?.backup_id !== marker.backupId || fence.mode !== marker.mode) fail('BACKUP_INTEGRITY', 'Restored control fence differs from its directory marker');
        return report({ backupId: fence.backup_id, snapshot: metadata(restored, fence.created_at) }, target);
      } finally {
        restored.close();
        bytes.fill(0);
      }
    },
  });
}
