import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  createDeviceAuth, deviceRequestBodyHash, encodeDevicePublicKey, loginSigningBytes, requestSigningBytes,
} from '../src/ac-device-auth.mjs';

const admin = Object.freeze({ principal_id: 'local-admin', kind: 'human', local: true });
const accountId = 'account-a';
const source = '127.0.0.21';
const enrolledIngress = Object.freeze({ tls: true, source, accountId });
const loginIngress = Object.freeze({ tls: true, source });
const reason = 'operator reason may contain sensitive case information';
const viewScope = { requiredScope: 'status.read' };
const adminActions = new Set(['setEnabled', 'approveEnrollment', 'revokeDevice', 'unblock', 'listAudit']);
const encodeSignature = (key, bytes) => sign(null, bytes, key).toString('base64url');
const keyPair = () => generateKeyPairSync('ed25519');
const denied = action => assert.throws(action, { code: 'DENIED' });

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-device-auth-'));
  const path = join(directory, 'device.db');
  const state = { now: 1000, acl: true, stepUp: true, deviceActive: true };
  let db;
  function reopen(config = {}) {
    db?.close();
    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return createDeviceAuth(db, {
      clock: () => state.now,
      verifyIngress: ({ ingress }) => [enrolledIngress, loginIngress].includes(ingress) ? ingress : false,
      authorize: input => {
        if (adminActions.has(input.action)) return state.stepUp && input.actor === admin;
        if (input.accountId !== accountId || !state.deviceActive) return false;
        return input.action === 'authorizeRequest' ? state.acl : true;
      },
      requestTtlMs: 50, challengeTtlMs: 200, sessionTtlMs: 1000, lockMs: 5000, windowMs: 3000,
      enrollmentTtlMs: 700, ...options, ...config,
    });
  }
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const service = reopen();
  return { service, reopen, state, db: () => db };
}

function enroll(service, keys = keyPair()) {
  const request = service.requestEnrollment(enrolledIngress, { publicKey: encodeDevicePublicKey(keys.publicKey), label: 'test watch' });
  return { deviceId: request.deviceId, keys };
}
function approve(service, device) {
  return service.approveEnrollment(admin, { deviceId: device.deviceId, scopes: ['status.read'], reason });
}
function login(service, { deviceId, keys }) {
  const challenge = service.requestChallenge(loginIngress, { accountId, deviceId });
  return service.authenticate(loginIngress, { challengeId: challenge.challengeId,
    signature: encodeSignature(keys.privateKey, loginSigningBytes(challenge)) });
}
function signRequest(session, keys, fields) {
  const { body = Buffer.alloc(0), issuedAt = 1000, target = '/status?view=project',
    method = 'GET', requestId = randomBytes(16).toString('base64url') } = fields ?? {};
  const signature = encodeSignature(keys.privateKey, requestSigningBytes({ ...session, issuedAt, target,
    method, requestId, bodyHash: deviceRequestBodyHash(body) }));
  return { sessionId: session.sessionId, issuedAt, target, method, requestId, body, signature };
}

test('remote access defaults off and pending enrollment needs a verified local administrator', t => {
  const { service, state } = fixture(t);
  denied(() => enroll(service));
  denied(() => service.setEnabled({ ...admin, kind: 'agent' }, { enabled: true, reason }));
  service.setEnabled(admin, { enabled: true, reason });
  denied(() => service.requestEnrollment(loginIngress, { label: 'anonymous', publicKey: encodeDevicePublicKey(keyPair().publicKey) }));
  denied(() => service.requestEnrollment({ ...enrolledIngress }, { label: 'spoof', publicKey: encodeDevicePublicKey(keyPair().publicKey) }));
  const device = enroll(service);
  denied(() => login(service, device));
  state.stepUp = false;
  denied(() => approve(service, device));
  state.stepUp = true;
  assert.equal(approve(service, device).status, 'active');
  assert.equal(login(service, device).accountId, accountId);
});

test('challenge binds the device and ingress source, expires, and is consumed on the first proof', t => {
  const { service, state } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const device = enroll(service);
  approve(service, device);
  function requestChallenge() { return service.requestChallenge(loginIngress, { accountId, deviceId: device.deviceId }); }
  const challenge = requestChallenge();
  const good = { challengeId: challenge.challengeId, signature: encodeSignature(device.keys.privateKey, loginSigningBytes(challenge)) };
  denied(() => service.authenticate({ tls: true, source: 'different' }, good));
  assert.equal(service.authenticate(loginIngress, good).deviceId, device.deviceId);
  denied(() => service.authenticate(loginIngress, good));
  const second = requestChallenge();
  const proof = { challengeId: second.challengeId, signature: encodeSignature(device.keys.privateKey, loginSigningBytes(second)) };
  denied(() => service.authenticate(loginIngress, { ...proof, signature: encodeSignature(keyPair().privateKey, loginSigningBytes(second)) }));
  denied(() => service.authenticate(loginIngress, proof));
  const expired = requestChallenge();
  state.now = expired.expiresAt;
  denied(() => service.authenticate(loginIngress, { challengeId: expired.challengeId,
    signature: encodeSignature(device.keys.privateKey, loginSigningBytes(expired)) }));
});

test('signed requests bind exact wire target, method and bytes, and current scope/ACL', t => {
  const { service, state, reopen } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const device = enroll(service);
  approve(service, device);
  const session = login(service, device);
  const proof = signRequest(session, device.keys, { body: Buffer.from('original body') });
  for (const modified of [{ target: '/status?view=other' }, { method: 'POST' }, { body: Buffer.from('altered body') }]) {
    denied(() => service.authorizeRequest(loginIngress, { ...proof, ...modified }, viewScope));
  }
  denied(() => service.authorizeRequest(loginIngress, proof, { requiredScope: 'status.write' }));
  state.acl = false;
  denied(() => service.authorizeRequest(loginIngress, proof, viewScope));
  state.acl = true;
  assert.deepEqual(service.authorizeRequest(loginIngress, proof, viewScope), {
    accountId, deviceId: device.deviceId,
    request: { method: proof.method, target: proof.target, bodyHash: deviceRequestBodyHash(proof.body) },
  });
  const afterRestart = reopen();
  denied(() => afterRestart.authorizeRequest(loginIngress, proof, viewScope));
  state.now += 51;
  const reusedRequestId = signRequest(session, device.keys, { requestId: proof.requestId, issuedAt: state.now });
  denied(() => afterRestart.authorizeRequest(loginIngress, reusedRequestId, viewScope));
  const newProof = signRequest(session, device.keys, { issuedAt: state.now });
  assert.equal(afterRestart.authorizeRequest(loginIngress, newProof, viewScope).accountId, accountId);
  state.deviceActive = false;
  denied(() => afterRestart.authorizeRequest(loginIngress, signRequest(session, device.keys, { issuedAt: state.now }), viewScope));
});

test('device revocation immediately blocks prior sessions and signed URLs but leaves another device active', t => {
  const { service, reopen } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const first = enroll(service);
  const backup = enroll(service);
  approve(service, first);
  approve(service, backup);
  const firstSession = login(service, first);
  const backupSession = login(service, backup);
  const oldUrl = signRequest(firstSession, first.keys, { target: '/artifacts/bytes?record=test&version=2' });
  service.revokeDevice(admin, { deviceId: first.deviceId, reason });
  const afterRestart = reopen();
  denied(() => afterRestart.authorizeRequest(loginIngress, oldUrl, viewScope));
  denied(() => login(afterRestart, first));
  denied(() => enroll(afterRestart, first.keys));
  assert.equal(afterRestart.authorizeRequest(loginIngress, signRequest(backupSession, backup.keys), viewScope).deviceId, backup.deviceId);
  const backupProof = signRequest(backupSession, backup.keys);
  afterRestart.setEnabled(admin, { enabled: false, reason });
  afterRestart.setEnabled(admin, { enabled: true, reason });
  denied(() => afterRestart.authorizeRequest(loginIngress, backupProof, viewScope));
});

test('consecutive denied logins trigger bounded lockout and authorized local unblock without secrets in audit', t => {
  const { service } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const device = enroll(service);
  approve(service, device);
  const secret = 'deliberately malformed secret proof';
  let lastChallenge;
  for (let i = 0; i < 5; i++) {
    lastChallenge = service.requestChallenge(loginIngress, { accountId, deviceId: device.deviceId });
    denied(() => service.authenticate(loginIngress, { challengeId: lastChallenge.challengeId, signature: secret }));
  }
  assert.throws(() => login(service, device), { code: 'RATE_LIMIT' });
  denied(() => service.unblock({ ...admin, local: false }, { source, accountId, reason }));
  assert.ok(service.unblock(admin, { source, accountId, reason }).cleared > 0);
  const session = login(service, device);
  const audit = service.listAudit(admin, { reason });
  assert.ok(audit.some(entry => entry.event === 'login_rate_limited'));
  assert.ok(audit.some(entry => entry.event === 'login_unblocked'));
  const serialized = JSON.stringify(audit);
  for (const privateValue of [secret, reason, source, lastChallenge.nonce, lastChallenge.challengeId,
    session.sessionId, encodeDevicePublicKey(device.keys.publicKey)]) assert.ok(!serialized.includes(privateValue));
});

test('repeated use of one consumed challenge remains subject to the account and source limit', t => {
  const { service } = fixture(t, { maxAttempts: 2 });
  service.setEnabled(admin, { enabled: true, reason });
  const device = enroll(service);
  approve(service, device);
  const challenge = service.requestChallenge(loginIngress, { accountId, deviceId: device.deviceId });
  const rejectedProof = { challengeId: challenge.challengeId, signature: 'malformed proof' };
  denied(() => service.authenticate(loginIngress, rejectedProof));
  denied(() => service.authenticate(loginIngress, rejectedProof));
  assert.throws(() => service.authenticate(loginIngress, rejectedProof), { code: 'RATE_LIMIT' });
  service.unblock(admin, { accountId, source, reason });
  denied(() => service.authenticate(loginIngress, rejectedProof));
  assert.equal(login(service, device).accountId, accountId);
});

test('signed rotation revokes the preceding session and both request and session expiry are enforced', t => {
  const { service, state } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const device = enroll(service);
  approve(service, device);
  const original = login(service, device);
  const rotation = signRequest(original, device.keys, { method: 'POST', target: '/ac/device/session/rotate' });
  const rotated = service.rotateSession(loginIngress, rotation);
  assert.notEqual(rotated.sessionId, original.sessionId);
  denied(() => service.rotateSession(loginIngress, rotation));
  denied(() => service.authorizeRequest(loginIngress, signRequest(original, device.keys), viewScope));
  const shortLived = signRequest(rotated, device.keys);
  state.now += 50;
  denied(() => service.authorizeRequest(loginIngress, shortLived, viewScope));
  state.now = rotated.expiresAt;
  denied(() => service.authorizeRequest(loginIngress, signRequest(rotated, device.keys, { issuedAt: state.now }), viewScope));
  state.now--;
  assert.throws(() => login(service, device), { code: 'CLOCK' });
});

test('pending request limits, expiry and explicit admin authorization fail closed across restarts', t => {
  const { service, state, reopen } = fixture(t);
  service.setEnabled(admin, { enabled: true, reason });
  const requests = [enroll(service), enroll(service), enroll(service)];
  assert.throws(() => enroll(service), { code: 'RATE_LIMIT' });
  state.now += 700;
  denied(() => approve(service, requests[0]));
  const reEnrollment = enroll(service, requests[0].keys);
  assert.notEqual(reEnrollment.deviceId, requests[0].deviceId);
  denied(() => approve(service, requests[0]));
  const noPolicy = reopen({ authorize: () => ({ allowed: true }) });
  denied(() => approve(noPolicy, reEnrollment));
  denied(() => noPolicy.setEnabled(admin, { enabled: false, reason }));
});
