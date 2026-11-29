import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { OperationalStore } from '../../src/operations.mjs';
import { compileBindings, createToolSpecs } from '../../plugin/integration.mjs';

const execFileAsync = promisify(execFile);

// Load the actual bundled bridge without activating the plugin or starting AGY.
const bundle = readFileSync(new URL('../dist/index.js', import.meta.url), 'utf8');
function region(start, end) {
  const from = bundle.indexOf(start);
  const to = bundle.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return bundle.slice(from, to);
}
const { startMcpBridge, observeMemoryRequests } = new Function('createServer', 'randomBytes', 'timingSafeEqual',
  `${region('function readJsonBody(', '//#region src/host/mcp-bridge.ts')}
${region('const MCP_SERVER_KEY', '/**\n* Registry used by AGY')}
return { startMcpBridge, observeMemoryRequests };`)(createServer, randomBytes, timingSafeEqual);
const agent = id => ({ id, session: { id } });
const schema = name => ({ name, description: name, parameters: { type: 'object' } });

async function fixture(t, { execute } = {}) {
  const a = agent('session-a');
  const b = agent('session-b');
  const registry = new Map([[a.id, a], [b.id, b]]);
  const admitted = { view: scope => new Map(scope === a ? ['ac_memory', 'ac_context', 'ac_governance'].map(name => [name, schema(name)]) : []) };
  const controller = new AbortController();
  const calls = [];
  let allow = '';
  let resultMode = 'success';
  const bridge = await startMcpBridge({
    resolveAgent: id => registry.get(id),
    allowlist: () => allow,
    tools: () => ({
      schemas: (_agent, set) => set ? [...set.view(_agent).values()] : ['legacy.tool', 'ac_memory', 'ac_governance', 'run_code'].map(schema),
      execute: async input => {
        calls.push(input);
        if (execute) return execute(input, registry);
        if (resultMode === 'retired') registry.delete(input.agent.id);
        const [{ id }] = input.calls;
        const result = resultMode === 'failed'
          ? { isError: true, error: { info: { code: 'DENIED' } }, content: [{ type: 'text', text: 'denied' }] }
          : { isError: false, content: [{ type: 'text', text: 'ok' }] };
        return { results: [{ callId: resultMode === 'unconfirmed' ? 'different-call' : id, result }] };
      },
    }),
  });
  t.after(() => bridge.close());
  const request = { agent: a, toolSet: admitted, signal: controller.signal };
  const lease = bridge.bindMemoryRequest(request);
  async function post(path, body, credential, session = b.id) {
    const response = await fetch(bridge.url + path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { authorization: `Bearer ${bridge.token}`, 'x-dsh-session': session,
        ...(credential ? { 'x-dsh-memory-request': credential } : {}) },
    });
    return { status: response.status, value: await response.json() };
  }
  return { bridge, a, b, registry, controller, calls, request, lease, post,
    setAllow: value => { allow = value; }, setResult: value => { resultMode = value; } };
}

const registryPath = new Function('join', 'homedir',
  `${region('function agyMcpConfigPath(', '/** Registry key for one bridge instance')}
return agyMcpConfigPath;`)(join, () => '/fallback');

test('AGY registry follows the account home and honors an explicit override', () => {
  const env = { HOME: '/account', USERPROFILE: '/account', GEMINI_CLI_HOME: '/ignored/.gemini' };
  assert.equal(registryPath('', env), join('/account', '.gemini', 'config', 'mcp_config.json'));
  assert.equal(registryPath('/override/mcp.json', env), '/override/mcp.json');
  assert.equal(registryPath('', {}), join('/fallback', '.gemini', 'config', 'mcp_config.json'));
});

const agyBin = process.env.DSH_TEST_AGY_BIN;
test('installed AGY discovers the memory registry under the account home', { skip: !agyBin, timeout: 10_000 }, async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-agy-registry-'));
  assert.equal(realpathSync(directory), directory);
  try {
    const env = { ...process.env, HOME: directory, USERPROFILE: directory, GEMINI_CLI_HOME: join(directory, 'other') };
    const path = registryPath('', env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: {
      'dsh-memory-fixture': { type: 'stdio', command: process.execPath, args: ['--version'] },
    } }), { mode: 0o600 });
    const result = await execFileAsync(resolve(agyBin), ['mcp', 'list'], { cwd: directory, env, timeout: 8_000 });
    assert.match(result.stdout, /\bdsh-memory-fixture\b/u);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('AGY print launches MCP with its request credential in an offline fixture', {
  skip: !agyBin || process.env.DSH_TEST_AGY_OFFLINE !== '1', timeout: 30_000,
}, async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-agy-offline-mcp-'));
  assert.equal(realpathSync(directory), directory);
  const credential = randomBytes(32).toString('hex');
  const script = join(directory, 'fixture.mjs');
  const trace = join(directory, 'trace.jsonl');
  try {
    writeFileSync(script, `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = value => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(value) + '\\n');
log({ credentialMatches: process.env.DSH_AGY_MEMORY_REQUEST === ${JSON.stringify(credential)} });
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  log({ method });
  if (id === undefined) continue;
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0' } }
    : { tools: [] };
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
}
`, { mode: 0o600 });
    const env = {
      PATH: '/usr/bin:/bin', HOME: directory,
      XDG_CONFIG_HOME: join(directory, 'config'), XDG_STATE_HOME: join(directory, 'state'),
      XDG_CACHE_HOME: join(directory, 'cache'), XDG_DATA_HOME: join(directory, 'data'),
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(directory, 'no-dbus')}`,
      DSH_AGY_MEMORY_REQUEST: credential,
    };
    const path = registryPath('', env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ mcpServers: {
      'dsh-memory-fixture': { type: 'stdio', command: process.execPath, args: [script] },
    } }), { mode: 0o600 });
    try {
      await execFileAsync('unshare', ['--net', '--', resolve(agyBin), '--mode', 'plan', '--print', 'Synthetic offline tool discovery fixture.', '--output-format', 'stream-json'], {
        cwd: directory, env, timeout: 20_000,
      });
    } catch (error) {
      // The isolated fixture has no configured account. Discovery precedes provider authorization.
      if (error.code !== 1) throw error;
    }
    const events = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events[0].credentialMatches, true);
    assert.ok(events.some(event => event.method === 'tools/list'));
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test('auxiliary AGY processes never inherit a memory request credential', () => {
  const build = new Function('proxyEnvFor',
    `${region('function buildAgyEnvWithProxy(', 'function buildAgyEnv(input)')}
return buildAgyEnvWithProxy;`)(() => ({}));
  const base = { DSH_AGY_MEMORY_REQUEST: 'ambient-fixture', DSH_MCP_SESSION: 'session-fixture' };
  assert.deepEqual(build({ base }), { DSH_MCP_SESSION: 'session-fixture' });
  assert.equal(base.DSH_AGY_MEMORY_REQUEST, 'ambient-fixture');
});

test('Host hooks require a real request signal for the selected Agent and omit auxiliary calls', async () => {
  const listeners = new Map();
  const resolve = observeMemoryRequests({ on: (event, listener) => listeners.set(event, listener) });
  const a = agent('session-a');
  const signal = new AbortController().signal;
  const toolSet = { view: () => new Map() };
  await listeners.get('system-prompt/assemble')({}, { signal, toolSet }, () => 'same presentation');
  assert.equal(resolve({ sessionId: a.id, signal }), undefined);
  const config = { provider: 'antigravity' };
  assert.equal(await listeners.get('agent/request')({ agent: a, signal }, async () => config), config);
  assert.deepEqual(resolve({ sessionId: a.id, signal }), { agent: a, toolSet, signal });
  assert.equal(resolve({ sessionId: a.id, signal: new AbortController().signal }), undefined);
  assert.equal(resolve({ sessionId: 'session-b', signal }), undefined);
  assert.equal(resolve({ sessionId: a.id, signal, purpose: 'title' }), undefined);
});

test('AGY memory requires a random run credential and uses the admitted live Agent', async t => {
  const f = await fixture(t);
  const { credential } = f.lease;
  assert.match(credential, /^[a-f0-9]{64}$/);
  assert.notEqual(f.bridge.bindMemoryRequest(f.request).credential, credential);
  const names = response => response.value.tools.map(tool => tool.dshName);
  assert.deepEqual(names(await f.post('/tools', {})), ['legacy.tool']);
  assert.deepEqual(names(await f.post('/tools', {}, credential)), ['legacy.tool', 'ac_memory', 'ac_context']);
  assert.equal((await f.post('/call', { dshName: 'ac_memory' }, undefined, f.a.id)).status, 403);
  assert.equal((await f.post('/call', { dshName: 'ac_governance' }, credential)).status, 403);
  assert.equal((await f.post('/call', { dshName: 'ac_memory' }, credential)).value.ok, true);
  assert.equal(f.calls[0].agent, f.a);
  assert.equal(f.calls[0].toolSet, f.request.toolSet);
  assert.equal((await f.post('/call', { dshName: 'legacy.tool' })).value.ok, true);
  assert.equal(f.calls[1].agent, f.b);
  f.setAllow('ac_context,legacy.tool');
  assert.deepEqual(names(await f.post('/tools', {}, credential)), ['legacy.tool', 'ac_context']);
  assert.equal((await f.post('/call', { dshName: 'ac_memory' }, credential)).status, 403);
  f.registry.set(f.a.id, agent(f.a.id));
  assert.equal((await f.post('/call', { dshName: 'ac_context' }, credential)).status, 403);
});

test('AGY requests use the bound principal through SQLite candidate creation', async t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-agy-memory-'));
  assert.equal(realpathSync(root), root);
  const directory = join(root, 'store');
  const store = new OperationalStore({ directory });
  t.after(() => { store.close(); rmSync(root, { recursive: true }); });
  const scope = 'project:fixture';
  const principalId = 'fixture-agent';
  const taskId = 'fixture-task';
  const capabilities = ['write', 'read'];
  store.registerPrincipal({ id: principalId, kind: 'agent' });
  store.grant({ principal_id: principalId, scope, actions: capabilities });
  store.configureTask({ task_id: taskId, principal_id: principalId, project_id: 'fixture', mode: 'normal',
    write_scope: scope, read_scopes: [scope], archive_read_scopes: [], capabilities });
  const bindings = compileBindings({ directory, bindings: [{ sessionId: 'session-a', principalId, taskId }] });
  const f = await fixture(t, { async execute({ calls: [call], agent, signal }, agents) {
    const spec = createToolSpecs({ store, bindings, agents }).find(item => item.name === call.name);
    const args = JSON.parse(call.arguments);
    const result = await spec.execute(args, { agent, signal });
    return { results: [{ callId: call.id, result: { isError: false, content: spec.output.render(args, result) } }] };
  } });
  const reply = await f.post('/call', { dshName: 'ac_memory', arguments: { action: 'remember', payload: {
    title: 'AGY fixture', content: 'An untrusted candidate', reason: 'Integration test', idempotency_key: 'agy-fixture',
  } } }, f.lease.credential, f.b.id);
  assert.equal(reply.value.ok, true);
  const { result } = JSON.parse(reply.value.text);
  assert.equal(result.state, 'candidate');
  const stored = store.db.prepare('SELECT owner_agent_id, taint FROM memory_record WHERE memory_id=?').get(result.memory_id);
  assert.equal(stored.owner_agent_id, principalId);
  assert.ok(JSON.parse(stored.taint).includes('untrusted:agent-submitted'));
});

test('AGY rejects a successful result after the bound Agent leaves the registry', async t => {
  const f = await fixture(t);
  f.setResult('retired');
  const response = await f.post('/call', { dshName: 'ac_memory' }, f.lease.credential);
  assert.equal(response.value.ok, false);
  assert.equal(response.value.code, 'OUTCOME_UNCONFIRMED');
});

test('continuation refreshes admission while preserving run credential and revoke clears it', async t => {
  const f = await fixture(t);
  const next = new AbortController();
  const toolSet = { view: () => new Map([['ac_context', schema('ac_context')]]) };
  f.lease.resume({ agent: f.b, toolSet, signal: next.signal });
  const path = '/call';
  const { credential } = f.lease;
  await f.post(path, { dshName: 'ac_memory' }, credential);
  assert.equal(f.calls[0].toolSet, f.request.toolSet);
  f.lease.resume({ agent: f.a, toolSet, signal: next.signal });
  assert.equal((await f.post(path, { dshName: 'ac_memory' }, credential)).status, 403);
  assert.equal((await f.post(path, { dshName: 'ac_context' }, credential)).value.ok, true);
  assert.equal(f.calls[1].toolSet, toolSet);
  next.abort();
  assert.equal((await f.post(path, { dshName: 'ac_context' }, credential)).status, 403);
  assert.equal(f.calls[1].signal.aborted, true);
});

test('AGY passes the credential only to the bound child and revokes it on exit or failed spawn', async () => {
  const run = {};
  const memoryAccessByRun = new WeakMap();
  let revoked = 0;
  let childEnv;
  let finish;
  let spawnFails = false;
  const outcome = new Promise(resolve => { finish = resolve; });
  const startAttemptProcess = new Function('buildAgyEnv', 'agyHomeDirFor', 'snapshotAgyLogs', 'startAgyProcess', 'memoryAccessByRun', 'LlmError', 'Err', 'brief$1',
    `${region('async function startAttemptProcess(', '//#endregion\n//#region src/provider/idle-grace-reply.ts')}
return startAttemptProcess;`)(
    () => ({ DSH_AGY_MEMORY_REQUEST: 'ambient' }), () => '', () => [], options => {
      childEnv = options.env;
      if (spawnFails) throw new Error('spawn failed');
      return { outcome };
    }, memoryAccessByRun, Error, { PROCESS_EXIT: 'PROCESS_EXIT' }, String);
  const deps = { clearInFlightPrompt() {}, registerActiveRun() {} };
  const slot = { armHandoff() {}, releaseOnce() {} };
  const input = { cfg: {}, sessionKey: 'session-a' };
  const recorder = { rec: run, attachProcess() {} };
  const spawnSpec = { args: [], prompt: '' };
  await startAttemptProcess(deps, input, spawnSpec, recorder, slot);
  assert.equal(childEnv.DSH_AGY_MEMORY_REQUEST, undefined);
  const access = { credential: 'request-bound', revoke: () => { revoked++; } };
  const bound = { ...input, bindMemoryAccess: () => access };
  await startAttemptProcess(deps, bound, spawnSpec, recorder, slot);
  assert.equal(childEnv.DSH_AGY_MEMORY_REQUEST, access.credential);
  assert.equal(memoryAccessByRun.get(run), access);
  assert.equal(revoked, 0);
  finish();
  await outcome;
  assert.equal(revoked, 1);
  spawnFails = true;
  await assert.rejects(startAttemptProcess(deps, bound, spawnSpec, recorder, slot), /failed to spawn agy/);
  assert.equal(revoked, 2);
});

test('stdio marks DSH refusal and unconfirmed memory calls as MCP errors', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const cli = spawn(process.execPath, [fileURLToPath(new URL('../dist/bridge.mjs', import.meta.url))], {
    env: { ...process.env, DSH_MCP_URL: f.bridge.url, DSH_MCP_TOKEN: f.bridge.token,
      DSH_MCP_SESSION: f.b.id, DSH_AGY_MEMORY_REQUEST: f.lease.credential },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => cli.kill());
  const reader = createInterface({ input: cli.stdout })[Symbol.asyncIterator]();
  async function rpc(id, method, params) {
    cli.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const response = JSON.parse((await reader.next()).value);
    assert.equal(response.id, id);
    return response.result;
  }
  const { tools } = await rpc(1, 'tools/list', {});
  assert.ok(tools.some(tool => tool.name === 'ac_memory'));
  f.setResult('failed');
  const args = { name: 'ac_memory', arguments: {} };
  const failure = await rpc(2, 'tools/call', args);
  assert.equal(failure.isError, true);
  assert.match(failure.content[0].text, /DENIED/);
  f.setResult('unconfirmed');
  const unknown = await rpc(3, 'tools/call', args);
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /OUTCOME_UNCONFIRMED/);
  f.lease.revoke();
  assert.equal((await rpc(4, 'tools/call', args)).isError, true);
  assert.ok(!(await rpc(5, 'tools/list', {})).tools.some(tool => tool.name === 'ac_memory'));
});
