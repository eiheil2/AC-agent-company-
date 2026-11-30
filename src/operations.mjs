import { DatabaseSync } from 'node:sqlite';
import {
  mkdirSync, chmodSync, readFileSync, writeFileSync, existsSync, lstatSync,
  realpathSync, readdirSync, unlinkSync, rmdirSync, openSync, fsyncSync, closeSync,
} from 'node:fs';
import { resolve, join, dirname, isAbsolute, relative, basename } from 'node:path';
import {
  randomBytes, createCipheriv, createDecipheriv, createHmac, timingSafeEqual,
} from 'node:crypto';
import { MemoryStore, fail, id, hash, stable } from './core.mjs';
import { dispatchCheckedContext } from './context-dispatch.mjs';

const JSONparse = (value, fallback = []) => typeof value === 'string' ? JSON.parse(value) : value ?? fallback;
const TEXT_ENCODINGS = new Set(['utf8', 'base64']);
const DELETED_ARTIFACT_STATES = new Set(['pending_delete', 'purging', 'destroyed']);
const checkText = (value, name, max = 1_000_000) => {
  if (typeof value !== 'string' || value.length > max) fail('INVALID', `${name} must be a string of at most ${max} characters`);
  return value;
};

function safeDirectory(path, { create = false } = {}) {
  if (!isAbsolute(path)) fail('INVALID_PATH', 'An absolute directory is required');
  const absolute = resolve(path);
  let cursor = absolute;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (let current = cursor;; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) fail('INVALID_PATH', 'Symbolic links are not accepted');
    if (dirname(current) === current) break;
  }
  if (create) mkdirSync(absolute, { recursive: true, mode: 0o700 });
  if (existsSync(absolute) && (!lstatSync(absolute).isDirectory() || realpathSync(absolute) !== absolute)) fail('INVALID_PATH', 'Directory identity mismatch');
  return absolute;
}

function durableWrite(path, bytes) {
  const descriptor = openSync(path, 'wx', 0o600);
  try { writeFileSync(descriptor, bytes); fsyncSync(descriptor); } finally { closeSync(descriptor); }
  const directory = openSync(dirname(path), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function encrypt(bytes, key, aad) {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(bytes, key, aad) {
  if (bytes.length < 28) fail('INTEGRITY', 'Encrypted object is truncated');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
  } catch { fail('INTEGRITY', 'Encrypted object authentication failed'); }
}

const backupSignature = (manifest, key) => createHmac('sha256', key).update(stable(manifest)).digest('hex');
function verifySignature(manifest, signature, key) {
  const expected = backupSignature(manifest, key);
  if (typeof signature !== 'string' || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    fail('INTEGRITY', 'Backup manifest authentication failed');
  }
}

function artifactAcl(row, db) {
  const aclId = row.acl_id;
  if (!aclId) fail('ACL_UNRESOLVED', 'Artifact ACL identifier is missing');
  const registry = db.prepare('SELECT scope,principals_json,acl_epoch FROM memory_acl WHERE acl_id=?').get(aclId);
  if (!registry || registry.scope !== row.scope || Number(registry.acl_epoch) !== Number(row.acl_epoch)) {
    fail('ACL_UNRESOLVED', 'Artifact ACL registry is unavailable or stale');
  }
  const principals = JSON.parse(registry.principals_json);
  if (!Array.isArray(principals) || principals.some(value => typeof value !== 'string')) fail('ACL_UNRESOLVED', 'Artifact ACL registry is malformed');
  if (stable(principals) !== stable(JSONparse(row.acl, []))) fail('ACL_UNRESOLVED', 'Artifact ACL view differs from the canonical registry');
  return principals;
}

/** Local operational capabilities layered over MemoryStore; no network service is opened. */
export class OperationalStore extends MemoryStore {
  constructor(options) {
    super(options);
    this.executionCheckpointVerifier = options.executionCheckpointVerifier;
    this.contextCompactor = options.contextCompactor;
    this.maxArtifactBytes = options.maxArtifactBytes ?? 8 * 1024 * 1024;
    this.maxObjectBytes = options.maxObjectBytes ?? 128 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxArtifactBytes) || this.maxArtifactBytes < 1 || !Number.isSafeInteger(this.maxObjectBytes) || this.maxObjectBytes < this.maxArtifactBytes) {
      fail('INVALID', 'Artifact quotas must be positive safe integers and object quota must cover one artifact');
    }

    this.objectsDirectory = safeDirectory(join(this.directory, 'objects'), { create: true });
    chmodSync(this.objectsDirectory, 0o700);
    this.recoveryKeyPath = options.recoveryKeyPath ?? `${this.directory}.recovery-key`;
    if (!isAbsolute(this.recoveryKeyPath)) fail('INVALID_PATH', 'Recovery key path must be absolute');
    safeDirectory(dirname(this.recoveryKeyPath), { create: true });
    if (!existsSync(this.recoveryKeyPath)) durableWrite(this.recoveryKeyPath, randomBytes(32));
    const keyStats = lstatSync(this.recoveryKeyPath);
    if (!keyStats.isFile() || keyStats.isSymbolicLink()) fail('INVALID_PATH', 'Invalid recovery key file');
    chmodSync(this.recoveryKeyPath, 0o600);
    this.recoveryKey = readFileSync(this.recoveryKeyPath);
    if (this.recoveryKey.length !== 32) fail('INTEGRITY', 'Recovery key must contain exactly 32 bytes');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS context_checkpoint (
        context_checkpoint_id TEXT PRIMARY KEY, parent_context_checkpoint_id TEXT,
        task_id TEXT NOT NULL, attempt_id_observed TEXT NOT NULL,
        execution_checkpoint_id TEXT NOT NULL, execution_checkpoint_hash TEXT NOT NULL,
        checkpoint_kind TEXT NOT NULL, task_config_version TEXT NOT NULL,
        model_profile_version TEXT NOT NULL, context_budget_tokens INTEGER NOT NULL,
        acl_epoch_snapshot INTEGER NOT NULL, pinned_items_json TEXT NOT NULL,
        retained_items_json TEXT NOT NULL, omitted_or_masked_json TEXT NOT NULL,
        open_tool_groups_json TEXT NOT NULL, memory_revision_refs_json TEXT NOT NULL,
        artifact_refs_json TEXT NOT NULL, summary_provenance_json TEXT NOT NULL,
        taint_json TEXT NOT NULL, context_hash TEXT NOT NULL, created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS context_checkpoint_history (
        context_checkpoint_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL, actor_id TEXT NOT NULL, scope TEXT NOT NULL,
        task_config_version INTEGER NOT NULL, execution_checkpoint_id TEXT,
        execution_checkpoint_hash TEXT, payload TEXT NOT NULL, context_hash TEXT NOT NULL,
        created_at TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
        UNIQUE(actor_id,idempotency_key));
      CREATE TABLE IF NOT EXISTS context_ledger (
        operation_id TEXT PRIMARY KEY,
        checkpoint_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backup_set (
        backup_id TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        security_watermark INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS export_approval (
        approval_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        plan_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        reason TEXT NOT NULL,
        used INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  #task(actor, action, scope) { return this.policy(actor, action, scope); }

  #scope(actor) {
    const task = this.db.prepare('SELECT write_scope FROM task_policies WHERE task_id=? AND principal_id=?').get(actor.task_id, actor.principal_id);
    if (!task) fail('DENIED', 'Authenticated task policy is unavailable');
    return task.write_scope;
  }

  #admin(actor, operation) {
    const principal = this.db.prepare('SELECT * FROM principals WHERE id=? AND active=1').get(actor?.principal_id ?? '');
    if (!principal || principal.kind !== 'human' || !principal.admin || actor?.break_glass_id) fail('DENIED', `${operation} requires a trusted human control-plane session`);
    return principal;
  }

  #recordArtifact(actor, artifactId, version) {
    let row;
    if (version === undefined || version === null) {
      row = this.db.prepare("SELECT * FROM artifact WHERE artifact_id=? AND state='active' ORDER BY artifact_version DESC LIMIT 1").get(artifactId);
    } else {
      row = this.db.prepare("SELECT * FROM artifact WHERE artifact_id=? AND artifact_version=? AND state='active'").get(artifactId, Number(version));
    }
    if (!row) fail('NOT_FOUND', 'Artifact is unavailable');
    const tombstoneId = JSON.stringify([row.artifact_id, Number(row.artifact_version)]);
    if (this.db.prepare("SELECT 1 FROM tombstone WHERE target_kind='artifact' AND target_id=? AND status='active'").get(tombstoneId)) fail('NOT_FOUND', 'Artifact is unavailable');
    this.authorizeArtifact(actor, row, 'read');
    return row;
  }

  authorizeArtifact(actor, row, action = 'read') {
    const { principal } = this.policy(actor, action, row.scope);
    this.policy(actor, 'artifact', row.scope);
    const acl = artifactAcl(row, this.db);
    const restricted = (row.visibility === 'private' || row.visibility === 'restricted')
      && row.owner_agent_id !== principal.id && !acl.includes(principal.id);
    const sharedSubset = acl.length > 0 && row.owner_agent_id !== principal.id && !acl.includes(principal.id);
    if (restricted || sharedSubset) fail('DENIED', 'Artifact ACL denied');
    return row;
  }

  #objectPath(key) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/u.test(key)) fail('INTEGRITY', 'Invalid object key');
    const path = join(this.objectsDirectory, key);
    if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())) fail('INTEGRITY', 'Invalid object type');
    return path;
  }

  #artifactMetadata(row) {
    return {
      artifact_id: row.artifact_id,
      artifact_version: Number(row.artifact_version),
      version: Number(row.artifact_version),
      project_id: row.project_id,
      owner_agent_id: row.owner_agent_id,
      visibility: row.visibility,
      acl_id: row.acl_id,
      acl_epoch: Number(row.acl_epoch),
      content_hash: row.content_hash,
      mime: row.mime_type ?? row.mime,
      mime_type: row.mime_type ?? row.mime,
      size: Number(row.size_bytes ?? row.size),
      size_bytes: Number(row.size_bytes ?? row.size),
      scan_state: row.scan_status ?? row.scan_state,
      scan_status: row.scan_status ?? row.scan_state,
      taint: JSONparse(row.taint_json ?? row.taint, []),
      content_is_untrusted_data: true,
    };
  }

  #currentObjectBytes() {
    let total = 0;
    for (const name of readdirSync(this.objectsDirectory)) {
      if (!/^[a-f0-9]{64}$/u.test(name)) fail('INTEGRITY', 'Unexpected object-store entry');
      const path = this.#objectPath(name), stats = lstatSync(path);
      if (!stats.isFile() || stats.isSymbolicLink()) fail('INTEGRITY', 'Object store contains an invalid entry');
      total += stats.size;
    }
    return total;
  }

  putArtifact(actor, args) {
    this.flushTier2('artifact_write');
    const scope = this.#scope(actor);
    this.policy(actor, 'write', scope);
    this.policy(actor, 'artifact', scope);
    checkText(args.idempotency_key, 'idempotency_key', 200);
    checkText(args.reason, 'reason', 2000);
    if (args.encoding !== undefined && !TEXT_ENCODINGS.has(args.encoding)) fail('INVALID', 'Unsupported artifact encoding');
    const content = checkText(args.content, 'content', this.maxArtifactBytes * (args.encoding === 'base64' ? 2 : 1));
    const bytes = args.encoding === 'base64' ? Buffer.from(content, 'base64') : Buffer.from(content, 'utf8');
    if (!bytes.length || bytes.length > this.maxArtifactBytes) fail('QUOTA', 'Artifact exceeds the per-object quota');
    if (args.encoding === 'base64' && bytes.toString('base64').replace(/=+$/u, '') !== content.replace(/=+$/u, '')) fail('INVALID', 'Artifact base64 encoding is not canonical');
    const contentHash = hash(bytes), mime = checkText(args.mime ?? 'text/plain; charset=utf-8', 'mime', 200);
    const acl = [...new Set(args.acl ?? [])];
    if (!Array.isArray(args.acl ?? []) || acl.length > 256 || acl.some(value => typeof value !== 'string' || !value.trim()) || acl.length !== (args.acl ?? []).length) fail('INVALID', 'Artifact ACL must be a bounded list of exact principals');
    const taint = [...new Set(['untrusted', ...(args.taint ?? [])])];
    if (taint.some(value => typeof value !== 'string' || !value.trim() || value.length > 200)) fail('INVALID', 'Artifact taint labels must be bounded strings');
    const requestHash = hash({ contentHash, encoding: args.encoding ?? 'utf8', mime, acl, taint, scope });
    const objectKey = hash(`${scope}\0${contentHash}`), path = this.#objectPath(objectKey);
    const visibility = scope.startsWith('agent:') || scope.startsWith('task:') ? 'private'
      : scope.startsWith('restricted:') ? 'restricted'
        : scope.startsWith('organization:') ? 'organization' : 'project';

    return this.transaction(() => {
      this.policy(actor, 'write', scope);
      this.policy(actor, 'artifact', scope);
      const existing = this.db.prepare('SELECT * FROM artifact WHERE owner_agent_id=? AND idempotency_key=?').get(actor.principal_id, args.idempotency_key);
      if (existing) {
        if (existing.request_hash !== requestHash || existing.content_hash !== contentHash || existing.scope !== scope) fail('IDEMPOTENCY_CONFLICT', 'Idempotency key was used for different artifact content or policy');
        this.#recordArtifact(actor, existing.artifact_id, existing.artifact_version);
        return this.#artifactMetadata(existing);
      }
      const currentBytes = this.#currentObjectBytes(), newObject = !existsSync(path), sealedSize = bytes.length + 28;
      if (currentBytes + (newObject ? sealedSize : 0) > this.maxObjectBytes) fail('QUOTA', 'Object store quota exceeded');
      const aclId = id('acl'), aclEpoch = this.epoch(), created = this.now(), createdAt = Date.parse(created), artifactId = id('artifact'), version = 1;
      const registryExists = this.db.prepare('SELECT 1 FROM memory_acl WHERE acl_id=?').get(aclId);
      if (registryExists) fail('IDEMPOTENCY_CONFLICT', 'Generated Artifact ACL identifier collision');
      const artifact = {
        artifact_id: artifactId, artifact_version: version, project_id: this.db.prepare('SELECT project_id FROM task_policies WHERE task_id=?').get(actor.task_id)?.project_id ?? scope.split(':')[1],
        owner_agent_id: actor.principal_id, visibility, acl_id: aclId, acl_epoch: aclEpoch,
        mime_type: mime, size_bytes: bytes.length, content_hash: contentHash, storage_key: objectKey,
        scan_status: 'unscanned_data_only', taint_json: stable(taint), retention_policy: 'short_term', state: 'active', created_at_ms: createdAt,
        version, scope, acl: stable(acl), task_id: actor.task_id, mime, size: bytes.length, object_key: objectKey,
        scan_state: 'unscanned_data_only', created_at: created, idempotency_key: args.idempotency_key, request_hash: requestHash,
      };
      try {
        if (newObject) durableWrite(path, encrypt(bytes, this.recoveryKey, objectKey));
        else if (hash(decrypt(readFileSync(path), this.recoveryKey, objectKey)) !== contentHash) fail('INTEGRITY', 'Existing encrypted object does not match content hash');
        this.db.prepare('INSERT INTO memory_acl(acl_id,scope,principals_json,acl_epoch,created_at_ms) VALUES(?,?,?,?,?)').run(aclId, scope, stable(acl), aclEpoch, createdAt);
        const fields = Object.keys(artifact), insert = this.db.prepare(`INSERT INTO artifact(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`);
        insert.run(...Object.values(artifact));
        this.audit(actor, 'artifact.created', `${artifactId}@${version}`, args.reason, { content_hash: contentHash, size_bytes: bytes.length, acl_id: aclId });
        this.enqueue('artifact.created', `${artifactId}@${version}`, version, { content_hash: contentHash });
        return this.#artifactMetadata(artifact);
      } catch (error) {
        if (newObject && existsSync(path) && dirname(path) === this.objectsDirectory && !lstatSync(path).isSymbolicLink()) unlinkSync(path);
        throw error;
      }
    });
  }

  getArtifact(actor, args) {
    this.flushTier2('artifact_read');
    return this.transaction(() => {
      const row = this.#recordArtifact(actor, args.artifact_id, args.version ?? args.artifact_version);
      if (args.expected_hash !== undefined && args.expected_hash !== row.content_hash) fail('INTEGRITY', 'Artifact reference hash mismatch');
      const objectKey = row.storage_key ?? row.object_key, bytes = decrypt(readFileSync(this.#objectPath(objectKey)), this.recoveryKey, objectKey);
      if (bytes.length !== Number(row.size_bytes ?? row.size) || hash(bytes) !== row.content_hash) fail('INTEGRITY', 'Artifact content hash mismatch');
      this.audit(actor, 'artifact.read', `${row.artifact_id}@${row.artifact_version}`, 'Authorized Artifact retrieval', { artifact_version: row.artifact_version, content_hash: row.content_hash });
      const metadata = this.#artifactMetadata(row);
      if (args.metadata_only === true) return metadata;
      const encoding = args.encoding ?? 'utf8';
      if (!TEXT_ENCODINGS.has(encoding)) fail('INVALID', 'Unsupported artifact encoding');
      if (encoding === 'base64') return { ...metadata, encoding, content: bytes.toString('base64') };
      if (args.offset !== undefined || args.limit !== undefined) {
        const lines = bytes.toString('utf8').split('\n'), offset = args.offset ?? 1, limit = args.limit ?? 200;
        if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) fail('INVALID', 'Invalid Artifact line range');
        return { ...metadata, encoding, offset, total_lines: lines.length, content: lines.slice(offset - 1, offset - 1 + limit).join('\n') };
      }
      return { ...metadata, encoding, content: bytes.toString('utf8') };
    });
  }

  verifyArtifactSource(actor, ref) {
    const version = Number(ref.source_version);
    if (!Number.isSafeInteger(version) || version < 1) fail('SOURCE_REFERENCE_INVALID', 'Artifact source version must be a positive integer');
    const metadata = this.getArtifact(actor, { artifact_id: ref.source_id, version, expected_hash: ref.source_hash, metadata_only: true });
    return { scope: this.db.prepare('SELECT scope FROM artifact WHERE artifact_id=? AND artifact_version=?').get(ref.source_id, version).scope,
      acl_epoch: metadata.acl_epoch, taint: metadata.taint, content_hash: metadata.content_hash, source_version: String(version) };
  }

  #artifactIdentity(artifactId, version) { return JSON.stringify([artifactId, Number(version)]); }

  applySecurity(kind, payload) {
    if (kind === 'artifact_acl') {
      const row = this.db.prepare('SELECT * FROM artifact WHERE artifact_id=? AND artifact_version=?').get(payload.artifact_id, payload.artifact_version);
      if (!row) fail('SECURITY_GAP', 'Artifact ACL event references a missing version');
      if (row.scope !== payload.scope || payload.acl_epoch !== this.epoch() + 1) fail('SECURITY_GAP', 'Artifact ACL event scope or epoch does not chain');
      this.db.prepare('INSERT OR IGNORE INTO memory_acl(acl_id,scope,principals_json,acl_epoch,created_at_ms) VALUES(?,?,?,?,?)').run(payload.acl_id, payload.scope, stable(payload.acl), payload.acl_epoch, payload.changed_at_ms);
      this.db.prepare('UPDATE artifact SET acl_id=?,acl_epoch=?,acl=? WHERE artifact_id=? AND artifact_version=?').run(payload.acl_id, payload.acl_epoch, stable(payload.acl), payload.artifact_id, payload.artifact_version);
      this.bumpEpoch();
      this.invalidateSourceDependents('artifact', payload.artifact_id);
      return;
    }
    if (kind === 'artifact_tombstone') {
      const row = this.db.prepare('SELECT * FROM artifact WHERE artifact_id=? AND artifact_version=?').get(payload.artifact_id, payload.artifact_version);
      if (!row) fail('SECURITY_GAP', 'Artifact tombstone event references a missing version');
      const identity = this.#artifactIdentity(row.artifact_id, row.artifact_version);
      const targetMemoryId = `artifact:${identity}`;
      const generation = Number(payload.delete_generation);
      const deletedAt = payload.deleted_at ?? this.now();
      const retainUntil = payload.retain_until ?? new Date(Date.parse(deletedAt) + 3650 * 86400000).toISOString();
      const nowEpoch = this.epoch() + 1;
      this.db.prepare("UPDATE artifact SET state='pending_delete',scan_status='pending_delete',scan_state='pending_delete' WHERE artifact_id=? AND artifact_version=?").run(row.artifact_id, row.artifact_version);
      const tombstone = {
        tombstone_id: payload.tombstone_id, memory_id: targetMemoryId, scope: row.scope, delete_generation: generation,
        deleted_at: deletedAt, retain_until: retainUntil, acl_epoch: nowEpoch, status: 'active', target_kind: 'artifact', target_id: identity,
        content_hash: row.content_hash, scope_project_id: row.project_id ?? '', acl_epoch_at_delete: nowEpoch,
        reason: payload.reason, deleted_by: payload.deleted_by, deleted_at_ms: Date.parse(deletedAt), retain_until_ms: Date.parse(retainUntil),
      };
      const columns = Object.keys(tombstone);
      this.db.prepare(`INSERT OR IGNORE INTO tombstone(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...Object.values(tombstone));
      this.bumpEpoch();
      this.invalidateSourceDependents('artifact', row.artifact_id);
      this.db.prepare('INSERT INTO deletion_target(memory_id,target,status,detail) VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(targetMemoryId, 'hidden', 'complete', '{}');
      this.db.prepare('INSERT INTO deletion_target(memory_id,target,status,detail) VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(targetMemoryId, 'derived_invalidated', 'complete', '{}');
      this.db.prepare('INSERT INTO deletion_target(memory_id,target,status,detail) VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(targetMemoryId, 'local', 'pending', '{}');
      this.db.prepare('INSERT INTO deletion_target(memory_id,target,status,detail) VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(targetMemoryId, 'provider', 'not_applicable', '{}');
      this.db.prepare('INSERT INTO deletion_target(memory_id,target,status,detail) VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(targetMemoryId, 'backup', 'pending', '{}');
      return;
    }
    return super.applySecurity(kind, payload);
  }

  setArtifactAcl(actor, args) {
    this.flushTier2('artifact_acl_change');
    if (!Array.isArray(args.acl) || args.acl.length > 256 || args.acl.some(value => typeof value !== 'string' || !value.trim()) || new Set(args.acl).size !== args.acl.length) fail('INVALID', 'Artifact ACL must be a bounded list of exact principals');
    checkText(args.reason, 'reason', 2000); checkText(args.idempotency_key, 'idempotency_key', 200);
    const row = this.#recordArtifact(actor, args.artifact_id, args.expected_version);
    this.policy(actor, 'share', row.scope);
    if (!Number.isSafeInteger(args.expected_version) || args.expected_version !== Number(row.artifact_version)) fail('VERSION_CONFLICT', 'Exact Artifact version required');
    const existingAcl = artifactAcl(row, this.db), oldSet = new Set(existingAcl);
    if (oldSet.size > 0 && args.acl.some(principal => !oldSet.has(principal))) fail('APPROVAL_REQUIRED', 'Artifact ACL expansion requires the human-approved sharing workflow');
    return this.mutate(actor, 'set_artifact_acl', { ...args, memory_id: undefined }, () => {
      const current = this.#recordArtifact(actor, args.artifact_id, args.expected_version);
      this.policy(actor, 'share', current.scope);
      const old = artifactAcl(current, this.db), allowed = new Set(old);
      if (allowed.size > 0 && args.acl.some(principal => !allowed.has(principal))) fail('APPROVAL_REQUIRED', 'Artifact ACL expansion requires the approved sharing workflow');
      if (old.length === args.acl.length && old.every(principal => args.acl.includes(principal))) return { artifact_id: current.artifact_id, artifact_version: Number(current.artifact_version), acl: old, unchanged: true };
      const aclId = id('acl'), epoch = this.epoch() + 1, changedAt = Date.parse(this.now());
      const payload = { artifact_id: current.artifact_id, artifact_version: Number(current.artifact_version), scope: current.scope, acl: [...args.acl], acl_id: aclId, acl_epoch: epoch, changed_at_ms: changedAt };
      this.applySecurity('artifact_acl', payload);
      this.security('artifact_acl', payload);
      this.audit(actor, 'artifact.acl_restricted', `${current.artifact_id}@${current.artifact_version}`, args.reason, { before_acl_id: current.acl_id, after_acl_id: aclId, after_acl: args.acl, acl_epoch: epoch });
      this.enqueue('artifact.acl_restricted', `${current.artifact_id}@${current.artifact_version}`, current.artifact_version, { acl_epoch: epoch });
      return { artifact_id: current.artifact_id, artifact_version: Number(current.artifact_version), acl_id: aclId, acl: [...args.acl], acl_epoch: epoch, needs_revalidation: true };
    });
  }

  requestArtifactDelete(actor, args) {
    this.flushTier2('artifact_delete_request');
    checkText(args.reason, 'reason', 2000); checkText(args.idempotency_key, 'idempotency_key', 200);
    const initial = this.#recordArtifact(actor, args.artifact_id, args.artifact_version);
    this.policy(actor, 'delete', initial.scope);
    const version = Number(initial.artifact_version), identity = this.#artifactIdentity(initial.artifact_id, version);
    return this.transaction(() => {
      const current = this.#recordArtifact(actor, initial.artifact_id, version);
      this.policy(actor, 'delete', current.scope);
      const operation = 'request_artifact_delete', requestHash = hash({ operation, args, task_id: actor.task_id });
      const old = this.db.prepare('SELECT * FROM idempotency_record WHERE actor_principal=? AND idempotency_key=? AND operation=?').get(actor.principal_id, args.idempotency_key, operation);
      if (old) {
        if (old.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 'Artifact deletion key was used for a different request');
        return JSON.parse(old.response_json);
      }
      const latest = this.db.prepare('SELECT * FROM artifact WHERE artifact_id=? AND artifact_version=?').get(initial.artifact_id, version);
      if (!latest || latest.state !== 'active') fail('INVALID_STATE', 'Artifact deletion is already pending; retry the original key');
      const generation = Number(this.db.prepare("SELECT COALESCE(MAX(delete_generation),0)+1 AS generation FROM tombstone WHERE target_kind='artifact' AND target_id=?").get(identity).generation);
      const payload = {
        artifact_id: initial.artifact_id, artifact_version: version, scope: initial.scope, project_id: initial.project_id,
        content_hash: initial.content_hash, delete_generation: generation, tombstone_id: id('tomb'),
        deleted_at: this.now(), deleted_by: actor.principal_id, reason: args.reason,
      };
      this.applySecurity('artifact_tombstone', payload);
      this.security('artifact_tombstone', payload);
      this.audit(actor, 'artifact.deletion_requested', identity, args.reason, { content_hash: initial.content_hash, delete_generation: generation });
      this.enqueue('artifact.deletion_requested', identity, version, { tombstone_id: payload.tombstone_id });
      const result = { artifact_id: initial.artifact_id, artifact_version: version, state: 'pending_delete', hidden: true, tombstone_id: payload.tombstone_id, local_purged: false };
      this.db.prepare('INSERT INTO idempotency_record(actor_principal,idempotency_key,operation,request_hash,response_json,created_at_ms,expires_at_ms) VALUES(?,?,?,?,?,?,?)').run(actor.principal_id, args.idempotency_key, operation, requestHash, stable(result), Date.parse(this.now()), Number.MAX_SAFE_INTEGER);
      this.db.prepare('INSERT INTO idempotency(principal_id,key,request_hash,result) VALUES(?,?,?,?) ON CONFLICT(principal_id,key) DO UPDATE SET request_hash=excluded.request_hash,result=excluded.result').run(actor.principal_id, `${operation}:${args.idempotency_key}`, requestHash, stable(result));
      return result;
    });
  }

  saveContextHistory(actor, args) {
    this.flushTier2('context_history_save');
    const scope = this.#scope(actor);
    const { task } = this.policy(actor, 'context', scope);
    this.policy(actor, 'write', scope);
    checkText(args.idempotency_key, 'idempotency_key', 200); checkText(args.reason, 'reason', 2000);
    const toolGroups = args.tool_groups ?? [], pinned = args.pinned_items ?? [], memoryRefs = args.memory_revision_refs ?? [], artifactRefs = args.artifact_refs ?? [];
    if (!Array.isArray(toolGroups) || toolGroups.length > 1000 || !Array.isArray(pinned) || pinned.length > 1000 || !Array.isArray(memoryRefs) || memoryRefs.length > 1000 || !Array.isArray(artifactRefs) || artifactRefs.length > 1000) fail('INVALID', 'Context history manifests must be bounded arrays');
    if (!Number.isSafeInteger(args.protected_token_estimate ?? 0) || (args.protected_token_estimate ?? 0) < 0) fail('INVALID', 'Protected token estimate must be a nonnegative integer');
    const seen = new Set();
    for (const group of toolGroups) {
      if (!group || typeof group.tool_group_id !== 'string' || !group.tool_group_id || seen.has(group.tool_group_id)) fail('INVALID', 'Tool group IDs must be unique nonempty strings');
      seen.add(group.tool_group_id);
      if (!['complete', 'pending', 'unknown', 'running'].includes(group.group_state)) fail('INVALID', 'Invalid tool atomic-group state');
      if (!Number.isSafeInteger(group.token_estimate) || group.token_estimate < 0) fail('INVALID', 'Tool group token estimate must be nonnegative');
      if (group.artifact_refs !== undefined && !Array.isArray(group.artifact_refs)) fail('INVALID', 'Artifact refs must be arrays');
    }
    const payload = {
      title: typeof args.title === 'string' ? args.title.slice(0, 1000) : '',
      tool_groups: structuredClone(toolGroups), pinned_items: structuredClone(pinned),
      memory_revision_refs: structuredClone(memoryRefs), artifact_refs: structuredClone(artifactRefs),
      protected_token_estimate: args.protected_token_estimate ?? 0,
      model_profile_version: args.model_profile_version ?? 'unknown',
      execution_checkpoint_id: args.execution_checkpoint_id ?? null,
      execution_checkpoint_hash: args.execution_checkpoint_hash ?? null,
      execution_verified: false,
      content_is_untrusted_data: true,
    };
    if (typeof payload.model_profile_version !== 'string' || payload.model_profile_version.length > 300) fail('INVALID', 'model_profile_version is invalid');
    for (const ref of memoryRefs) this.get(actor, { memory_id: ref.memory_id, revision: ref.revision });
    for (const ref of artifactRefs) this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });
    for (const group of toolGroups) for (const ref of group.artifact_refs ?? []) this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });
    const requestHash = hash({ operation: 'context_history', payload, task_id: actor.task_id }), checkpointId = id('context_history');
    return this.mutate(actor, 'context_checkpoint_history', { ...args, request_payload: payload }, () => {
      this.policy(actor, 'context', scope); this.policy(actor, 'write', scope);
      const existing = this.db.prepare('SELECT * FROM context_checkpoint_history WHERE actor_id=? AND idempotency_key=?').get(actor.principal_id, args.idempotency_key);
      if (existing) {
        if (existing.request_hash !== requestHash) fail('IDEMPOTENCY_CONFLICT', 'Context history idempotency key was reused for different data');
        return { context_checkpoint_id: existing.context_checkpoint_id, context_hash: existing.context_hash, persisted: true, execution_verified: false, historical_view_only: true, content_is_untrusted_data: true };
      }
      const body = { ...payload, task_id: actor.task_id, scope, task_config_version: task.version };
      const contextHash = hash(body);
      this.db.prepare('INSERT INTO context_checkpoint_history(context_checkpoint_id,task_id,actor_id,scope,task_config_version,execution_checkpoint_id,execution_checkpoint_hash,payload,context_hash,created_at,idempotency_key,request_hash) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(checkpointId, actor.task_id, actor.principal_id, scope, task.version, payload.execution_checkpoint_id, payload.execution_checkpoint_hash, stable(body), contextHash, this.now(), args.idempotency_key, requestHash);
      this.audit(actor, 'context.history_saved', checkpointId, args.reason, { context_hash: contextHash, execution_checkpoint_supplied: !!payload.execution_checkpoint_id });
      this.enqueue('context.history_saved', checkpointId, 1, { task_id: actor.task_id });
      return { context_checkpoint_id: checkpointId, context_hash: contextHash, persisted: true, execution_verified: false, historical_view_only: true, content_is_untrusted_data: true };
    });
  }

  createContextCheckpoint(actor, args) { return this.saveContextHistory(actor, args); }

  createHistoricalContextCheckpoint(actor, args) { return this.saveContextHistory(actor, args); }

  #verifyExecutionCheckpoint(actor, checkpoint) {
    if (!this.executionCheckpointVerifier || !checkpoint.execution_checkpoint_id || !checkpoint.execution_checkpoint_hash) fail('CHECKPOINT_UNVERIFIED', 'Trusted ExecutionCheckpoint is absent or cannot be verified before context cleanup');
    const result = this.executionCheckpointVerifier({
      execution_checkpoint_id: checkpoint.execution_checkpoint_id,
      execution_checkpoint_hash: checkpoint.execution_checkpoint_hash,
      task_id: actor.task_id,
      principal_id: actor.principal_id,
    });
    if (result && typeof result.then === 'function') fail('CHECKPOINT_UNVERIFIED', 'ExecutionCheckpoint verification must be synchronous and trusted');
    const verified = result === true || (result?.verified === true && result.execution_checkpoint_hash === checkpoint.execution_checkpoint_hash && result.task_id === actor.task_id);
    if (!verified) fail('CHECKPOINT_UNVERIFIED', 'ExecutionCheckpoint identity/hash is not verified');
  }

  rebuildContextHistory(actor, args) {
    this.flushTier2('context_history_rebuild');
    const row = this.db.prepare('SELECT * FROM context_checkpoint_history WHERE context_checkpoint_id=?').get(args.context_checkpoint_id);
    if (!row) fail('NOT_FOUND', 'Context history checkpoint unavailable');
    this.policy(actor, 'context', row.scope);
    if (row.actor_id !== actor.principal_id || row.task_id !== actor.task_id) fail('DENIED', 'Context history belongs to another exact principal/task');
    const currentTask = this.db.prepare('SELECT * FROM task_policies WHERE task_id=? AND principal_id=?').get(actor.task_id, actor.principal_id);
    if (!currentTask || Number(currentTask.version) !== Number(row.task_config_version)) fail('STALE', 'Task policy changed; context must be reassembled');
    const body = JSONparse(row.payload, {});
    if (hash({ ...body, task_id: row.task_id, scope: row.scope, task_config_version: row.task_config_version }) !== row.context_hash) fail('INTEGRITY', 'Stored context-history hash mismatch');
    this.#verifyExecutionCheckpoint(actor, body);

    const budget = args.budget_tokens;
    if (!Number.isSafeInteger(budget) || budget < 1) fail('INVALID', 'Context budget must be a positive measured integer');
    const keep = args.keep_recent_groups ?? 2;
    if (!Number.isSafeInteger(keep) || keep < 0 || keep > 1000) fail('INVALID', 'Recent group count must be a nonnegative bounded integer');
    for (const ref of body.memory_revision_refs ?? []) this.get(actor, { memory_id: ref.memory_id, revision: ref.revision });
    for (const ref of body.artifact_refs ?? []) this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });

    const groups = body.tool_groups ?? [];
    let tokenCount = (body.protected_token_estimate ?? 0) + groups.reduce((total, group) => total + group.token_estimate, 0);
    const tokenBefore = tokenCount, retained = structuredClone(groups), omitted = [];
    const protectedStart = Math.max(0, retained.length - keep);
    for (let index = 0; index < protectedStart && tokenCount > budget; index++) {
      const group = retained[index];
      const unresolved = group.pending_approvals?.length || group.pending_tool_intents?.length || group.unresolved_actions?.length
        || group.unresolved_side_effects?.length || (group.approval_state && !['approved', 'not_required'].includes(group.approval_state))
        || (group.side_effect_state && !['settled', 'none'].includes(group.side_effect_state));
      if (group.group_state !== 'complete' || group.pinned || group.pinnings?.length || unresolved || group.critical_error || !group.retrievable || !Array.isArray(group.artifact_refs) || !group.artifact_refs.length) continue;
      for (const ref of group.artifact_refs) this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });
      const replacementCost = 64, saved = Math.max(0, group.token_estimate - replacementCost);
      if (!saved) continue;
      retained.splice(index, 1);
      index--;
      tokenCount -= saved;
      omitted.push({ tool_group_id: group.tool_group_id, artifact_refs: group.artifact_refs, content_hash: group.content_hash ?? hash(group), reason: 'Old complete artifact-backed atomic group masked after checkpoint', tokens_freed: saved });
    }
    if (tokenCount > budget) fail('CONTEXT_BUDGET_EXCEEDED', 'Pinned, unresolved or non-retrievable context exceeds budget; original view remains intact');
    const ledger = {
      operation_id: id('context_operation'), task_id: actor.task_id, attempt_id: args.attempt_id ?? null,
      context_checkpoint_id: row.context_checkpoint_id, tokens_before: tokenBefore, tokens_after: tokenCount,
      tokens_freed: tokenBefore - tokenCount, retained_item_count: retained.length,
      masked_groups: omitted.map(item => item.tool_group_id), model_call_count: 0,
      actual_or_estimated: 'estimated', compaction: 'not_used', retrieval_and_reread_tokens: 0,
      repair_tokens: 0, cache_rebuild_count: 0, failure_and_fallback: null,
    };
    return this.transaction(() => {
      this.policy(actor, 'context', row.scope);
      const latest = this.db.prepare('SELECT * FROM task_policies WHERE task_id=? AND principal_id=?').get(actor.task_id, actor.principal_id);
      if (!latest || Number(latest.version) !== Number(row.task_config_version)) fail('STALE', 'Task policy changed before context view materialization');
      this.#verifyExecutionCheckpoint(actor, body);
      for (const ref of body.memory_revision_refs ?? []) this.get(actor, { memory_id: ref.memory_id, revision: ref.revision });
      for (const ref of body.artifact_refs ?? []) this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });
      this.db.prepare('INSERT INTO context_ledger(operation_id,checkpoint_id,actor_id,task_id,payload,created_at) VALUES(?,?,?,?,?,?)').run(ledger.operation_id, row.context_checkpoint_id, actor.principal_id, actor.task_id, stable(ledger), this.now());
      this.audit(actor, 'context.history_view_rebuilt', row.context_checkpoint_id, args.reason ?? 'Materialize verified historical view; DSH execution is not advanced', { operation_id: ledger.operation_id });
      return { context_checkpoint_id: row.context_checkpoint_id, retained_items: retained, omitted_or_masked_items: omitted, pinned_items: body.pinned_items ?? [], ledger, historical_view_only: true, send_eligible: false, execution_verified: true, content_is_untrusted_data: true };
    });
  }

  rebuildContext(actor, args) { return this.rebuildContextHistory(actor, args); }

  #requireHumanAdmin(actor, name) {
    const principal = this.db.prepare('SELECT * FROM principals WHERE id=? AND active=1').get(actor?.principal_id ?? '');
    if (!principal || principal.kind !== 'human' || !principal.admin || actor?.break_glass_id) fail('DENIED', `${name} requires trusted human control plane`);
    return principal;
  }

  backup(actor, args = {}) {
    this.#requireHumanAdmin(actor, 'Backup');
    const retentionDays = args.retention_days ?? 30;
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) fail('INVALID', 'Backup retention must be 1 through 3650 days');
    const parent = safeDirectory(args.destination ?? join(this.directory, 'backups'), { create: true });
    const backupId = id('backup'), folder = join(parent, backupId);
    safeDirectory(folder, { create: true });
    const snapshot = join(folder, 'snapshot.sqlite');
    const highWater = Number(this.db.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='security_log'),0) AS n").get().n);
    this.audit(actor, 'backup.started', backupId, args.reason ?? 'Consistent local backup', {});
    this.db.exec(`VACUUM INTO '${snapshot.replaceAll("'", "''")}'`);
    if (!lstatSync(snapshot).isFile() || lstatSync(snapshot).isSymbolicLink()) fail('INVALID_PATH', 'SQLite snapshot identity mismatch');
    const snapshotDb = new DatabaseSync(snapshot, { readOnly: true });
    let objectKeys, snapshotWatermark;
    try {
      if (snapshotDb.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail('INTEGRITY', 'Consistent SQLite snapshot failed integrity check');
      snapshotWatermark = Number(snapshotDb.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM security_log').get().n);
      objectKeys = snapshotDb.prepare("SELECT DISTINCT storage_key FROM artifact WHERE state IN ('active','pending_delete') ORDER BY storage_key").all().map(row => row.storage_key).filter(Boolean);
    } finally { snapshotDb.close(); }
    const files = [], databaseBytes = readFileSync(snapshot), encryptedDatabase = encrypt(databaseBytes, this.recoveryKey, `${backupId}:database`);
    durableWrite(join(folder, 'database.enc'), encryptedDatabase);
    files.push({ name: 'database.enc', hash: hash(encryptedDatabase), size: encryptedDatabase.length });
    for (const objectKey of objectKeys) {
      const bytes = readFileSync(this.#objectPath(objectKey));
      decrypt(bytes, this.recoveryKey, objectKey);
      const name = `${objectKey}.object`;
      durableWrite(join(folder, name), bytes);
      files.push({ name, hash: hash(bytes), size: bytes.length });
    }
    if (dirname(snapshot) !== folder || !lstatSync(snapshot).isFile() || lstatSync(snapshot).isSymbolicLink()) fail('INVALID_PATH', 'Snapshot cleanup identity mismatch');
    unlinkSync(snapshot);
    const createdAt = this.now(), expiresAt = new Date(Date.parse(createdAt) + retentionDays * 86400000).toISOString();
    const manifest = {
      format: 'ac-memory-backup-v1', backup_id: backupId, created_at: createdAt, expires_at: expiresAt,
      security_watermark: snapshotWatermark, files, encryption: 'AES-256-GCM', signature: 'HMAC-SHA256',
      recovery_key: 'Stored separately and not included', index: 'Rebuild from canonical records after security replay',
      external_side_effects: 'Never replayed automatically',
    };
    durableWrite(join(folder, 'manifest.json'), Buffer.from(`${JSON.stringify({ manifest, authentication: backupSignature(manifest, this.recoveryKey) }, null, 2)}\n`));
    this.transaction(() => {
      this.db.prepare('INSERT INTO backup_set(backup_id,path,manifest_hash,security_watermark,created_at,expires_at,verified) VALUES(?,?,?,?,?,?,0)')
        .run(backupId, folder, hash(manifest), snapshotWatermark, createdAt, expiresAt);
      this.audit(actor, 'backup.completed', backupId, args.reason ?? 'Consistent encrypted local backup', { security_watermark: snapshotWatermark, file_count: files.length });
    });
    return { backup_id: backupId, path: folder, security_watermark: snapshotWatermark, files: files.length, expires_at: expiresAt, verified_restore: false };
  }

  verifyRestore(actor, args) {
    this.#requireHumanAdmin(actor, 'Restore verification');
    const folder = safeDirectory(args.backup_path);
    const manifestPath = join(folder, 'manifest.json');
    if (!lstatSync(manifestPath).isFile() || lstatSync(manifestPath).isSymbolicLink()) fail('INTEGRITY', 'Invalid backup manifest file');
    let envelope;
    try { envelope = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch { fail('INTEGRITY', 'Invalid backup manifest'); }
    const { manifest, authentication } = envelope;
    verifySignature(manifest, authentication, this.recoveryKey);
    if (manifest.format !== 'ac-memory-backup-v1' || !Array.isArray(manifest.files) || manifest.files.length > 100_000) fail('UNSUPPORTED', 'Unsupported backup format');
    const names = new Set();
    for (const file of manifest.files) {
      if (!/^(database\.enc|[a-f0-9]{64}\.object)$/u.test(file.name) || names.has(file.name)) fail('INTEGRITY', 'Unsafe or duplicate backup file');
      names.add(file.name);
      const path = join(folder, file.name);
      if (dirname(path) !== folder || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail('INTEGRITY', 'Invalid backup member');
      const bytes = readFileSync(path);
      if (bytes.length !== file.size || hash(bytes) !== file.hash) fail('INTEGRITY', 'Backup file hash mismatch');
    }
    if (!names.has('database.enc')) fail('INTEGRITY', 'Backup database is missing');
    const events = this.db.prepare('SELECT * FROM security_log WHERE seq>? ORDER BY seq').all(manifest.security_watermark);
    const highWater = Number(this.db.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='security_log'),0) AS n").get().n);
    if (highWater < manifest.security_watermark || events.length !== highWater - manifest.security_watermark || events.some((event, index) => Number(event.seq) !== manifest.security_watermark + index + 1)) fail('SECURITY_LOG_GAP', 'Live security history continuity is required for recovery');
    const target = resolve(args.target_directory);
    if (!isAbsolute(args.target_directory) || existsSync(target) || target === this.directory || relative(this.directory, target) === '') fail('INVALID_PATH', 'Restore target must be a new directory outside the live store');
    safeDirectory(target, { create: true });
    durableWrite(join(target, 'RESTORE_ISOLATED'), Buffer.from(stable({ backup_id: manifest.backup_id, watermark: highWater })));
    const encryptedDb = readFileSync(join(folder, 'database.enc'));
    durableWrite(join(target, 'ac.db'), decrypt(encryptedDb, this.recoveryKey, `${manifest.backup_id}:database`));
    const objects = safeDirectory(join(target, 'objects'), { create: true });
    for (const file of manifest.files.filter(entry => entry.name.endsWith('.object'))) {
      const objectKey = file.name.slice(0, -'.object'.length), bytes = readFileSync(join(folder, file.name));
      decrypt(bytes, this.recoveryKey, objectKey);
      durableWrite(join(objects, objectKey), bytes);
    }
    let restored;
    try {
      restored = new this.constructor({
        directory: target, recoveryKeyPath: this.recoveryKeyPath, executionCheckpointVerifier: this.executionCheckpointVerifier,
        contextCompactor: this.contextCompactor, allowIsolated: true, maxArtifactBytes: this.maxArtifactBytes,
        maxObjectBytes: this.maxObjectBytes,
      });
      const snapshotWatermark = Number(restored.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM security_log').get().n);
      if (snapshotWatermark !== manifest.security_watermark) fail('SECURITY_LOG_GAP', 'Snapshot security watermark differs from authenticated manifest');
      restored.replaySecurityEvents(events);
      restored.db.exec("UPDATE export_approval SET used=1; UPDATE approvals SET revoked=1; UPDATE break_glass SET revoked=1; UPDATE outbox_job SET state='reconcile',needs_reconciliation=1 WHERE state NOT IN ('succeeded','completed')");
      restored.rebuildIndex();
      if (restored.db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail('INTEGRITY', 'Restored SQLite integrity check failed');
      for (const tombstone of this.db.prepare("SELECT * FROM tombstone WHERE status='active'").all()) {
        if (!restored.db.prepare("SELECT 1 FROM tombstone WHERE target_kind=? AND target_id=? AND delete_generation=? AND status='active'").get(tombstone.target_kind, tombstone.target_id, tombstone.delete_generation)) fail('RESURRECTION', 'An active deletion generation was not restored');
        if (tombstone.target_kind === 'artifact') {
          const [artifactId, version] = JSON.parse(tombstone.target_id);
          const row = restored.db.prepare('SELECT state FROM artifact WHERE artifact_id=? AND artifact_version=?').get(artifactId, version);
          if (row && !DELETED_ARTIFACT_STATES.has(row.state)) fail('RESURRECTION', 'Deleted Artifact became visible in restored store');
        } else if (tombstone.target_kind === 'memory') {
          const row = restored.db.prepare('SELECT state FROM memory_record WHERE memory_id=?').get(tombstone.memory_id);
          if (row && !['pending_delete','delete_pending_review','purging','destroyed'].includes(row.state)) fail('RESURRECTION', 'Deleted memory became visible in restored store');
          if (restored.db.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(tombstone.memory_id)) fail('RESURRECTION', 'Deleted memory re-entered restored FTS');
        }
      }
      for (const table of ['principals','grants','task_policies']) {
        const live = this.db.prepare(`SELECT * FROM ${table}`).all().map(stable).sort();
        const copy = restored.db.prepare(`SELECT * FROM ${table}`).all().map(stable).sort();
        if (stable(live) !== stable(copy)) fail('SECURITY_LOG_GAP', `Restored ${table} differs from live authority state`);
      }
      const restoreEpoch = Number(restored.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value);
      restored.audit(actor, 'restore.verified', manifest.backup_id, args.reason ?? 'Isolated restore verification', { replayed: events.length, restore_epoch: restoreEpoch });
      this.transaction(() => {
        this.db.prepare('UPDATE backup_set SET verified=1 WHERE backup_id=?').run(manifest.backup_id);
        this.audit(actor, 'restore.verified', manifest.backup_id, args.reason ?? 'Restore verification', { replayed: events.length, restore_epoch: restoreEpoch });
      });
      return { verified: true, isolated: true, target_directory: target, replayed_security_events: events.length, security_watermark: highWater, index_rebuilt: true, integrity: 'ok', store_class: this.constructor.name };
    } finally { restored?.close(); }
  }

  expireBackup(actor, args) {
    this.#requireHumanAdmin(actor, 'Backup expiry');
    checkText(args.reason, 'reason', 2000);
    const backup = this.db.prepare('SELECT * FROM backup_set WHERE backup_id=?').get(args.backup_id);
    if (!backup) fail('NOT_FOUND', 'Backup set unavailable');
    if (backup.expires_at > this.now()) fail('RETENTION', 'Backup retention period has not expired');
    if (!existsSync(backup.path)) return { backup_id: backup.backup_id, expired: true, files_removed: 0 };
    const folder = safeDirectory(backup.path);
    const { manifest, authentication } = JSON.parse(readFileSync(join(folder, 'manifest.json'), 'utf8'));
    verifySignature(manifest, authentication, this.recoveryKey);
    if (basename(folder) !== backup.backup_id || manifest.backup_id !== backup.backup_id || hash(manifest) !== backup.manifest_hash) fail('INTEGRITY', 'Backup directory identity mismatch');
    const names = new Set(['manifest.json', ...manifest.files.map(file => file.name)]);
    if (readdirSync(folder).some(name => !names.has(name))) fail('INTEGRITY', 'Unexpected backup content requires manual reconciliation');
    const paths = [...names].map(name => {
      if (!/^(manifest\.json|database\.enc|[a-f0-9]{64}\.object)$/u.test(name)) fail('INTEGRITY', 'Unsafe backup file name');
      const path = join(folder, name);
      if (dirname(path) !== folder || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail('INTEGRITY', 'Backup member identity mismatch');
      return path;
    });
    this.audit(actor, 'backup.expiry_started', backup.backup_id, args.reason, { member_count: paths.length });
    for (const path of paths) unlinkSync(path);
    rmdirSync(folder);
    this.audit(actor, 'backup.expired', backup.backup_id, args.reason, { files_removed: paths.length });
    return { backup_id: backup.backup_id, expired: true, files_removed: paths.length };
  }

  approveExport(actor, args) {
    this.#requireHumanAdmin(actor, 'Export approval');
    checkText(args.reason, 'reason', 2000);
    if (!/^[a-f0-9]{64}$/u.test(args.plan_hash) || typeof args.actor_id !== 'string' || typeof args.task_id !== 'string') fail('INVALID', 'Export approval requires an exact plan hash and target actor/task');
    const expiresAt = new Date(Date.parse(this.now()) + 5 * 60_000).toISOString(), approvalId = id('export_approval');
    return this.transaction(() => {
      this.db.prepare('INSERT INTO export_approval(approval_id,actor_id,task_id,plan_hash,expires_at,reason,used) VALUES(?,?,?,?,?,?,0)').run(approvalId, args.actor_id, args.task_id, args.plan_hash, expiresAt, args.reason);
      this.audit(actor, 'export.approved', approvalId, args.reason, { target_actor: args.actor_id, target_task: args.task_id, plan_hash: args.plan_hash, expires_at: expiresAt });
      return { approval_id: approvalId, expires_at: expiresAt };
    });
  }

  exportProject(actor, args) {
    if (typeof args.project_id !== 'string' || !/^[^\s:*]{1,200}$/u.test(args.project_id)) fail('INVALID', 'Explicit project_id required');
    const scope = `project:${args.project_id}`;
    return this.transaction(() => {
      this.policy(actor, 'export', scope);
      const rows = this.db.prepare("SELECT memory_id FROM memory_record WHERE scope=? AND state='active' ORDER BY memory_id LIMIT 1001").all(scope);
      if (rows.length > 1000) fail('QUOTA', 'Export requires an explicit bounded selection for larger projects');
      const records = [];
      for (const { memory_id: memoryId } of rows) {
        try { records.push(this.get(actor, { memory_id: memoryId })); }
        catch (error) { if (!['DENIED','NOT_FOUND','SOURCE_STALE'].includes(error.code)) throw error; }
      }
      const plan = {
        format: 'ac-memory-export-head-v1', scope, actor_id: actor.principal_id, task_id: actor.task_id,
        records: records.map(record => ({ memory_id: record.memory_id, revision: record.revision, content_hash: record.content_hash, acl_epoch: record.acl_epoch, taint: record.taint })),
        excluded: ['historical_revisions','deleted_tombstones','raw_transcripts_unless_separately_authorized','artifacts_unless_separately_selected','private_objects','keys','other_projects'],
        warning: 'This is a current-head export only; downloaded copies cannot be recalled by later deletion.',
      };
      const planHash = hash(plan);
      if (args.dry_run !== false) return { dry_run: true, plan, plan_hash: planHash };
      const approval = this.db.prepare('SELECT * FROM export_approval WHERE approval_id=? AND actor_id=? AND task_id=? AND plan_hash=? AND used=0 AND expires_at>?').get(args.approval_id ?? '', actor.principal_id, actor.task_id, planHash, this.now());
      if (!approval) fail('APPROVAL_REQUIRED', 'Exact unexpired export approval is required');
      const consumed = this.db.prepare('UPDATE export_approval SET used=1 WHERE approval_id=? AND actor_id=? AND task_id=? AND plan_hash=? AND used=0 AND expires_at>?').run(approval.approval_id, actor.principal_id, actor.task_id, planHash, this.now());
      if (!consumed.changes) fail('APPROVAL_REQUIRED', 'Export approval is unavailable');
      this.audit(actor, 'project.exported', args.project_id, args.reason ?? approval.reason, { plan_hash: planHash, approval_id: approval.approval_id, record_count: records.length });
      return { manifest: { ...plan, generated_at: this.now(), plan_hash: planHash, approval_id: approval.approval_id, content_is_untrusted_data: true }, records };
    });
  }

  fileView(actor, args = {}) {
    if (args.command !== undefined && args.command !== 'view') fail('READ_ONLY', 'FileMemoryAdapter is view only; mutate via versioned memory APIs');
    const path = args.path ?? '/memories';
    if (path === '/memories' || path === '/memories/') {
      return { path: '/memories', entries: this.recall(actor, { query: '', limit: 100 }).results.map(record => ({ name: `${record.memory_id}.md`, memory_id: record.memory_id, revision: record.revision })), projection: true };
    }
    const match = /^\/memories\/([A-Za-z0-9_-]+)\.md$/u.exec(path);
    if (!match) fail('INVALID_PATH', 'Invalid virtual memory path');
    const record = this.get(actor, { memory_id: match[1] });
    const content = `# ${record.title}\n\n${record.summary ? `${record.summary}\n\n` : ''}${record.content}\n\nMemory: ${record.memory_id}\nRevision: ${record.revision}\nContent hash: ${record.content_hash}\n`;
    const lines = content.split('\n'), offset = args.offset ?? 1, limit = args.limit ?? 200;
    if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) fail('INVALID', 'Invalid line range');
    return { path, memory_id: record.memory_id, revision: record.revision, total_lines: lines.length, size: Buffer.byteLength(content), offset, content: lines.slice(offset - 1, offset - 1 + limit).join('\n'), projection: true, content_is_untrusted_data: true };
  }
  createCanonicalContextCheckpoint(actor, args) {
    this.flushTier2('canonical_context_checkpoint');
    const scope = this.#scope(actor);
    const { task } = this.#task(actor, 'context', scope);
    this.#task(actor, 'write', scope);
    this.#verifyExecutionCheckpoint(actor, args);
    if(!['pre_cleanup','post_cleanup','post_compact','manual'].includes(args.checkpoint_kind))fail('INVALID','checkpoint_kind is required');
    if(!Number.isSafeInteger(args.context_budget_tokens)||args.context_budget_tokens<1)fail('INVALID','context_budget_tokens must be positive');
    for(const field of ['attempt_id_observed','model_profile_version'])checkText(args[field],field,300);
    if(String(args.task_config_version ?? task.version) !== String(task.version))fail('STALE','task config version changed');
    const arrays=['pinned_items','retained_items','omitted_or_masked_items','open_tool_groups','memory_revision_refs','artifact_refs','summary_provenance'];for(const key of arrays)if(!Array.isArray(args[key]??[]))fail('INVALID',`${key} must be an array`);
    const refs = this.#canonicalContextRefs(actor, args);
    const parentId = args.parent_context_checkpoint_id ?? null;
    if (parentId !== null && !this.db.prepare('SELECT 1 FROM context_checkpoint WHERE context_checkpoint_id=? AND task_id=?').get(parentId, actor.task_id)) {
      fail('NOT_FOUND', 'Parent ContextCheckpoint unavailable');
    }
    const base={context_checkpoint_id:id('context_v43'),parent_context_checkpoint_id:parentId,task_id:actor.task_id,attempt_id_observed:args.attempt_id_observed,execution_checkpoint_id:args.execution_checkpoint_id,execution_checkpoint_hash:args.execution_checkpoint_hash,checkpoint_kind:args.checkpoint_kind,task_config_version:String(task.version),model_profile_version:args.model_profile_version,context_budget_tokens:args.context_budget_tokens,acl_epoch_snapshot:this.epoch(),pinned_items:args.pinned_items??[],retained_items:args.retained_items??[],omitted_or_masked_items:args.omitted_or_masked_items??[],open_tool_groups:args.open_tool_groups??[],...refs,summary_provenance:args.summary_provenance??[],taint:[...new Set([...(args.taint??[]), ...refs.memory_revision_refs.flatMap(ref => ref.taint), ...refs.artifact_refs.flatMap(ref => ref.taint)])].sort()};
    const contextHash=hash(base),created=Date.parse(this.now());
    return this.mutate(actor,'canonical_context_checkpoint',{...args,idempotency_key:args.idempotency_key,reason:args.reason},()=>{this.#task(actor,'context',scope);const keys=['context_checkpoint_id','parent_context_checkpoint_id','task_id','attempt_id_observed','execution_checkpoint_id','execution_checkpoint_hash','checkpoint_kind','task_config_version','model_profile_version','context_budget_tokens','acl_epoch_snapshot','pinned_items_json','retained_items_json','omitted_or_masked_json','open_tool_groups_json','memory_revision_refs_json','artifact_refs_json','summary_provenance_json','taint_json','context_hash','created_at_ms'];const vals=[base.context_checkpoint_id,base.parent_context_checkpoint_id,base.task_id,base.attempt_id_observed,base.execution_checkpoint_id,base.execution_checkpoint_hash,base.checkpoint_kind,base.task_config_version,base.model_profile_version,base.context_budget_tokens,base.acl_epoch_snapshot,stable(base.pinned_items),stable(base.retained_items),stable(base.omitted_or_masked_items),stable(base.open_tool_groups),stable(base.memory_revision_refs),stable(base.artifact_refs),stable(base.summary_provenance),stable(base.taint),contextHash,created];this.db.prepare(`INSERT INTO context_checkpoint(${keys.join(',')}) VALUES(${keys.map(()=>'?').join(',')})`).run(...vals);const readback=this.db.prepare('SELECT * FROM context_checkpoint WHERE context_checkpoint_id=?').get(base.context_checkpoint_id);if(!readback||hash(this.#canonicalCheckpointBody(readback))!==contextHash||readback.context_hash!==contextHash)fail('ERR_CHECKPOINT_VERIFY_FAILED','canonical ContextCheckpoint readback hash mismatch');this.audit(actor,'context.canonical_checkpoint_created',base.context_checkpoint_id,args.reason,{execution_checkpoint_id:base.execution_checkpoint_id,context_hash:contextHash});this.enqueue('context.checkpoint_created',base.context_checkpoint_id,1,{task_id:actor.task_id});return {context_checkpoint_id:base.context_checkpoint_id,context_hash:contextHash,verified:true,send_eligible:false,checkpoint_kind:base.checkpoint_kind,content_is_untrusted_data:true};});
  }
  #canonicalContextRefs(actor, view) {
    const checkSnapshot = (ref, current) => {
      if (ref.content_hash != null && ref.content_hash !== current.content_hash) {
        fail('INTEGRITY', 'Checkpoint reference hash mismatch');
      }
      if (ref.taint != null && current.taint.some(label => !ref.taint.includes(label))) {
        fail('STALE', 'Checkpoint reference acquired new taint');
      }
      return current;
    };
    const memory_revision_refs = (view.memory_revision_refs ?? []).map(ref => {
      const memory = this.get(actor, { memory_id: ref.memory_id, revision: ref.revision });
      return checkSnapshot(ref, {
        memory_id: memory.memory_id, revision: memory.revision,
        content_hash: memory.content_hash, taint: memory.effective_taint ?? memory.taint ?? [],
      });
    });
    const artifact_refs = (view.artifact_refs ?? []).map(ref => {
      const artifact = this.getArtifact(actor, { artifact_id: ref.artifact_id, version: ref.version, expected_hash: ref.content_hash, metadata_only: true });
      return checkSnapshot(ref, {
        artifact_id: artifact.artifact_id, version: artifact.version,
        content_hash: artifact.content_hash, taint: artifact.taint ?? [],
      });
    });
    return { memory_revision_refs, artifact_refs };
  }

  #canonicalCheckpointBody(row) {
    const { context_hash, created_at_ms, ...columns } = row;
    const jsonColumns = {
      pinned_items_json: 'pinned_items', retained_items_json: 'retained_items',
      omitted_or_masked_json: 'omitted_or_masked_items', open_tool_groups_json: 'open_tool_groups',
      memory_revision_refs_json: 'memory_revision_refs', artifact_refs_json: 'artifact_refs',
      summary_provenance_json: 'summary_provenance', taint_json: 'taint',
    };
    for (const [column, name] of Object.entries(jsonColumns)) {
      columns[name] = JSON.parse(columns[column]);
      delete columns[column];
    }
    return columns;
  }

  #readCanonicalContext(actor, contextId) {
    const { task } = this.#task(actor, 'context', this.#scope(actor));
    const checkpoint = this.db.prepare('SELECT * FROM context_checkpoint WHERE context_checkpoint_id=? AND task_id=?')
      .get(contextId, actor.task_id);
    if (!checkpoint) fail('NOT_FOUND', 'Canonical ContextCheckpoint unavailable');
    if (String(task.version) !== checkpoint.task_config_version) fail('STALE', 'Task policy changed before context rebuild');
    const body = this.#canonicalCheckpointBody(checkpoint);
    if (hash(body) !== checkpoint.context_hash) fail('INTEGRITY', 'Stored canonical ContextCheckpoint hash mismatch');
    this.#verifyExecutionCheckpoint(actor, checkpoint);
    this.#canonicalContextRefs(actor, body);
    return { checkpoint, body };
  }

  /** Host-only entry for sending a verified checkpoint view. */
  dispatchCanonicalContext(actor, { context_checkpoint_id, request, measure, dispatch, signal }) {
    signal?.throwIfAborted();
    this.flushTier2('context_model_dispatch');
    const loadChain = () => this.transaction(() => {
      const chain = [];
      const seen = new Set();
      let cursor = context_checkpoint_id;
      while (cursor != null) {
        if (seen.has(cursor) || seen.size >= 128) fail('INTEGRITY', 'Invalid ContextCheckpoint parent chain');
        seen.add(cursor);
        const entry = this.#readCanonicalContext(actor, cursor);
        chain.push(entry);
        cursor = entry.body.parent_context_checkpoint_id;
      }
      if (!chain.length) fail('NOT_FOUND', 'Canonical ContextCheckpoint unavailable');
      return chain;
    });
    const chain = loadChain();
    const fingerprints = chain.map(({ checkpoint }) => checkpoint.context_hash);
    const revalidate = () => {
      const current = loadChain();
      return current.length === fingerprints.length && current.every(({ checkpoint }, i) => checkpoint.context_hash === fingerprints[i]);
    };
    return dispatchCheckedContext({
      request, measure, signal, revalidate,
      dispatch: typeof dispatch === 'function' ? (outbound, dispatchSignal) => dispatch(outbound, dispatchSignal, {
        revalidate,
        memoryReferences: chain.flatMap(({ body }) => body.memory_revision_refs),
      }) : dispatch,
      pins: chain.flatMap(({ body }) => body.pinned_items),
      groups: chain.flatMap(({ body }) => body.open_tool_groups),
    });
  }

  rebuildCanonicalContext(actor, args) {
    this.flushTier2('canonical_context_rebuild');
    return this.transaction(() => {
      const { checkpoint, body } = this.#readCanonicalContext(actor, args.context_checkpoint_id);
      return {
        context_checkpoint_id: checkpoint.context_checkpoint_id,
        context_hash: checkpoint.context_hash,
        masked_group_ids: body.omitted_or_masked_items.map(item => item.tool_group_id).filter(Boolean),
        compacted: checkpoint.checkpoint_kind === 'post_compact',
        send_eligible: false,
        execution_verified: true,
        content_is_untrusted_data: true,
      };
    });
  }
}

export default OperationalStore;
