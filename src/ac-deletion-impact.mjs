import { hash } from './core.mjs';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function requireId(value) {
  if (typeof value !== 'string' || !idPattern.test(value)) fail('INVALID_DELETION', 'An exact record ID is required');
  return value;
}

/** Trusted memory-host API for expiring, version-bound memory deletion previews. */
export function createDeletionImpactService(store, { authorize = () => false, verifyExternalInventory = () => null } = {}) {
  const { db } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS ac_memory_deletion_preview (
    plan_hash TEXT PRIMARY KEY, memory_id TEXT NOT NULL, principal_id TEXT NOT NULL, task_id TEXT NOT NULL,
    scope TEXT NOT NULL, expires_at TEXT NOT NULL, request_hash TEXT, result_json TEXT
  ) STRICT`);
  const has = name => !!db.prepare('SELECT 1 FROM main.sqlite_schema WHERE name=?').get(name);
  const count = (sql, ...args) => db.prepare(sql).get(...args).count;
  const exactMemory = db.prepare('SELECT * FROM memory_record WHERE memory_id=?');
  const exactTombstone = db.prepare("SELECT tombstone_id FROM tombstone WHERE memory_id=? AND status='active' ORDER BY delete_generation DESC LIMIT 1");
  const supported = amount => ({ status: 'observed', count: amount });
  const unknown = () => ({ status: 'unknown', count: null });

  function inventory(actor, memoryId) {
    if (actor?.break_glass_id) fail('DENIED', 'Emergency read access does not permit deletion');
    const row = exactMemory.get(memoryId);
    store.authorize(actor, row, 'delete');
    if (exactTombstone.get(memoryId)) fail('DELETION_UNAVAILABLE', 'Record already has an active deletion');
    if (authorize({ action: 'preview', actor, scope: row.scope, memoryId }) !== true) fail('DENIED', 'Impact preview is unavailable');
    const revision = row.head_revision;
    const contentHash = revision === null ? null : db.prepare('SELECT content_hash FROM memory_revision WHERE memory_id=? AND revision_no=?')
      .get(memoryId, revision)?.content_hash;
    if (revision !== null && !contentHash) fail('INTEGRITY', 'Memory head is unavailable');
    const broadImpact = authorize({ action: 'inspect_related_counts', actor, scope: row.scope, memoryId }) === true;
    const linkCount = broadImpact ? supported(count(`SELECT COUNT(*) AS count FROM (
      SELECT derived_memory_id AS id FROM memory_source_closure WHERE ancestor_source_kind='memory' AND ancestor_source_id=?
      UNION SELECT child_id AS id FROM dependency WHERE parent_id=?
    )`, memoryId, memoryId)) : unknown();
    const shares = broadImpact && has('release_snapshot') ? supported(count(`SELECT COUNT(*) AS count FROM release_snapshot
      WHERE source_memory_id=? AND status='active'`, memoryId)) : unknown();
    const checkpoints = broadImpact && has('context_checkpoint') && has('context_checkpoint_history') ? supported(count(`SELECT COUNT(*) AS count FROM (
      SELECT c.context_checkpoint_id AS id FROM context_checkpoint c, json_each(c.memory_revision_refs_json) r WHERE json_extract(r.value,'$.memory_id')=?
      UNION SELECT c.context_checkpoint_id AS id FROM context_checkpoint_history c, json_each(c.payload,'$.memory_revision_refs') r
        WHERE json_extract(r.value,'$.memory_id')=?
    )`, memoryId, memoryId)) : unknown();
    const external = broadImpact ? verifyExternalInventory({ actor, memoryId, revision, contentHash }) : null;
    const provider = Number.isSafeInteger(external?.providerTargets) && external.providerTargets >= 0 ? supported(external.providerTargets) : unknown();
    const backups = Number.isSafeInteger(external?.backupCopies) && external.backupCopies >= 0 ? supported(external.backupCopies) : unknown();
    const applicable = count('SELECT COUNT(*) AS count FROM retention_hold WHERE memory_id=? AND expires_at>?', memoryId, store.now());
    return { memoryId, revision, contentHash: contentHash ?? null, recordState: row.state, scope: row.scope,
      policyEpoch: store.epoch(), affected: {
        versions: supported(count('SELECT COUNT(*) AS count FROM memory_revision WHERE memory_id=?', memoryId)),
        index: supported(count('SELECT COUNT(*) AS count FROM memory_fts WHERE memory_id=?', memoryId)),
        derived: linkCount, shares, checkpoints, provider, backups, retention: supported(applicable),
        artifacts: unknown(), cache: unknown(), messages: unknown(), signedUrls: unknown(),
      } };
  }
  function attestation(actor, inventoryRecord, expiresAt) {
    return hash({ format: 'ac-deletion-impact-v1', actor: actor.principal_id, task: actor.task_id, expiresAt, inventory: inventoryRecord });
  }
  return Object.freeze({
    preview(actor, { memoryId }) {
      requireId(memoryId);
      return store.transaction(() => {
        const record = inventory(actor, memoryId);
        const expiresAt = new Date(Date.parse(store.now()) + 300_000).toISOString();
        const planHash = attestation(actor, record, expiresAt);
        db.prepare(`INSERT OR IGNORE INTO ac_memory_deletion_preview(plan_hash,memory_id,principal_id,task_id,scope,expires_at)
          VALUES(?,?,?,?,?,?)`).run(planHash, memoryId, actor.principal_id, actor.task_id, record.scope, expiresAt);
        store.audit(actor, 'deletion.impact_prepared', memoryId, 'Prepared redacted deletion impact', { plan_hash: planHash, expires_at: expiresAt });
        return { ...record, expiresAt, planHash };
      });
    },
    request(actor, { memoryId, expiresAt, planHash, reason, idempotencyKey }) {
      requireId(memoryId);
      const timestamp = Date.parse(expiresAt);
      if (!Number.isFinite(timestamp) || new Date(timestamp).toISOString() !== expiresAt || typeof planHash !== 'string' ||
          !/^[a-f0-9]{64}$/.test(planHash) || typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 512) {
        fail('INVALID_DELETION', 'An exact preview, expiry and reason are required');
      }
      requireId(idempotencyKey);
      store.flushTier2?.('deletion_impact');
      return store.transaction(() => {
        const saved = db.prepare('SELECT * FROM ac_memory_deletion_preview WHERE plan_hash=?').get(planHash);
        const at = Date.parse(store.now());
        if (!saved || saved.principal_id !== actor?.principal_id || saved.task_id !== actor.task_id || saved.memory_id !== memoryId ||
          saved.expires_at !== expiresAt || timestamp <= at || timestamp - at > 300_000) {
          fail('DELETION_PREVIEW_STALE', 'Deletion preview is unavailable or expired');
        }
        if (authorize({ action: 'request', actor, memoryId, scope: saved.scope, planHash }) !== true) fail('DENIED', 'Deletion request is unavailable');
        const requestHash = hash({ memoryId, reason, idempotencyKey });
        if (saved.request_hash) {
          if (saved.request_hash !== requestHash) fail('CONFLICT', 'Deletion preview was already used');
          const result = JSON.parse(saved.result_json);
          store.deletionStatus(actor, { memory_id: memoryId });
          if (exactTombstone.get(memoryId)?.tombstone_id !== result.tombstone_id) {
            fail('DELETION_UNAVAILABLE', 'Deletion needs reconciliation');
          }
          return result;
        }
        const record = inventory(actor, memoryId);
        if (attestation(actor, record, expiresAt) !== planHash) fail('DELETION_PREVIEW_STALE', 'Deletion impact changed');
        const result = store.requestDelete(actor, { memory_id: memoryId, reason, idempotency_key: idempotencyKey });
        db.prepare('UPDATE ac_memory_deletion_preview SET request_hash=?,result_json=? WHERE plan_hash=?')
          .run(requestHash, JSON.stringify(result), planHash);
        store.audit(actor, 'deletion.impact_confirmed', memoryId, reason, { plan_hash: planHash, tombstone_id: result.tombstone_id });
        return result;
      });
    },
  });
}
