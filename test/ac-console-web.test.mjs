import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createLocalConsoleServer } from '../src/ac-console-web.mjs';
import { createContextUsageService } from '../src/ac-context-usage.mjs';

const password = 'console-test-not-a-production-key';
const auth = `Basic ${Buffer.from(`ac:${password}`).toString('base64')}`;
const projectId = 'demo';
const taskId = 'test-visible';
const reason = 'Console web test fixture';

function client(port, path, headers = {}, method = 'GET', body) {
  return new Promise((ok, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, headers, method }, response => {
      response.setEncoding('utf8');
      let text = '';
      response.on('data', chunk => { text += chunk; });
      response.on('end', () => ok({ code: response.statusCode, text, headers: response.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function fixture(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { policy, control } = createManagedCompany(db, options);
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const actor = policy.bindActor('admin');
  policy.createProject(actor, { projectId, reason });
  const access = (domain, action, allow = true) => policy.setGrant(actor, { projectId, principalId: 'admin', domain, action, allow, reason });
  access('tasks', 'create');
  access('console', 'listTasks');
  access('console', 'readTask');
  access('console', 'readActions');
  control.tasks.createTask(actor, { taskId, projectId, assigneeAgentId: 'fixture', objective: 'Privacy marker <private>',
    acceptanceRef: 'acceptance:fixture', configVersion: 1, capabilityCeilingRef: 'capability:fixture' });
  return { db, actor, access, control };
}

test('local web console serves only authenticated loopback views and checks live project authorization', async t => {
  const { actor, access, control } = fixture(t);
  const server = createLocalConsoleServer({ view: control.console, actor, projectId, password });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((ok, reject) => server.close(error => error ? reject(error) : ok())));
  const { port } = server.address();
  const headers = { Authorization: auth };
  assert.equal((await client(port, '/')).code, 401);
  assert.equal((await client(port, '/', { ...headers, Host: 'invalid.local' })).code, 403);
  assert.equal((await client(port, '/', { ...headers, Origin: 'https://invalid.local' })).code, 403);
  assert.equal((await client(port, '/', headers, 'POST')).code, 405);
  assert.equal((await client(port, '/?cursor=a&cursor=b', headers)).code, 400);
  assert.equal((await client(port, '/?task=missing', headers)).code, 404);
  const listing = await client(port, '/', headers);
  assert.equal(listing.code, 200);
  assert.match(listing.text, /test-visible/);
  assert.match(listing.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(listing.headers['cache-control'], 'no-store');
  const detail = await client(port, `/?task=${taskId}`, headers);
  assert.match(detail.text, /task_created/);
  assert.match(detail.text, /执行检查点/);
  assert.match(detail.text, /实际记忆引用/);
  assert.doesNotMatch(detail.text, /Privacy marker|capability:fixture|acceptance:fixture/);
  access('console', 'readActions', false);
  assert.match((await client(port, `/?task=${taskId}`, headers)).text, /不可用/);
  access('console', 'readTask', false);
  assert.equal((await client(port, `/?task=${taskId}`, headers)).code, 404);
  assert.doesNotMatch((await client(port, '/', headers)).text, /test-visible/);
});

test('local web management binds actions to the current task, origin and revision', async t => {
  const { actor, access, control } = fixture(t);
  access('tasks', 'read');
  access('tasks', 'cancel');
  let canCancel = true;
  const server = createLocalConsoleServer({ view: control.console, actor, projectId, password,
    management: {
      can: ({ action }) => action === 'cancel' && canCancel,
      execute: ({ actor: principal, taskId: targetId, expectedRevision, reason: why }) =>
        control.tasks.cancel(principal, { taskId: targetId, expectedRevision, reason: why }),
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((ok, reject) => server.close(error => error ? reject(error) : ok())));
  const { port } = server.address();
  const headers = { Authorization: auth };
  const detail = await client(port, `/?task=${taskId}`, headers);
  assert.equal(detail.code, 200);
  assert.match(detail.headers['content-security-policy'], /form-action 'self'/);
  const token = detail.text.match(/name="token" value="([\w-]+)"/)?.[1];
  assert.ok(token);
  const origin = `http://127.0.0.1:${port}`;
  const form = (flags = {}, extra = {}) => {
    const body = new URLSearchParams({ action: 'cancel', task: taskId, revision: '1', token, reason, ...flags }).toString();
    return client(port, '/task-control', { ...headers, 'content-type': 'application/x-www-form-urlencoded',
      'content-length': Buffer.byteLength(body), Origin: origin, ...extra }, 'POST', body);
  };
  assert.equal((await form({}, { Origin: 'https://other.example' })).code, 403);
  assert.equal((await form({ token: 'wrong-token' })).code, 403);
  assert.equal((await form({ revision: '8' })).code, 409);
  canCancel = false;
  assert.equal((await form()).code, 404);
  canCancel = true;
  access('tasks', 'cancel', false);
  assert.equal((await form()).code, 404);
  assert.equal(control.tasks.getTask(actor, { taskId }).state, 'draft');
  access('tasks', 'cancel');
  const result = await form();
  assert.equal(result.code, 303);
  assert.equal(result.headers.location, `/?task=${taskId}`);
  assert.equal(control.tasks.getTask(actor, { taskId }).state, 'cancelled');
  assert.equal((await form()).code, 409);
});

test('local web reference pages show scoped versions and remove unreadable sources on refresh', async t => {
  let sourceVisible = true;
  const { db, actor, access, control } = fixture(t, { verifyContextReference: () => sourceVisible });
  access('console', 'readContextUsage');
  access('context_usage', 'read');
  const observations = createContextUsageService(db, {
    authorize: () => true, verifyReference: () => true, verifyObservation: () => true,
  });
  const reference = { memoryId: 'memory-preview', revision: 3, contentHash: 'a'.repeat(64),
    messageId: 'memory-message', messageHash: 'b'.repeat(64) };
  for (let index = 0; index < 51; index++) {
    observations.record(actor, { projectId, taskId, attemptId: 'fixture-attempt', invocationId: `context-call-${index}`,
      phase: 'prepared', references: [reference], requestHash: 'c'.repeat(64), evidenceRef: 'fixture:prepared' });
  }
  const server = createLocalConsoleServer({ view: control.console, actor, projectId, password });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((ok, reject) => server.close(error => error ? reject(error) : ok())));
  const { port } = server.address();
  const headers = { Authorization: auth };
  const first = await client(port, `/?task=${taskId}`, headers);
  assert.equal(first.code, 200);
  assert.match(first.text, /实际记忆引用明细/);
  assert.match(first.text, /memory-preview @ 3/);
  assert.match(first.text, /context-call-0/);
  assert.match(first.text, /准备注入/);
  assert.match(first.text, /交给传输层不等于供应商确认/);
  assert.match(first.text, /context_after=50/);
  assert.doesNotMatch(first.text, /context-call-50/);
  const second = await client(port, `/?task=${taskId}&context_after=50`, headers);
  assert.equal(second.code, 200);
  assert.match(second.text, /context-call-50/);
  assert.doesNotMatch(second.text, /下一页引用观测/);
  sourceVisible = false;
  const hidden = await client(port, `/?task=${taskId}`, headers);
  assert.match(hidden.text, /context-call-0/);
  assert.doesNotMatch(hidden.text, /memory-preview|memory-message/);
  assert.match(hidden.text, /没有当前可见引用/);
  access('console', 'readContextUsage', false);
  const denied = await client(port, `/?task=${taskId}`, headers);
  assert.match(denied.text, /明细未获授权或观测来源不可用/);
  assert.doesNotMatch(denied.text, /context-call-0|memory-preview/);
  for (const path of [`/?task=${taskId}&context_after=-1`, `/?task=${taskId}&context_after=1&context_after=2`, '/?context_after=1']) {
    assert.equal((await client(port, path, headers)).code, 400);
  }
});
