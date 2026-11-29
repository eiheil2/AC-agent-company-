import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const REF = /^evidence:([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):([a-f0-9]{64})$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const MAX_FILES = 16;
const MAX_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024;
const EVIDENCE_FORMAT = 'ac-evidence-v1';

export class EvidenceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EvidenceError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new EvidenceError(code, message);
}

function fieldValues(value, name, required, optional = []) {
  const prototype = value === null || typeof value !== 'object' ? undefined : Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) fail('INVALID_EVIDENCE', `Invalid ${name} object`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (!required.every(key => Object.hasOwn(descriptors, key)) || keys.some(key =>
    typeof key !== 'string' || (!required.includes(key) && !optional.includes(key)) ||
    !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) {
    fail('INVALID_EVIDENCE', `Invalid ${name} fields`);
  }
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]));
}

function match(value, expression, name) {
  if (typeof value !== 'string' || !expression.test(value)) fail('INVALID_EVIDENCE', `Invalid ${name}`);
  return value;
}

function integer(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum || Object.is(value, -0)) fail('INVALID_EVIDENCE', `Invalid ${name}`);
  return value;
}

function requireChoice(value, allowed, name) {
  if (!allowed.includes(value)) fail('INVALID_EVIDENCE', `Invalid ${name}`);
  return value;
}

const BINDING_FIELDS = Object.freeze({
  gate: ['taskRevision', 'attemptId', 'gate', 'decision'],
  execution_checkpoint: ['attemptId', 'eventWatermark', 'checkpointHash'],
  artifact_manifest: ['attemptId', 'fence', 'taskRevision', 'manifestHash'],
  action: ['attemptId', 'fence', 'intentId', 'dispatchId', 'observationHash'],
  skill_test: ['manifestHash', 'reportHash', 'evaluationHash'],
});

function normalizeBinding(binding) {
  const kind = binding && Object.getOwnPropertyDescriptor(binding, 'kind')?.value;
  if (typeof kind !== 'string' || !Object.hasOwn(BINDING_FIELDS, kind)) fail('INVALID_EVIDENCE', 'Invalid evidence kind');
  const input = fieldValues(binding, 'evidence binding', ['kind', 'projectId', 'taskId', ...BINDING_FIELDS[kind]]);
  const scoped = { kind, projectId: match(input.projectId, ID, 'project ID'), taskId: match(input.taskId, ID, 'task ID') };
  if (Object.hasOwn(input, 'attemptId')) {
    scoped.attemptId = kind === 'gate' && input.attemptId === null ? null : match(input.attemptId, ID, 'attempt ID');
  }
  for (const name of ['intentId', 'dispatchId']) {
    if (Object.hasOwn(input, name)) scoped[name] = match(input[name], ID, name);
  }
  for (const name of ['fence', 'taskRevision', 'eventWatermark']) {
    if (Object.hasOwn(input, name)) scoped[name] = integer(input[name], name, 1);
  }
  for (const name of ['checkpointHash', 'manifestHash', 'observationHash', 'reportHash', 'evaluationHash']) {
    if (Object.hasOwn(input, name)) scoped[name] = match(input[name], DIGEST, name);
  }
  if (kind === 'gate') {
    scoped.gate = requireChoice(input.gate, ['safety', 'budget', 'approval', 'acceptance', 'review', 'merge'], 'gate');
    scoped.decision = requireChoice(input.decision, ['approved', 'rejected', 'revoked'], 'gate decision');
  }
  return Object.freeze(scoped);
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** Hash bounded, plain JSON with lexically sorted object keys. */
export function sha256EvidenceValue(value) {
  const digest = createHash('sha256');
  const ancestors = new Set();
  let bytes = 0;
  let nodes = 0;
  const invalid = () => fail('INVALID_EVIDENCE', 'Expected bounded plain JSON for the evidence hash');
  function emit(text) {
    bytes += Buffer.byteLength(text);
    if (bytes > MAX_TOTAL_BYTES) invalid();
    digest.update(text);
  }
  function visit(item, depth) {
    if (++nodes > 8192 || depth > 32) invalid();
    if (item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item) && !Object.is(item, -0))) {
      emit(JSON.stringify(item));
      return;
    }
    if (typeof item === 'string') {
      if (item.length > MAX_TOTAL_BYTES || !item.isWellFormed()) invalid();
      emit(JSON.stringify(item));
      return;
    }
    if (typeof item !== 'object' || ancestors.has(item)) invalid();
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) invalid();
    const properties = Object.getOwnPropertyDescriptors(item);
    const keys = Reflect.ownKeys(properties).filter(key => !array || key !== 'length');
    if (keys.length > 8192 || keys.some(key => typeof key !== 'string' || key.length > 512 || !key.isWellFormed() ||
      !properties[key].enumerable || !Object.hasOwn(properties[key], 'value'))) invalid();
    if (array && (keys.length !== item.length || keys.some((key, index) => key !== String(index)))) invalid();
    if (!array) keys.sort();
    ancestors.add(item);
    emit(array ? '[' : '{');
    for (const [index, key] of keys.entries()) {
      if (index > 0) emit(',');
      if (!array) emit(`${JSON.stringify(key)}:`);
      visit(properties[key].value, depth + 1);
    }
    emit(array ? ']' : '}');
    ancestors.delete(item);
  }
  visit(value, 0);
  return digest.digest('hex');
}

/** Bind the semantic provider observation. Reference and observation time are assigned separately. */
export function sha256ActionObservation({ state, providerOperationId = null, observedResult = null, verificationMethod = null, errorClass = null }) {
  requireChoice(state, ['pending', 'succeeded', 'preexecution_failed', 'partial', 'postexecution_failed', 'resolved'], 'action observation state');
  return sha256EvidenceValue({ state, providerOperationId, observedResult, verificationMethod, errorClass });
}

function prepareFiles(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES) fail('INVALID_EVIDENCE', 'Expected 1–16 evidence files');
  const fields = Reflect.ownKeys(value);
  if (fields.length !== value.length + 1 || fields.some((key, index) => key !== (index === value.length ? 'length' : String(index)))) {
    fail('INVALID_EVIDENCE', 'Expected a dense evidence file list');
  }
  const names = new Set();
  let total = 0;
  const files = [];
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID_EVIDENCE', 'Invalid evidence file list');
    const { name, content } = fieldValues(descriptor.value, 'evidence file', ['name', 'content']);
    match(name, FILE_NAME, 'evidence file name');
    const utf8 = typeof content === 'string';
    if (utf8 ? content.length > MAX_FILE_BYTES || !content.isWellFormed() : !types.isUint8Array(content)) {
      fail('INVALID_EVIDENCE', 'Expected bounded UTF-8 text or bytes');
    }
    const size = utf8 ? Buffer.byteLength(content) : content.byteLength;
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_TOTAL_BYTES || names.has(name.toLowerCase())) {
      fail('INVALID_EVIDENCE', 'Evidence file name or size limit exceeded');
    }
    names.add(name.toLowerCase());
    const bytes = Buffer.from(content);
    files.push({ metadata: Object.freeze({ name, encoding: utf8 ? 'utf8' : 'bytes', size, sha256: sha256(bytes) }), bytes });
  }
  return files.sort((a, b) => a.metadata.name < b.metadata.name ? -1 : a.metadata.name > b.metadata.name ? 1 : 0);
}

export function migrateEvidence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.ac_evidence (
      evidence_id TEXT PRIMARY KEY, seal_hash TEXT NOT NULL, binding_hash TEXT NOT NULL,
      binding_json TEXT NOT NULL CHECK(json_valid(binding_json)),
      files_json TEXT NOT NULL CHECK(json_valid(files_json)),
      recorded_by TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
      CHECK(expires_at IS NULL OR expires_at > created_at)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.ac_evidence_binding ON ac_evidence(binding_hash);
    CREATE TABLE IF NOT EXISTS main.ac_evidence_file (
      evidence_id TEXT NOT NULL REFERENCES ac_evidence(evidence_id), name TEXT NOT NULL, content BLOB NOT NULL,
      PRIMARY KEY(evidence_id, name)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.ac_evidence_revocation (
      evidence_id TEXT PRIMARY KEY REFERENCES ac_evidence(evidence_id),
      revoked_by TEXT NOT NULL, revoked_at INTEGER NOT NULL, reason TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_preserve_insert BEFORE INSERT ON ac_evidence
    WHEN EXISTS (SELECT 1 FROM ac_evidence WHERE evidence_id=NEW.evidence_id)
    BEGIN SELECT RAISE(ABORT, 'sealed evidence already exists'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_preserve_update BEFORE UPDATE ON ac_evidence
    BEGIN SELECT RAISE(ABORT, 'sealed evidence is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_preserve_delete BEFORE DELETE ON ac_evidence
    BEGIN SELECT RAISE(ABORT, 'sealed evidence history cannot be deleted'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_file_preserve_insert BEFORE INSERT ON ac_evidence_file
    WHEN EXISTS (SELECT 1 FROM ac_evidence_file WHERE evidence_id=NEW.evidence_id AND name=NEW.name)
    BEGIN SELECT RAISE(ABORT, 'sealed evidence file already exists'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_file_preserve_update BEFORE UPDATE ON ac_evidence_file
    BEGIN SELECT RAISE(ABORT, 'sealed evidence file is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_file_preserve_delete BEFORE DELETE ON ac_evidence_file
    BEGIN SELECT RAISE(ABORT, 'sealed evidence file history cannot be deleted'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_revocation_preserve_insert BEFORE INSERT ON ac_evidence_revocation
    WHEN EXISTS (SELECT 1 FROM ac_evidence_revocation WHERE evidence_id=NEW.evidence_id)
    BEGIN SELECT RAISE(ABORT, 'evidence revocation already exists'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_revocation_preserve_update BEFORE UPDATE ON ac_evidence_revocation
    BEGIN SELECT RAISE(ABORT, 'evidence revocation is final'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_evidence_revocation_preserve_delete BEFORE DELETE ON ac_evidence_revocation
    BEGIN SELECT RAISE(ABORT, 'evidence revocation history cannot be deleted'); END;
  `);
}

/**
 * Trusted host API. Authorization must bind authenticated actor, project, task and
 * semantic subject, and authorize the recorded issuer if required by current policy.
 * To prevent revocation races, consume attestations inside the caller's transaction.
 */
export function createEvidenceService(db, { authorize = () => false, clock = Date.now } = {}) {
  if (typeof authorize !== 'function' || typeof clock !== 'function' || types.isAsyncFunction(authorize) || types.isAsyncFunction(clock)) {
    fail('INVALID_EVIDENCE', 'Evidence hooks must be synchronous functions');
  }
  migrateEvidence(db);
  const lookup = db.prepare(`SELECT e.*, r.revoked_at FROM main.ac_evidence e
    LEFT JOIN main.ac_evidence_revocation r USING (evidence_id) WHERE e.evidence_id=?`);
  const byBinding = db.prepare(`SELECT e.*, r.revoked_at FROM main.ac_evidence e
    LEFT JOIN main.ac_evidence_revocation r USING (evidence_id)
    WHERE e.binding_hash=? AND r.evidence_id IS NULL AND (e.expires_at IS NULL OR e.expires_at>?)
    ORDER BY e.rowid DESC`);
  const evidenceFiles = db.prepare('SELECT name,content FROM main.ac_evidence_file WHERE evidence_id=? ORDER BY name LIMIT 17');
  const insertRecord = db.prepare('INSERT INTO main.ac_evidence VALUES(?,?,?,?,?,?,?,?)');
  const insertFile = db.prepare('INSERT INTO main.ac_evidence_file VALUES(?,?,?)');
  const insertRevocation = db.prepare('INSERT INTO main.ac_evidence_revocation VALUES(?,?,?,?)');

  let sequence = 0;
  function transaction(operation, readOnly = false) {
    const nested = db.isTransaction;
    if (nested && readOnly) return operation();
    const savepoint = `ac_evidence_${++sequence}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    }
  }

  function allowed(operation, actor, record, now) {
    match(actor?.principal_id, ID, 'actor principal ID');
    try {
      const decision = authorize(Object.freeze({ operation, actor, binding: record.binding, record, now }));
      if (types.isPromise(decision)) Promise.prototype.catch.call(decision, () => {});
      return decision === true;
    } catch {
      return false;
    }
  }

  function makeRecord(manifest, digest, revokedAt = null) {
    return Object.freeze({ evidenceRef: `evidence:${manifest.evidenceId}:${digest}`, manifestHash: digest,
      binding: manifest.binding, files: manifest.files, createdAt: manifest.createdAt, expiresAt: manifest.expiresAt,
      recordedBy: manifest.recordedBy, revokedAt, contentIsUntrustedData: true });
  }

  function readManifest(row, binding, expectedBindingHash) {
    if (!row || row.binding_hash !== expectedBindingHash || row.binding_json !== JSON.stringify(binding)) return null;
    const metadata = JSON.parse(row.files_json);
    if (!Array.isArray(metadata) || !metadata.length || metadata.length > MAX_FILES) fail('EVIDENCE_INTEGRITY', 'Invalid sealed file manifest');
    const files = Object.freeze(metadata.map(item => Object.freeze(item)));
    const manifest = { format: EVIDENCE_FORMAT, evidenceId: row.evidence_id, binding, files,
      recordedBy: row.recorded_by, createdAt: row.created_at, expiresAt: row.expires_at };
    if (sha256EvidenceValue(manifest) !== row.seal_hash) fail('EVIDENCE_INTEGRITY', 'Evidence manifest hash mismatch');
    return makeRecord(manifest, row.seal_hash, row.revoked_at);
  }

  function verifyFiles(id, record, includeContent = false) {
    const rows = evidenceFiles.all(id);
    if (rows.length !== record.files.length) fail('EVIDENCE_INTEGRITY', 'Evidence file manifest is incomplete');
    const result = rows.map((row, index) => {
      const expected = record.files[index];
      if (row.name !== expected.name || row.content.byteLength !== expected.size || sha256(row.content) !== expected.sha256) {
        fail('EVIDENCE_INTEGRITY', 'Evidence file hash mismatch');
      }
      if (!includeContent) return expected;
      const bytes = Buffer.from(row.content);
      return Object.freeze({ ...expected, content: expected.encoding === 'utf8' ? bytes.toString('utf8') : bytes });
    });
    return Object.freeze(result);
  }

  function selector(input, optional = []) {
    const supplied = fieldValues(input, 'evidence reference', ['evidenceRef', 'binding'], optional);
    const ref = REF.exec(typeof supplied.evidenceRef === 'string' ? supplied.evidenceRef : '');
    if (!ref) fail('INVALID_EVIDENCE', 'Invalid evidence reference');
    const binding = normalizeBinding(supplied.binding);
    return { ...supplied, binding, evidenceId: ref[1], sealHash: ref[2], bindingHash: sha256EvidenceValue(binding) };
  }

  const unavailable = () => fail('EVIDENCE_UNAVAILABLE', 'Evidence is unavailable');
  const time = () => integer(clock(), 'evidence clock');
  const isUsable = (row, at) => row && row.revoked_at === null && (row.expires_at === null || row.expires_at > at);
  function inspect(operation, actor, selected) {
    const at = time();
    const row = lookup.get(selected.evidenceId);
    if (!isUsable(row, at) || row.seal_hash !== selected.sealHash) unavailable();
    const record = readManifest(row, selected.binding, selected.bindingHash);
    if (!record || !allowed(operation, actor, record, at)) unavailable();
    const files = verifyFiles(row.evidence_id, record, selected.includeContent === true);
    return selected.includeContent === true ? Object.freeze({ ...record, files }) : record;
  }

  return Object.freeze({
    record(actor, input) {
      const { binding: supplied, files: contents, expiresAt = null } = fieldValues(input, 'evidence', ['binding', 'files'], ['expiresAt']);
      const binding = normalizeBinding(supplied);
      const files = prepareFiles(contents);
      if (binding.kind === 'skill_test' && !files.some(file => file.metadata.sha256 === binding.reportHash)) {
        fail('INVALID_EVIDENCE', 'Skill report hash does not match an evidence file');
      }
      const recordedBy = match(actor?.principal_id, ID, 'actor principal ID');
      const bindingHash = sha256EvidenceValue(binding);
      return transaction(() => {
        const createdAt = time();
        if (expiresAt !== null) integer(expiresAt, 'evidence expiry', createdAt + 1);
        const evidenceId = randomUUID();
        const metadata = Object.freeze(files.map(file => file.metadata));
        const manifest = { format: EVIDENCE_FORMAT, evidenceId, binding, files: metadata, recordedBy, createdAt, expiresAt };
        const sealHash = sha256EvidenceValue(manifest);
        const record = makeRecord(manifest, sealHash);
        if (!allowed('record', actor, record, createdAt)) unavailable();
        insertRecord.run(evidenceId, sealHash, bindingHash, JSON.stringify(binding), JSON.stringify(metadata), recordedBy, createdAt, expiresAt);
        for (const file of files) insertFile.run(evidenceId, file.metadata.name, file.bytes);
        return record;
      });
    },
    read(actor, input) {
      const selected = selector(input, ['includeContent']);
      if (selected.includeContent !== undefined && typeof selected.includeContent !== 'boolean') {
        fail('INVALID_EVIDENCE', 'includeContent must be boolean');
      }
      return transaction(() => inspect('read', actor, selected), true);
    },
    reattest(actor, input) {
      try {
        const selected = selector(input);
        return transaction(() => !!inspect('reattest', actor, selected), true);
      } catch (error) {
        if (error instanceof EvidenceError) return false;
        throw error;
      }
    },
    hasAttestation(actor, input) {
      const { binding: supplied } = fieldValues(input, 'evidence scope', ['binding']);
      const binding = normalizeBinding(supplied);
      return transaction(() => {
        const at = time();
        for (const row of byBinding.iterate(sha256EvidenceValue(binding), at)) {
          try {
            const record = readManifest(row, binding, row.binding_hash);
            if (!record || !allowed('reattest', actor, record, at)) continue;
            verifyFiles(row.evidence_id, record);
            return true;
          } catch (error) {
            if (!(error instanceof EvidenceError)) throw error;
          }
        }
        return false;
      }, true);
    },
    revoke(actor, input) {
      const selected = selector(input, ['reason']);
      const reason = selected.reason;
      if (typeof reason !== 'string' || reason.length > 512 || !reason.trim() || !reason.isWellFormed() || /[\x00-\x1f\x7f]/.test(reason)) {
        fail('INVALID_EVIDENCE', 'Expected a bounded evidence revocation reason');
      }
      const by = match(actor?.principal_id, ID, 'actor principal ID');
      return transaction(() => {
        const at = time();
        const row = lookup.get(selected.evidenceId);
        if (!row || row.seal_hash !== selected.sealHash) unavailable();
        const record = readManifest(row, selected.binding, selected.bindingHash);
        if (!record || !allowed('revoke', actor, record, at)) unavailable();
        if (row.revoked_at === null) insertRevocation.run(row.evidence_id, by, at, reason);
        return Object.freeze({ ...record, revokedAt: row.revoked_at ?? at });
      });
    },
  });
}
