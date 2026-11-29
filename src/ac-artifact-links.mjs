import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { types } from 'node:util';

const LINK_PREFIX = '/ac/v1/artifacts/download/';
const tokenPattern = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const hashPattern = /^[a-f0-9]{64}$/;

function unavailable() {
  throw Object.assign(new Error('Artifact link is unavailable'), { code: 'DOWNLOAD_UNAVAILABLE' });
}

function approved(hook, input) {
  const value = hook(Object.freeze(input));
  if (types.isPromise(value)) Promise.prototype.catch.call(value, () => {});
  return value === true;
}

/** Signed artifact links remain bound to a live session and the original policy and restore epochs. */
export function createArtifactLinkService(store, {
  key, authorize = () => false, verifySession = () => false, policyEpoch = () => undefined,
} = {}) {
  if (!(key instanceof Uint8Array) || key.byteLength !== 32 ||
      [authorize, verifySession, policyEpoch].some(hook => typeof hook !== 'function')) {
    throw new TypeError('Artifact links require a 32-byte signing key and synchronous host policy');
  }
  const signingKey = Buffer.from(key);
  const { db } = store;
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_artifact_link_grant (
      token_hash TEXT PRIMARY KEY, principal_id TEXT NOT NULL, task_id TEXT NOT NULL, session_id TEXT NOT NULL,
      artifact_id TEXT NOT NULL, artifact_version INTEGER NOT NULL, content_hash TEXT NOT NULL,
      scope TEXT NOT NULL, acl_epoch INTEGER NOT NULL, restore_epoch INTEGER NOT NULL, policy_epoch INTEGER NOT NULL,
      expires_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_artifact_link_expiry ON ac_artifact_link_grant(expires_at);
  `);
  const restoreEpoch = () => Number(db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get()?.value);
  const hash = nonce => createHash('sha256').update(nonce).digest('hex');
  const signature = nonce => createHmac('sha256', signingKey).update('ac-artifact-download-v1\0').update(nonce).digest();
  const lookup = db.prepare('SELECT * FROM ac_artifact_link_grant WHERE token_hash=?');

  function actorSession(actor, sessionId) {
    if (![actor?.principal_id, actor?.task_id, sessionId].every(value => typeof value === 'string' && identifier.test(value)) ||
        actor.break_glass_id || !approved(verifySession, { actor, sessionId })) unavailable();
  }

  function decode(path) {
    if (typeof path !== 'string' || !path.startsWith(LINK_PREFIX)) unavailable();
    const match = tokenPattern.exec(path.slice(LINK_PREFIX.length));
    if (!match) unavailable();
    const supplied = Buffer.from(match[2], 'base64url');
    if (supplied.length !== 32 || supplied.toString('base64url') !== match[2] ||
        !timingSafeEqual(supplied, signature(match[1]))) unavailable();
    return hash(match[1]);
  }

  function get(actor, input, action) {
    actorSession(actor, input.sessionId);
    const row = lookup.get(decode(input.path));
    if (!row || row.principal_id !== actor.principal_id || row.task_id !== actor.task_id || row.session_id !== input.sessionId ||
      !approved(authorize, { action, actor, sessionId: input.sessionId, artifactId: row.artifact_id,
        version: row.artifact_version, contentHash: row.content_hash, scope: row.scope })) unavailable();
    return row;
  }

  return Object.freeze({
    issue(actor, { sessionId, artifactId, version, contentHash, ttlMs = 60_000 }) {
      if (typeof artifactId !== 'string' || !identifier.test(artifactId) || !Number.isSafeInteger(version) || version < 1 ||
          typeof contentHash !== 'string' || !hashPattern.test(contentHash) || !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300_000) unavailable();
      store.flushTier2('artifact_link_issue');
      return store.transaction(() => {
        actorSession(actor, sessionId);
        const scope = db.prepare('SELECT scope FROM artifact WHERE artifact_id=? AND artifact_version=?').get(artifactId, version)?.scope;
        if (!scope || !approved(authorize, { action: 'issue', actor, sessionId, artifactId, version, contentHash, scope })) unavailable();
        store.getArtifact(actor, { artifact_id: artifactId, version, expected_hash: contentHash, metadata_only: true });
        const now = store.now();
        const expiry = new Date(Date.parse(now) + ttlMs).toISOString();
        const epoch = policyEpoch();
        const restored = restoreEpoch();
        if (!Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(restored) || restored < 1) unavailable();
        const nonce = randomBytes(32).toString('base64url');
        const tokenHash = hash(nonce);
        db.prepare('DELETE FROM ac_artifact_link_grant WHERE token_hash IN (SELECT token_hash FROM ac_artifact_link_grant WHERE expires_at<=? LIMIT 64)').run(now);
        db.prepare(`INSERT INTO ac_artifact_link_grant(token_hash,principal_id,task_id,session_id,artifact_id,artifact_version,
          content_hash,scope,acl_epoch,restore_epoch,policy_epoch,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(tokenHash, actor.principal_id, actor.task_id, sessionId, artifactId, version, contentHash, scope, store.epoch(), restored, epoch, expiry);
        store.audit(actor, 'artifact.link_issued', artifactId, 'Issue authenticated download link', { version, expires_at: expiry });
        return { path: `${LINK_PREFIX}${nonce}.${signature(nonce).toString('base64url')}`, expiresAt: expiry };
      });
    },
    read(actor, input) {
      store.flushTier2('artifact_link_read');
      return store.transaction(() => {
        const row = get(actor, input, 'download');
        if (row.revoked || row.expires_at <= store.now() || row.restore_epoch !== restoreEpoch() ||
            row.acl_epoch !== store.epoch() || row.policy_epoch !== policyEpoch()) unavailable();
        const artifact = store.getArtifact(actor, { artifact_id: row.artifact_id, version: row.artifact_version,
          expected_hash: row.content_hash, encoding: 'base64' });
        store.audit(actor, 'artifact.link_redeemed', row.artifact_id, 'Read artifact through an authenticated download link', {
          version: row.artifact_version,
        });
        return { data: Buffer.from(artifact.content, 'base64'), contentHash: row.content_hash };
      });
    },
    revoke(actor, input) {
      return store.transaction(() => {
        const row = get(actor, input, 'revoke');
        db.prepare('UPDATE ac_artifact_link_grant SET revoked=1 WHERE token_hash=?').run(row.token_hash);
        store.audit(actor, 'artifact.link_revoked', row.artifact_id, 'Revoke authenticated download link', { version: row.artifact_version });
        return { revoked: true };
      });
    },
  });
}
