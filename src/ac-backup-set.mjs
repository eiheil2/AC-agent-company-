import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { types } from 'node:util';
import { stable } from './core.mjs';
import { exportMemoryRecoveryJournal, restoreMemoryRecoveryJournal } from './ac-recovery-journal.mjs';

const FORMAT = 'ac-backup-set-v1';
const JOURNAL_FORMAT = 'ac-memory-security-journal-v1';
const SET_ID = /^set-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const CONTROL_ID = /^control-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const MEMORY_ID = /^backup_[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const ACTOR_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u;
const SET_MANIFEST = 'manifest.json';
const JOURNAL_FILE = 'memory-security-journal.enc';
const RESTORE_MARKER = 'RESTORE_ISOLATED';
const RESTORE_REPORT = 'inspection.json';
const MAX_METADATA = 16 * 1024;
const MAX_MEMORY_MANIFEST = 1024 * 1024;
const MAX_JOURNAL = 8 * 1024 * 1024 + 28;
const HEAD_FIELDS = ['format', 'backupId', 'backupManifestHash', 'fromSequence', 'throughSequence', 'storeClass', 'journalHash'];
const STORE_CLASSES = new Set(['OperationalStore', 'PortableStore', 'GovernedStore']);
const sequence = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => typeof value === 'string' && DIGEST.test(value);
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export class BackupSetError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'BackupSetError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new BackupSetError(code, message, { cause });
}

function exactFields(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.ownKeys(value).length !== fields.length) return false;
  return fields.every(field => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor?.enumerable && Object.hasOwn(descriptor, 'value');
  });
}

function absolute(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0') || resolve(path) !== path) {
    fail('BACKUP_SET_PATH', 'Expected a normalized absolute path');
  }
  return path;
}

function within(root, path) {
  const remainder = relative(root, path);
  return remainder === '' || (remainder !== '..' && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder));
}

function privateOwner(stat) {
  return (stat.mode & 0o077) === 0 && (!process.getuid || stat.uid === process.getuid());
}

function checkDirectory(path, privateOnly = true) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || realpathSync(path) !== path || (privateOnly && !privateOwner(stat))) {
      fail('BACKUP_SET_PATH', 'Expected a real directory with the required ownership and permissions');
    }
  } catch (error) {
    if (error instanceof BackupSetError) throw error;
    fail('BACKUP_SET_PATH', 'Cannot open backup or restore directory', error);
  }
  return path;
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function newDirectory(path) {
  checkDirectory(dirname(path), false);
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { fail('BACKUP_SET_PATH', 'Backup and restore destinations must be new directories', error); }
  syncDirectory(dirname(path));
  return path;
}

function writeMember(path, bytes, mode = 0o400) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory(dirname(path));
}

function readMember(path, maximum) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !privateOwner(stat) || stat.size < 1 || stat.size > maximum) {
      fail('BACKUP_SET_INTEGRITY', 'Invalid or oversized backup set member');
    }
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) fail('BACKUP_SET_INTEGRITY', 'Backup set member was truncated while reading');
      offset += read;
    }
    const after = fstatSync(fd);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) {
      fail('BACKUP_SET_INTEGRITY', 'Backup set member changed while reading');
    }
    return bytes;
  } catch (error) {
    if (error instanceof BackupSetError) throw error;
    fail('BACKUP_SET_INTEGRITY', 'Cannot open backup set member', error);
  } finally { if (fd !== undefined) closeSync(fd); }
}

function json(bytes) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch (error) { fail('BACKUP_SET_INTEGRITY', 'Invalid backup set metadata', error); }
}

function mac(key, purpose, payload) {
  return createHmac('sha256', key).update(`${FORMAT}\0${purpose}\0`).update(stable(payload)).digest('hex');
}

function envelope(key, purpose, payload) {
  return Buffer.from(stable({ payload, authentication: mac(key, purpose, payload) }));
}

function copyKey(value) {
  if (!(value instanceof Uint8Array) || value.byteLength !== 32) fail('BACKUP_SET_CONFIG', 'Expected a 32-byte key');
  return Buffer.from(value);
}

function expectTrue(value, code, message) {
  if (types.isPromise(value)) Promise.prototype.catch.call(value, () => {});
  if (value !== true) fail(code, message);
}

function verifyHead(value) {
  if (!exactFields(value, HEAD_FIELDS) || value.format !== JOURNAL_FORMAT || !matches(value.backupId, MEMORY_ID) ||
      !digest(value.backupManifestHash) || !sequence(value.fromSequence) || !sequence(value.throughSequence) ||
      value.throughSequence < value.fromSequence || value.throughSequence - value.fromSequence > 10_000 ||
      !STORE_CLASSES.has(value.storeClass) || !digest(value.journalHash)) {
    fail('BACKUP_SET_HEAD', 'A valid independently obtained memory journal checkpoint is required');
  }
  return Object.freeze({ ...value });
}

function matchHeadAnchor(initial, current) {
  return initial.backupId === current.backupId && initial.backupManifestHash === current.backupManifestHash &&
    initial.fromSequence === current.fromSequence && initial.storeClass === current.storeClass &&
    current.throughSequence >= initial.throughSequence;
}

function validateManifest(value, setId) {
  if (!exactFields(value, ['format', 'setId', 'createdAt', 'createdBy', 'control', 'memory', 'journal']) ||
      value.format !== FORMAT || value.setId !== setId || !sequence(value.createdAt) || !matches(value.createdBy, ACTOR_ID) ||
      !exactFields(value.control, ['backupId', 'manifestSha256']) || !matches(value.control.backupId, CONTROL_ID) ||
      !digest(value.control.manifestSha256) ||
      !exactFields(value.memory, ['backupId', 'manifestSha256', 'securityWatermark']) || !matches(value.memory.backupId, MEMORY_ID) ||
      !digest(value.memory.manifestSha256) || !sequence(value.memory.securityWatermark) ||
      !exactFields(value.journal, ['size', 'checkpoint']) || !Number.isSafeInteger(value.journal.size) ||
      value.journal.size < 30 || value.journal.size > MAX_JOURNAL) {
    fail('BACKUP_SET_INTEGRITY', 'Unsupported or invalid backup set manifest');
  }
  const head = verifyHead(value.journal.checkpoint);
  if (head.backupId !== value.memory.backupId || head.fromSequence !== value.memory.securityWatermark || head.throughSequence !== head.fromSequence) {
    fail('BACKUP_SET_INTEGRITY', 'Captured journal and memory snapshot do not share a quiescent watermark');
  }
  return Object.freeze({ ...value, control: Object.freeze({ ...value.control }), memory: Object.freeze({ ...value.memory }),
    journal: Object.freeze({ size: value.journal.size, checkpoint: head }) });
}

/**
 * Host-local only. withMaintenance keeps both stores quiescent while invoking capture
 * synchronously and returns true to attest it. verifyMemoryHead must check an independently
 * retained, trusted checkpoint. It must not derive authority from the backup set itself.
 */
export function createBackupSetService({ setDirectory, controlBackupDirectory, controlBackup, memoryStore,
  manifestKey, journalKey, recoveryKeyPath, authorize = () => false, withMaintenance, verifyMemoryHead = () => false,
  clock = Date.now } = {}) {
  const sets = absolute(setDirectory);
  const controls = absolute(controlBackupDirectory);
  const keyPath = absolute(recoveryKeyPath);
  const setKey = copyKey(manifestKey);
  const securityKey = copyKey(journalKey);
  if (timingSafeEqual(setKey, securityKey) || within(sets, controls) || within(controls, sets) ||
      typeof controlBackup?.verifyRestore !== 'function' || typeof authorize !== 'function' ||
      typeof verifyMemoryHead !== 'function' || typeof clock !== 'function' ||
      (withMaintenance !== undefined && typeof withMaintenance !== 'function')) {
    fail('BACKUP_SET_CONFIG', 'Expected separate backup roots and keys and valid host hooks');
  }
  if (memoryStore && (within(memoryStore.directory, sets) || within(sets, memoryStore.directory) ||
      within(memoryStore.directory, controls) || within(controls, memoryStore.directory))) {
    fail('BACKUP_SET_CONFIG', 'Backup roots must be outside the live memory store');
  }

  function keyCheck() {
    if (realpathSync(keyPath) !== keyPath || within(sets, keyPath) || within(controls, keyPath)) {
      fail('BACKUP_SET_CONFIG', 'Store the recovery key outside the backup roots');
    }
    const recovery = readMember(keyPath, 32);
    try {
      if (recovery.length !== 32 || timingSafeEqual(recovery, setKey) || timingSafeEqual(recovery, securityKey) ||
          (memoryStore && (!Buffer.isBuffer(memoryStore.recoveryKey) || memoryStore.recoveryKey.length !== 32 ||
          !timingSafeEqual(recovery, memoryStore.recoveryKey)))) {
        fail('BACKUP_SET_CONFIG', 'Use separate keys and the recovery key belonging to this memory store');
      }
    } finally { recovery.fill(0); }
  }

  function gate(action, actor, details = {}) {
    if (!matches(actor?.principal_id, ACTOR_ID) || actor.break_glass_id) fail('DENIED', 'An authenticated local operator is required');
    expectTrue(authorize(Object.freeze({ action, actor, ...details })), 'DENIED', 'Backup set operation is not authorized');
  }

  function now() {
    const value = clock();
    if (!sequence(value)) fail('BACKUP_SET_CONFIG', 'Invalid backup set clock');
    return value;
  }

  function roots() {
    checkDirectory(sets);
    checkDirectory(controls);
  }

  function controlManifest(backupId, expectedDigest) {
    const path = checkDirectory(join(controls, backupId));
    const raw = readMember(join(path, SET_MANIFEST), MAX_METADATA);
    const fingerprint = sha256(raw);
    if (expectedDigest && fingerprint !== expectedDigest) fail('BACKUP_SET_INTEGRITY', 'Control manifest bytes differ from the authenticated backup set');
    const manifest = json(raw)?.manifest;
    if (manifest?.backupId !== backupId) fail('BACKUP_SET_INTEGRITY', 'Control manifest identity does not match its backup directory');
    return { path, sha256: fingerprint, manifest };
  }

  function memoryManifest(folder, backupId, head, expectedDigest) {
    const path = checkDirectory(join(checkDirectory(join(folder, 'memory')), backupId));
    const raw = readMember(join(path, SET_MANIFEST), MAX_MEMORY_MANIFEST);
    const fingerprint = sha256(raw);
    if (expectedDigest && fingerprint !== expectedDigest) fail('BACKUP_SET_INTEGRITY', 'Memory manifest bytes differ from the authenticated backup set');
    const manifest = json(raw)?.manifest;
    if (manifest?.backup_id !== backupId || manifest.security_watermark !== head.fromSequence ||
        sha256(stable(manifest)) !== head.backupManifestHash) {
      fail('BACKUP_SET_INTEGRITY', 'Memory manifest identity does not match its journal checkpoint');
    }
    return { path, sha256: fingerprint };
  }

  function readSet(folder, setId) {
    const raw = readMember(join(checkDirectory(folder), SET_MANIFEST), MAX_METADATA);
    const saved = json(raw);
    if (!exactFields(saved, ['payload', 'authentication']) || !digest(saved.authentication)) fail('BACKUP_SET_INTEGRITY', 'Invalid backup set authentication');
    const manifest = validateManifest(saved.payload, setId);
    if (!timingSafeEqual(Buffer.from(saved.authentication, 'hex'), Buffer.from(mac(setKey, 'backup', manifest), 'hex'))) {
      fail('BACKUP_SET_INTEGRITY', 'Backup set authentication failed');
    }
    return { manifest, manifestSha256: sha256(raw) };
  }

  function checkComponents(folder, manifest) {
    controlManifest(manifest.control.backupId, manifest.control.manifestSha256);
    return memoryManifest(folder, manifest.memory.backupId, manifest.journal.checkpoint, manifest.memory.manifestSha256);
  }

  function bundledJournal(folder, { journal }) {
    const bytes = readMember(join(folder, JOURNAL_FILE), journal.size);
    if (bytes.length !== journal.size || sha256(bytes) !== journal.checkpoint.journalHash) {
      fail('BACKUP_SET_INTEGRITY', 'Bundled journal differs from the authenticated backup set');
    }
    return bytes;
  }

  function createBackup(actor, { reason, retentionDays } = {}) {
    if (typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 512 ||
        (retentionDays !== undefined && (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650))) {
      fail('INVALID', 'Expected a bounded backup reason and valid retention days');
    }
    gate('createBackup', actor, { reason });
    if (!memoryStore || typeof memoryStore.backup !== 'function' || typeof controlBackup.createBackup !== 'function' ||
        typeof withMaintenance !== 'function') fail('BACKUP_SET_CONFIG', 'Backup creation requires live services and a maintenance barrier');
    roots();
    keyCheck();
    const setId = `set-${randomUUID()}`;
    const createdBy = actor.principal_id;
    let open = true;
    let calls = 0;
    let captured;
    const capture = () => {
      if (!open || ++calls !== 1) fail('BACKUP_SET_MAINTENANCE', 'Maintenance capture must run exactly once under the barrier');
      const createdAt = now();
      const folder = newDirectory(join(sets, setId));
      const memoryDirectory = newDirectory(join(folder, 'memory'));
      const control = controlBackup.createBackup(actor, { reason });
      if (!matches(control?.backupId, CONTROL_ID)) fail('BACKUP_SET_INTEGRITY', 'Control backup did not return a valid identity');
      const controlMember = controlManifest(control.backupId);
      if (control.directory !== controlMember.path || stable(control.manifest) !== stable(controlMember.manifest)) {
        fail('BACKUP_SET_INTEGRITY', 'Control backup report does not match its stored manifest');
      }
      const memory = memoryStore.backup(actor, { reason, retention_days: retentionDays, destination: memoryDirectory });
      if (!matches(memory?.backup_id, MEMORY_ID) || memory.path !== join(memoryDirectory, memory.backup_id)) {
        fail('BACKUP_SET_INTEGRITY', 'Memory backup did not return a valid identity in the set');
      }
      const exported = exportMemoryRecoveryJournal(memoryStore, actor, { backupPath: memory.path, journalKey: securityKey });
      const head = verifyHead(exported.checkpoint);
      if (memory.security_watermark !== head.fromSequence || head.throughSequence !== head.fromSequence) {
        fail('BACKUP_SET_MAINTENANCE', 'Memory security history advanced during the quiescent capture');
      }
      const memoryMember = memoryManifest(folder, memory.backup_id, head);
      if (!Buffer.isBuffer(exported.journal) || sha256(exported.journal) !== head.journalHash) {
        fail('BACKUP_SET_INTEGRITY', 'Exported journal differs from its checkpoint');
      }
      const manifest = validateManifest({ format: FORMAT, setId, createdAt, createdBy,
        control: { backupId: control.backupId, manifestSha256: controlMember.sha256 },
        memory: { backupId: memory.backup_id, manifestSha256: memoryMember.sha256, securityWatermark: head.fromSequence },
        journal: { size: exported.journal.length, checkpoint: head } }, setId);
      writeMember(join(folder, JOURNAL_FILE), exported.journal);
      captured = { folder, manifest };
    };
    try {
      expectTrue(withMaintenance(Object.freeze({ action: 'createBackup', actor, setId, reason }), capture),
        'BACKUP_SET_MAINTENANCE', 'Trusted maintenance barrier did not attest a quiescent capture');
    } finally { open = false; }
    if (calls !== 1 || !captured) fail('BACKUP_SET_MAINTENANCE', 'Maintenance barrier did not capture the complete backup set');
    checkComponents(captured.folder, captured.manifest);
    bundledJournal(captured.folder, captured.manifest);
    const raw = envelope(setKey, 'backup', captured.manifest);
    writeMember(join(captured.folder, SET_MANIFEST), raw);
    return Object.freeze({ setId, directory: captured.folder, manifest: captured.manifest, manifestSha256: sha256(raw) });
  }

  function verifyRestore(actor, { setId, targetDirectory, expectedHead, journal } = {}) {
    if (!matches(setId, SET_ID)) fail('BACKUP_SET_PATH', 'Invalid backup set ID');
    const target = absolute(targetDirectory);
    gate('verifyRestore', actor, { setId, targetDirectory: target });
    if ([sets, controls, ...(memoryStore ? [memoryStore.directory] : [])].some(root => within(root, target)) || within(target, keyPath)) {
      fail('BACKUP_SET_PATH', 'Restore target must be outside the live store, backup roots and key path');
    }
    roots();
    keyCheck();
    checkDirectory(dirname(target), false);
    const folder = join(sets, setId);
    const { manifest, manifestSha256 } = readSet(folder, setId);
    const memory = checkComponents(folder, manifest);
    const initialHead = manifest.journal.checkpoint;
    const head = verifyHead(expectedHead);
    if (!matchHeadAnchor(initialHead, head)) fail('BACKUP_SET_HEAD', 'Memory checkpoint does not cover the selected backup set');
    expectTrue(verifyMemoryHead(Object.freeze({ actor, setId, expectedHead: head, backupManifestSha256: manifestSha256 })),
      'BACKUP_SET_HEAD', 'An independent trusted authority must vouch for the memory journal checkpoint');
    const bundled = bundledJournal(folder, manifest);
    if (journal !== undefined && (!Buffer.isBuffer(journal) || journal.length < 30 || journal.length > MAX_JOURNAL)) {
      fail('BACKUP_SET_HEAD', 'Expected a bounded encrypted memory journal');
    }
    const latest = journal === undefined ? bundled : Buffer.from(journal);
    if (sha256(latest) !== head.journalHash) fail('BACKUP_SET_HEAD', 'Journal bytes do not match the independently obtained checkpoint');

    newDirectory(target);
    writeMember(join(target, RESTORE_MARKER), Buffer.from(stable({ format: FORMAT, setId, mode: 'inspection-only', activationAllowed: false })));
    let phase = 'control';
    try {
      const controlTarget = join(target, 'control');
      const memoryTarget = join(target, 'memory');
      const controlResult = controlBackup.verifyRestore(actor, { backupId: manifest.control.backupId, targetDirectory: controlTarget });
      if (controlResult?.backupId !== manifest.control.backupId || controlResult.targetDirectory !== controlTarget ||
          controlResult.mode !== 'inspection-only' || controlResult.integrityVerified !== true) {
        fail('BACKUP_SET_INTEGRITY', 'Control restore did not verify the requested inspection copy');
      }
      phase = 'memory';
      const memoryResult = restoreMemoryRecoveryJournal({
        actor, authorizeRestore: request => request.actor === actor && request.targetDirectory === memoryTarget && stable(request.expectedHead) === stable(head),
        backupPath: memory.path, targetDirectory: memoryTarget, recoveryKeyPath: keyPath,
        journalKey: securityKey, journal: latest, expectedHead: head,
      });
      if (memoryResult?.verified !== true || memoryResult.isolated !== true || memoryResult.activationAllowed !== false ||
          memoryResult.backupId !== manifest.memory.backupId || memoryResult.targetDirectory !== memoryTarget ||
          memoryResult.securityWatermark !== head.throughSequence || memoryResult.indexRebuilt !== true) {
        fail('BACKUP_SET_INTEGRITY', 'Memory restore did not verify through the requested security watermark');
      }
      phase = 'inspection report';
      checkComponents(folder, manifest);
      const report = { format: FORMAT, setId, manifestSha256, restoredAt: now(), verifiedBy: actor.principal_id,
        mode: 'inspection-only', activationAllowed: false,
        control: { backupId: controlResult.backupId, component: 'control', integrityVerified: true,
          policyFreshness: 'unverified', externalActionFreshness: 'unverified' },
        memory: { backupId: memoryResult.backupId, component: 'memory', integrityVerified: true,
          indexRebuilt: true, replayedEvents: memoryResult.replayedEvents, securityWatermark: memoryResult.securityWatermark,
          freshness: 'verified-through-trusted-checkpoint', checkpoint: head } };
      writeMember(join(target, RESTORE_REPORT), envelope(setKey, 'restore', report));
      return Object.freeze({ ...report, targetDirectory: target, control: Object.freeze(report.control), memory: Object.freeze(report.memory) });
    } catch (error) {
      fail('BACKUP_SET_PARTIAL_RESTORE', `Inspection restore failed during ${phase}; preserve the isolated target and retry in a new directory`, error);
    }
  }

  return Object.freeze({ createBackup, verifyRestore });
}
