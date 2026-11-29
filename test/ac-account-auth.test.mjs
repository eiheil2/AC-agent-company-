import assert from 'node:assert/strict';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createAccountAuth, migrateAccountAuth } from '../src/ac-account-auth.mjs';
import { createPolicyService } from '../src/ac-policy.mjs';

const password = 'passphrase for local AC test';
const replacement = 'replacement passphrase for AC test';
const source = 'local-peer-verified-by-host';
const reason = 'test administrative credential operation';
const denied = { code: 'DENIED', message: 'Account authentication or authorization denied' };
const action = 'break_glass';
const targetHash = 'abc123'.repeat(10) + 'abcd';
const otherHash = 'z'.repeat(64).replaceAll('z', '0');
const accountId = 'op-1';

function newFixture(t, overrides = {}, { persistent = false } = {}) {
  const directory = persistent ? mkdtempSync(join(tmpdir(), 'ac-account-auth-')) : null;
  const dbPath = directory ? join(directory, 'ac.db') : ':memory:';
  let db;
  const time = { now: 1000 };
  const state = { isActive: true, adminEnabled: true };
  const factor = generateKeyPairSync('ed25519');
  const encode = challenge => Buffer.from(JSON.stringify(challenge));
  const evidenceFor = challenge => sign(null, encode(challenge), factor.privateKey);
  const verifyFactor = ({ accountId: owner, challenge, evidence }) => owner === accountId && Buffer.isBuffer(evidence) &&
    verify(null, encode(challenge), factor.publicKey, evidence);
  function open() {
    if (db) db.close();
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys=ON');
    const policy = createPolicyService(db, { clock: () => time.now });
    if (policy.getEpoch() === 0) policy.bootstrapAdmin({ principalId: accountId, reason: 'bootstrap fixture' });
    const actor = policy.bindActor(accountId);
    const service = createAccountAuth(db, {
      clock: () => time.now,
      authorize: ({ actor }) => state.adminEnabled && policy.isHumanAdmin(actor),
      isAccountActive: ({ accountId }) => state.isActive && !!db.prepare(`SELECT 1 FROM ac_policy_principal
        WHERE principal_id=? AND active=1 AND kind='human'`).get(accountId),
      verifyFactor,
      ...overrides,
    });
    return { service, db, actor };
  }
  const first = open();
  t.after(() => {
    db.close();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });
  return { ...first, time, state, evidenceFor, reopen: open };
}

const set = (service, actor, secret = password) => service.setPassword({ actor, accountId, password: secret, reason });
const login = (service, overrides = {}) => service.login({ accountId, password, source, ...overrides });

function proofFor(service, sessionToken, evidenceFor) {
  const challenge = service.requestStepUp({ sessionToken, action, targetHash });
  return service.completeStepUp({ sessionToken, challengeId: challenge.challengeId, evidence: evidenceFor(challenge) });
}

test('password enrollment requires trusted management and active human registry authority', async t => {
  const { service, actor, state, db } = newFixture(t);
  const defaultDeny = createAccountAuth(db);
  await assert.rejects(set(defaultDeny, actor), denied);
  await assert.rejects(set(service, { principal_id: accountId }), denied);
  state.isActive = false;
  await assert.rejects(set(service, actor), denied);
  state.isActive = true;
  await assert.rejects(set(service, actor, 'too short'), { code: 'INVALID' });
  await assert.rejects(set(service, actor, '\ud800'.repeat(12)), { code: 'INVALID' });
  assert.deepEqual(await set(service, actor), { accountId, revoked: 0 });
  const first = db.prepare('SELECT salt,digest FROM ac_account_auth_password').get();
  assert.match(first.salt, /^[a-f0-9]{32}$/);
  assert.match(first.digest, /^[a-f0-9]{64}$/);
  await set(service, actor);
  const second = db.prepare('SELECT salt,digest FROM ac_account_auth_password').get();
  assert.notEqual(second.salt, first.salt);
  assert.notEqual(second.digest, first.digest);
});

test('E25 login failures share a response and limits persist with audited manual unblock', async t => {
  const fixture = newFixture(t, { maxAttempts: 2 }, { persistent: true });
  const { service, actor } = fixture;
  await set(service, actor);
  await assert.rejects(login(service, { accountId: 'missing-account' }), denied);
  await assert.rejects(login(service, { password: 'incorrect' }), denied);
  await assert.rejects(login(service, { password: undefined }), denied);
  await assert.rejects(login(service), denied);
  const restarted = fixture.reopen();
  await assert.rejects(login(restarted.service), denied);
  assert.throws(() => restarted.service.clearRateLimit({ actor: { principal_id: accountId }, accountId, source, reason }), denied);
  assert.deepEqual(restarted.service.clearRateLimit({ actor: restarted.actor, accountId, source, reason }), { cleared: 1 });
  const session = await login(restarted.service);
  assert.equal(restarted.service.authenticate(session).accountId, accountId);
  const audit = restarted.db.prepare('SELECT * FROM ac_account_auth_audit').all();
  assert.equal(audit.filter(event => event.event === 'login_rate_limited').length, 1);
  assert.equal(audit.filter(event => event.event === 'login_rate_cleared').length, 1);
  for (const sensitive of [source, password, 'incorrect', reason, session.sessionToken, 'missing-account']) {
    assert.equal(JSON.stringify(audit).includes(sensitive), false);
  }
});

test('source ceiling covers varied account IDs and releases after the backoff', async t => {
  const { service, actor, time, db } = newFixture(t, { maxAttempts: 1, windowMs: 1000, lockMs: 2000 });
  await set(service, actor);
  for (const unknown of ['unknown-1', 'unknown-2', 'unknown-3']) await assert.rejects(login(service, { accountId: unknown }), denied);
  await assert.rejects(login(service), denied);
  const event = db.prepare("SELECT account_key FROM ac_account_auth_audit WHERE event='login_rate_limited'").get();
  assert.equal(event.account_key, null);
  await login(service, { source: 'another-host-verified-source' });
  time.now += 2000;
  await login(service);
});

test('password derivation is asynchronous, capped, and rechecks credentials revoked during hashing', async t => {
  const { service, actor, db } = newFixture(t, { maxConcurrentKdfs: 1 });
  await set(service, actor);
  const first = login(service);
  assert.equal(db.isTransaction, false);
  await assert.rejects(login(service, { source: 'different-source' }), denied);
  assert.equal(service.disablePassword({ actor, accountId, reason }).disabled, true);
  await assert.rejects(first, denied);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ac_account_auth_session').get().n, 0);
});

test('sessions persist by hash, rotate, expire, and follow credential and account revocation', async t => {
  const fixture = newFixture(t, { sessionTtlMs: 100, maxAuthenticationAgeMs: 180 }, { persistent: true });
  const { service, actor, time, state, db } = fixture;
  await set(service, actor);
  const session = await login(service);
  const hashRow = db.prepare('SELECT token_hash FROM ac_account_auth_session').get();
  assert.match(hashRow.token_hash, /^[a-f0-9]{64}$/);
  assert.throws(() => service.authenticate({ sessionToken: hashRow.token_hash }), denied);
  const restarted = fixture.reopen();
  assert.deepEqual(restarted.service.authenticate(session), { accountId, sessionId: session.sessionId, authenticatedAt: 1000, expiresAt: 1100 });
  state.isActive = false;
  assert.throws(() => restarted.service.authenticate(session), denied);
  assert.equal(restarted.service.revokeSessions({ actor: restarted.actor, accountId, reason }).revoked, 1);
  state.isActive = true;
  assert.throws(() => restarted.service.authenticate(session), denied);
  const current = await login(restarted.service);
  time.now += 95;
  const rotated = restarted.service.rotateSession(current);
  assert.throws(() => restarted.service.authenticate(current), denied);
  assert.equal(rotated.expiresAt, 1180);
  time.now = 1180;
  assert.throws(() => restarted.service.authenticate(rotated), denied);
  const active = await login(restarted.service);
  assert.equal((await set(restarted.service, restarted.actor, replacement)).revoked, 1);
  assert.throws(() => restarted.service.authenticate(active), denied);
  await assert.rejects(login(restarted.service), denied);
  time.now += 60_000;
  const updated = await login(restarted.service, { password: replacement });
  assert.equal(restarted.service.revokeSession(updated), true);
  assert.throws(() => restarted.service.authenticate(updated), denied);
});

test('E27 independent signed proof is exact, expiring and single-use, with rollback-safe consumption', async t => {
  const { service, actor, time, evidenceFor, db } = newFixture(t, { proofTtlMs: 25, sessionTtlMs: 1000, maxAttempts: 10 });
  await set(service, actor);
  const first = await login(service);
  const second = await login(service);
  const challenge = service.requestStepUp({ ...first, action, targetHash });
  assert.throws(() => service.completeStepUp({ ...second, challengeId: challenge.challengeId, evidence: evidenceFor(challenge) }), denied);
  assert.throws(() => service.completeStepUp({ ...first, challengeId: challenge.challengeId, evidence: password }), denied);
  assert.throws(() => service.completeStepUp({ ...first, challengeId: challenge.challengeId, evidence: evidenceFor(challenge) }), denied);
  const proof = proofFor(service, first.sessionToken, evidenceFor);
  const bound = { ...first, ...proof, action, targetHash };
  assert.throws(() => service.consumeStepUp({ ...bound, sessionToken: second.sessionToken }), denied);
  assert.throws(() => service.consumeStepUp({ ...bound, targetHash: otherHash }), denied);
  assert.throws(() => service.consumeStepUp({ ...bound, action: 'decommission' }), denied);
  db.exec('BEGIN IMMEDIATE');
  const use = service.consumeStepUp(bound);
  assert.equal(use.accountId, accountId);
  db.exec('ROLLBACK');
  assert.deepEqual(service.consumeStepUp(bound), use);
  assert.throws(() => service.consumeStepUp(bound), denied);
  const expiring = proofFor(service, first.sessionToken, evidenceFor);
  time.now = expiring.expiresAt;
  assert.throws(() => service.consumeStepUp({ ...first, ...expiring }), denied);
  const revokeProof = proofFor(service, first.sessionToken, evidenceFor);
  service.rotateSession(first);
  assert.throws(() => service.consumeStepUp({ ...first, ...revokeProof }), denied);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ac_account_auth_proof').get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM ac_account_auth_audit WHERE event='step_up_consumed'").get().n, 1);
});

test('factor hook denies by default, rejects promises, and rechecks expiry after verification', async t => {
  const fixture = newFixture(t, { challengeTtlMs: 10 });
  const { service, actor, db, time } = fixture;
  await set(service, actor);
  const session = await login(service);
  const hooks = { clock: () => time.now, isAccountActive: () => true, challengeTtlMs: 10 };
  const deniedFactor = createAccountAuth(db, hooks);
  const asyncFactor = createAccountAuth(db, { ...hooks, verifyFactor: () => Promise.reject(new Error('test')) });
  const lateFactor = createAccountAuth(db, { ...hooks, verifyFactor: () => { time.now += 10; return true; } });
  for (const candidate of [deniedFactor, asyncFactor, lateFactor]) {
    const issued = candidate.requestStepUp({ ...session, action, targetHash });
    assert.throws(() => candidate.completeStepUp({ ...session, challengeId: issued.challengeId, evidence: true }), denied);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ac_account_auth_proof').get().n, 0);
  assert.throws(() => createAccountAuth(db, { verifyFactor: async () => true }), { code: 'INVALID' });
  migrateAccountAuth(db);
  time.now--;
  assert.throws(() => service.authenticate(session), { code: 'CLOCK' });
});
