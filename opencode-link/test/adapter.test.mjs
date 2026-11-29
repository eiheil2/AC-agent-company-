import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  buildOpenCodeArgs,
  createOpenCodeAdapter,
  mapOpenCodeEvent,
  serializeRequest,
  streamOpenCode,
} from '../adapter.mjs';

function message(role, content, extras = {}) { return { role, content, ...extras }; }

function fakeChild({ events = [], exitCode = 0, error = null, neverFinish = false, ignoreTerm = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killSignals = [];
  child.kill = signal => {
    child.killSignals.push(signal);
    if (signal === 'SIGTERM' && ignoreTerm) return true;
    if (child.exitCode != null || child.signalCode != null) return true;
    child.signalCode = signal;
    child.stdout.end();
    child.stderr.end();
    queueMicrotask(() => child.emit('close', null, signal));
    return true;
  };
  if (!neverFinish) setImmediate(() => {
    if (error) {
      child.stdout.write(`${JSON.stringify({ type: 'error', error: { message: error } })}\n`);
    } else {
      for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
    }
    child.stdout.end();
    child.stderr.end();
    child.exitCode = exitCode;
    child.emit('close', exitCode, null);
  });
  else if (events.length) setImmediate(() => {
    for (const event of events) child.stdout.write(`${JSON.stringify(event)}\n`);
  });
  return child;
}

function fakeSpawner(result, assertions = () => {}) {
  let child;
  const spawnProcess = (bin, args, options) => {
    assertions(bin, args, options);
    child = fakeChild(result);
    return child;
  };
  return { spawnProcess, get child() { return child; } };
}

const dshRequest = messages => ({
  provider: 'opencode', model: 'anthropic/claude-sonnet-5-5', messages,
  signal: new AbortController().signal,
});

test('transcript conversion preserves roles, tool results and a separate system prompt', () => {
  const prompt = serializeRequest({
    system: 'Use concise answers',
    messages: [
      message('user', [{ type: 'text', text: 'Hello' }]),
      message('assistant', [{ type: 'text', text: 'Hi' }, { type: 'tool-call', name: 'read_file', arguments: '{"path":"x"}' }]),
      message('tool', [{ type: 'text', text: 'file contents' }], { source: { kind: 'tool', callId: 'call-1' } }),
    ],
  });
  assert.match(prompt, /SYSTEM INSTRUCTIONS\nUse concise answers/);
  assert.match(prompt, /USER\nHello/);
  assert.match(prompt, /ASSISTANT\nHi/);
  assert.match(prompt, /DSH tool request: read_file/);
  assert.match(prompt, /TOOL RESULT \(call-1\)\nfile contents/);
});

test('image content is not turned into image bytes or silently treated as supported', () => {
  const prompt = serializeRequest({ messages: [message('user', [{ type: 'image', attachment: { name: 'photo.png' } }])] });
  assert.match(prompt, /Image attachment omitted/);
});

test('argument builder passes exact argv without a shell or permission auto-approval', () => {
  const prompt = 'begin --auto; do not split me';
  const args = buildOpenCodeArgs({ model: 'provider/model', agent: 'plan', prompt, standalone: true, thinking: true });
  assert.deepEqual(args, ['run', '--format', 'json', '--model', 'provider/model', '--agent', 'plan', '--standalone', '--thinking', '--', prompt]);
  const archived = buildOpenCodeArgs({ model: 'provider/model', agent: 'plan', prompt, standalone: true, thinking: true, archived: true });
  assert.ok(archived.includes('--archived'));
});

test('OpenCode text/reasoning parts and token counts map to DSH chunks', () => {
  const state = { nextIndex: 0, hasContent: false, error: null, usage: {} };
  const text = mapOpenCodeEvent({ type: 'text', part: { text: 'answer' } }, state);
  assert.deepEqual(text.map(chunk => chunk.type), ['block-start', 'text-delta', 'block-end']);
  assert.equal(text[1].text, 'answer');
  assert.equal(text[2].block.type, 'text');
  const reasoning = mapOpenCodeEvent({ type: 'reasoning', part: { text: 'thought' } }, state);
  assert.equal(reasoning[0].blockType, 'reasoning');
  assert.equal(reasoning[1].type, 'reasoning-delta');
  mapOpenCodeEvent({ type: 'step_finish', part: { tokens: { input: 10, output: 4, reasoning: 2, cache: { read: 3, write: 1 } } } }, state);
  assert.deepEqual(state.usage, { inputTokens: 10, outputTokens: 4, reasoningTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1, totalTokens: 14 });
  assert.deepEqual(mapOpenCodeEvent({ type: 'tool_use', part: { tool: 'read' } }, state), []);
});

test('adapter registers configured model list and resolves model metadata without probing auth', async () => {
  class Base {}
  const Adapter = createOpenCodeAdapter(Base);
  const adapter = new Adapter({ defaultModel: 'vendor/default', models: [{ id: 'vendor/second', name: 'Second' }] });
  assert.deepEqual(await adapter.listModels(), [
    { provider: 'opencode', id: 'vendor/default', name: 'vendor/default', inputModalities: ['text'] },
    { provider: 'opencode', id: 'vendor/second', name: 'Second', inputModalities: ['text'] },
  ]);
  assert.equal((await adapter.resolveModel('opencode', 'vendor/second')).name, 'Second');
});

test('adapter reads current volatile model configuration for each catalog lookup', async () => {
  let current = { defaultModel: 'opencode/beam-free', models: [{ id: 'opencode/beam-free', name: 'Beam' }] };
  class Base {}
  const Adapter = createOpenCodeAdapter(Base);
  const adapter = new Adapter({}, { getConfig: () => current });
  assert.deepEqual((await adapter.listModels()).map(item => item.id), ['opencode/beam-free']);
  current = { defaultModel: 'agentrouter/gpt-6.2-sol', models: [{ id: 'agentrouter/gpt-6.2-sol', name: 'Sol' }] };
  assert.deepEqual(await adapter.listModels(), [{ provider: 'opencode', id: 'agentrouter/gpt-6.2-sol', name: 'Sol', inputModalities: ['text'] }]);
});

test('model-switch metadata keeps configured capacity and inherits it for variants', async () => {
  const Adapter = createOpenCodeAdapter(class {});
  let queries = 0;
  const config = { models: [
    { id: 'agentrouter/gpt-6.2-astra', name: 'Astra', contextWindow: 200000 },
    { id: 'agentrouter/gpt-6.2-astra#high', name: 'Astra High' },
    { id: 'agentrouter/gpt-6.2-astra#low', name: 'Astra Low', contextWindow: 128000 },
  ] };
  const adapter = new Adapter(config, { getModelContext: async () => { queries++; return 1000000; } });
  assert.deepEqual((await adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra')).context, { contextWindow: 200000 });
  const variant = await adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra#high');
  assert.equal(variant.id, 'agentrouter/gpt-6.2-astra#high');
  assert.equal(variant.name, 'Astra High');
  assert.deepEqual(variant.context, { contextWindow: 200000 });
  assert.deepEqual((await adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra#low')).context, { contextWindow: 128000 });
  assert.equal(queries, 0);

  config.models[0].contextWindow = 256000;
  assert.deepEqual((await adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra#high')).context, { contextWindow: 256000 });
});

test('legacy model configuration discovers capacity without sending a model prompt', async () => {
  const Adapter = createOpenCodeAdapter(class {});
  const config = { defaultModel: 'agentrouter/gpt-6.2-astra', models: [] };
  const adapter = new Adapter(config, {
    spawnProcess: () => { throw new Error('must not send a prompt'); },
    getModelContext: async request => {
      assert.equal(request.model, config.defaultModel);
      assert.equal(request.config, config);
      return 200000;
    },
  });
  assert.deepEqual((await adapter.resolveModel('opencode', config.defaultModel)).context, { contextWindow: 200000 });
});

test('unknown or invalid capacity remains unknown instead of inventing a compaction budget', async () => {
  const Adapter = createOpenCodeAdapter(class {});
  for (const value of [undefined, 0, -1, 1.5, '200000', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const adapter = new Adapter({ models: [{ id: 'vendor/model', contextWindow: value }] }, { getModelContext: async () => value });
    assert.equal((await adapter.resolveModel('opencode', 'vendor/model')).context, undefined);
  }
  const adapter = new Adapter({}, { getModelContext: async () => { throw new Error('catalog unavailable'); } });
  assert.equal((await adapter.resolveModel('opencode', 'vendor/model')).context, undefined);
});

test('cancelling model resolution settles promptly without cancelling another capacity waiter', async () => {
  const Adapter = createOpenCodeAdapter(class {});
  let complete;
  const pendingContext = new Promise(resolve => { complete = resolve; });
  const adapter = new Adapter({}, { getModelContext: () => pendingContext });
  const controller = new AbortController();
  const reason = new Error('model switch cancelled');
  let rejected = false;
  const cancelled = adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra', controller.signal)
    .then(() => assert.fail('cancelled resolution must reject'), error => {
      assert.equal(error, reason);
      rejected = true;
    });
  const active = adapter.resolveModel('opencode', 'agentrouter/gpt-6.2-astra');
  try {
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(reason);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rejected, true, 'cancellation must not wait for the CLI catalog');
    await cancelled;
  } finally {
    complete(200000);
  }
  assert.deepEqual((await active).context, { contextWindow: 200000 });
});

test('an already cancelled model lookup never queries the catalog or returns configured capacity', async () => {
  const Adapter = createOpenCodeAdapter(class {});
  const reason = new Error('cancelled before model resolution');
  let queries = 0;
  const adapter = new Adapter({ models: [{ id: 'agentrouter/gpt-6.2-astra', contextWindow: 200000 }] }, {
    getModelContext: async () => { queries++; return 200000; },
  });
  for (const model of ['agentrouter/gpt-6.2-astra', 'vendor/unknown']) {
    await assert.rejects(adapter.resolveModel('opencode', model, AbortSignal.abort(reason)), error => error === reason);
  }
  assert.equal(queries, 0);
});

test('streamOpenCode streams JSON text and reasoning then usage and exactly one finish', async () => {
  const process = fakeSpawner({ events: [
    { type: 'step_start', part: { messageID: 'msg_1' } },
    { type: 'reasoning', part: { text: 'checking' } },
    { type: 'text', part: { text: 'done' } },
    { type: 'step_finish', part: { tokens: { input: 7, output: 2 } } },
  ] }, (bin, args, options) => {
    assert.equal(bin, '/fake/opencode');
    assert.equal(options.shell, false);
    assert.equal(options.cwd, '/tmp/project');
    assert.ok(args.includes('--standalone'));
    assert.equal(args.at(-1), 'request');
  });
  const chunks = [];
  for await (const chunk of streamOpenCode({
    bin: '/fake/opencode', model: 'vendor/model', agent: 'plan', prompt: 'request', cwd: '/tmp/project',
    standalone: true, thinking: true, timeoutMs: 5000, LlmError: null, spawnProcess: process.spawnProcess,
  })) chunks.push(chunk);
  assert.deepEqual(chunks.map(chunk => chunk.type), [
    'block-start', 'reasoning-delta', 'block-end', 'block-start', 'text-delta', 'block-end', 'usage', 'finish',
  ]);
  assert.deepEqual(chunks.at(-2).usage, { inputTokens: 7, outputTokens: 2, totalTokens: 9 });
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' });
});

test('adapter stream serializes DSH request and forwards process options', async () => {
  const process = fakeSpawner({ events: [{ type: 'text', part: { text: 'answer' } }] }, (_bin, args) => {
    assert.ok(args.at(-1).includes('USER\nQuestion'));
  });
  class Base {}
  const Adapter = createOpenCodeAdapter(Base);
  const adapter = new Adapter({ defaultModel: 'vendor/model', workspaceRoot: '/tmp/project' }, { spawnProcess: process.spawnProcess });
  const chunks = [];
  for await (const chunk of adapter.stream(dshRequest([message('user', [{ type: 'text', text: 'Question' }])]))) chunks.push(chunk);
  assert.equal(chunks.find(chunk => chunk.type === 'text-delta').text, 'answer');
  assert.equal(chunks.at(-1).type, 'finish');
});

test('adapter rejects a non-absolute configured workspace before starting OpenCode', async () => {
  let spawned = false;
  class Base {}
  const Adapter = createOpenCodeAdapter(Base);
  const adapter = new Adapter({ defaultModel: 'vendor/model', workspaceRoot: 'relative/project' }, { spawnProcess: () => { spawned = true; } });
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream(dshRequest([message('user', [{ type: 'text', text: 'Question' }])]))) {}
  }, error => error.code === 'INVALID_CONFIG');
  assert.equal(spawned, false);
});

test('adapter closes the per-request memory bridge when the CLI fails', async () => {
  let closed = 0;
  const process = fakeSpawner({ exitCode: 1 }, (_bin, _args, options) => {
    assert.equal(options.env.OPENCODE_CONFIG_CONTENT, '{"mcp":{}}');
  });
  const Adapter = createOpenCodeAdapter(class {});
  const adapter = new Adapter({}, {
    spawnProcess: process.spawnProcess,
    getMcpConfig: ({ sessionId }) => {
      assert.equal(sessionId, 'session-1');
      return { config: { mcp: {} }, close: () => { closed++; } };
    },
  });
  await assert.rejects(async () => {
    const options = dshRequest([message('user', [{ type: 'text', text: 'Question' }])]);
    for await (const _chunk of adapter.stream({ ...options, sessionId: 'session-1' })) {}
  }, { code: 'UNKNOWN' });
  assert.equal(closed, 1);
});

test('adapter rejects DSH generation controls it cannot honor', async () => {
  class Base {}
  const Adapter = createOpenCodeAdapter(Base);
  const adapter = new Adapter({ defaultModel: 'vendor/model' }, { spawnProcess: () => { throw new Error('must not spawn'); } });
  await assert.rejects(async () => {
    for await (const _chunk of adapter.stream({ ...dshRequest([message('user', [{ type: 'text', text: 'Question' }])]), maxTokens: 100 })) {}
  }, error => error.code === 'UNSUPPORTED_OPTION');
});

test('nonzero exit and empty successful output are errors, not clean empty replies', async () => {
  const failed = fakeSpawner({ events: [], exitCode: 1 });
  await assert.rejects(async () => {
    for await (const _chunk of streamOpenCode({ bin: 'opencode', model: 'vendor/model', prompt: 'request', cwd: '/tmp', timeoutMs: 5000, spawnProcess: failed.spawnProcess })) {}
  }, error => error.code === 'UNKNOWN');

  const empty = fakeSpawner({ events: [], exitCode: 0 });
  await assert.rejects(async () => {
    for await (const _chunk of streamOpenCode({ bin: 'opencode', model: 'vendor/model', prompt: 'request', cwd: '/tmp', timeoutMs: 5000, spawnProcess: empty.spawnProcess })) {}
  }, error => error.code === 'EMPTY_RESPONSE');
});

test('OpenCode free-usage exhaustion is classified as quota instead of unknown', async () => {
  const process = fakeSpawner({ error: 'Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.' });
  await assert.rejects(async () => {
    for await (const _chunk of streamOpenCode({
      bin: 'opencode', model: 'opencode/deepseek-v4.1-flash-free', prompt: 'request', cwd: '/tmp', timeoutMs: 5000,
      LlmError: null, spawnProcess: process.spawnProcess,
    })) {}
  }, error => error.code === 'QUOTA' && /usage limit reached/.test(error.message));
});

test('cancellation terminates the child process and does not report success', async () => {
  const controller = new AbortController();
  const process = fakeSpawner({ neverFinish: true });
  const iteration = (async () => {
    for await (const _chunk of streamOpenCode({
      bin: 'opencode', model: 'vendor/model', prompt: 'request', cwd: '/tmp', timeoutMs: 5000,
      signal: controller.signal, spawnProcess: process.spawnProcess,
    })) {}
  })();
  setTimeout(() => controller.abort(Object.assign(new Error('cancelled'), { code: 'ABORTED' })), 10);
  await assert.rejects(iteration, error => error.code === 'ABORTED');
  assert.equal(process.child.signalCode, 'SIGTERM');
});

test('early consumer cancellation escalates to SIGKILL if the child ignores SIGTERM', async () => {
  const process = fakeSpawner({ events: [{ type: 'text', part: { text: 'answer' } }], neverFinish: true, ignoreTerm: true });
  const iterator = streamOpenCode({
    bin: 'opencode', model: 'vendor/model', prompt: 'request', cwd: '/tmp', timeoutMs: 5000,
    spawnProcess: process.spawnProcess, killGraceMs: 5,
  });
  const first = await iterator.next();
  assert.equal(first.value.type, 'block-start');
  await iterator.return();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(process.child.killSignals, ['SIGTERM', 'SIGKILL']);
});

test('timeouts terminate the process and report a stable timeout code', async () => {
  const process = fakeSpawner({ neverFinish: true });
  await assert.rejects(async () => {
    for await (const _chunk of streamOpenCode({
      bin: 'opencode', model: 'vendor/model', prompt: 'request', cwd: '/tmp', timeoutMs: 1000,
      spawnProcess: process.spawnProcess,
    })) {}
  }, error => error.code === 'TIMEOUT');
  assert.equal(process.child.signalCode, 'SIGTERM');
});
