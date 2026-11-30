import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createConsoleApprovalService } from '../src/ac-console-approvals.mjs';
import { createLocalConsoleServer } from '../src/ac-console-web.mjs';

const projectId = 'approval-project';
const taskId = 'model-review';
const scope = { projectId, taskId };
const reason = 'Review the exact persisted model request';
const password = 'fixture-local-console-password';
const authorization = `Basic ${Buffer.from(`ac:${password}`).toString('base64')}`;
const route = { runtimeId: 'fixture', adapterVersion: '1', provider: 'fixture', model: 'text', requiresApproval: true };

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ac-console-approvals-'));
  let db;
  let company;
  let admin;
  let worker;
  let clock = 100;
  let sends = 0;
  let binding;
  function open() {
    db = new DatabaseSync(join(root, 'control.db'));
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    company = createManagedCompany(db, { clock: () => clock, verifyCapabilityCeiling: () => true,
      verifyActionEvidence: ({ observation }) => observation.evidenceRef === 'fixture:receipt',
      runtimeInvocation: {
        resolveAdapter: () => ({ route, adapter: { sendTask({ model }) { sends++; return { model, text: 'Read-only model review' }; } } }),
        attestReceipt: () => 'fixture:receipt',
      },
    });
  }
  open();
  t.after(() => {
    db.close();
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true, force: true });
  });
  const { policy, control } = company;
  policy.bootstrapAdmin({ principalId: 'operator', reason });
  admin = policy.bindActor('operator');
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: 'worker', kind: 'agent', reason });
  policy.setMembership(admin, { projectId, principalId: 'worker', active: true, reason });
  const grant = (principalId, domain, entries) => {
    for (const action of entries) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant('operator', 'tasks', ['create', 'read', 'events', 'schedule', 'lease', 'attempt_config']);
  grant('operator', 'console', ['listTasks', 'readTask', 'readApprovals']);
  grant('operator', 'actions', ['listPendingApprovals', 'approve', 'revokeApproval', 'createIntent', 'requestApproval']);
  grant('worker', 'tasks', ['read', 'start']);
  grant('worker', 'actions', ['createIntent', 'requestApproval', 'dispatch', 'recordResult']);
  const created = control.tasks.createTask(admin, { ...scope, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'once-after-review', configVersion: 1, capabilityCeilingRef: 'text-only' });
  const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: created.revision });
  const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, ...route, leaseMs: 100_000 });
  binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  worker = policy.bindActor('worker', binding);
  control.tasks.start(worker, { ...binding, expectedRevision: leased.task.revision });
  const input = { ...binding, prompt: 'Review this local fixture', step: 'review', invocationId: 'call-1', adapterRequestId: 'request-1' };
  return {
    get db() { return db; }, get company() { return company; }, get control() { return company.control; },
    get actor() { return admin; }, get worker() { return worker; }, get sends() { return sends; }, input,
    get service() { return createConsoleApprovalService(company); },
    reopen() {
      db.close(); open();
      admin = company.policy.bindActor('operator');
      worker = company.policy.bindActor('worker', binding);
    },
    async pending() {
      const intent = await company.control.runtime.prepare(worker, input);
      return company.control.actions.requestApproval({ actor: worker, intentId: intent.intentId, expiresAt: clock + 10_000 });
    },
    elevated() {
      const intent = company.control.actions.createIntent({ actor: admin, ...scope, logicalAction: 'elevated-review',
        targetScope: 'restricted-target', args: { fixture: true }, requiredApproval: true, risk: 'elevated', policyEpoch: company.policy.getEpoch() });
      return company.control.actions.requestApproval({ actor: admin, intentId: intent.intentId, expiresAt: clock + 10_000 });
    },
    revoke(domain, action) { company.policy.setGrant(admin, { projectId, principalId: 'operator', domain, action, allow: false, reason }); },
    expire() { clock += 10_001; },
  };
}

function client(port, path, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, agent: false,
      headers: { Authorization: authorization, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function serverFor(t, f, manage = true) {
  const service = f.service;
  const server = createLocalConsoleServer({ view: f.control.console, actor: f.actor, projectId, password,
    management: manage ? { can: () => false, execute: () => assert.fail('Unexpected task operation') } : undefined,
    approvals: manage ? service : undefined });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((ok, reject) => server.close(error => error ? reject(error) : ok())));
  const { port } = server.address();
  return {
    port,
    get: () => client(port, `/?task=${taskId}`),
    post(values, headers = {}, suffix = '') {
      const body = new URLSearchParams(values).toString() + suffix;
      return client(port, '/action-approval', { method: 'POST', body,
        headers: { Origin: `http://127.0.0.1:${port}`, 'content-type': 'application/x-www-form-urlencoded',
          'content-length': Buffer.byteLength(body), ...headers } });
    },
  };
}

function form(html, approvalId) {
  const article = html.match(new RegExp(`<article[^>]+data-approval="${approvalId}">([\\s\\S]*?)</article>`))?.[1];
  assert.ok(article, 'The original pending approval must appear in the page');
  return { action: 'approve', reason, ...Object.fromEntries([...article.matchAll(/type="hidden" name="([a-z_]+)" value="([A-Za-z0-9_.:-]+)"/g)]
    .map(([, key, value]) => [key, value])) };
}

test('a reopened console reviews the original model approval and the runtime consumes it once', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  f.reopen();
  const web = await serverFor(t, f);
  const page = await web.get();
  assert.equal(page.status, 200);
  assert.match(page.text, new RegExp(approval.normalizedArgsHash));
  assert.doesNotMatch(page.text, /Review this local fixture/);
  assert.equal(f.sends, 0);
  const reviewed = form(page.text, approval.approvalId);
  assert.equal(reviewed.approval, approval.approvalId);
  assert.equal(reviewed.expires_at, String(approval.expiresAt));
  assert.equal((await web.post(reviewed)).status, 303);
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'approved');
  assert.equal(f.sends, 0, 'A review decision must not initiate a model request');
  assert.equal((await web.post(reviewed)).status, 409, 'The original pending form cannot approve an already approved request');
  const result = await f.control.runtime.invoke(f.worker, { ...f.input, approvalId: approval.approvalId });
  assert.equal(result.state, 'observed');
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'consumed');
  await assert.rejects(f.control.runtime.invoke(f.worker, { ...f.input, approvalId: approval.approvalId,
    invocationId: 'call-2', adapterRequestId: 'request-2' }));
  assert.equal(f.sends, 1);
  assert.doesNotMatch((await web.get()).text, /data-approval=/);
});

test('the approval form refuses altered bindings, foreign origins, invalid tokens and expiration', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  const web = await serverFor(t, f);
  const reviewed = form((await web.get()).text, approval.approvalId);
  assert.equal((await web.post(reviewed, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await web.post({ ...reviewed, token: 'invalid' })).status, 403);
  assert.equal((await web.post(reviewed, {}, '&approval=duplicate')).status, 400);
  assert.equal((await web.post({ ...reviewed, revision: '999' })).status, 409);
  for (const changed of [{ args_hash: '0'.repeat(64) }, { policy_epoch: '0' }, { expires_at: '1' }]) {
    assert.equal((await web.post({ ...reviewed, ...changed })).status, 409);
  }
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  f.expire();
  assert.equal((await web.post(reviewed)).status, 409);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM ac_action_dispatches').get().count, 0);
  assert.equal(f.sends, 0);
});

test('read-only pages and revoked review grants cannot decide approvals', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  const readOnly = await serverFor(t, f, false);
  assert.doesNotMatch((await readOnly.get()).text, /data-approval=/);
  assert.equal((await readOnly.post({})).status, 403);
  assert.equal((await client(readOnly.port, '/action-approval', { method: 'POST' })).status, 405);
  const web = await serverFor(t, f);
  const reviewed = form((await web.get()).text, approval.approvalId);
  f.revoke('console', 'readApprovals');
  assert.equal((await web.post(reviewed)).status, 404);
  assert.doesNotMatch((await web.get()).text, new RegExp(approval.approvalId));
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  const second = fixture(t);
  const another = await second.pending();
  const otherWeb = await serverFor(t, second);
  const otherForm = form((await otherWeb.get()).text, another.approvalId);
  second.revoke('actions', 'approve');
  assert.equal((await otherWeb.post(otherForm)).status, 404);
  assert.equal(second.sends, 0);
});

test('elevated approval stays behind step-up while a scoped revocation is available', async t => {
  const f = fixture(t);
  const approval = f.elevated();
  const web = await serverFor(t, f);
  const page = await web.get();
  const reviewed = form(page.text, approval.approvalId);
  assert.match(page.text, /批准此动作需要增强认证/);
  assert.doesNotMatch(page.text, /value="approve"/);
  assert.equal((await web.post(reviewed)).status, 404);
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  assert.equal((await web.post({ ...reviewed, action: 'revoke' })).status, 303);
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'revoked');
  assert.equal(f.sends, 0);
});

test('the ledger rechecks the reviewed task revision inside its write transaction', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  const task = f.control.tasks.getTask(f.actor, { taskId });
  assert.throws(() => f.control.actions.approve({ actor: f.actor, approvalId: approval.approvalId, reason,
    expected: { ...scope, normalizedArgsHash: approval.normalizedArgsHash, policyEpoch: approval.policyEpoch,
      expiresAt: approval.expiresAt, taskRevision: task.revision - 1 } }), { code: 'ACTION_NOT_AUTHORIZED' });
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
});

test('the console rechecks its review permission under the ledger write lock', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  let lockedChecks = 0;
  const service = createConsoleApprovalService({ ...f.company, policy: { ...f.company.policy,
    authorize(request) {
      if (request.domain === 'console' && request.action === 'readApprovals' && f.db.isTransaction) {
        lockedChecks++;
        return false;
      }
      return f.company.policy.authorize(request);
    },
  } });
  const task = f.control.tasks.getTask(f.actor, { taskId });
  const reviewed = { ...scope, expectedRevision: task.revision, approvalId: approval.approvalId,
    normalizedArgsHash: approval.normalizedArgsHash, policyEpoch: approval.policyEpoch, expiresAt: approval.expiresAt, reason };
  for (const action of ['approve', 'revoke']) {
    assert.throws(() => service.decide(f.actor, { ...reviewed, action }), error =>
      error.code === 'ACTION_NOT_AUTHORIZED' && error.cause?.code === 'DENIED');
    assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  }
  assert.equal(lockedChecks, 2);
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM ac_action_dispatches').get().count, 0);
  assert.equal(f.sends, 0);
});

test('an approval for another task or project cannot be decided through this task page', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  const web = await serverFor(t, f);
  const reviewed = form((await web.get()).text, approval.approvalId);
  assert.equal((await web.post({ ...reviewed, task: 'other-task' })).status, 404);
  assert.throws(() => f.service.decide(f.actor, { ...scope, projectId: 'other-project',
    expectedRevision: Number(reviewed.revision), approvalId: approval.approvalId,
    normalizedArgsHash: approval.normalizedArgsHash, policyEpoch: approval.policyEpoch, expiresAt: approval.expiresAt,
    action: 'approve', reason }), { code: 'DENIED' });
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  assert.equal(f.sends, 0);
});

test('approval pagination remains stable when the preceding page is approved or revoked', async t => {
  const f = fixture(t);
  for (let index = 0; index < 51; index++) {
    const intent = f.control.actions.createIntent({ actor: f.actor, ...scope, logicalAction: `batch-${index}`,
      targetScope: 'local-fixture', args: { index }, requiredApproval: true, risk: 'normal',
      policyEpoch: f.company.policy.getEpoch() });
    f.control.actions.requestApproval({ actor: f.actor, intentId: intent.intentId, expiresAt: 10_100 });
  }
  const first = f.service.list(f.actor, scope);
  assert.equal(first.entries.length, 50);
  assert.equal(first.more, true);
  const web = await serverFor(t, f);
  const page = await web.get();
  const nextLink = page.text.match(/href="([^"]*approval_after=[^"]+)"/)?.[1].replaceAll('&amp;', '&');
  assert.ok(nextLink);
  const last = first.entries.at(-1);
  assert.equal(first.nextAfterApprovalId, last.approvalId);
  const task = f.control.tasks.getTask(f.actor, { taskId });
  const reviewed = { ...scope, expectedRevision: task.revision, approvalId: last.approvalId,
    normalizedArgsHash: last.normalizedArgsHash, policyEpoch: last.policyEpoch, expiresAt: last.expiresAt, reason };
  f.service.decide(f.actor, { ...reviewed, action: 'approve' });
  const after = f.service.list(f.actor, { ...scope, afterApprovalId: last.approvalId });
  assert.equal(after.entries.length, 1);
  assert.equal(after.nextAfterApprovalId, null);
  assert.equal(after.more, false);
  f.service.decide(f.actor, { ...reviewed, action: 'revoke' });
  assert.deepEqual(f.service.list(f.actor, { ...scope, afterApprovalId: last.approvalId }), after);
  const next = await client(web.port, nextLink);
  assert.equal(next.status, 200);
  assert.match(next.text, new RegExp(`data-approval="${after.entries[0].approvalId}"`));
  assert.doesNotMatch(next.text, new RegExp(`data-approval="${last.approvalId}"`));
  assert.doesNotMatch(next.text, /下一页动作审批/);
  assert.equal((await client(web.port, '/?approval_after=position')).status, 400);
  assert.equal((await client(web.port, `/?task=${taskId}&approval_after=invalid%2Fposition`)).status, 400);
  assert.equal(f.sends, 0);
});

test('administrative review remains unavailable in maintenance mode and to non-administrator identities', async t => {
  const f = fixture(t);
  const approval = await f.pending();
  const task = f.control.tasks.getTask(f.actor, { taskId });
  const reviewed = { ...scope, expectedRevision: task.revision, approvalId: approval.approvalId,
    normalizedArgsHash: approval.normalizedArgsHash, policyEpoch: approval.policyEpoch, expiresAt: approval.expiresAt,
    action: 'approve', reason };
  const web = await serverFor(t, f);
  const originalForm = form((await web.get()).text, approval.approvalId);
  for (const action of ['read', 'events']) {
    f.company.policy.setGrant(f.actor, { projectId, principalId: 'worker', domain: 'tasks', action, allow: true, reason });
  }
  f.company.policy.setGrant(f.actor, { projectId, principalId: 'worker', domain: 'console', action: 'readApprovals', allow: true, reason });
  for (const action of ['listPendingApprovals', 'approve', 'revokeApproval']) {
    assert.throws(() => f.company.policy.setGrant(f.actor, { projectId, principalId: 'worker', domain: 'actions', action, allow: true, reason }),
      { code: 'DENIED' });
  }
  assert.throws(() => f.service.list(f.worker, scope), { code: 'DENIED' });
  assert.throws(() => f.service.decide(f.worker, reviewed), { code: 'DENIED' });
  f.control.operating.set(f.actor, { mode: 'maintenance', expectedRevision: 0, reason });
  assert.throws(() => f.service.list(f.actor, scope), { code: 'DENIED' });
  assert.throws(() => f.service.decide(f.actor, reviewed), { code: 'DENIED' });
  assert.doesNotMatch((await web.get()).text, new RegExp(approval.approvalId));
  assert.notEqual((await web.post(originalForm)).status, 303);
  assert.equal(f.control.actions.getApproval(approval.approvalId).state, 'pending');
  assert.equal(f.sends, 0);
});
