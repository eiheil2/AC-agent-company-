import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createOpenCodeHandlers, registerOpenCodeRoutes } from '../host-api.mjs';

function request(path, method = 'GET', body) {
  return new Request(`https://dsh.example.test${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function fakeSpawn(output, expectedArgs) {
  return (bin, args, options) => {
    assert.equal(bin, '/fake/opencode');
    assert.deepEqual(args, expectedArgs);
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = signal => {
      child.signalCode = signal;
      child.stdout.end();
      queueMicrotask(() => child.emit('close', null, signal));
      return true;
    };
    setImmediate(() => {
      child.stdout.write(output);
      child.stdout.end();
      child.stderr.end();
      child.exitCode = 0;
      child.emit('close', 0, null);
    });
    return child;
  };
}

const config = () => ({
  opencodeBin: '/fake/opencode', workspaceRoot: '/private/workspace', defaultModel: 'opencode/deepseek-v4.1-flash-free',
  models: [{ id: 'opencode/deepseek-v4.1-flash-free', name: 'Free model' }], agent: 'plan', standalone: true,
  showThinking: false, timeoutMs: 90000,
});

test('status probes the configured CLI but never returns executable or workspace paths', async () => {
  const handlers = createOpenCodeHandlers({ getConfig: config, spawnProcess: fakeSpawn('opencode v2.3.2\n', ['--version']) });
  const response = await handlers.status.fetch(request('/api/plugins/opencode-link/status'));
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.cliAvailable, true);
  assert.equal(result.cliVersion, 'opencode v2.3.2');
  assert.equal(result.defaultModel, 'opencode/deepseek-v4.1-flash-free');
  assert.equal(result.platform, process.platform);
  assert.doesNotMatch(JSON.stringify(result), /fake\/opencode|private\/workspace/);
});

test('model scan returns bounded valid model IDs from the OpenCode CLI', async () => {
  const output = 'opencode/beam-free\nagentrouter/gpt-6.2-sol\nnot a model name\n';
  const handlers = createOpenCodeHandlers({ getConfig: config, spawnProcess: fakeSpawn(output, ['models', '--standalone']) });
  const response = await handlers.models.fetch(request('/api/plugins/opencode-link/models'));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.models.map(item => item.id), ['opencode/beam-free', 'agentrouter/gpt-6.2-sol']);
});

test('connection test only accepts a configured model and returns safe operation output', async () => {
  let called = 0;
  const handlers = createOpenCodeHandlers({ getConfig: config, runTest: async ({ model, config: effective }) => {
    called++;
    assert.equal(model, effective.defaultModel);
    return { response: 'OC_LINK_OK', usage: { inputTokens: 10, outputTokens: 1 } };
  } });
  const response = await handlers.test.fetch(request('/api/plugins/opencode-link/test', 'POST', { model: 'opencode/deepseek-v4.1-flash-free' }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).response, 'OC_LINK_OK');
  assert.equal(called, 1);

  const bad = await handlers.test.fetch(request('/api/plugins/opencode-link/test', 'POST', { model: 'not-configured/model' }));
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'MODEL_NOT_CONFIGURED');
  assert.equal(called, 1);
});

test('test accepts only a bounded JSON request body with one field', async () => {
  const handlers = createOpenCodeHandlers({ getConfig: config, runTest: async () => { throw new Error('must not run'); } });
  const extra = await handlers.test.fetch(request('/api/plugins/opencode-link/test', 'POST', { model: 'opencode/deepseek-v4.1-flash-free', auto: true }));
  assert.equal(extra.status, 400);
  assert.equal((await extra.json()).code, 'INVALID_REQUEST');
  const wrongType = await handlers.test.fetch(new Request('https://dsh.example.test/api/plugins/opencode-link/test', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' }));
  assert.equal(wrongType.status, 415);
});

test('routes register only through authenticated Connection Fetch registry and dispose cleanly', async () => {
  const handlers = createOpenCodeHandlers({ getConfig: config });
  const rows = [];
  const connection = { fetch: { register(route) {
    rows.push(route);
    return async () => { rows.splice(rows.indexOf(route), 1); };
  } } };
  const dispose = registerOpenCodeRoutes(connection, handlers);
  assert.deepEqual(rows.map(route => [route.path, route.methods, route.requestBody]), [
    ['/api/plugins/opencode-link/status', ['GET'], 'buffered'],
    ['/api/plugins/opencode-link/models', ['GET'], 'buffered'],
    ['/api/plugins/opencode-link/test', ['POST'], 'streaming'],
    ['/api/plugins/opencode-link/usage', ['GET', 'POST'], 'buffered'],
  ]);
  await dispose();
  assert.equal(rows.length, 0);
});
