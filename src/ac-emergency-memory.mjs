import { hash } from './core.mjs';

const identity = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const failed = (code, message) => { throw Object.assign(new Error(message), { code }); };
const id = (value, name) => {
  if (typeof value !== 'string' || !identity.test(value)) failed('INVALID_BREAK_GLASS', `Invalid ${name}`);
  return value;
};
const note = (value, name) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 512) failed('INVALID_BREAK_GLASS', `Invalid ${name}`);
  return value;
};
const allowedFields = new Set(['memory_id', 'revision', 'title', 'summary', 'content', 'state', 'content_hash']);

/** Trusted host interface for one short, audited emergency session over the memory authority. */
export function createEmergencyMemoryAccess(store, { authorize = () => false, verifyStepUp = () => false } = {}) {
  const { db } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_memory_emergency_session (
      grant_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, task_id TEXT NOT NULL, ticket TEXT NOT NULL,
      scope TEXT NOT NULL CHECK(json_valid(scope)), created_at TEXT NOT NULL, closed_at TEXT, close_reason TEXT,
      FOREIGN KEY(grant_id) REFERENCES break_glass(grant_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_memory_emergency_proof (
      proof_hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES ac_memory_emergency_session(grant_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_memory_emergency_review (
      grant_id TEXT PRIMARY KEY REFERENCES ac_memory_emergency_session(grant_id), reviewed_by TEXT NOT NULL,
      disposition TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL
    ) STRICT;
  `);
  const lookup = db.prepare(`SELECT s.*,b.expires_at,b.revoked FROM ac_memory_emergency_session s
    JOIN break_glass b USING(grant_id) WHERE s.grant_id=?`);
  function guard(action, actor, scope) {
    const principalId = id(actor?.principal_id, 'principal');
    const principal = db.prepare("SELECT id FROM principals WHERE id=? AND kind='human' AND admin=1 AND active=1").get(principalId);
    if (!principal || actor.break_glass_id || authorize({ action, actor, scope }) !== true) failed('DENIED', 'Emergency access is unavailable');
    return principalId;
  }
  function select(grantId) {
    const row = lookup.get(id(grantId, 'grant ID'));
    if (!row) failed('DENIED', 'Emergency access is unavailable');
    return row;
  }
  return Object.freeze({
    issue(actor, input) {
      return store.transaction(() => {
        const taskId = id(actor?.task_id, 'task');
        const reason = note(input.reason, 'incident reason');
        const ticket = id(input.ticket, 'incident reference');
        const proofRef = id(input.proofRef, 'step-up reference');
        if (!Array.isArray(input.objects) || input.objects.length < 1 || input.objects.length > 10) {
          failed('INVALID_BREAK_GLASS', 'Select a bounded set of exact memory revisions');
        }
        const unique = new Set();
        const scope = input.objects.map(item => {
          const memoryId = id(item.memoryId, 'memory ID');
          if (!Number.isSafeInteger(item.revision) || item.revision < 1 || unique.has(memoryId) ||
              !Array.isArray(item.fields) || !item.fields.length || item.fields.length > allowedFields.size ||
              item.fields.some(name => !allowedFields.has(name))) failed('INVALID_BREAK_GLASS', 'Invalid emergency field scope');
          unique.add(memoryId);
          return { memoryId, revision: item.revision, fields: [...new Set(item.fields)].sort() };
        });
        const ttl = input.ttlMs;
        if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 900_000) failed('INVALID_BREAK_GLASS', 'Invalid emergency session duration');
        const expiresAt = new Date(Date.parse(store.now()) + ttl).toISOString();
        const principalId = guard('issue', actor, { taskId, ticket, scope, expiresAt });
        const requestHash = hash({ principalId, taskId, ticket, scope, ttl, reason });
        const proofHash = hash(proofRef);
        if (db.prepare('SELECT 1 FROM ac_memory_emergency_proof WHERE proof_hash=?').get(proofHash) ||
            verifyStepUp({ actor, proofRef, requestHash }) !== true) failed('DENIED', 'Verified unused step-up authentication is required');
        const issued = store.issueBreakGlass({ principal_id: principalId, task_id: taskId,
          object_ids: scope.map(item => item.memoryId), expires_at: expiresAt, enhanced_auth: true, reason, ticket });
        db.prepare('INSERT INTO ac_memory_emergency_session VALUES(?,?,?,?,?,?,NULL,NULL)')
          .run(issued.grant_id, principalId, taskId, ticket, JSON.stringify(scope), store.now());
        db.prepare('INSERT INTO ac_memory_emergency_proof VALUES(?,?)').run(proofHash, issued.grant_id);
        return { grantId: issued.grant_id, expiresAt, banner: '紧急只读访问', requiresReview: true };
      });
    },
    read(actor, { grantId, memoryId, revision }) {
      return store.transaction(() => {
        const row = select(grantId);
        const operator = guard('read', actor, { grantId, memoryId, revision, taskId: row.task_id });
        const scope = JSON.parse(row.scope).find(item => item.memoryId === memoryId && item.revision === revision);
        if (!scope || row.principal_id !== operator || actor.task_id !== row.task_id || row.revoked || row.closed_at || row.expires_at <= store.now()) {
          failed('DENIED', 'Emergency access is unavailable');
        }
        const record = store.get({ principal_id: operator, task_id: row.task_id, break_glass_id: grantId }, { memory_id: memoryId, revision });
        store.audit(actor, 'break_glass_fields_disclosed', memoryId, 'Scoped emergency read', {
          grant_id: grantId, revision, fields: scope.fields, ticket: row.ticket,
        });
        return { banner: '紧急只读访问', expiresAt: row.expires_at, record: Object.fromEntries(scope.fields
          .filter(name => Object.hasOwn(record, name)).map(name => [name, record[name]])) };
      });
    },
    revoke(actor, { grantId, reason }) {
      return store.transaction(() => {
        const row = select(grantId);
        guard('revoke', actor, { grantId, taskId: row.task_id });
        const closeReason = note(reason, 'revocation reason');
        if (!row.closed_at) {
          db.prepare('UPDATE break_glass SET revoked=1 WHERE grant_id=?').run(grantId);
          db.prepare('UPDATE ac_memory_emergency_session SET closed_at=?,close_reason=? WHERE grant_id=?').run(store.now(), closeReason, grantId);
          store.audit(actor, 'break_glass_revoked', grantId, closeReason, { ticket: row.ticket });
        }
        return { revoked: true, requiresReview: true };
      });
    },
    review(actor, { grantId, disposition, reason }) {
      return store.transaction(() => {
        const row = select(grantId);
        const reviewer = guard('review', actor, { grantId, taskId: row.task_id });
        if (reviewer === row.principal_id || (!row.revoked && row.expires_at > store.now())) {
          failed('STATE', 'Review requires an independent administrator and a closed session');
        }
        if (!['confirmed', 'follow_up_required'].includes(disposition)) failed('INVALID_BREAK_GLASS', 'Invalid review disposition');
        const explanation = note(reason, 'review reason');
        if (db.prepare('SELECT 1 FROM ac_memory_emergency_review WHERE grant_id=?').get(grantId)) failed('CONFLICT', 'Review already recorded');
        db.prepare('INSERT INTO ac_memory_emergency_review VALUES(?,?,?,?,?)').run(grantId, reviewer, disposition, explanation, store.now());
        store.audit(actor, 'break_glass_reviewed', grantId, explanation, { disposition, ticket: row.ticket });
        return { grantId, disposition, reviewed: true };
      });
    },
  });
}
