import { createHash, createHmac, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { types } from 'node:util';

export class DeviceAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DeviceAuthError';
    this.code = code;
  }
}

function fail(code, message) { throw new DeviceAuthError(code, message); }
const deny = () => fail('DENIED', 'Device authentication or authorization denied');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const randomOpaqueId = () => randomBytes(32).toString('base64url');
const identifier = /^(?:[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127})$/;
const lowercaseHash = /^[a-f0-9]{64}$/;
const scopeName = /^[a-z][a-z0-9_.:-]{0,63}$/;
const rotationTarget = '/ac/device/session/rotate';
const methodName = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const boundedText = (s, max) => typeof s === 'string' && s.length > 0 && Buffer.byteLength(s) <= max && !/[\x00-\x1f\x7f]/.test(s);
const matches = (s, regex) => typeof s === 'string' && regex.test(s);
const validTime = n => Number.isSafeInteger(n) && n >= 0;

function check(condition, name) {
  if (!condition) fail('INVALID', `Invalid ${name}`);
}

function decode(input, size) {
  if (typeof input !== 'string' || input.length !== Math.ceil(size * 8 / 6) || !/^[\w-]+$/.test(input)) return null;
  const bytes = Buffer.from(input, 'base64url');
  return bytes.length === size && bytes.toString('base64url') === input ? bytes : null;
}

function deviceKey(input) {
  // Ed25519 SubjectPublicKeyInfo has a fixed 44-byte DER encoding.
  const bytes = decode(input, 44);
  if (!bytes) return null;
  try {
    const key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
    return key.asymmetricKeyType === 'ed25519' && key.export({ type: 'spki', format: 'der' }).equals(bytes) ? key : null;
  } catch { return null; }
}

function signedBy(publicKey, bytes, signature) {
  const key = deviceKey(publicKey);
  const sig = decode(signature, 64);
  return !!key && !!sig && verify(null, bytes, key, sig);
}

/** Base64url wire format for devices that provide an Ed25519 public KeyObject. */
export function encodeDevicePublicKey(key) {
  check(key?.type === 'public' && key.asymmetricKeyType === 'ed25519', 'Ed25519 public key');
  return key.export({ type: 'spki', format: 'der' }).toString('base64url');
}

export function loginSigningBytes({ audience, instanceId, accountId, deviceId, challengeId, nonce, expiresAt }) {
  check(boundedText(audience, 192) && [instanceId, accountId, deviceId].every(value => matches(value, identifier)) &&
    decode(challengeId, 32) && decode(nonce, 32) && validTime(expiresAt), 'login challenge');
  return Buffer.from(JSON.stringify(['ac-device-login-v1', audience, instanceId, accountId, deviceId, challengeId, nonce, expiresAt]));
}

export function requestSigningBytes({ audience, instanceId, sessionId, deviceId, requestId, issuedAt, method, target, bodyHash }) {
  check(boundedText(audience, 192) && matches(instanceId, identifier) && decode(sessionId, 32) && matches(deviceId, identifier) &&
    decode(requestId, 16) && validTime(issuedAt) && matches(method, methodName) && typeof target === 'string' &&
    /^\/(?!\/)[\x21-\x7e]{0,2047}$/.test(target) && !/[#\\]/.test(target) && matches(bodyHash, lowercaseHash), 'signed request');
  return Buffer.from(JSON.stringify(['ac-device-request-v1', audience, instanceId, sessionId, deviceId, requestId, issuedAt, method, target, bodyHash]));
}

export function deviceRequestBodyHash(body = Buffer.alloc(0)) {
  check(body instanceof Uint8Array, 'raw request body');
  return sha256(body);
}

export function migrateDeviceAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_device_auth_config (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
      instance_id TEXT NOT NULL, source_salt TEXT NOT NULL, last_time INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_device_identity (
      device_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, label TEXT NOT NULL, public_key TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','active','revoked')), scopes TEXT NOT NULL,
      submitted_at INTEGER NOT NULL, enrollment_expires_at INTEGER NOT NULL, changed_at INTEGER NOT NULL,
      UNIQUE(account_id,public_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_device_identity_enrollment ON ac_device_identity(account_id,status,enrollment_expires_at);
    CREATE INDEX IF NOT EXISTS ac_device_identity_pending_expiry ON ac_device_identity(enrollment_expires_at) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS ac_device_challenge (
      challenge_id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES ac_device_identity(device_id), nonce TEXT NOT NULL,
      source_key TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_device_challenge_expiry ON ac_device_challenge(expires_at);
    CREATE TABLE IF NOT EXISTS ac_device_session (
      session_id TEXT PRIMARY KEY, device_id TEXT NOT NULL REFERENCES ac_device_identity(device_id),
      created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, absolute_expiry INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_device_session_device ON ac_device_session(device_id);
    CREATE INDEX IF NOT EXISTS ac_device_session_expiry ON ac_device_session(expires_at);
    CREATE TABLE IF NOT EXISTS ac_device_request_replay (
      session_id TEXT NOT NULL, request_id TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY(session_id,request_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_device_request_expiry ON ac_device_request_replay(expires_at);
    CREATE TABLE IF NOT EXISTS ac_device_attempt_limit (
      stage TEXT NOT NULL, source_key TEXT NOT NULL, account_id TEXT NOT NULL, attempt_count INTEGER NOT NULL,
      window_end INTEGER NOT NULL, blocked INTEGER NOT NULL DEFAULT 0, failure_logged INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(stage,source_key,account_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_device_attempt_expiry ON ac_device_attempt_limit(window_end);
    CREATE TABLE IF NOT EXISTS ac_device_audit (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, time INTEGER NOT NULL,
      account_id TEXT, device_id TEXT, actor_id TEXT, reason_hash TEXT, source_key TEXT
    ) STRICT;
  `);
  db.prepare('INSERT OR IGNORE INTO ac_device_auth_config VALUES(1,0,?,?,0)').run(randomUUID(), randomOpaqueId());
}

/**
 * Trusted host API. Ingress must attest TLS and normalized source; enrollment also needs an
 * already authenticated account. Policy must check step-up/local admin and current account,
 * object and scope permissions. Request method, raw origin-form target and raw bytes must
 * be the same values the host dispatches. A proof authorizes one request at the checked instant.
 */
export function createDeviceAuth(db, {
  audience = 'ac-device-api', authorize = () => false, verifyIngress = () => false,
  clock = Date.now, enrollmentTtlMs = 600_000, challengeTtlMs = 30_000, sessionTtlMs = 900_000,
  maxAuthenticationAgeMs = 86_400_000, requestTtlMs = 15_000, maxAttempts = 5,
  windowMs = 60_000, lockMs = 60_000, maxPendingEnrollments = 3, maxBodyBytes = 1_048_576,
} = {}) {
  for (const [name, value, ceiling] of [
    ['enrollment TTL', enrollmentTtlMs, 86_400_000], ['challenge TTL', challengeTtlMs, 300_000],
    ['session TTL', sessionTtlMs, 86_400_000], ['maximum authentication age', maxAuthenticationAgeMs, 604_800_000],
    ['request TTL', requestTtlMs, 60_000], ['attempt count', maxAttempts, 100], ['rate window', windowMs, 3_600_000],
    ['lockout duration', lockMs, 86_400_000], ['pending enrollment count', maxPendingEnrollments, 10],
    ['request body limit', maxBodyBytes, 8_388_608],
  ]) check(Number.isSafeInteger(value) && value > 0 && value <= ceiling, name);
  check(boundedText(audience, 192) && sessionTtlMs <= maxAuthenticationAgeMs &&
    [authorize, verifyIngress, clock].every(fn => typeof fn === 'function' && !types.isAsyncFunction(fn)), 'device auth configuration');
  migrateDeviceAuth(db);

  const get = (sql, ...values) => db.prepare(sql).get(...values);
  const run = (sql, ...values) => db.prepare(sql).run(...values);
  const identity = deviceId => get('SELECT * FROM ac_device_identity WHERE device_id=?', deviceId);
  const view = device => Object.freeze({ deviceId: device.device_id, accountId: device.account_id, label: device.label,
    status: device.status, scopes: Object.freeze(JSON.parse(device.scopes)) });

  function decision(hook, detail) {
    const result = hook(Object.freeze(detail));
    if (types.isPromise(result)) {
      Promise.prototype.catch.call(result, () => {});
      return false;
    }
    return result;
  }

  function tx(fn) {
    if (db.isTransaction) fail('STATE', 'Device authorization must complete in its own transaction');
    db.exec('BEGIN IMMEDIATE');
    try {
      const config = get('SELECT * FROM ac_device_auth_config WHERE singleton=1');
      const at = clock();
      if (!validTime(at) || at < config.last_time || at > Number.MAX_SAFE_INTEGER - 604_800_000) {
        fail('CLOCK', 'Device authentication clock did not advance safely');
      }
      run('UPDATE ac_device_auth_config SET last_time=? WHERE singleton=1', at);
      const result = fn(config, at);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function audit(event, at, { actorId = null, accountId = null, deviceId = null, reason = null, sourceKey = null } = {}) {
    run(`INSERT INTO ac_device_audit(event,time,actor_id,account_id,device_id,reason_hash,source_key) VALUES(?,?,?,?,?,?,?)`,
      event, at, actorId, accountId, deviceId, reason === null ? null : sha256(reason), sourceKey);
  }

  function admin(action, actor, reason, context = {}) {
    check(boundedText(reason, 512) && reason.trim(), 'administrative reason');
    const id = actor?.principal_id;
    if (!matches(id, identifier) || actor.kind !== 'human' || actor.local !== true ||
        decision(authorize, { action, actor, reason, ...context }) !== true) deny();
    return id;
  }

  function pseudonym(config, source) {
    return createHmac('sha256', Buffer.from(config.source_salt, 'base64url')).update(source).digest('hex');
  }

  function peer(ingress, config, action) {
    const result = decision(verifyIngress, { ingress, action });
    if (!result || result.tls !== true || !boundedText(result.source, 256)) return null;
    return { sourceKey: pseudonym(config, result.source), accountId: matches(result.accountId, identifier) ? result.accountId : null };
  }

  const rateKey = (stage, peer, accountId) => [stage, peer.sourceKey, accountId ?? ''];
  const rateRow = key => get('SELECT * FROM ac_device_attempt_limit WHERE stage=? AND source_key=? AND account_id=?', ...key);

  function admit(stage, trustedPeer, accountId, at) {
    // A per-source ceiling also applies to unknown accounts and malformed requests.
    const keys = [rateKey(stage, trustedPeer, null)];
    if (accountId) keys.push(rateKey(stage, trustedPeer, accountId));
    const rows = keys.map(key => ({ key, row: rateRow(key) }));
    if (rows.some(({ row }) => row?.window_end > at && row.blocked)) return false;
    const exceeded = rows.filter(({ row, key }) => row?.window_end > at &&
      row.attempt_count >= (key[2] ? maxAttempts : maxAttempts * 3));
    if (exceeded.length) {
      for (const { key } of exceeded) {
        run('UPDATE ac_device_attempt_limit SET blocked=1,window_end=? WHERE stage=? AND source_key=? AND account_id=?', at + lockMs, ...key);
        audit('login_rate_limited', at, { accountId: key[2] || null, sourceKey: trustedPeer.sourceKey });
      }
      return false;
    }
    for (const { key, row } of rows) {
      if (row && row.window_end > at) {
        run('UPDATE ac_device_attempt_limit SET attempt_count=attempt_count+1 WHERE stage=? AND source_key=? AND account_id=?', ...key);
      } else {
        run(`INSERT INTO ac_device_attempt_limit(stage,source_key,account_id,attempt_count,window_end) VALUES(?,?,?,1,?)
          ON CONFLICT(stage,source_key,account_id) DO UPDATE SET attempt_count=1,window_end=excluded.window_end,blocked=0,failure_logged=0`,
        ...key, at + windowMs);
      }
    }
    return true;
  }

  function loginFailure(stage, trustedPeer, at) {
    // At most one failure record per source, stage and window. Never log payload fields.
    const key = rateKey(stage, trustedPeer, null);
    const result = run(`UPDATE ac_device_attempt_limit SET failure_logged=1
      WHERE stage=? AND source_key=? AND account_id=? AND failure_logged=0`, ...key);
    if (result.changes) audit('login_denied', at, { sourceKey: trustedPeer.sourceKey });
    return null;
  }

  function remote(action, ingress, fn) {
    const result = tx((config, at) => {
      if (!config.enabled) return null;
      const trustedPeer = peer(ingress, config, action);
      if (!trustedPeer) return null;
      const outcome = fn(config, at, trustedPeer);
      if (outcome === null && (action === 'authorizeRequest' || action === 'rotateSession')) {
        const recorded = run(`INSERT INTO ac_device_attempt_limit(stage,source_key,account_id,attempt_count,window_end,failure_logged)
          VALUES('signed_denial',?,'',0,?,1) ON CONFLICT(stage,source_key,account_id)
          DO UPDATE SET window_end=excluded.window_end WHERE window_end<=?`, trustedPeer.sourceKey, at + windowMs, at);
        if (recorded.changes) audit('signed_request_denied', at, { sourceKey: trustedPeer.sourceKey });
      }
      return outcome;
    });
    if (result === null) deny();
    if (result === rateLimited) fail('RATE_LIMIT', 'Device login rate limit exceeded');
    return result;
  }
  const rateLimited = Symbol('rate limited');

  function gc(at) {
    run(`DELETE FROM ac_device_identity WHERE device_id IN (SELECT device_id FROM ac_device_identity
      WHERE status='pending' AND enrollment_expires_at<=? ORDER BY enrollment_expires_at LIMIT 128)`, at);
    for (const [table, key, expiry] of [
      ['ac_device_challenge', 'challenge_id', 'expires_at'], ['ac_device_session', 'session_id', 'expires_at'],
      ['ac_device_request_replay', 'rowid', 'expires_at'], ['ac_device_attempt_limit', 'rowid', 'window_end'],
    ]) {
      run(`DELETE FROM ${table} WHERE ${key} IN (SELECT ${key} FROM ${table} WHERE ${expiry}<=? ORDER BY ${expiry} LIMIT 128)`, at);
    }
  }

  function session(config, device, at, absoluteExpiry = at + maxAuthenticationAgeMs) {
    const sessionId = randomOpaqueId();
    const expiresAt = Math.min(at + sessionTtlMs, absoluteExpiry);
    run('INSERT INTO ac_device_session VALUES(?,?,?,?,?)', sessionId, device.device_id, at, expiresAt, absoluteExpiry);
    return Object.freeze({ audience, instanceId: config.instance_id, sessionId, deviceId: device.device_id,
      accountId: device.account_id, expiresAt });
  }

  function signedRequest(ingress, input, rotate, requiredScope) {
    const action = rotate ? 'rotateSession' : 'authorizeRequest';
    return remote(action, ingress, (config, at, trustedPeer) => {
      if (!decode(input?.sessionId, 32) || !validTime(input.issuedAt) || input.issuedAt > at || at - input.issuedAt >= requestTtlMs) return null;
      const body = input.body === undefined ? Buffer.alloc(0) : input.body;
      if (!(body instanceof Uint8Array) || body.byteLength > maxBodyBytes) return null;
      if (rotate ? (input.target !== rotationTarget || input.method !== 'POST' || body.byteLength !== 0) : input.target === rotationTarget) return null;
      const activeSession = get('SELECT * FROM ac_device_session WHERE session_id=? AND expires_at>?', input.sessionId, at);
      const device = activeSession && identity(activeSession.device_id);
      if (!activeSession || device?.status !== 'active' || input.issuedAt < activeSession.created_at ||
          (trustedPeer.accountId && trustedPeer.accountId !== device.account_id)) return null;
      const payloadHash = deviceRequestBodyHash(body);
      let bytes;
      try {
        bytes = requestSigningBytes({ audience, instanceId: config.instance_id, sessionId: input.sessionId,
          deviceId: device.device_id, requestId: input.requestId, issuedAt: input.issuedAt, method: input.method,
          target: input.target, bodyHash: payloadHash });
      } catch (error) {
        if (error instanceof DeviceAuthError) return null;
        throw error;
      }
      if (!signedBy(device.public_key, bytes, input.signature)) return null;
      const deviceView = view(device);
      if (!rotate && !deviceView.scopes.includes(requiredScope)) return null;
      const request = Object.freeze({ method: input.method, target: input.target, bodyHash: payloadHash });
      if (decision(authorize, { action, device: deviceView, accountId: device.account_id, request, requiredScope }) !== true) return null;
      gc(at);
      const stored = run('INSERT OR IGNORE INTO ac_device_request_replay VALUES(?,?,?)',
        input.sessionId, input.requestId, activeSession.expires_at);
      if (!stored.changes) return null;
      if (rotate) {
        run('DELETE FROM ac_device_session WHERE session_id=?', input.sessionId);
        audit('session_rotated', at, { accountId: device.account_id, deviceId: device.device_id });
        return session(config, device, at, activeSession.absolute_expiry);
      }
      return Object.freeze({ accountId: device.account_id, deviceId: device.device_id, request });
    });
  }

  return Object.freeze({
    setEnabled(actor, { enabled, reason }) {
      check(typeof enabled === 'boolean', 'enable flag');
      return tx((config, at) => {
        const actorId = admin('setEnabled', actor, reason, { enabled });
        if (config.enabled === Number(enabled)) return { enabled };
        run('UPDATE ac_device_auth_config SET enabled=? WHERE singleton=1', Number(enabled));
        if (!enabled) {
          run('DELETE FROM ac_device_challenge');
          run('DELETE FROM ac_device_session');
        }
        audit(enabled ? 'remote_enabled' : 'remote_disabled', at, { actorId, reason });
        return { enabled };
      });
    },
    requestEnrollment(ingress, { publicKey, label }) {
      return remote('requestEnrollment', ingress, (_config, at, trustedPeer) => {
        const { accountId } = trustedPeer;
        if (!accountId || !boundedText(label, 128) || !label.trim() || !deviceKey(publicKey) ||
            decision(authorize, { action: 'requestEnrollment', accountId }) !== true) return null;
        gc(at);
        const existing = get('SELECT * FROM ac_device_identity WHERE account_id=? AND public_key=?', accountId, publicKey);
        if (existing?.status === 'revoked' || existing?.status === 'active') return null;
        if (existing && existing.enrollment_expires_at > at) return view(existing);
        if (!admit('enrollment', trustedPeer, accountId, at)) return rateLimited;
        const pending = get(`SELECT COUNT(*) AS count FROM ac_device_identity WHERE account_id=? AND status='pending'
          AND enrollment_expires_at>?`, accountId, at);
        if (pending.count >= maxPendingEnrollments) return rateLimited;
        if (existing) run('DELETE FROM ac_device_identity WHERE device_id=?', existing.device_id);
        const deviceId = randomUUID();
        run("INSERT INTO ac_device_identity VALUES(?,?,?,?,'pending','[]',?,?,?)", deviceId, accountId, label, publicKey, at, at + enrollmentTtlMs, at);
        audit('enrollment_requested', at, { accountId, deviceId, sourceKey: trustedPeer.sourceKey });
        return view(identity(deviceId));
      });
    },
    approveEnrollment(actor, { deviceId, scopes, reason }) {
      check(matches(deviceId, identifier) && Array.isArray(scopes) && scopes.length > 0 && scopes.length <= 32 &&
        [...scopes].every(scope => matches(scope, scopeName)) && new Set(scopes).size === scopes.length, 'enrollment approval');
      const assignedScopes = Object.freeze([...scopes].sort());
      return tx((config, at) => {
        const device = identity(deviceId);
        if (!config.enabled || device?.status !== 'pending' || device.enrollment_expires_at <= at) deny();
        const actorId = admin('approveEnrollment', actor, reason, { device: view(device), scopes: assignedScopes });
        run("UPDATE ac_device_identity SET status='active',scopes=?,changed_at=? WHERE device_id=?", JSON.stringify(assignedScopes), at, deviceId);
        audit('enrollment_approved', at, { actorId, reason, accountId: device.account_id, deviceId });
        return view(identity(deviceId));
      });
    },
    revokeDevice(actor, { deviceId, reason }) {
      check(matches(deviceId, identifier), 'device ID');
      return tx((_config, at) => {
        const device = identity(deviceId);
        if (!device) deny();
        const actorId = admin('revokeDevice', actor, reason, { device: view(device) });
        if (device.status === 'revoked') return view(device);
        run("UPDATE ac_device_identity SET status='revoked',changed_at=? WHERE device_id=?", at, deviceId);
        run('DELETE FROM ac_device_challenge WHERE device_id=?', deviceId);
        run('DELETE FROM ac_device_session WHERE device_id=?', deviceId);
        audit('device_revoked', at, { actorId, reason, accountId: device.account_id, deviceId });
        return view(identity(deviceId));
      });
    },
    requestChallenge(ingress, input) {
      return remote('requestChallenge', ingress, (config, at, trustedPeer) => {
        const { accountId, deviceId } = input ?? {};
        const device = matches(deviceId, identifier) ? identity(deviceId) : null;
        const account = device?.account_id === accountId ? accountId : null;
        gc(at);
        if (!admit('challenge', trustedPeer, account, at)) return rateLimited;
        if (!account || device.status !== 'active' || (trustedPeer.accountId && trustedPeer.accountId !== account) ||
            decision(authorize, { action: 'requestChallenge', device: view(device), accountId }) !== true) {
          return loginFailure('challenge', trustedPeer, at);
        }
        const challengeId = randomOpaqueId();
        const nonce = randomOpaqueId();
        const expiresAt = at + challengeTtlMs;
        run('INSERT INTO ac_device_challenge(challenge_id,device_id,nonce,source_key,expires_at) VALUES(?,?,?,?,?)',
          challengeId, deviceId, nonce, trustedPeer.sourceKey, expiresAt);
        return Object.freeze({ audience, instanceId: config.instance_id, accountId, deviceId, challengeId, nonce, expiresAt });
      });
    },
    authenticate(ingress, input) {
      return remote('authenticate', ingress, (config, at, trustedPeer) => {
        const { challengeId, signature } = input ?? {};
        gc(at);
        const challenge = decode(challengeId, 32) && get('SELECT * FROM ac_device_challenge WHERE challenge_id=? AND source_key=? AND expires_at>?',
          challengeId, trustedPeer.sourceKey, at);
        const device = challenge && identity(challenge.device_id);
        if (!admit('authenticate', trustedPeer, device?.account_id, at)) return rateLimited;
        if (!challenge || challenge.consumed_at !== null || device?.status !== 'active' ||
            (trustedPeer.accountId && trustedPeer.accountId !== device.account_id)) {
          return loginFailure('authenticate', trustedPeer, at);
        }
        run('UPDATE ac_device_challenge SET consumed_at=? WHERE challenge_id=?', at, challengeId);
        const message = loginSigningBytes({ audience, instanceId: config.instance_id, accountId: device.account_id,
          deviceId: device.device_id, challengeId, nonce: challenge.nonce, expiresAt: challenge.expires_at });
        if (!signedBy(device.public_key, message, signature) ||
            decision(authorize, { action: 'authenticate', device: view(device), accountId: device.account_id }) !== true) {
          return loginFailure('authenticate', trustedPeer, at);
        }
        audit('device_authenticated', at, { accountId: device.account_id, deviceId: device.device_id, sourceKey: trustedPeer.sourceKey });
        return session(config, device, at);
      });
    },
    authorizeRequest(ingress, proof, { requiredScope } = {}) {
      check(matches(requiredScope, scopeName), 'host request scope');
      return signedRequest(ingress, proof, false, requiredScope);
    },
    rotateSession(ingress, proof) { return signedRequest(ingress, proof, true); },
    unblock(actor, { accountId, source, reason }) {
      check((accountId === undefined || matches(accountId, identifier)) && boundedText(source, 256), 'rate limit subject');
      return tx((config, at) => {
        const actorId = admin('unblock', actor, reason, { accountId });
        const sourceKey = pseudonym(config, source);
        const result = accountId === undefined
          ? run('DELETE FROM ac_device_attempt_limit WHERE source_key=?', sourceKey)
          : run('DELETE FROM ac_device_attempt_limit WHERE source_key=? AND account_id=?', sourceKey, accountId);
        audit('login_unblocked', at, { actorId, reason, accountId, sourceKey });
        return { cleared: result.changes };
      });
    },
    listAudit(actor, { after = 0, limit = 100, reason } = {}) {
      check(validTime(after) && Number.isInteger(limit) && limit > 0 && limit <= 200, 'audit cursor');
      return tx(() => {
        admin('listAudit', actor, reason);
        return db.prepare('SELECT * FROM ac_device_audit WHERE event_id>? ORDER BY event_id LIMIT ?').all(after, limit);
      });
    },
  });
}
