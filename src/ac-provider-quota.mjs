import { hash } from './core.mjs';

const id = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/;
const statuses = new Set(['available', 'limited', 'unknown']);
const maxCooldown = 30 * 24 * 60 * 60 * 1000;
function fail(code, message) { throw Object.assign(new Error(message), { code }); }

/** Tracks verified provider quota observations. The host owns credentials and polling. */
export function createProviderQuotaService(db, {
  authorize = () => false, verifyObservation = () => false, clock = Date.now, staggerMs = 1_000,
} = {}) {
  if ([authorize, verifyObservation, clock].some(hook => typeof hook !== 'function') ||
      !Number.isSafeInteger(staggerMs) || staggerMs < 0 || staggerMs > 60_000) throw new TypeError('Invalid quota service options');
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_provider_quota_event (
      project_id TEXT NOT NULL, route_id TEXT NOT NULL, revision INTEGER NOT NULL, status TEXT NOT NULL,
      provider TEXT NOT NULL, observed_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
      retry_at INTEGER, remaining INTEGER, resume_after INTEGER, blocked INTEGER NOT NULL CHECK(blocked IN (0,1)),
      report_hash TEXT NOT NULL, evidence_ref TEXT NOT NULL, actor_id TEXT NOT NULL,
      PRIMARY KEY(project_id,route_id,revision), UNIQUE(project_id,route_id,report_hash)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_provider_quota_event_no_update BEFORE UPDATE ON ac_provider_quota_event
      BEGIN SELECT RAISE(ABORT,'quota observations are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_provider_quota_event_no_delete BEFORE DELETE ON ac_provider_quota_event
      BEGIN SELECT RAISE(ABORT,'quota observations are immutable'); END;
  `);
  const latest = db.prepare(`SELECT * FROM ac_provider_quota_event WHERE project_id=? AND route_id=? ORDER BY revision DESC LIMIT 1`);
  const select = scope => latest.get(scope.projectId, scope.routeId);
  function checkedScope(input) {
    const { projectId, routeId } = input ?? {};
    if (![projectId, routeId].every(value => typeof value === 'string' && id.test(value))) fail('INVALID_QUOTA', 'Expected a project and quota route');
    return { projectId, routeId };
  }
  function now() {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0 || time > Number.MAX_SAFE_INTEGER - maxCooldown) fail('INVALID_CLOCK', 'Quota clock is unavailable');
    return time;
  }
  function admit(action, actor, scope) {
    if (typeof actor?.principal_id !== 'string' || !id.test(actor.principal_id) || authorize({ action, actor, ...scope }) !== true) {
      fail('DENIED', 'Quota state is unavailable');
    }
  }
  function view(row, scope, at) {
    if (!row) return { ...scope, status: 'unknown', revision: 0, remaining: null, retryAt: null, resumeAfter: null, allowed: true };
    return { ...scope, provider: row.provider, observedAt: row.observed_at, revision: row.revision, status: row.status,
      remaining: row.remaining, retryAt: row.retry_at, resumeAfter: row.resume_after,
      allowed: row.blocked === 0 && (row.resume_after === null || at >= row.resume_after) };
  }
  const inTransaction = fn => {
    if (db.isTransaction) fail('STATE', 'Quota observation requires an independent transaction');
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  };

  return Object.freeze({
    record(actor, input) {
      const scope = checkedScope(input);
      const { provider, status, observedAt, expectedRevision, evidenceRef, retryAt = null, remaining = null } = input;
      const at = now();
      if (![provider, evidenceRef].every(value => typeof value === 'string' && id.test(value)) || !statuses.has(status) ||
          !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > at || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          (retryAt !== null && (!Number.isSafeInteger(retryAt) || retryAt < observedAt || retryAt > at + maxCooldown)) ||
          (remaining !== null && (!Number.isSafeInteger(remaining) || remaining < 0)) ||
          (status === 'available' && (remaining === 0 || retryAt !== null)) ||
          (status === 'unknown' && (remaining !== null || retryAt !== null)) ||
          (status === 'limited' && remaining !== null && remaining !== 0)) fail('INVALID_QUOTA', 'Invalid quota observation');
      const report = { ...scope, provider, status, observedAt, retryAt, remaining, evidenceRef };
      const reportHash = hash(report);
      return inTransaction(() => {
        admit('record', actor, scope);
        if (verifyObservation({ actor, report: Object.freeze(report) }) !== true) fail('QUOTA_UNVERIFIED', 'Provider quota observation is unverified');
        const prior = select(scope);
        if (prior?.report_hash === reportHash) return view(prior, scope, at);
        if ((prior?.revision ?? 0) !== expectedRevision || prior?.observed_at >= observedAt) fail('CONFLICT', 'Quota state changed');
        if (prior && prior.provider !== provider) fail('QUOTA_ROUTE_CHANGED', 'Quota route changed provider');
        const blocked = status === 'limited' || (status === 'unknown' && prior?.blocked === 1);
        let nextRetry = status === 'unknown' && blocked ? prior.retry_at : retryAt;
        if (prior?.blocked === 1 && status === 'limited' && prior.retry_at !== null) nextRetry = Math.max(nextRetry ?? 0, prior.retry_at);
        if (prior?.blocked === 1 && status === 'available' && prior.retry_at !== null && observedAt < prior.retry_at) {
          fail('QUOTA_COOLDOWN', 'Provider retry time has not arrived');
        }
        let resumeAfter = blocked ? null : prior?.resume_after ?? null;
        if (status === 'available' && prior?.blocked === 1) {
          const jitter = staggerMs ? Number.parseInt(reportHash.slice(0, 8), 16) % staggerMs : 0;
          resumeAfter = at + jitter;
        }
        db.prepare(`INSERT INTO ac_provider_quota_event(project_id,route_id,revision,status,provider,observed_at,received_at,
          retry_at,remaining,resume_after,blocked,report_hash,evidence_ref,actor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(scope.projectId, scope.routeId, expectedRevision + 1, status, provider, observedAt, at, nextRetry, remaining,
            resumeAfter, Number(blocked), reportHash, evidenceRef, actor.principal_id);
        return view(select(scope), scope, at);
      });
    },
    get(actor, input) {
      const scope = checkedScope(input);
      admit('read', actor, scope);
      return view(select(scope), scope, now());
    },
    assertAvailable(actor, input) {
      const scope = checkedScope(input);
      admit('admit', actor, scope);
      const observed = view(select(scope), scope, now());
      if (!observed.allowed) fail('QUOTA_PAUSED', 'Provider quota blocks dispatch');
      return observed;
    },
  });
}
