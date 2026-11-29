import { createHash, createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify, types } from 'node:util';

export class AccountAuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AccountAuthError';
    this.code = code;
  }
}

const deny = () => { throw new AccountAuthError('DENIED', 'Account authentication or authorization denied'); };
const assert = (condition, name) => {
  if (!condition) throw new AccountAuthError('INVALID', `Invalid ${name}`);
};
const accountPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const actionPattern = /^[A-Za-z][A-Za-z0-9_.:-]{0,95}$/;
const sha256Pattern = /^[a-f0-9]{64}$/;
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const boundedText = (value, max) => typeof value === 'string' && value.length > 0 && value.isWellFormed() &&
  Buffer.byteLength(value) <= max && !/[\x00-\x1f\x7f]/u.test(value);
const passwordShape = value => typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
  value.isWellFormed() && Buffer.byteLength(value) <= 1024;
const opaque = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const secretHash = (domain, token) => digest(JSON.stringify([domain, token]));
const validToken = token => matches(token, /^[A-Za-z0-9_-]{43}$/) && Buffer.from(token, 'base64url').toString('base64url') === token;
// Keep each scrypt invocation near 32 MiB and compensate with three parallelization passes.
const scryptOptions = Object.freeze({ N: 32768, r: 8, p: 3, maxmem: 40 * 1024 * 1024 });
const scryptAsync = promisify(scrypt);
let transactionSequence = 0;

export function migrateAccountAuth(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_config (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), rate_key TEXT NOT NULL, dummy_salt TEXT NOT NULL,
      last_time INTEGER NOT NULL CHECK(last_time>=0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_password (
      account_id TEXT PRIMARY KEY, salt TEXT NOT NULL, digest TEXT NOT NULL, changed_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_session (
      session_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE,
      account_id TEXT NOT NULL REFERENCES ac_account_auth_password(account_id),
      authenticated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, absolute_expiry INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.ac_account_auth_session_account ON ac_account_auth_session(account_id);
    CREATE INDEX IF NOT EXISTS main.ac_account_auth_session_expiry ON ac_account_auth_session(expires_at);
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_rate (
      stage TEXT NOT NULL, source_key TEXT NOT NULL, account_key TEXT NOT NULL, count INTEGER NOT NULL,
      until_at INTEGER NOT NULL, blocked INTEGER NOT NULL CHECK(blocked IN (0,1)),
      PRIMARY KEY(stage, source_key, account_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.ac_account_auth_rate_expiry ON ac_account_auth_rate(until_at);
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_challenge (
      challenge_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL UNIQUE REFERENCES ac_account_auth_session(session_id),
      action TEXT NOT NULL, target_hash TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_proof (
      proof_hash TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES ac_account_auth_session(session_id),
      action TEXT NOT NULL, target_hash TEXT NOT NULL, authenticated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.ac_account_auth_proof_session ON ac_account_auth_proof(session_id,expires_at);
    CREATE TABLE IF NOT EXISTS main.ac_account_auth_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL, at INTEGER NOT NULL,
      account_id TEXT, actor_id TEXT, reason_hash TEXT, source_key TEXT, account_key TEXT,
      action TEXT, target_hash TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS main.ac_account_auth_audit_no_update
      BEFORE UPDATE ON ac_account_auth_audit BEGIN SELECT RAISE(ABORT, 'account auth audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS main.ac_account_auth_audit_no_delete
      BEFORE DELETE ON ac_account_auth_audit BEGIN SELECT RAISE(ABORT, 'account auth audit is append-only'); END;
  `);
  db.prepare('INSERT OR IGNORE INTO main.ac_account_auth_config VALUES(1,?,?,0)').run(opaque(), randomBytes(16).toString('hex'));
}

/**
 * Trusted local host. The host supplies the normalized source and live human registry check,
 * keeps bearer tokens out of logs, and verifies independent factor evidence against the challenge.
 * Credential management policy and decision hooks must be synchronous and read current authority.
 * Consume a proof in the protected operation's SQLite transaction when both share this DB.
 */
export function createAccountAuth(db, {
  authorize = () => false, isAccountActive = () => false, verifyFactor = () => false, clock = Date.now,
  maxAttempts = 5, windowMs = 60_000, lockMs = 60_000, sessionTtlMs = 900_000,
  maxAuthenticationAgeMs = 28_800_000, challengeTtlMs = 60_000, proofTtlMs = 60_000, maxConcurrentKdfs = 2,
} = {}) {
  for (const [name, value, max] of [
    ['attempt count', maxAttempts, 100], ['rate window', windowMs, 3_600_000], ['lockout duration', lockMs, 86_400_000],
    ['session TTL', sessionTtlMs, 86_400_000], ['maximum authentication age', maxAuthenticationAgeMs, 604_800_000],
    ['challenge TTL', challengeTtlMs, 300_000], ['proof TTL', proofTtlMs, 300_000],
    ['concurrent password hashes', maxConcurrentKdfs, 4],
  ]) assert(Number.isSafeInteger(value) && value > 0 && value <= max, name);
  assert(sessionTtlMs <= maxAuthenticationAgeMs && [authorize, isAccountActive, verifyFactor, clock]
    .every(hook => typeof hook === 'function' && !types.isAsyncFunction(hook)), 'account authentication configuration');
  migrateAccountAuth(db);

  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const credential = accountId => get('SELECT * FROM main.ac_account_auth_password WHERE account_id=?', accountId);
  const active = accountId => decision(isAccountActive, { accountId });
  let inFlightKdfs = 0;

  async function derive(password, salt) {
    if (inFlightKdfs >= maxConcurrentKdfs) deny();
    inFlightKdfs++;
    try { return await scryptAsync(password, Buffer.from(salt, 'hex'), 32, scryptOptions); }
    finally { inFlightKdfs--; }
  }

  function decision(hook, request) {
    const result = hook(Object.freeze(request));
    if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
    return result === true;
  }

  function checkedClock(floor) {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < floor || at > Number.MAX_SAFE_INTEGER - 604_800_000) {
      throw new AccountAuthError('CLOCK', 'Account authentication clock did not advance safely');
    }
    run('UPDATE main.ac_account_auth_config SET last_time=? WHERE singleton=1', at);
    return at;
  }

  function transaction(operation, nestedAllowed = false) {
    const nested = db.isTransaction;
    if (nested && !nestedAllowed) throw new AccountAuthError('STATE', 'Account authentication must complete in its own transaction');
    const savepoint = `ac_account_auth_${++transactionSequence}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    try {
      const config = get('SELECT * FROM main.ac_account_auth_config WHERE singleton=1');
      const result = operation(checkedClock(config.last_time), config);
      db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    }
  }

  function audit(event, at, { accountId = null, actorId = null, reason = null, sourceKey = null, accountKey = null,
    action = null, targetHash = null } = {}) {
    run(`INSERT INTO main.ac_account_auth_audit(event,at,account_id,actor_id,reason_hash,source_key,account_key,action,target_hash)
      VALUES(?,?,?,?,?,?,?,?,?)`, event, at, accountId, actorId, reason === null ? null : digest(reason), sourceKey, accountKey, action, targetHash);
  }

  function management(action, actor, accountId, reason) {
    assert(boundedText(reason, 512) && reason.trim(), 'management reason');
    const actorId = actor?.principal_id;
    if (!matches(actorId, accountPattern) || !decision(authorize, { action, actor, accountId, reason })) deny();
    return actorId;
  }

  function pseudonym(config, kind, value) {
    return createHmac('sha256', config.rate_key).update(JSON.stringify([kind, value])).digest('hex');
  }

  function admit(stage, sourceKey, accountKey, at) {
    // The source ceiling also bounds work when a caller supplies many different account IDs.
    const candidates = accountKey === null ? [['', maxAttempts]] : [['', maxAttempts * 3], [accountKey, maxAttempts]];
    const entries = candidates.map(([key, limit]) => {
      const row = get(`SELECT count,until_at,blocked FROM main.ac_account_auth_rate
        WHERE stage=? AND source_key=? AND account_key=? AND until_at>?`, stage, sourceKey, key, at);
      return { key, limit, row };
    });
    if (entries.some(({ row }) => row?.blocked)) return false;
    const exceeded = entries.filter(({ row, limit }) => row && row.count >= limit);
    if (exceeded.length) {
      for (const { key, row } of exceeded) {
        run('UPDATE main.ac_account_auth_rate SET blocked=1,until_at=? WHERE stage=? AND source_key=? AND account_key=?',
          Math.max(row.until_at, at + lockMs), stage, sourceKey, key);
        audit(`${stage}_rate_limited`, at, { sourceKey, accountKey: key || null });
      }
      return false;
    }
    for (const { key, row } of entries) {
      run(`INSERT INTO main.ac_account_auth_rate(stage,source_key,account_key,count,until_at,blocked) VALUES(?,?,?,?,?,0)
        ON CONFLICT(stage,source_key,account_key) DO UPDATE SET count=excluded.count,until_at=excluded.until_at,blocked=0`,
      stage, sourceKey, key, (row?.count ?? 0) + 1, row?.until_at ?? at + windowMs);
    }
    return true;
  }

  function removeSession(sessionId) {
    run('DELETE FROM main.ac_account_auth_challenge WHERE session_id=?', sessionId);
    run('DELETE FROM main.ac_account_auth_proof WHERE session_id=?', sessionId);
    run('DELETE FROM main.ac_account_auth_session WHERE session_id=?', sessionId);
  }

  function removeAccountSessions(accountId) {
    for (const table of ['ac_account_auth_challenge', 'ac_account_auth_proof']) {
      run(`DELETE FROM main.${table} WHERE session_id IN (SELECT session_id FROM main.ac_account_auth_session WHERE account_id=?)`, accountId);
    }
    return run('DELETE FROM main.ac_account_auth_session WHERE account_id=?', accountId).changes;
  }

  function prune(at) {
    run(`DELETE FROM main.ac_account_auth_rate WHERE (stage,source_key,account_key) IN (
      SELECT stage,source_key,account_key FROM main.ac_account_auth_rate WHERE until_at<=? LIMIT 100)`, at);
    for (const { session_id } of db.prepare('SELECT session_id FROM main.ac_account_auth_session WHERE expires_at<=? LIMIT 100').all(at)) {
      removeSession(session_id);
    }
  }

  function currentSession(sessionToken, at) {
    if (!validToken(sessionToken)) return null;
    const session = get('SELECT * FROM main.ac_account_auth_session WHERE token_hash=? AND expires_at>? AND absolute_expiry>?',
      secretHash('ac-account-session-v1', sessionToken), at, at);
    return session && active(session.account_id) ? session : null;
  }

  function sessionView(session) {
    return Object.freeze({ accountId: session.account_id, sessionId: session.session_id,
      authenticatedAt: session.authenticated_at, expiresAt: session.expires_at });
  }

  function issueSession(accountId, at, authenticatedAt, absoluteExpiry) {
    const sessionToken = opaque();
    const sessionId = randomUUID();
    const expiresAt = Math.min(at + sessionTtlMs, absoluteExpiry);
    run('INSERT INTO main.ac_account_auth_session VALUES(?,?,?,?,?,?)', sessionId,
      secretHash('ac-account-session-v1', sessionToken), accountId, authenticatedAt, expiresAt, absoluteExpiry);
    return Object.freeze({ accountId, sessionId, sessionToken, authenticatedAt, expiresAt });
  }

  function validateStepUpBinding(action, targetHash) {
    if (!matches(action, actionPattern) || !matches(targetHash, sha256Pattern)) deny();
  }

  const requireResult = result => {
    if (result === null) deny();
    return result;
  };

  return Object.freeze({
    async setPassword({ actor, accountId, password, reason } = {}) {
      assert(matches(accountId, accountPattern), 'account ID');
      assert(passwordShape(password) && [...password].length >= 12, 'password length');
      const previous = transaction(() => {
        management('setPassword', actor, accountId, reason);
        if (!active(accountId)) deny();
        return credential(accountId)?.salt ?? null;
      });
      const salt = randomBytes(16).toString('hex');
      const passwordHash = (await derive(password, salt)).toString('hex');
      return transaction(at => {
        const actorId = management('setPassword', actor, accountId, reason);
        if (!active(accountId) || previous !== (credential(accountId)?.salt ?? null)) deny();
        const revoked = removeAccountSessions(accountId);
        run(`INSERT INTO main.ac_account_auth_password VALUES(?,?,?,?) ON CONFLICT(account_id)
          DO UPDATE SET salt=excluded.salt,digest=excluded.digest,changed_at=excluded.changed_at`, accountId, salt, passwordHash, at);
        audit('password_set', at, { accountId, actorId, reason });
        return Object.freeze({ accountId, revoked });
      });
    },
    disablePassword({ actor, accountId, reason } = {}) {
      assert(matches(accountId, accountPattern), 'account ID');
      return transaction(at => {
        const actorId = management('disablePassword', actor, accountId, reason);
        const revoked = removeAccountSessions(accountId);
        const disabled = run('DELETE FROM main.ac_account_auth_password WHERE account_id=?', accountId).changes === 1;
        audit('password_disabled', at, { accountId, actorId, reason });
        return Object.freeze({ accountId, revoked, disabled });
      });
    },
    async login({ accountId, password, source } = {}) {
      if (!boundedText(source, 256)) deny();
      const validAccount = matches(accountId, accountPattern);
      const admission = transaction((at, config) => {
        prune(at);
        const sourceKey = pseudonym(config, 'login-source', source);
        const accountKey = pseudonym(config, 'login-account', validAccount ? accountId : null);
        if (!admit('login', sourceKey, accountKey, at)) return null;
        return { sourceKey, accountKey, credential: validAccount ? credential(accountId) : null, dummySalt: config.dummy_salt };
      });
      if (!admission) deny();
      // Charge the attempt durably before the KDF and release the SQLite writer lock while it runs.
      const supplied = passwordShape(password);
      const saved = admission.credential;
      const candidate = await derive(supplied ? password : '\u0000', saved?.salt ?? admission.dummySalt);
      const correct = timingSafeEqual(candidate, saved ? Buffer.from(saved.digest, 'hex') : Buffer.alloc(32));
      if (!supplied || !saved || !correct) deny();
      return requireResult(transaction(at => {
        if (credential(accountId)?.salt !== saved.salt || !active(accountId)) return null;
        const session = issueSession(accountId, at, at, at + maxAuthenticationAgeMs);
        audit('login_succeeded', at, { accountId, sourceKey: admission.sourceKey, accountKey: admission.accountKey });
        return session;
      }));
    },
    authenticate({ sessionToken } = {}) {
      return requireResult(transaction(at => {
        const session = currentSession(sessionToken, at);
        return session ? sessionView(session) : null;
      }, true));
    },
    rotateSession({ sessionToken } = {}) {
      return requireResult(transaction(at => {
        const session = currentSession(sessionToken, at);
        if (!session) return null;
        removeSession(session.session_id);
        const rotated = issueSession(session.account_id, at, session.authenticated_at, session.absolute_expiry);
        audit('session_rotated', at, { accountId: session.account_id });
        return rotated;
      }));
    },
    revokeSession({ sessionToken } = {}) {
      return requireResult(transaction(at => {
        const session = currentSession(sessionToken, at);
        if (!session) return null;
        removeSession(session.session_id);
        audit('session_revoked', at, { accountId: session.account_id });
        return true;
      }));
    },
    revokeSessions({ actor, accountId, reason } = {}) {
      assert(matches(accountId, accountPattern), 'account ID');
      return transaction(at => {
        const actorId = management('revokeSessions', actor, accountId, reason);
        const revoked = removeAccountSessions(accountId);
        audit('account_sessions_revoked', at, { accountId, actorId, reason });
        return Object.freeze({ accountId, revoked });
      });
    },
    clearRateLimit({ actor, accountId = null, source, reason } = {}) {
      assert(accountId === null || matches(accountId, accountPattern), 'account ID');
      assert(boundedText(source, 256), 'source');
      return transaction((at, config) => {
        const actorId = management('clearRateLimit', actor, accountId, reason);
        const sourceKey = pseudonym(config, 'login-source', source);
        const accountKey = accountId === null ? '' : pseudonym(config, 'login-account', accountId);
        const cleared = run(`DELETE FROM main.ac_account_auth_rate WHERE stage='login' AND source_key=? AND account_key=?`, sourceKey, accountKey).changes;
        audit('login_rate_cleared', at, { accountId, actorId, reason, sourceKey, accountKey: accountKey || null });
        return Object.freeze({ cleared });
      });
    },
    requestStepUp({ sessionToken, action, targetHash } = {}) {
      validateStepUpBinding(action, targetHash);
      return requireResult(transaction((at, config) => {
        const session = currentSession(sessionToken, at);
        if (!session || !admit('step_up', pseudonym(config, 'step-up-account', session.account_id), null, at)) return null;
        const challengeId = opaque();
        const expiresAt = Math.min(at + challengeTtlMs, session.expires_at);
        run(`INSERT INTO main.ac_account_auth_challenge VALUES(?,?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET
          challenge_hash=excluded.challenge_hash,action=excluded.action,target_hash=excluded.target_hash,
          issued_at=excluded.issued_at,expires_at=excluded.expires_at`, secretHash('ac-account-challenge-v1', challengeId),
        session.session_id, action, targetHash, at, expiresAt);
        return Object.freeze({ challengeId, accountId: session.account_id, sessionId: session.session_id, action, targetHash, issuedAt: at, expiresAt });
      }));
    },
    completeStepUp({ sessionToken, challengeId, evidence } = {}) {
      if (!validToken(challengeId)) deny();
      return requireResult(transaction(at => {
        const session = currentSession(sessionToken, at);
        if (!session) return null;
        const challengeHash = secretHash('ac-account-challenge-v1', challengeId);
        const row = get(`SELECT * FROM main.ac_account_auth_challenge WHERE challenge_hash=? AND session_id=? AND expires_at>?`,
          challengeHash, session.session_id, at);
        if (!row) return null;
        const challenge = Object.freeze({ challengeId, accountId: session.account_id, sessionId: session.session_id,
          action: row.action, targetHash: row.target_hash, issuedAt: row.issued_at, expiresAt: row.expires_at });
        run('DELETE FROM main.ac_account_auth_challenge WHERE challenge_hash=?', challengeHash);
        const context = { accountId: session.account_id, action: row.action, targetHash: row.target_hash };
        if (!decision(verifyFactor, { ...context, challenge, evidence })) {
          audit('step_up_denied', at, context);
          return null;
        }
        const authenticatedAt = checkedClock(at);
        if (authenticatedAt >= row.expires_at || !currentSession(sessionToken, authenticatedAt)) {
          audit('step_up_denied', authenticatedAt, context);
          return null;
        }
        const proofToken = opaque();
        const expiresAt = Math.min(authenticatedAt + proofTtlMs, session.expires_at);
        run('DELETE FROM main.ac_account_auth_proof WHERE session_id=? AND expires_at<=?', session.session_id, authenticatedAt);
        run('INSERT INTO main.ac_account_auth_proof VALUES(?,?,?,?,?,?)', secretHash('ac-account-proof-v1', proofToken),
          session.session_id, row.action, row.target_hash, authenticatedAt, expiresAt);
        audit('step_up_verified', authenticatedAt, context);
        return Object.freeze({ ...context, proofToken, authenticatedAt, expiresAt });
      }));
    },
    consumeStepUp({ sessionToken, proofToken, action, targetHash } = {}) {
      validateStepUpBinding(action, targetHash);
      if (!validToken(proofToken)) deny();
      return requireResult(transaction(at => {
        const session = currentSession(sessionToken, at);
        if (!session) return null;
        const proofHash = secretHash('ac-account-proof-v1', proofToken);
        const proof = get(`DELETE FROM main.ac_account_auth_proof WHERE proof_hash=? AND session_id=? AND action=?
          AND target_hash=? AND expires_at>? RETURNING authenticated_at,expires_at`, proofHash, session.session_id, action, targetHash, at);
        if (!proof) return null;
        audit('step_up_consumed', at, { accountId: session.account_id, action, targetHash });
        return Object.freeze({ proofId: proofHash, accountId: session.account_id, action, targetHash,
          authenticatedAt: proof.authenticated_at, expiresAt: proof.expires_at });
      }, true));
    },
  });
}
