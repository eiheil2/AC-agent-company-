import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { apply, Config, inject } from '../plugin/company-memory.mjs';
import { createManagedCompany } from '../src/ac-company.mjs';
import { initializeLocalCompany } from '../src/ac-local-setup.mjs';
import { OperationalStore } from '../src/operations.mjs';

const toolName = 'ac_task_memory';
const rootDir = realpathSync(tmpdir());
const fixturePrefix = 'ac-dsh-company-memory-';
const reason = 'Verify DSH task memory in an isolated fixture';
const write = { title: 'Attempt evidence', content: 'A candidate written by a bound child.',
  reason, idempotency_key: 'candidate-1' };
const query = { query: 'Attempt evidence' };

function fixture(t) {
  const root = mkdtempSync(join(rootDir, fixturePrefix));
  assert.equal(realpathSync(root), root);
  assert.equal(dirname(root), rootDir);
  assert.ok(root.startsWith(join(rootDir, fixturePrefix)));
  const disposers = [];
  let db;
  let store;
  t.after(() => {
    for (const release of disposers) release();
    store?.close();
    db?.close();
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true });
  });
  const controlDirectory = join(root, 'control');
  const memoryDirectory = join(root, 'memory');
  initializeLocalCompany({ directory: controlDirectory, projectId: 'one', adminId: 'admin', workerId: 'normal', reason });
  db = new DatabaseSync(join(controlDirectory, 'ac.db'));
  store = new OperationalStore({ directory: memoryDirectory });
  const { policy, control } = createManagedCompany(db);
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId: 'two', reason });
  const grant = (projectId, principalId, domain, actions, allow = true) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, reason, allow });
  };
  for (const projectId of ['one', 'two']) {
    grant(projectId, 'admin', 'tasks', ['create', 'read', 'schedule', 'lease', 'attempt_config', 'cancel']);
  }
  const agents = new Map();
  const sessions = new Map();
  const config = { controlDirectory, memoryDirectory, bindings: [] };
  const actors = {};
  function addWorker(principalId, mode, projectId = 'one', { memoryAdmin = false, controlGrant = true, storeGrant = true } = {}) {
    const taskId = `task-${principalId}`;
    if (principalId !== 'normal') policy.registerPrincipal(admin, { principalId, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId, active: true, reason });
    grant(projectId, principalId, 'tasks', ['start']);
    if (controlGrant) grant(projectId, principalId, 'memory', ['memory:remember', 'memory:recall', 'memory:get', 'memory:review', 'archive:search']);
    const scope = mode === 'isolated' ? `task:${taskId}` : `project:${projectId}`;
    const capabilities = ['read', 'write', 'review', 'archive'];
    store.registerPrincipal({ id: principalId, kind: 'agent', admin: memoryAdmin });
    if (storeGrant) store.grant({ principal_id: principalId, scope, actions: capabilities });
    store.configureTask({ task_id: taskId, principal_id: principalId, project_id: projectId,
      mode, read_scopes: [scope], write_scope: scope, archive_read_scopes: [scope], capabilities });
    const created = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: principalId, objective: reason,
      memoryMode: mode, acceptanceRef: 'fixture-acceptance', capabilityCeilingRef: 'fixture-memory', configVersion: 1 });
    const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: created.revision });
    const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision,
      runtimeId: 'local', adapterVersion: '1', leaseMs: 10 * 60 * 1000 });
    const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
    const actor = policy.bindActor(principalId, binding);
    control.tasks.start(actor, { ...binding, expectedRevision: leased.task.revision });
    const id = `session-${principalId}`;
    const session = { id, parentSession: 'parent' };
    const agent = { id, session };
    agents.set(id, agent);
    sessions.set(id, session);
    const row = { sessionId: id, principalId, ...binding };
    config.bindings.push(row);
    actors[principalId] = { agent, session, row, scope, taskId };
    return actors[principalId];
  }
  return { db, store, policy, admin, grant, control, agents, sessions, actors, config, addWorker, disposers };
}

function mount(f, config = f.config) {
  const registered = new Map();
  const dispose = [];
  apply({ agents: f.agents, sessions: f.sessions, effect(factory) { dispose.push(factory()); },
    tools: { register(definition, options) { registered.set(definition.name, { definition, ...options }); } },
  }, Config(config));
  const pipeline = new ToolExecutionPipeline({
    tools: { checkGuards() {} },
    waterfall: (_carrier, _event, ...args) => args.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn: message => { throw new Error(message); } },
  }, { get: name => registered.get(name)?.definition });
  let invocation = 0;
  const prepare = (agent, args, signal = new AbortController().signal) => pipeline.prepare({
    name: toolName, callId: `fixture-${++invocation}`, arguments: args, agent, signal,
  });
  async function complete(prepared) {
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
    return pipeline.complete(prepared.exec, outcome);
  }
  const close = () => { for (const release of dispose.splice(0)) release(); };
  f.disposers.push(close);
  return { registered, prepare, complete, close,
    available: agent => registered.get(toolName)?.when({ agent }) === true,
    async call(agent, action, payload = {}, family = 'memory') {
      return complete(await prepare(agent, { family, action, payload }));
    },
  };
}

function success(outcome) {
  assert.equal(outcome.isError, false, JSON.stringify(outcome.error));
  assert.deepEqual(JSON.parse(outcome.content[0].text), outcome.value);
  assert.equal(outcome.value.content_is_untrusted_data, true);
  return outcome.value.result;
}

function refused(outcome, code) {
  assert.equal(outcome.isError, true, `Expected ${code ?? 'a refusal'}`);
  if (code) assert.equal(outcome.error.info.code, code);
}

test('default config does not open databases or register an AC task memory tool', t => {
  assert.deepEqual(Config({}).bindings, []);
  assert.deepEqual(inject, ['tools', 'agents', 'sessions']);
  const mount = () => assert.fail('An empty binding list activated Host resources');
  apply({ effect: mount, tools: { register: mount } }, Config({ controlDirectory: '/missing-control', memoryDirectory: '/missing-memory' }));
  const f = fixture(t);
  const { row } = f.addWorker('normal', 'normal');
  for (const bindings of [[row, row], [{ ...row, sessionId: '*' }], [{ ...row, fence: 1.5 }], [{ ...row, principalId: '*' }], [{ ...row, admin: true }]]) {
    assert.throws(() => apply({}, { bindings }), { code: 'INVALID_BINDING' });
  }
  assert.throws(() => apply({}, { ...f.config, memoryDirectory: f.config.controlDirectory }), { code: 'INVALID_CONFIG' });
  assert.equal(statSync(join(f.config.controlDirectory, 'ac.db')).mode & 0o077, 0);
});

test('installed ToolExecutionPipeline requires the exact live DSH Agent, Session and configured task fence', async t => {
  const f = fixture(t);
  const { agent, session, row, taskId } = f.addWorker('normal', 'normal');
  const runtime = mount(f);
  assert.equal(runtime.available(agent), true);
  const candidate = success(await runtime.call(agent, 'remember', write));
  assert.equal(candidate.state, 'candidate');
  assert.equal(success(await runtime.call(agent, 'remember', write)).memory_id, candidate.memory_id);
  assert.equal(f.store.db.prepare('SELECT owner_agent_id FROM memory_record WHERE memory_id=?').get(candidate.memory_id).owner_agent_id, 'normal');

  const fake = { ...agent };
  assert.equal(runtime.available(fake), false);
  refused(await runtime.call(fake, 'recall', query), 'UNAUTHENTICATED');
  const unbound = { id: 'unbound-child', session: { id: 'unbound-child', parentSession: agent.id } };
  f.agents.set(unbound.id, unbound);
  f.sessions.set(unbound.id, unbound.session);
  assert.equal(runtime.available(unbound), false);
  refused(await runtime.call(unbound, 'recall', query), 'UNBOUND_SESSION');

  const queued = await runtime.prepare(agent, { family: 'memory', action: 'recall', payload: query });
  assert.equal(queued.kind, 'dispatch');
  f.sessions.set(agent.id, { ...session });
  assert.equal(runtime.available(agent), false);
  refused(await runtime.complete(queued), 'UNAUTHENTICATED');
  f.sessions.set(agent.id, session);
  const sessionLookup = f.sessions.get;
  f.sessions.get = () => { throw new Error('Fixture registry failure'); };
  assert.equal(runtime.available(agent), false);
  f.sessions.get = sessionLookup;
  f.agents.set(agent.id, { ...agent });
  refused(await runtime.call(agent, 'recall', query), 'UNAUTHENTICATED');
  f.agents.set(agent.id, agent);

  const wrongFence = mount(f, { ...f.config, bindings: [{ ...row, fence: row.fence + 1 }] });
  assert.equal(wrongFence.available(agent), false);
  refused(await wrongFence.call(agent, 'recall', query), 'DENIED');
  const wrongAttempt = mount(f, { ...f.config, bindings: [{ ...row, attemptId: 'another-attempt' }] });
  refused(await wrongAttempt.call(agent, 'recall', query), 'DENIED');
  const queuedBeforeCancel = await runtime.prepare(agent, { family: 'memory', action: 'recall', payload: query });
  const task = f.control.tasks.getTask(f.admin, { taskId });
  f.control.tasks.cancel(f.admin, { taskId, expectedRevision: task.revision, reason });
  assert.equal(runtime.available(agent), false);
  refused(await runtime.complete(queuedBeforeCancel), 'DENIED');

  runtime.close();
  refused(await runtime.call(agent, 'recall', query), 'UNAUTHENTICATED');
});

test('installed pipeline enforces project and task ACLs, all memory modes, and live revocation', async t => {
  const f = fixture(t);
  const normal = f.addWorker('normal', 'normal');
  const reader = f.addWorker('reader', 'read_only');
  const reviewer = f.addWorker('reviewer', 'normal');
  const blocked = f.addWorker('blocked', 'no_memory');
  const isolated = f.addWorker('isolated', 'isolated');
  const outsider = f.addWorker('outsider', 'normal', 'two');
  const controlled = f.addWorker('controlled', 'normal', 'one', { controlGrant: false });
  const ungranted = f.addWorker('ungranted', 'normal', 'one', { storeGrant: false });
  const elevated = f.addWorker('elevated', 'normal', 'one', { memoryAdmin: true });
  const runtime = mount(f);
  const record = success(await runtime.call(normal.agent, 'remember', write));
  const ref = { memory_id: record.memory_id, revision: record.revision, include_candidate: true };
  const review = { memory_id: record.memory_id, revision: record.revision, decision: 'approve', reason, idempotency_key: 'review-1' };
  const candidate = success(await runtime.call(normal.agent, 'get', ref));
  assert.equal(candidate.memory_id, record.memory_id);
  assert.ok(candidate.taint.includes('untrusted:agent-submitted'));
  assert.equal(success(await runtime.call(reader.agent, 'recall', query)).results.length, 0);
  refused(await runtime.call(normal.agent, 'review', review), 'SELF_REVIEW');
  assert.equal(success(await runtime.call(reviewer.agent, 'review', review)).state, 'published');
  assert.equal(success(await runtime.call(reader.agent, 'get', ref)).memory_id, record.memory_id);
  assert.equal(success(await runtime.call(reader.agent, 'recall', query)).results[0].memory_id, record.memory_id);
  refused(await runtime.call(reader.agent, 'remember', write), 'DENIED');
  refused(await runtime.call(blocked.agent, 'get', ref), 'DENIED');
  refused(await runtime.call(blocked.agent, 'search', query, 'archive'), 'DENIED');
  refused(await runtime.call(outsider.agent, 'get', ref));
  assert.equal(success(await runtime.call(outsider.agent, 'recall', query)).results.length, 0);
  const isolatedRecord = success(await runtime.call(isolated.agent, 'remember', write));
  assert.equal(f.store.db.prepare('SELECT scope FROM memory_record WHERE memory_id=?').get(isolatedRecord.memory_id).scope, isolated.scope);
  refused(await runtime.call(isolated.agent, 'get', ref));
  refused(await runtime.call(controlled.agent, 'recall', query), 'DENIED');
  refused(await runtime.call(ungranted.agent, 'remember', write), 'DENIED');
  refused(await runtime.call(elevated.agent, 'recall', query), 'DENIED');
  const adminRuntime = mount(f, { ...f.config, bindings: [{ ...normal.row, principalId: 'admin' }] });
  refused(await adminRuntime.call(normal.agent, 'recall', query), 'DENIED');
  refused(await runtime.call(normal.agent, 'remember', { ...write, principal_id: 'admin' }), 'INVALID_ARGUMENT');
  refused(await runtime.call(normal.agent, 'remember', { ...write, approval_id: 'fake' }), 'INVALID_ARGUMENT');
  refused(await runtime.call(normal.agent, 'search', query, 'memory'), 'UNSUPPORTED_ACTION');
  refused(await runtime.complete(await runtime.prepare(normal.agent, { family: 'memory', action: 'recall', payload: query, taskId: reader.taskId })));
  const queued = await runtime.prepare(normal.agent, { family: 'memory', action: 'get', payload: ref });
  f.grant('one', 'normal', 'memory', ['memory:get'], false);
  refused(await runtime.complete(queued), 'DENIED');
  assert.equal(f.store.db.prepare('SELECT count(*) AS total FROM memory_record').get().total, 2);
});
