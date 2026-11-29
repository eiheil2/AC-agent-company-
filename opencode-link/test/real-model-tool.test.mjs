import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { compileBindings, createToolSpecs } from '../../plugin/integration.mjs';
import { OperationalStore } from '../../src/operations.mjs';
import { streamOpenCode } from '../adapter.mjs';
import { createOpenCodeMcpBridge, openCodeMcpConfig } from '../mcp-bridge.mjs';
import { createOpenCodeMcpServer } from '../standalone-mcp.mjs';

const execFileAsync = promisify(execFile);
const model = 'fixture/model';
const marker = 'LOCAL_AC_CONTEXT_OK';

// Run with DSH_TEST_OPENCODE_BIN set and only loopback enabled in a network namespace.
const bin = process.env.DSH_TEST_OPENCODE_BIN;
const enabled = process.env.DSH_TEST_OPENCODE_MODEL_TOOL === '1';
test('OpenCode 2.3.2 executes a model-requested ac_context call through MCP', {
  skip: !enabled,
  timeout: 110_000,
}, async t => {
  assert.ok(bin, 'Set DSH_TEST_OPENCODE_BIN to the 2.3.2 executable');
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'], 'Use a network namespace with loopback only');
  const executable = resolve(bin);
  const cwd = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-opencode-model-tool-'));
  assert.equal(realpathSync(cwd), cwd);
  t.after(() => rm(cwd, { recursive: true }));
  const requests = [];
  const errors = [];
  const calls = [];
  const provider = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/v1/chat/completions');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body);
      assert.equal(body.model, 'model');
      assert.equal(body.stream, true);
      const toolMessages = body.messages.filter(message => message.role === 'tool');
      const lastToolResult = JSON.stringify(toolMessages.at(-1)?.content ?? '');
      const tool = body.tools?.find(item => item.function?.name.endsWith('ac_context'));
      let delta;
      let finish = 'stop';
      if (!body.tools?.length && toolMessages.length === 0) {
        // OpenCode also generates a session title through the selected provider.
        delta = { content: 'Local capability check' };
      } else if (toolMessages.length) {
        assert.equal(calls.length, 1);
        assert.match(lastToolResult, /execution_checkpoint_restore\\*"\s*:\s*false/u);
        assert.match(lastToolResult, /context_clear\\*"\s*:\s*false/u);
        delta = { content: marker };
      } else {
        assert.ok(tool, 'OpenCode must advertise the registered MCP tool to the provider');
        finish = 'tool_calls';
        delta = { tool_calls: [{
          index: 0, id: 'call_fixture_context', type: 'function',
          function: { name: tool.function.name, arguments: JSON.stringify({ action: 'capabilities' }) },
        }] };
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frame = (delta, finish_reason) => ({
        id: `chatcmpl-${requests.length}`, model: 'model', object: 'chat.completion.chunk', created: 1,
        choices: [{ index: 0, delta, finish_reason }],
      });
      for (const item of [frame({ role: 'assistant' }, null), frame(delta, null), frame({}, finish)]) {
        res.write(`data: ${JSON.stringify(item)}\n\n`);
      }
      res.end('data: [DONE]\n\n');
    } catch (error) {
      errors.push(error);
      res.writeHead(422, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((done, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', done);
  });
  let bridge;
  let server;
  let store;
  const previousEnv = { ...process.env };
  try {
    // Isolate OpenCode settings and route the only enabled provider to the fixture.
    const config = {
      providers: {
        fixture: {
          name: 'Local memory fixture', package: '@opencode/ai/providers/openai-compatible',
          env: ['DSH_OPENCODE_FIXTURE_KEY'],
          settings: { baseURL: `http://127.0.0.1:${provider.address().port}/v1` },
          models: { model: { name: 'Fixture model', tool_call: true, limit: { context: 65_536, output: 1024 } } },
        },
      },
      model,
      policies: [
        { action: 'provider.use', resource: '*', effect: 'deny' },
        { action: 'provider.use', resource: 'fixture', effect: 'allow' },
      ],
    };
    for (const key of Object.keys(process.env)) {
      if (/^(?:OPENCODE_|BUN_|NODE_OPTIONS$|(?:HTTP|HTTPS|ALL)_PROXY$)/iu.test(key)) delete process.env[key];
    }
    Object.assign(process.env, {
      XDG_CONFIG_HOME: join(cwd, 'config'),
      XDG_DATA_HOME: join(cwd, 'data'),
      XDG_CACHE_HOME: join(cwd, 'cache'),
      XDG_STATE_HOME: join(cwd, 'state'),
      OPENCODE_TEST_HOME: join(cwd, 'opencode-home'),
      OPENCODE_DISABLE_AUTOUPDATE: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: 'true',
      OPENCODE_DB: ':memory:',
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      DSH_OPENCODE_FIXTURE_KEY: 'local-fixture-only',
      NO_PROXY: '127.0.0.1,localhost',
    });
    const version = await execFileAsync(executable, ['--version'], { cwd, timeout: 5_000 });
    assert.equal(version.stdout.trim(), 'opencode v2.3.2');
    const session = { id: 'session-opencode-fixture' };
    const agent = { id: session.id, session };
    const agents = new Map([[agent.id, agent]]);
    const toolSet = {};
    const directory = join(cwd, 'store');
    store = new OperationalStore({ directory });
    store.registerPrincipal({ id: 'fixture-agent', kind: 'agent' });
    const bindings = compileBindings({ directory, bindings: [{
      sessionId: session.id, principalId: 'fixture-agent', taskId: 'fixture-task',
    }] });
    const spec = createToolSpecs({ store, bindings, agents }).find(tool => tool.name === 'ac_context');
    const properties = Object.fromEntries(Object.entries(spec.parameters).map(([key, value]) => {
      const { required, ...schema } = value;
      return [key, schema];
    }));
    const required = Object.keys(spec.parameters).filter(key => spec.parameters[key].required);
    bridge = await createOpenCodeMcpBridge({
      agent, agents, toolSet,
      tools: {
        schemas(caller, admission) {
          assert.equal(caller, agent);
          assert.equal(admission, toolSet);
          return [{ name: spec.name, description: spec.description, parameters: { type: 'object', properties, required } }];
        },
        async execute({ calls: [call], agent: caller, toolSet: admission, signal }) {
          assert.equal(caller, agent);
          assert.equal(admission, toolSet);
          assert.equal(call.name, 'ac_context');
          const args = JSON.parse(call.arguments);
          assert.deepEqual(args, { action: 'capabilities' });
          const result = await spec.execute(args, { agent: caller, signal });
          calls.push(result);
          return { results: [{ callId: call.id, result: { isError: false, content: spec.output.render(args, result) } }] };
        },
      },
    });
    const mcpConfig = openCodeMcpConfig({
      ...bridge, bridgeScript: fileURLToPath(new URL('../dsh-memory-stdio.mjs', import.meta.url)),
    });
    server = await createOpenCodeMcpServer({ bin: executable, cwd, timeoutMs: 40_000, config: mcpConfig });
    const chunks = [];
    try {
      for await (const chunk of streamOpenCode({
        bin: executable, model, agent: 'plan', prompt: 'Call the ac_context capability tool once and then respond.',
        cwd, server: server.url, env: server.env, archived: true, thinking: false, timeoutMs: 50_000,
      })) chunks.push(chunk);
    } catch (error) {
      assert.deepEqual(errors, []);
      throw error;
    }
    assert.deepEqual(errors, []);
    assert.ok(requests.length >= 2, 'Expected both initial and tool-result provider requests');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].capabilities.execution_checkpoint_restore, false);
    assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), marker);
    assert.equal(chunks.at(-1)?.type, 'finish');
  } finally {
    await Promise.all([server?.close(), bridge?.close()]);
    store?.close();
    provider.closeAllConnections();
    await new Promise(done => provider.close(done));
    for (const key of Object.keys(process.env)) if (!(key in previousEnv)) delete process.env[key];
    Object.assign(process.env, previousEnv);
  }
});
