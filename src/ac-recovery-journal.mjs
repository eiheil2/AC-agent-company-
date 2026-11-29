import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants, closeSync, existsSync, fsyncSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { types } from 'node:util';
import { fail, hash, stable } from './core.mjs';
import { OperationalStore } from './operations.mjs';
import { PortableStore } from './portability.mjs';
import { GovernedStore } from './governance.mjs';

const FORMAT = 'ac-memory-security-journal-v1';
const MARKER = 'RESTORE_ISOLATED';
const CONTROL_RESTORE_FENCE = 'ac_control_restore_isolation';
const DIGEST = /^[a-f0-9]{64}$/u;
const BACKUP_ID = /^backup_[0-9a-f-]{36}$/u;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_JOURNAL_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 10_000;
const MAX_EVENT_BYTES = 64 * 1024;
const MAX_BACKUP_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_BACKUP_MEMBERS = 4096;
const STORE_CLASSES = new Map([
  ['OperationalStore', OperationalStore], ['PortableStore', PortableStore], ['GovernedStore', GovernedStore],
]);
const BACKUP_FIELDS = ['format', 'backup_id', 'created_at', 'expires_at', 'security_watermark',
  'files', 'encryption', 'signature', 'recovery_key', 'index', 'external_side_effects'];
const EVENT_FIELDS = ['seq', 'kind', 'payload', 'created_at'];
const ANCHOR_FIELDS = ['format', 'backupId', 'backupManifestHash', 'fromSequence', 'throughSequence', 'storeClass'];
const HEAD_FIELDS = [...ANCHOR_FIELDS, 'journalHash'];
const text = (value, limit) => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= limit;
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => typeof value === 'string' && DIGEST.test(value);
const timestamp = value => text(value, 64) && Number.isFinite(Date.parse(value));

function exactKeys(value, expected) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === expected.length && expected.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') && descriptor.enumerable;
  });
}

function readBounded(path, maximum) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maximum) fail('RECOVERY_LIMIT', 'Recovery member must be a bounded regular file');
    const { size } = stat;
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const length = readSync(fd, bytes, offset, size - offset, offset);
      if (!length) fail('INTEGRITY', 'Recovery member changed while being read');
      offset += length;
    }
    if (fstatSync(fd).size !== size) fail('INTEGRITY', 'Recovery member changed while being read');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function canonicalPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) {
    fail('INVALID_PATH', 'Recovery requires an absolute normalized path');
  }
  return path;
}

function existingPath(path) {
  if (realpathSync(canonicalPath(path)) !== path) fail('INVALID_PATH', 'Recovery does not follow symbolic links');
  return path;
}

function fsyncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function durableWrite(path, bytes) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function readJson(bytes, message) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('INTEGRITY', message); }
}

function keyPair(journalKey, recoveryKey) {
  if (!Buffer.isBuffer(journalKey) || journalKey.length !== 32 || !Buffer.isBuffer(recoveryKey) || recoveryKey.length !== 32 ||
      timingSafeEqual(journalKey, recoveryKey)) {
    fail('INVALID_RECOVERY_KEY', 'Use a separate 32-byte journal key and backup recovery key');
  }
}

function encryptJournal(plaintext, key, anchor) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(stable(anchor)));
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(bytes, key, associatedData) {
  if (bytes.length < IV_BYTES + TAG_BYTES) fail('INTEGRITY', 'Encrypted recovery member is truncated');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(associatedData));
    decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()]);
  } catch {
    fail('INTEGRITY', 'Encrypted recovery member authentication failed');
  }
}

function openBackup(backupPath, recoveryKey) {
  const folder = existingPath(backupPath);
  const envelope = readJson(readBounded(join(folder, 'manifest.json'), MAX_MANIFEST_BYTES), 'Invalid backup manifest');
  const manifest = envelope?.manifest;
  if (!exactKeys(envelope, ['manifest', 'authentication']) || !exactKeys(manifest, BACKUP_FIELDS) ||
      manifest.format !== 'ac-memory-backup-v1' || !text(manifest.backup_id, 80) || !BACKUP_ID.test(manifest.backup_id) ||
      !sequence(manifest.security_watermark) || !timestamp(manifest.created_at) || !timestamp(manifest.expires_at) ||
      manifest.encryption !== 'AES-256-GCM' || manifest.signature !== 'HMAC-SHA256' ||
      !['recovery_key', 'index', 'external_side_effects'].every(field => text(manifest[field], 512)) ||
      !Array.isArray(manifest.files) || manifest.files.length > MAX_BACKUP_MEMBERS || !digest(envelope.authentication)) {
    fail('INTEGRITY', 'Unsupported or invalid backup manifest');
  }
  let total = 0;
  const names = new Set();
  for (const file of manifest.files) {
    if (!exactKeys(file, ['name', 'hash', 'size']) || !text(file.name, 80) ||
        !/^(?:database\.enc|[a-f0-9]{64}\.object)$/u.test(file.name) || names.has(file.name) ||
        !digest(file.hash) || !sequence(file.size) || file.size < IV_BYTES + TAG_BYTES) {
      fail('INTEGRITY', 'Invalid backup member declaration');
    }
    total += file.size;
    if (total > MAX_BACKUP_BYTES) fail('RECOVERY_LIMIT', 'Backup exceeds offline verification quota');
    names.add(file.name);
  }
  if (!names.has('database.enc')) fail('INTEGRITY', 'Encrypted database is missing from backup');
  const manifestBody = stable(manifest);
  const authentication = createHmac('sha256', recoveryKey).update(manifestBody).digest();
  if (!timingSafeEqual(authentication, Buffer.from(envelope.authentication, 'hex'))) {
    fail('INTEGRITY', 'Backup manifest authentication failed');
  }
  return { folder, manifest, manifestHash: hash(manifestBody) };
}

function readBackupMember(backup, file) {
  const bytes = readBounded(join(backup.folder, file.name), file.size);
  if (bytes.length !== file.size || hash(bytes) !== file.hash) fail('INTEGRITY', 'Backup member fingerprint mismatch');
  return bytes;
}

function journalWatermark(db) {
  const row = db.prepare(`SELECT
    coalesce((SELECT seq FROM sqlite_sequence WHERE name = 'security_log'), 0) AS lastSequence,
    coalesce(max(seq), 0) AS greatestSequence, count(*) AS eventCount FROM security_log`).get();
  if (!sequence(row.lastSequence) || row.greatestSequence !== row.lastSequence || row.eventCount !== row.lastSequence) {
    fail('SECURITY_GAP', 'The memory security history contains a sequence gap');
  }
  return row.lastSequence;
}

function checkInterval(fromSequence, throughSequence) {
  if (throughSequence < fromSequence) fail('SECURITY_GAP', 'The journal precedes the required snapshot watermark');
  if (throughSequence - fromSequence > MAX_EVENTS) fail('RECOVERY_LIMIT', 'The interval exceeds the maximum event count');
}

function validatePayload(payload) {
  const todo = [[readJson(Buffer.from(payload), 'Invalid security event payload'), 0]];
  if (todo[0][0] === null || typeof todo[0][0] !== 'object' || Array.isArray(todo[0][0])) {
    fail('INTEGRITY', 'Security event payload must be a JSON object');
  }
  while (todo.length) {
    const [value, depth] = todo.pop();
    if (depth > 32) fail('RECOVERY_LIMIT', 'Security event payload nesting exceeds quota');
    if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) todo.push([child, depth + 1]);
    } else if (typeof value === 'number' && !Number.isFinite(value)) {
      fail('INTEGRITY', 'Security event contains an invalid number');
    }
  }
}

function validateEvent(event, expectedSequence) {
  if (!exactKeys(event, EVENT_FIELDS) || !sequence(event.seq) || event.seq !== expectedSequence) {
    fail('SECURITY_GAP', 'The journal must include each sequence exactly once in order');
  }
  if (!text(event.kind, 80) || !/^[a-z][a-z_]+$/u.test(event.kind) || !timestamp(event.created_at) ||
      !text(event.payload, MAX_EVENT_BYTES)) {
    fail('INTEGRITY', 'Invalid or oversized security event');
  }
  validatePayload(event.payload);
}

function validateHead(expectedHead) {
  if (!exactKeys(expectedHead, HEAD_FIELDS) || expectedHead.format !== FORMAT || !text(expectedHead.backupId, 80) ||
      !BACKUP_ID.test(expectedHead.backupId) || !digest(expectedHead.backupManifestHash) ||
      !sequence(expectedHead.fromSequence) || !sequence(expectedHead.throughSequence) ||
      !STORE_CLASSES.has(expectedHead.storeClass) || !digest(expectedHead.journalHash)) {
    fail('CHECKPOINT_REQUIRED', 'Provide an independently obtained trusted recovery checkpoint');
  }
  checkInterval(expectedHead.fromSequence, expectedHead.throughSequence);
  return Object.freeze({ ...expectedHead });
}

/** The trusted host supplies actor. Persist checkpoint separately from journal, in a trusted store. */
export function exportMemoryRecoveryJournal(store, actor, { backupPath, journalKey } = {}) {
  if (!(store instanceof OperationalStore) || ![...STORE_CLASSES.values()].includes(store.constructor) || store.db.isTransaction) {
    fail('INVALID', 'A supported live memory store and its own transaction are required');
  }
  keyPair(journalKey, store.recoveryKey);
  return store.transaction(() => {
    if (existsSync(join(store.directory, MARKER)) || store.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=? COLLATE NOCASE').get(CONTROL_RESTORE_FENCE)) {
      fail('RESTORE_ISOLATED', 'An isolated recovery copy cannot issue a journal checkpoint');
    }
    const principal = store.db.prepare('SELECT kind,admin,active FROM principals WHERE id=?').get(actor?.principal_id ?? '');
    if (principal?.kind !== 'human' || principal.admin !== 1 || principal.active !== 1 || actor.break_glass_id) {
      fail('DENIED', 'Memory journal export requires a trusted human administrator');
    }
    const backup = openBackup(backupPath, store.recoveryKey);
    const registered = store.db.prepare('SELECT manifest_hash,security_watermark FROM backup_set WHERE backup_id=?').get(backup.manifest.backup_id);
    if (!registered || registered.manifest_hash !== backup.manifestHash || registered.security_watermark !== backup.manifest.security_watermark) {
      fail('CHECKPOINT_MISMATCH', 'The backup is not registered to this memory authority');
    }
    const fromSequence = registered.security_watermark;
    const throughSequence = journalWatermark(store.db);
    checkInterval(fromSequence, throughSequence);
    const anchor = { format: FORMAT, backupId: backup.manifest.backup_id, backupManifestHash: backup.manifestHash,
      fromSequence, throughSequence, storeClass: store.constructor.name };
    const serialized = [];
    let size = 2;
    const rows = store.db.prepare(`SELECT seq,
      CASE WHEN length(CAST(kind AS BLOB)) <= 80 THEN kind END AS kind,
      CASE WHEN length(CAST(payload AS BLOB)) <= ? THEN payload END AS payload,
      CASE WHEN length(CAST(created_at AS BLOB)) <= 64 THEN created_at END AS created_at
      FROM security_log WHERE seq BETWEEN ? AND ? ORDER BY seq`).iterate(MAX_EVENT_BYTES, fromSequence + 1, throughSequence);
    for (const event of rows) {
      validateEvent(event, fromSequence + serialized.length + 1);
      const item = stable(event);
      size += Buffer.byteLength(item) + (serialized.length ? 1 : 0);
      if (size > MAX_JOURNAL_BYTES) fail('RECOVERY_LIMIT', 'Encoded security journal exceeds quota');
      serialized.push(item);
    }
    if (serialized.length !== throughSequence - fromSequence) fail('SECURITY_GAP', 'Security journal is incomplete');
    const journal = encryptJournal(Buffer.from(`[${serialized.join(',')}]`), journalKey, anchor);
    const checkpoint = Object.freeze({ ...anchor, journalHash: hash(journal) });
    store.audit(actor, 'backup.security_journal_exported', anchor.backupId, 'Export authenticated memory security interval', checkpoint);
    return Object.freeze({ journal, checkpoint });
  });
}

function authorizeOfflineRestore(authorizeRestore, request) {
  if (typeof authorizeRestore !== 'function' || !text(request.actor?.principal_id, 256) || request.actor.break_glass_id) {
    fail('DENIED', 'An approved offline recovery operator is required');
  }
  const result = authorizeRestore(request);
  if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
  if (result !== true) fail('DENIED', 'Offline recovery is not authorized for this checkpoint and target');
}

function verifyHiddenTombstones(db) {
  const visible = db.prepare(`SELECT 1 FROM tombstone t
    LEFT JOIN memory_record m ON t.memory_id = m.memory_id
    WHERE t.status = 'active' AND (t.target_kind IS NULL OR t.target_kind = 'memory')
    AND ((m.state IS NOT NULL AND m.state NOT IN ('pending_delete','delete_pending_review','purging','destroyed'))
      OR EXISTS (SELECT 1 FROM memory_fts f WHERE f.memory_id = t.memory_id)) LIMIT 1`).get();
  const visibleArtifact = db.prepare(`SELECT 1 FROM tombstone t JOIN artifact a
    ON a.artifact_id = json_extract(t.target_id, '$[0]') AND a.artifact_version = json_extract(t.target_id, '$[1]')
    WHERE t.target_kind = 'artifact' AND t.status = 'active'
    AND a.state NOT IN ('pending_delete','purging','destroyed') LIMIT 1`).get();
  if (visible || visibleArtifact) fail('RESURRECTION', 'A tombstoned object became visible during recovery');
}

function fenceRestoredDatabase(path, backupId) {
  // CompanyControl checks this schema marker during writable initialization. The file
  // marker independently protects normal memory-store opens, including failed replays.
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE ${CONTROL_RESTORE_FENCE} (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), backup_id TEXT NOT NULL,
      created_at INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode='inspection-only')
    ) STRICT`);
    db.prepare(`INSERT INTO ${CONTROL_RESTORE_FENCE} VALUES(1,?,?,'inspection-only')`).run(backupId, Date.now());
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
      db.exec(`CREATE TRIGGER ac_memory_restore_marker_${operation.toLowerCase()}
        BEFORE ${operation} ON ${CONTROL_RESTORE_FENCE} BEGIN SELECT RAISE(ABORT,'RESTORE_ISOLATED'); END`);
    }
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='ac_task_control' AND type='table'").get()) {
      db.exec(`UPDATE ac_task_control SET stopped=1;
        CREATE TRIGGER ac_memory_restore_stop BEFORE UPDATE OF stopped ON ac_task_control
        WHEN NEW.stopped=0 BEGIN SELECT RAISE(ABORT,'RESTORE_ISOLATED'); END`);
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally {
    db.close();
  }
}

/** Trusted offline control-plane API. A checkpoint proves coverage only through its pinned watermark. */
export function restoreMemoryRecoveryJournal({ actor, authorizeRestore, backupPath, targetDirectory,
  recoveryKeyPath, journalKey, journal, expectedHead } = {}) {
  const checkpoint = validateHead(expectedHead);
  const target = canonicalPath(targetDirectory);
  existingPath(dirname(target));
  authorizeOfflineRestore(authorizeRestore, Object.freeze({ actor, targetDirectory: target, expectedHead: checkpoint }));
  if (!Buffer.isBuffer(journal) || journal.length > MAX_JOURNAL_BYTES + IV_BYTES + TAG_BYTES) {
    fail('RECOVERY_LIMIT', 'Recovery journal must be a bounded encrypted buffer');
  }
  if (hash(journal) !== checkpoint.journalHash) fail('CHECKPOINT_MISMATCH', 'Journal does not match the trusted checkpoint digest');
  const keyPath = existingPath(recoveryKeyPath);
  const recoveryKey = readBounded(keyPath, 32);
  keyPair(journalKey, recoveryKey);
  const { journalHash, ...anchor } = checkpoint;
  const events = readJson(decrypt(journal, journalKey, stable(anchor)), 'Invalid security journal payload');
  if (!Array.isArray(events) || events.length !== anchor.throughSequence - anchor.fromSequence) {
    fail('SECURITY_GAP', 'Journal event count differs from the trusted checkpoint interval');
  }
  events.forEach((event, index) => validateEvent(event, anchor.fromSequence + index + 1));

  const backup = openBackup(backupPath, recoveryKey);
  if (backup.manifest.backup_id !== anchor.backupId || backup.manifestHash !== anchor.backupManifestHash ||
      backup.manifest.security_watermark !== anchor.fromSequence) {
    fail('CHECKPOINT_MISMATCH', 'Backup is not the exact snapshot pinned by the checkpoint');
  }
  const members = backup.manifest.files.map(file => {
    const encrypted = readBackupMember(backup, file);
    if (file.name === 'database.enc') {
      return { name: 'ac.db', data: decrypt(encrypted, recoveryKey, `${anchor.backupId}:database`) };
    }
    const objectKey = file.name.slice(0, -'.object'.length);
    decrypt(encrypted, recoveryKey, objectKey);
    return { name: objectKey, data: encrypted };
  });

  // Fresh directory only. The marker is durable before any backup or object data reaches disk.
  mkdirSync(target, { mode: 0o700 });
  durableWrite(join(target, MARKER), stable({ backup_id: anchor.backupId, expected_watermark: anchor.throughSequence,
    journal_hash: journalHash, source_freshness: 'unknown', activation_allowed: false }));
  fsyncDirectory(target);
  fsyncDirectory(dirname(target));
  const objects = join(target, 'objects');
  mkdirSync(objects, { mode: 0o700 });
  for (const member of members) durableWrite(join(member.name === 'ac.db' ? target : objects, basename(member.name)), member.data);
  fsyncDirectory(objects);
  fsyncDirectory(target);

  fenceRestoredDatabase(join(target, 'ac.db'), anchor.backupId);
  const Store = STORE_CLASSES.get(anchor.storeClass);
  const restored = new Store({ directory: target, recoveryKeyPath: keyPath, allowIsolated: true });
  try {
    return restored.transaction(() => {
      if (journalWatermark(restored.db) !== anchor.fromSequence) fail('SECURITY_GAP', 'Snapshot watermark differs from its authenticated manifest');
      const replay = restored.replaySecurityEvents(events);
      if (replay.watermark !== anchor.throughSequence || journalWatermark(restored.db) !== anchor.throughSequence) {
        fail('SECURITY_GAP', 'Replay did not reach the trusted checkpoint');
      }
      restored.db.exec(`UPDATE export_approval SET used=1;
        UPDATE outbox_job SET state='reconcile',needs_reconciliation=1 WHERE state NOT IN ('succeeded','completed');`);
      restored.rebuildIndex();
      verifyHiddenTombstones(restored.db);
      if (restored.db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') {
        fail('INTEGRITY', 'Restored memory database failed SQLite integrity check');
      }
      restored.audit(actor, 'restore.offline_security_journal_verified', anchor.backupId, 'Verified offline memory recovery to trusted checkpoint', checkpoint);
      return Object.freeze({ verified: true, isolated: true, activationAllowed: false, sourceFreshness: 'unknown',
        backupId: anchor.backupId, targetDirectory: target, replayedEvents: replay.replayed,
        securityWatermark: replay.watermark, indexRebuilt: true });
    });
  } finally { restored.close(); }
}
