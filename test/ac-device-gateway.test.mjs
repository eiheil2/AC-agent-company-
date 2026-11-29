import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createDeviceGateway } from '../src/ac-device-gateway.mjs';
import { deviceRequestBodyHash, encodeDevicePublicKey, loginSigningBytes, requestSigningBytes } from '../src/ac-device-auth.mjs';

function send(port, ca, path, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((complete, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    if (payload) headers = { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) };
    const req = request({ hostname: '127.0.0.1', port, path, method, ca, headers, agent: false }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => {
        try { complete({ status: response.statusCode, headers: response.headers, data: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
      response.on('error', reject);
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function verifyGateway(t, withAccounts) {
  const base = realpathSync(tmpdir());
  const directory = mkdtempSync(join(base, 'ac-gateway-test-'));
  t.after(() => {
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true, force: true });
  });
  const certificate = join(directory, 'certificate.pem');
  const privateKey = join(directory, 'private-key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ed25519', '-keyout', privateKey, '-out', certificate,
    '-days', '1', '-nodes', '-subj', '/CN=AC local test', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:ac.test'], { stdio: 'ignore' });
  const cert = readFileSync(certificate);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ingressProofs = new WeakSet();
  const ingressFor = (socket, accountId) => {
    if (!socket.authorized && socket.encrypted !== true) return null;
    const proof = Object.freeze({ tls: true, source: socket.remoteAddress, accountId });
    ingressProofs.add(proof);
    return proof;
  };
  const { policy, control, accounts } = createManagedCompany(db, {
    accountAuth: withAccounts ? { authorize: ({ actor }) => actor.local === true } : undefined,
    deviceAuth: {
      verifyIngress: ({ ingress }) => ingressProofs.has(ingress) ? ingress : false,
      authorize: ({ actor, accountId }) => actor ? actor.local === true : accountId === 'viewer',
    },
  });
  const reason = 'Verify the AC project gateway';
  policy.bootstrapAdmin({ principalId: 'local-admin', reason });
  const admin = { ...policy.bindActor('local-admin'), kind: 'human', local: true };
  const projectId = 'agent-company';
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: 'viewer', kind: 'human', accountRole: 'guest', reason });
  policy.setMembership(admin, { principalId: 'viewer', projectId, active: true, reason });
  for (const action of ['listTasks', 'readTask']) policy.setGrant(admin, { projectId, principalId: 'viewer', domain: 'console', action, allow: true, reason });
  policy.setGrant(admin, { projectId, principalId: admin.principal_id, domain: 'tasks', action: 'create', allow: true, reason });
  control.tasks.createTask(admin, { taskId: 'gateway-pilot', projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'test', configVersion: 1, capabilityCeilingRef: 'readonly' });
  const browserOrigin = 'https://ac.test';
  const password = 'Valid test enrollment password';
  if (accounts) await accounts.setPassword({ actor: admin, accountId: 'viewer', password, reason });
  const gateway = createDeviceGateway({ tls: { cert, key: readFileSync(privateKey) }, devices: control.devices, console: control.console,
    ingressFor, issueActor: ({ accountId }) => policy.bindActor(accountId), accounts,
    browserOrigin: withAccounts ? browserOrigin : undefined,
    identifyEnrollment: req => req.headers.authorization === 'Bearer fixture-enrollment-token' ? 'viewer' : undefined,
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const port = gateway.address().port;
  let accountCookie;
  const call = (path, options = {}) => send(port, cert, path, { ...options, headers: {
    ...(withAccounts ? { Host: 'ac.test' } : {}), ...(accountCookie ? { Cookie: accountCookie } : {}), ...options.headers,
  } });
  if (withAccounts) {
    const login = (credential, headers = {}) => call('/ac/account/login', { method: 'POST', headers,
      body: { accountId: 'viewer', password: credential } });
    assert.equal((await login(password, { Origin: 'https://other.example' })).status, 400);
    assert.equal((await login('wrong password')).status, 404);
    const accepted = await login(password, { Origin: browserOrigin });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.accountId, 'viewer');
    assert.equal(Object.hasOwn(accepted.data, 'sessionToken'), false);
    const [cookie] = accepted.headers['set-cookie'];
    assert.match(cookie, /^__Host-ac_account=[A-Za-z0-9_-]+; Path=\/; Secure; HttpOnly; SameSite=Strict;/);
    accountCookie = cookie.split(';', 1)[0];
  }
  const { privateKey: deviceKey, publicKey } = generateKeyPairSync('ed25519');
  const requestEnrollment = () => call('/ac/device/enrollment', { method: 'POST', headers: { authorization: 'Bearer fixture-enrollment-token' },
    body: { publicKey: encodeDevicePublicKey(publicKey), label: 'Test device' } });
  assert.equal((await requestEnrollment()).status, 404);
  control.devices.setEnabled(admin, { enabled: true, reason });
  const enrollment = await requestEnrollment();
  assert.equal(enrollment.status, 200);
  assert.equal(enrollment.data.status, 'pending');
  const challenge = () => call('/ac/device/challenge', { method: 'POST', body: { accountId: 'viewer', deviceId: enrollment.data.deviceId } });
  assert.equal((await challenge()).status, 404);
  control.devices.approveEnrollment(admin, { deviceId: enrollment.data.deviceId, scopes: ['console.read'], reason });
  const choice = (await challenge()).data;
  const session = (await call('/ac/device/session', { method: 'POST', body: { challengeId: choice.challengeId,
    signature: sign(null, loginSigningBytes(choice), deviceKey).toString('base64url') } })).data;
  const exactTarget = '/ac/v1/projects/agent-company/tasks/gateway-pilot';
  if (withAccounts) assert.equal((await call(exactTarget)).status, 400);
  const headersFor = target => {
    const issuedAt = Date.now();
    const requestId = randomBytes(16).toString('base64url');
    const proof = requestSigningBytes({ ...session, issuedAt, requestId, method: 'GET', target, bodyHash: deviceRequestBodyHash() });
    return { 'x-ac-session': session.sessionId, 'x-ac-request-id': requestId, 'x-ac-request-time': String(issuedAt),
      'x-ac-signature': sign(null, proof, deviceKey).toString('base64url') };
  };
  const good = headersFor(exactTarget);
  assert.equal((await call(`${exactTarget}/`, { headers: good })).status, 404);
  const details = await call(exactTarget, { headers: good });
  assert.equal(details.status, 200);
  assert.equal(details.data.task.task_id, 'gateway-pilot');
  assert.equal(details.data.pending_actions.status, 'unavailable');
  assert.equal((await call(exactTarget, { headers: good })).status, 404);
  assert.equal((await call('/ac/v1/projects/different/tasks', { headers: headersFor('/ac/v1/projects/different/tasks') })).status, 404);
  policy.setGrant(admin, { projectId, principalId: 'viewer', domain: 'console', action: 'readTask', allow: false, reason });
  assert.equal((await call(exactTarget, { headers: headersFor(exactTarget) })).status, 404);
  const listTarget = '/ac/v1/projects/agent-company/tasks';
  assert.equal((await call(listTarget, { headers: headersFor(listTarget) })).status, 200);
  if (withAccounts) {
    const logout = await call('/ac/account/logout', { method: 'POST', headers: { Origin: browserOrigin } });
    assert.equal(logout.status, 200);
    assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
    assert.equal((await call(listTarget, { headers: headersFor(listTarget) })).status, 404);
    const login = await call('/ac/account/login', { method: 'POST', body: { accountId: 'viewer', password } });
    assert.equal(login.status, 200);
    accountCookie = login.headers['set-cookie'][0].split(';', 1)[0];
    assert.equal((await call(listTarget, { headers: headersFor(listTarget) })).status, 200);
    policy.deactivatePrincipal(admin, { principalId: 'viewer', reason });
    assert.equal(db.prepare('SELECT count(*) AS count FROM ac_account_auth_session').get().count, 0);
    assert.equal(db.prepare('SELECT count(*) AS count FROM ac_device_session').get().count, 0);
  } else {
    control.devices.revokeDevice(admin, { deviceId: enrollment.data.deviceId, reason });
  }
  assert.equal((await call(listTarget, { headers: headersFor(listTarget) })).status, 404);
}

test('TLS device gateway exposes signed project reads and enforces replay and revocation', t => verifyGateway(t, false));
test('TLS account login binds the project reads to an enrolled device and revokes on logout or deactivation', t => verifyGateway(t, true));
