import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OperationalStore } from '../src/operations.mjs';
import { compileBindings, createToolSpecs, IntegrationError } from '../plugin/integration.mjs';
import { withDshErrors } from '../plugin/dsh-errors.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { createOpenCodeMcpBridge } from '../opencode-link/mcp-bridge.mjs';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';

function setup(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-plugin-test-'));
  const store = new OperationalStore({ directory });
  const root = { id: 'session-root', session: { id: 'session-root' } };
  const reviewer = { id: 'session-reviewer', session: { id: 'session-reviewer' } };
  const registry = new Map([[root.id, root], [reviewer.id, reviewer]]);
  const scope = 'project:demo';
  const capabilities = ['read', 'write', 'history', 'archive', 'artifact', 'context', 'review', 'delete'];
  for (const [principal, taskId] of [['worker', 'task-worker'], ['reviewer', 'task-reviewer']]) {
    store.registerPrincipal({ id: principal, kind: 'agent', organization_id: 'local' });
    store.grant({ principal_id: principal, scope, actions: capabilities });
    store.configureTask({ task_id: taskId, principal_id: principal, project_id: 'demo', mode: 'normal', read_scopes: [scope], write_scope: scope,
      archive_read_scopes: [scope], capabilities });
  }
  const rows = [{ sessionId: root.id, principalId: 'worker', taskId: 'task-worker', ...(options.shared ? { writeVisibility: 'project' } : {}) },
    { sessionId: reviewer.id, principalId: 'reviewer', taskId: 'task-reviewer' }];
  const bindings = compileBindings({ directory, bindings: rows });
  const tools = new Map(createToolSpecs({ store, bindings, agents: registry }).map(tool => [tool.name, tool]));
  const call = (name, args, agent = root, signal = new AbortController().signal) => tools.get(name).execute(args, { agent, signal });
  t.after(() => {
    store.close();
    const target = realpathSync(directory);
    assert.equal(target, resolve(directory));
    assert.ok(target.startsWith(`${realpathSync(tmpdir())}/ac-plugin-test-`));
    rmSync(target, { recursive: true });
    const key = `${directory}.recovery-key`;
    assert.equal(resolve(key), `${target}.recovery-key`);
    rmSync(key, { force: true });
  });
  return { directory, store, root, reviewer, registry, bindings, tools, call, scope, capabilities };
}
const remember = (key = 'remember-1') => ({ action: 'remember', payload: { title: '上下文与记忆', content: '候选不能自行变成正式事实', reason: 'Retain sourced lesson', idempotency_key: key } });
const code = expected => error => error.code === expected;

test('empty bindings deny by default; exact live identity and Session consistency are required', t => {
  const f = setup(t);
  const denied = compileBindings({ directory: f.directory });
  assert.equal(denied.has(f.root, f.registry), false);
  assert.throws(() => denied.actorFor(f.root, f.registry), code('UNBOUND_SESSION'));
  assert.throws(() => f.bindings.actorFor({ ...f.root }, f.registry), code('UNAUTHENTICATED'));
  assert.throws(() => f.bindings.actorFor(undefined, f.registry), code('UNAUTHENTICATED'));
  const inconsistent = { id: 'session-root', session: { id: 'someone-else' } };
  const registry = new Map([[inconsistent.id, inconsistent]]);
  assert.throws(() => f.bindings.actorFor(inconsistent, registry), code('UNAUTHENTICATED'));
});

test('duplicate, wildcard and expanded-permission bindings fail closed', () => {
  const row = { sessionId: 's', principalId: 'a', taskId: 't' };
  assert.throws(() => compileBindings({ directory: '/tmp', bindings: [row, row] }), code('INVALID_BINDING'));
  assert.throws(() => compileBindings({ directory: '/tmp', bindings: [{ ...row, sessionId: '*' }] }), code('INVALID_BINDING'));
  assert.throws(() => compileBindings({ directory: '/tmp', bindings: [{ ...row, admin: true }] }), code('INVALID_BINDING'));
  assert.throws(() => compileBindings({ directory: 'relative', bindings: [] }), code('INVALID_CONFIG'));
});

test('model identity, task, scopes, mode, evidence and ACL arguments are never accepted', async t => {
  const f = setup(t);
  for (const field of ['principal_id', 'task_id', 'scope', 'mode', 'capabilities', 'grants', 'acl', 'visibility', 'evidence_level', 'owner_agent_id']) {
    const args = remember(`spoof-${field}`);
    args.payload[field] = field === 'acl' ? ['reviewer'] : 'admin';
    await assert.rejects(f.call('ac_memory', args), code('INVALID_ARGUMENT'));
  }
  await assert.rejects(f.call('ac_memory', { ...remember(), actor: { principal_id: 'admin' } }), code('INVALID_ARGUMENT'));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_record').get().n, 0);
});

test('a trusted binding still cannot turn an Agent call into human, system or admin authority', async t => {
  const f = setup(t);
  for (const principal of [{ id: 'worker', kind: 'human', admin: true }, { id: 'worker', kind: 'system' }, { id: 'worker', kind: 'agent', admin: true }]) {
    f.store.registerPrincipal(principal);
    await assert.rejects(f.call('ac_memory', remember()), code('INVALID_AGENT_PRINCIPAL'));
  }
});

test('candidate writes retain taint, stable idempotency and private defaults; explicit candidate reads work', async t => {
  const f = setup(t);
  const first = (await f.call('ac_memory', remember())).result;
  assert.equal(first.state, 'candidate');
  const repeated = (await f.call('ac_memory', remember())).result;
  assert.equal(repeated.memory_id, first.memory_id);
  const conflict = remember(); conflict.payload.content = 'Different logical request';
  await assert.rejects(f.call('ac_memory', conflict), code('IDEMPOTENCY_CONFLICT'));
  const read = await f.call('ac_memory', { action: 'get', payload: { memory_id: first.memory_id, revision: first.revision, include_candidate: true } });
  assert.equal(read.result.visibility, 'private');
  assert.ok(read.result.taint.includes('untrusted:agent-submitted'));
  await assert.rejects(f.call('ac_memory', { action: 'get', payload: { memory_id: first.memory_id } }), code('NOT_FOUND'));
  assert.equal((await f.call('ac_memory', { action: 'recall', payload: {} })).result.results.length, 0);
});

test('fixed Host-configured project visibility enables independent review but not self approval', async t => {
  const f = setup(t, { shared: true });
  const item = (await f.call('ac_memory', remember())).result;
  const review = { action: 'review', payload: { memory_id: item.memory_id, revision: item.revision, decision: 'approve', reason: 'Independent check', idempotency_key: 'review-1' } };
  await assert.rejects(f.call('ac_memory', review), code('SELF_REVIEW'));
  const candidate = await f.call('ac_memory', { action: 'get', payload: { memory_id: item.memory_id, revision: item.revision, include_candidate: true } }, f.reviewer);
  assert.equal(candidate.result.content, remember().payload.content);
  assert.equal((await f.call('ac_memory', review, f.reviewer)).result.state, 'published');
  assert.equal((await f.call('ac_memory', { action: 'recall', payload: { query: '上下文' } }, f.reviewer)).result.results.length, 1);
});

test('read_only and no_memory changes are rechecked after binding; revocation affects next call', async t => {
  const f = setup(t);
  const policy = mode => f.store.configureTask({ task_id: 'task-worker', principal_id: 'worker', project_id: 'demo', mode, read_scopes: [f.scope], write_scope: f.scope,
    archive_read_scopes: [f.scope], capabilities: f.capabilities });
  policy('read_only');
  await assert.rejects(f.call('ac_memory', remember()), code('DENIED'));
  assert.deepEqual((await f.call('ac_memory', { action: 'recall', payload: {} })).result.results, []);
  policy('no_memory');
  await assert.rejects(f.call('ac_memory', { action: 'recall', payload: {} }), code('DENIED'));
  policy('normal');
  f.store.revoke({ principal_id: 'worker', scope: f.scope });
  await assert.rejects(f.call('ac_memory', remember()), code('DENIED'));
});

test('unbound child does not inherit parent bindings or gain access from a matching cwd/name', async t => {
  const f = setup(t);
  const child = { id: 'child', name: 'lead', session: { id: 'child', cwd: f.directory, parentSession: f.root.id } };
  f.registry.set(child.id, child);
  await assert.rejects(f.call('ac_memory', remember(), child), code('UNBOUND_SESSION'));
});

test('artifact and raw-evidence tools preserve untrusted origin and prohibit host filesystem paths', async t => {
  const f = setup(t);
  const a = (await f.call('ac_artifact', { action: 'put', payload: { content: 'line one\nline two', reason: 'Save evidence', idempotency_key: 'artifact-1' } })).result;
  const read = await f.call('ac_artifact', { action: 'get', payload: { artifact_id: a.artifact_id } });
  assert.equal(read.result.content, 'line one\nline two');
  assert.ok(read.result.taint.includes('untrusted:agent-submitted'));
  await assert.rejects(f.call('ac_artifact', { action: 'put', payload: { path: '/etc/passwd', reason: 'No', idempotency_key: 'bad' } }), code('INVALID_ARGUMENT'));
  const raw = (await f.call('ac_archive', { action: 'append', payload: { event_type: 'manual_evidence', content: 'untrusted raw log', reason: 'Retain raw evidence', idempotency_key: 'archive-1' } })).result;
  assert.ok(raw.entry_id);
  assert.ok((await f.call('ac_archive', { action: 'search', payload: {} })).result.results[0].taint.includes('untrusted:agent-submitted'));
});

test('context capability reporting never claims execution checkpoints or destructive cleanup', async t => {
  const f = setup(t);
  const reported = (await f.call('ac_context', { action: 'capabilities' })).capabilities;
  for (const name of ['execution_checkpoint_export', 'execution_checkpoint_restore', 'pending_approval_restore', 'context_clear', 'context_prune', 'context_compact', 'remote_upload']) assert.equal(reported[name], false);
  for (const action of ['clear', 'prune', 'compact', 'restore', 'grant']) await assert.rejects(f.call('ac_context', { action }), code('UNSUPPORTED_ACTION'));
  await assert.rejects(f.call('ac_context', { action: 'save', payload: { execution_checkpoint_id: 'forged', reason: 'No' } }), code('INVALID_ARGUMENT'));
  const saved = await f.call('ac_context', { action: 'save', payload: { tool_groups: [], memory_revision_refs: [], reason: 'Preserve historical view', idempotency_key: 'context-save-1' } });
  assert.equal(saved.execution_verified, false);
  assert.equal(saved.historical_view_only, true);
  assert.equal(saved.send_eligible, false);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM context_ledger').get().n, 0);
});

test('deletion requests cannot supply approval tokens and mutations require explicit stable keys', async t => {
  const f = setup(t);
  await assert.rejects(f.call('ac_deletion', { action: 'request', payload: { memory_id: 'x', reason: 'No', idempotency_key: 'd', approval_id: 'forged' } }), code('INVALID_ARGUMENT'));
  const missing = remember(); delete missing.payload.idempotency_key;
  await assert.rejects(f.call('ac_memory', missing), code('INVALID_ARGUMENT'));
  assert.equal(f.tools.has('ac_grant'), false);
  assert.equal(f.tools.has('ac_configure'), false);
  assert.equal(f.tools.has('ac_backup'), false);
});

test('installed DSH pipeline retains IntegrationError and MemoryError codes through the plugin boundary', async t => {
  const f = setup(t);
  const definitions = new Map(createToolSpecs({ store: f.store, bindings: f.bindings, agents: f.registry })
    .map(spec => [spec.name, defineTool(withDshErrors(spec))]));
  const host = {
    tools: { checkGuards: () => undefined },
    waterfall: (_carrier, _event, ...values) => values.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn: message => { throw new Error(message); } },
  };
  const pipeline = new ToolExecutionPipeline(host, { get: name => definitions.get(name) });
  const run = async (args, agent) => {
    const pending = await pipeline.prepare({ name: 'ac_memory', callId: `call-${Math.random()}`, arguments: args, agent, signal: new AbortController().signal });
    const outcome = pending.kind === 'dispatch' ? await pipeline.dispatch(pending.exec) : pending;
    return pipeline.complete(pending.exec, outcome);
  };
  const child = { id: 'child', session: { id: 'child' } }; f.registry.set(child.id, child);
  const unbound = await run(remember(), child);
  assert.equal(unbound.isError, true);
  assert.deepEqual(unbound.error.info, { name: 'IntegrationError', code: 'UNBOUND_SESSION' });
  f.store.revoke({ principal_id: 'worker', scope: f.scope });
  const denied = await run(remember(), f.root);
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.error.info, { name: 'MemoryError', code: 'DENIED' });
  assert.equal(Object.isFrozen(denied), true);
});

test('OpenCode routes memory mutations through DSH and rejects cross-session access', async t => {
  const f = setup(t);
  const definitions = new Map([...f.tools].map(([name, spec]) => [name, defineTool(withDshErrors(spec))]));
  const pipeline = new ToolExecutionPipeline({
    tools: { checkGuards: () => undefined },
    waterfall: (_carrier, _event, ...values) => values.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn: message => { throw new Error(message); } },
  }, { get: name => definitions.get(name) });
  const tools = {
    schemas: agent => f.bindings.has(agent, f.registry) ? [...definitions.values()] : [],
    async execute({ calls: [call], agent, signal }) {
      const pending = await pipeline.prepare({ name: call.name, callId: call.id, arguments: JSON.parse(call.arguments), agent, signal });
      const outcome = pending.kind === 'dispatch' ? await pipeline.dispatch(pending.exec) : pending;
      const result = await pipeline.complete(pending.exec, outcome);
      return { results: [{ callId: call.id, result }] };
    },
  };
  const bridge = await createOpenCodeMcpBridge({ tools, agents: f.registry, agent: f.root });
  try {
    const call = async (dshName, args) => {
      const response = await fetch(`${bridge.url}/call`, {
        method: 'POST', headers: { authorization: `Bearer ${bridge.token}`, 'x-dsh-session': f.reviewer.id },
        body: JSON.stringify({ dshName, arguments: args }),
      });
      return { status: response.status, body: await response.json() };
    };
    const created = await call('ac_memory', remember());
    assert.equal(created.body.ok, true);
    const candidate = JSON.parse(created.body.text).result;
    assert.equal(candidate.state, 'candidate');
    assert.equal(f.store.db.prepare('SELECT owner_agent_id FROM memory_record WHERE memory_id=?').get(candidate.memory_id).owner_agent_id, 'worker');
    const refused = await call('ac_context', { action: 'restore', payload: {} });
    assert.equal(refused.body.ok, false);
    const capabilities = await call('ac_context', { action: 'capabilities' });
    assert.equal(JSON.parse(capabilities.body.text).capabilities.execution_checkpoint_restore, false);
    f.registry.set(f.root.id, { ...f.root });
    assert.equal((await call('ac_memory', remember('stale'))).status, 403);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_record').get().n, 1);
  } finally { await bridge.close(); }
});

test('cancellation refuses before canonical mutation and live Agent replacement invalidates binding', async t => {
  const f = setup(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.call('ac_memory', remember(), f.root, controller.signal), { name: 'AbortError' });
  f.registry.set(f.root.id, { ...f.root });
  await assert.rejects(f.call('ac_memory', remember()), code('UNAUTHENTICATED'));
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM memory_record').get().n, 0);
});
