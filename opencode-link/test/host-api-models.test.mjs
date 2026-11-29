import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import vm from 'node:vm';
import { createOpenCodeHandlers, createOpenCodeModelCatalog, parseOpenCodeModelCatalog, runOpenCodeCli } from '../host-api.mjs';
import { createUsageMeter, parseOpenCodeStatsJson } from '../usage-meter.mjs';
import { createOpenCodeAdapter } from '../adapter.mjs';

function makeConfig(overrides = {}) {
  return {
    enabled: true,
    opencodeBin: '/opt/mock/opencode',
    workspaceRoot: '/tmp/mock-workspace',
    agent: 'plan',
    defaultModel: 'opencode/deepseek-v4.1-flash-free',
    models: [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'opencode/deepseek-v4.1-flash-free' }],
    standalone: true,
    showThinking: true,
    timeoutMs: 600000,
    ...overrides,
  };
}

function createManualSpawner() {
  const calls = [];
  const spawnProcess = (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = { write() {}, end() {} };
    child.killed = false;
    child.kill = signal => {
      child.killed = true;
      queueMicrotask(() => {
        child.emit('exit', null, signal || 'SIGTERM');
        child.emit('close', null, signal || 'SIGTERM');
      });
      return true;
    };
    const record = {
      bin,
      args,
      options,
      child,
      succeed(output) {
        if (output) child.stdout.emit('data', Buffer.from(output));
        child.stdout.end();
        child.stderr.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      },
      fail(code = 1, stderr = 'error') {
        if (stderr) child.stderr.emit('data', Buffer.from(stderr));
        child.stdout.end();
        child.stderr.end();
        child.emit('exit', code, null);
        child.emit('close', code, null);
      },
    };
    calls.push(record);
    return child;
  };
  return { calls, spawnProcess };
}

const astraCatalog = JSON.stringify([
  { providerID: 'agentrouter', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', type: 'chat', limit: { context: 200000 } },
]);

test('model catalog exposes validated capacities and omits private provider metadata', () => {
  const output = JSON.stringify({ data: [
    { providerID: 'agentrouter', id: 'gpt-6.2-astra', name: 'Astra', type: 'chat', limit: { context: 200000 }, options: { apiKey: 'private-key' } },
    { providerID: 'vendor', id: 'disabled', enabled: false, limit: { context: 200000 } },
    { providerID: 'vendor', id: 'image', type: 'image', limit: { context: 200000 } },
    { providerID: 'vendor', id: 'unknown', limit: { context: '200000' } },
    { providerID: 'vendor', id: 'fractional', limit: { context: 1.5 } },
    { providerID: 'invalid provider', id: 'model', limit: { context: 200000 } },
  ] });
  assert.deepEqual(parseOpenCodeModelCatalog(output), [
    { id: 'agentrouter/gpt-6.2-astra', name: 'Astra', contextWindow: 200000 },
    { id: 'vendor/unknown', name: 'vendor/unknown' },
    { id: 'vendor/fractional', name: 'vendor/fractional' },
  ]);
  assert.throws(() => parseOpenCodeModelCatalog('{}'), /Invalid OpenCode model catalog/);
});

test('capacity lookup shares concurrent queries, caches results, and isolates workspaces', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const catalog = createOpenCodeModelCatalog({ spawnProcess });
  const config = makeConfig({ workspaceRoot: '/tmp/workspace with spaces' });
  const first = catalog.list(config);
  const concurrent = catalog.list(config);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['api', 'get', '/api/model?location%5Bdirectory%5D=%2Ftmp%2Fworkspace%20with%20spaces']);
  assert.equal(calls[0].options.cwd, config.workspaceRoot);
  calls[0].succeed(astraCatalog);
  const [left, right] = await Promise.all([first, concurrent]);
  assert.equal(left[0].contextWindow, 200000);
  assert.deepEqual(left, right);
  assert.deepEqual(await catalog.list(config), left);
  assert.equal(calls.length, 1);

  const refreshed = catalog.list(config, { refresh: true });
  assert.equal(calls.length, 2);
  calls[1].succeed(astraCatalog);
  await refreshed;
  const otherWorkspace = catalog.list({ ...config, workspaceRoot: '/tmp/other' });
  assert.equal(calls.length, 3);
  assert.equal(calls[2].options.cwd, '/tmp/other');
  calls[2].succeed(astraCatalog);
  await otherWorkspace;
});

test('cold capacity lookup activates the location once and retries metadata without inference', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const catalog = createOpenCodeModelCatalog({ spawnProcess });
  const pending = catalog.list(makeConfig());
  calls[0].fail();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, ['models']);
  calls[1].succeed('agentrouter/gpt-6.2-astra\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].args[0], 'api');
  calls[2].succeed(astraCatalog);
  assert.equal((await pending)[0].contextWindow, 200000);
});

test('model scanning and status preserve capacity including model variants', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const handlers = createOpenCodeHandlers({
    getConfig: () => makeConfig({ models: [{ id: 'agentrouter/gpt-6.2-astra', name: 'Astra', contextWindow: 200000 }] }),
    spawnProcess,
    modelCatalog: { list: async () => parseOpenCodeModelCatalog(astraCatalog) },
  });
  const scan = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models' });
  calls[0].succeed('agentrouter/gpt-6.2-astra\nagentrouter/gpt-6.2-astra#high\n');
  const result = await (await scan).json();
  assert.deepEqual(result.models.map(model => model.contextWindow), [200000, 200000]);
  const status = handlers.status.fetch({});
  calls[1].succeed('opencode v2.3.2\n');
  assert.equal((await (await status).json()).models.find(model => model.id === 'agentrouter/gpt-6.2-astra').contextWindow, 200000);
});

test('models endpoint supports cached preload, TTL reuse, and explicit refresh', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const handlers = createOpenCodeHandlers({
    getConfig: () => makeConfig(),
    spawnProcess,
    modelsCacheTtlMs: 50,
  });

  const preEmpty = await handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?cached=1' });
  assert.equal(preEmpty.status, 200);
  const preEmptyJson = await preEmpty.json();
  assert.equal(preEmptyJson.ok, true);
  assert.equal(preEmptyJson.cached, false);
  assert.deepEqual(preEmptyJson.models, []);
  assert.equal(calls.length, 0);

  const scanPromise = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['models', '--standalone']);
  calls[0].succeed('opencode/deepseek-v4.1-flash-free\nagentrouter/gpt-6.2-sol\n');

  const scanJson = await (await scanPromise).json();
  assert.equal(scanJson.cached, false);
  assert.equal(scanJson.count, 2);
  assert.deepEqual(scanJson.models.map(m => m.id), [
    'opencode/deepseek-v4.1-flash-free',
    'agentrouter/gpt-6.2-sol',
  ]);

  const cachedJson = await (await handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models' })).json();
  assert.equal(cachedJson.cached, true);
  assert.equal(cachedJson.stale, false);
  assert.equal(calls.length, 1);

  await new Promise(resolve => setTimeout(resolve, 65));
  const staleJson = await (await handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?cached=1' })).json();
  assert.equal(staleJson.cached, true);
  assert.equal(staleJson.stale, true);
  assert.equal(calls.length, 1);

  const refreshPromise = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?refresh=1' });
  assert.equal(calls.length, 2);
  calls[1].succeed('opencode/big-pickle\n');
  const refreshJson = await (await refreshPromise).json();
  assert.equal(refreshJson.cached, false);
  assert.deepEqual(refreshJson.models, [{ id: 'opencode/big-pickle', name: 'opencode/big-pickle' }]);
});

test('models endpoint deduplicates concurrent scans and isolates single-caller aborts', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const handlers = createOpenCodeHandlers({
    getConfig: () => makeConfig(),
    spawnProcess,
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?refresh=1', signal: c1.signal });
  const p2 = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?refresh=1', signal: c2.signal });
  assert.equal(calls.length, 1);

  c1.abort();
  assert.equal((await p1).status, 502);
  assert.equal(calls[0].child.killed, false);

  calls[0].succeed('opencode/beam-free\n');
  const j2 = await (await p2).json();
  assert.equal(j2.count, 1);

  const c3 = new AbortController();
  const p3 = handlers.models.fetch({ url: 'http://localhost/api/plugins/opencode-link/models?refresh=1', signal: c3.signal });
  assert.equal(calls.length, 2);
  c3.abort();
  assert.equal((await p3).status, 502);
  assert.equal(calls[1].child.killed, true);
});

test('runOpenCodeCli rejects promptly with TRANSPORT when error emits without close', async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  const started = Date.now();
  const promise = runOpenCodeCli({
    bin: '/missing/opencode',
    args: ['--version'],
    cwd: '/tmp',
    timeoutMs: 30_000,
    spawnProcess: () => {
      queueMicrotask(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      return child;
    },
  });
  await assert.rejects(promise, error => error.code === 'TRANSPORT');
  assert.ok(Date.now() - started < 1000);
});

test('usage meter persists state, tracks multi-round calibration drift, and survives cycle rollover', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-usage-test-'));
  const stateFile = join(dir, 'usage.json');
  let now = Date.UTC(2026, 10, 28, 10, 0, 0);
  try {
    const meter = createUsageMeter({ stateFile, nowFn: () => now });
    await meter.configure({ unit: 'tokens', cycle: 'daily', limit: 10000 });

    // Round 0->1 calls: 1000 total tokens metered.
    await meter.recordCall({ model: 'opencode/deepseek-v4.1-flash-free', usage: { inputTokens: 800, outputTokens: 200 } });
    // Round 1 baseline calibration: dashboard shows 1500 actual tokens.
    let snap = await meter.calibrate({ observedUsed: 1500, note: 'Round 1 anchor' });
    assert.equal(snap.estimate.estimatedUsed, 1500);
    assert.equal(snap.estimate.driftFactor, 1);
    assert.equal(snap.estimate.intervalCount, 0);

    // Additional calls: +2000 raw -> estimate is 1500 + 2000 * 1.0 = 3500.
    await meter.recordCall({ model: 'opencode/deepseek-v4.1-flash-free', usage: { inputTokens: 1500, outputTokens: 500 } });
    snap = await meter.snapshot();
    assert.equal(snap.estimate.rawUsed, 3000);
    assert.equal(snap.estimate.estimatedUsed, 3500);

    // Round 2 calibration: actual is 4500 -> +3000 observed for +2000 raw => driftFactor = 1.50.
    snap = await meter.calibrate({ observedUsed: 4500, note: 'Round 2 check' });
    assert.equal(snap.estimate.driftFactor, 1.5);
    assert.equal(snap.estimate.estimatedUsed, 4500);

    // Next turn: +1000 raw -> estimate advances by 1000 * 1.5 = +1500 -> 6000!
    await meter.recordCall({ model: 'agentrouter/gpt-6.2-sol', usage: { inputTokens: 700, outputTokens: 300 } });
    snap = await meter.snapshot();
    assert.equal(snap.estimate.estimatedUsed, 6000);
    assert.equal(snap.estimate.remaining, 4000);

    // Round 3 calibration using remaining quota (4300 left of 10000 -> 5700 used; +1200 obs for +1000 raw => 1.2x).
    snap = await meter.calibrate({ observedRemaining: 4300, note: 'Round 3 remaining' });
    assert.equal(snap.estimate.estimatedUsed, 5700);
    assert.ok(snap.estimate.driftFactor > 1.2 && snap.estimate.driftFactor < 1.5);
    assert.equal(snap.estimate.intervalCount, 2);

    // Reload from disk and advance to next day: daily counters reset, learned driftFactor carries over.
    now += 24 * 3600 * 1000;
    const reloaded = createUsageMeter({ stateFile, nowFn: () => now });
    const nextDay = await reloaded.snapshot();
    assert.equal(nextDay.cycle.requests, 0);
    assert.equal(nextDay.estimate.driftFactor, snap.estimate.driftFactor);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('usage endpoint handles CLI stats sync, quota error capture, and strict validation', async () => {
  const { calls, spawnProcess } = createManualSpawner();
  const meter = createUsageMeter();
  const handlers = createOpenCodeHandlers({
    getConfig: () => makeConfig(),
    spawnProcess,
    usageMeter: meter,
    runTest: async () => {
      throw Object.assign(new Error('quota hit'), { code: 'QUOTA' });
    },
  });

  // Explicit test quota failure records quota hit telemetry.
  const testRes = await handlers.test.fetch(new Request('http://localhost/api/plugins/opencode-link/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free' }),
  }));
  assert.equal(testRes.status, 502);

  // GET /usage?sync=1 parses CLI stats JSON safely.
  const statsJsonPayload = JSON.stringify({
    sessions: 2,
    prompts: 6,
    steps: 19,
    cost: 0.12,
    tokens: { input: 5000, output: 1200, reasoning: 300, cache: { read: 9000, write: 100 } },
    models: [{ model: { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' }, steps: 19, cost: 0.12, tokens: { input: 5000, output: 1200, reasoning: 300, cache: { read: 9000, write: 100 } } }],
  });
  const syncPromise = handlers.usage.fetch(new Request('http://localhost/api/plugins/opencode-link/usage?sync=1&days=7'));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['stats', '--days', '7', '--models', '--cost', '--json']);
  calls[0].succeed(statsJsonPayload);

  const synced = await (await syncPromise).json();
  assert.equal(synced.ok, true);
  assert.equal(synced.summary.cycle.quotaHits, 1);
  assert.equal(synced.summary.calibration.lastQuotaHit.model, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(synced.summary.cliStats.steps, 19);
  assert.equal(synced.summary.cliStats.tokens.total, 6500);

  // Validation guards on POST /usage.
  const badField = await handlers.usage.fetch(new Request('http://localhost/api/plugins/opencode-link/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'configure', secret: true }),
  }));
  assert.equal(badField.status, 400);

  const badRemaining = await handlers.usage.fetch(new Request('http://localhost/api/plugins/opencode-link/usage', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'calibrate', observedRemaining: 500 }),
  }));
  assert.equal(badRemaining.status, 400);

  const parsedStats = parseOpenCodeStatsJson(`prefix\n${statsJsonPayload}\ntrailer`, 7, 12345);
  assert.equal(parsedStats.models[0].modelId, 'opencode/deepseek-v4.1-flash-free');
});

test('adapter stream notifies onCallComplete hook with aggregated usage', async () => {
  const seen = [];
  const OpenCodeAdapter = createOpenCodeAdapter(class {}, Error);
  const { calls, spawnProcess } = createManualSpawner();
  const adapter = new OpenCodeAdapter({}, {
    getConfig: () => makeConfig(),
    spawnProcess,
    onCallComplete: entry => seen.push(entry),
  });

  const iter = adapter.stream({
    provider: 'opencode',
    model: 'opencode/deepseek-v4.1-flash-free',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  });
  const firstPromise = iter.next();
  assert.equal(calls.length, 1);
  calls[0].succeed([
    JSON.stringify({ type: 'text', part: { text: 'hello' } }),
    JSON.stringify({ type: 'step_finish', part: { tokens: { input: 20, output: 5, reasoning: 2 } } }),
  ].join('\n'));

  const chunks = [await firstPromise];
  for await (const rest of iter) chunks.push({ value: rest, done: false });
  assert.ok(chunks.length >= 2);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].source, 'chat');
  assert.equal(seen[0].usage.inputTokens, 20);
  assert.equal(seen[0].usage.outputTokens, 5);
  assert.equal(seen[0].errorCode, null);
});

test('client plugin registers slots, passes EN/ZH parity, renders safely, uses valid theme tokens, and imports only react', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
  let loadedModule = null;
  const mockWindow = {
    __ModuleLoader__: {
      load(spec) { loadedModule = spec; },
    },
  };
  const fakeHead = {
    children: [],
    querySelector(selector) {
      if (selector === 'style[data-plugin="dsh-opencode-link"]') {
        return this.children.find(el => el.attrs?.['data-plugin'] === 'dsh-opencode-link') || null;
      }
      return null;
    },
    appendChild(el) {
      el.parentNode = this;
      this.children.push(el);
    },
    removeChild(el) {
      const idx = this.children.indexOf(el);
      if (idx >= 0) this.children.splice(idx, 1);
      el.parentNode = null;
    },
  };
  const mockDocument = {
    head: fakeHead,
    createElement(tag) {
      return {
        tag,
        attrs: {},
        textContent: '',
        parentNode: null,
        setAttribute(k, v) { this.attrs[k] = v; },
        remove() {
          if (this.parentNode) this.parentNode.removeChild(this);
        },
      };
    },
  };

  vm.runInNewContext(source, { window: mockWindow, document: mockDocument, TextEncoder });
  assert.ok(loadedModule && loadedModule.id === 'dsh-opencode-link');

  const requiredModules = [];
  const renderTree = node => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(renderTree);
    if (typeof node.type === 'function') return renderTree(node.type(node.props || {}));
    if (node.children) return { ...node, children: node.children.map(renderTree) };
    return node;
  };
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useCallback: fn => fn,
    useMemo: fn => fn(),
    useState: init => [init, () => {}],
    useRef: current => ({ current }),
    useEffect: () => {},
    useSyncExternalStore: (_, get) => get(),
  };
  const plugin = loadedModule.factory(id => {
    requiredModules.push(id);
    if (id === 'react') return fakeReact;
    throw new Error(`Forbidden require in plugin: ${id}`);
  });
  assert.deepEqual([...requiredModules], ['react']);
  assert.deepEqual([...plugin.inject], ['slots', 'locale', 'configForms']);

  let dicts = null;
  const currentSnapshot = {
    status: 'ready',
    writable: true,
    revision: 1,
    value: makeConfig(),
  };
  const slots = [];
  const effectCleanups = [];
  const ctx = {
    locale: {
      bind: () => key => key,
      register: (_, registered) => { dicts = registered; return () => {}; },
    },
    configForms: {
      get: () => ({
        subscribe: () => () => {},
        getSnapshot: () => currentSnapshot,
        mutate: async () => true,
      }),
    },
    effect: fn => {
      const dispose = fn();
      if (typeof dispose === 'function') effectCleanups.push(dispose);
    },
    slots: {
      register: (meta, render) => ({ meta, render }),
      inject: (name, factory) => slots.push({ name, entry: factory() }),
    },
  };

  plugin.apply(ctx);
  assert.ok(dicts && dicts.en && dicts.zh);
  assert.deepEqual([...Object.keys(dicts.en)].sort(), [...Object.keys(dicts.zh)].sort());
  assert.deepEqual(slots.map(s => s.name), ['settings.section', 'settings.section.icon', 'plugins.row.config']);
  assert.equal(fakeHead.children.length, 1);

  const css = fakeHead.children[0].textContent;
  assert.ok(css.includes('--dsw-alias-label-primary'));
  assert.ok(!css.includes('--dsw-elevation-floating-card'));
  assert.ok(!css.includes('#fff'));
  assert.ok(!css.includes('rgba('));

  const settingsTree = renderTree(slots[0].entry.render({}));
  assert.equal(settingsTree.type, 'section');
  assert.equal(settingsTree.props.className, 'dsh-oc-section');
  assert.equal(renderTree(slots[1].entry.render({ size: 20 })).type, 'svg');
  assert.equal(renderTree(slots[2].entry.render({ view: 'summary' })).type, 'span');
  assert.equal(renderTree(slots[2].entry.render({ view: 'page' })).type, 'div');

  for (const dispose of effectCleanups) dispose();
  assert.equal(fakeHead.children.length, 0);
});
