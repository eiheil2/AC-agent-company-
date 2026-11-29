import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpenCodeMcpBridge, openCodeMcpConfig } from '../mcp-bridge.mjs';
import { createOpenCodeMcpServer } from '../standalone-mcp.mjs';

for (const slowRegistration of [false, true]) {
  test(slowRegistration ? 'private OpenCode reconciles a timed-out PUT without registering twice' : 'private OpenCode authenticates registration and waits for connection', { timeout: 15_000 }, async () => {
    const base = realpathSync(tmpdir());
    const cwd = await mkdtemp(join(base, 'dsh-open-code-fixture-'));
    assert.equal(realpathSync(cwd), cwd);
    const bin = join(cwd, 'fixture');
    let server;
    try {
      await writeFile(bin, `#!${process.execPath}
  const { createServer } = require('node:http');
  const expected = 'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_PASSWORD).toString('base64');
  let registered = false;
  let checks = 0;
  let puts = 0;
  const slowRegistration = ${slowRegistration};
  const http = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (req.headers.authorization !== expected || url.searchParams.get('location[directory]') !== process.cwd()) {
      res.writeHead(403).end(); return;
    }
    if (req.method === 'PUT' && url.pathname === '/api/experimental/mcp/dsh-memory') {
      let input = '';
      for await (const chunk of req) input += chunk;
      registered = JSON.parse(input).config.type === 'local';
      if (++puts !== 1) { res.writeHead(409).end(); return; }
      if (slowRegistration && registered) return;
      res.writeHead(registered ? 204 : 400).end(); return;
    }
    if (!registered || req.method !== 'GET' || url.pathname !== '/api/mcp') { res.writeHead(404).end(); return; }
    checks++;
    if (slowRegistration && checks === 1) return;
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({ data: [{ name: 'dsh-memory', status: { status: checks <= 2 ? 'pending' : 'connected' } }] }));
  });
  http.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + http.address().port));
  `, { mode: 0o700 });
      server = await createOpenCodeMcpServer({ bin, cwd, timeoutMs: 12_000,
        config: { mcp: { servers: { 'dsh-memory': { type: 'local' } } } },
      });
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/u);
      assert.match(server.env.OPENCODE_PASSWORD, /^[0-9a-f]{64}$/u);
      assert.deepEqual(Object.keys(server.env), ['OPENCODE_PASSWORD']);
      await Promise.all([server.close(), server.close()]);
      await assert.rejects(fetch(server.url));
    } finally {
      await server?.close();
      await rm(cwd, { recursive: true });
    }
  });
}

const realOpenCodeBin = process.env.DSH_TEST_OPENCODE_BIN;
test('installed OpenCode discovers the Host-bound memory tool over stdio', {
  skip: !realOpenCodeBin,
  timeout: 50_000,
}, async () => {
  const cwd = await mkdtemp(join(realpathSync(tmpdir()), 'dsh-open-code-runtime-'));
  assert.equal(realpathSync(cwd), cwd);
  const overrides = {
    XDG_CONFIG_HOME: join(cwd, 'config'),
    XDG_DATA_HOME: join(cwd, 'data'),
    XDG_CACHE_HOME: join(cwd, 'cache'),
    XDG_STATE_HOME: join(cwd, 'state'),
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DB: ':memory:',
  };
  const previous = new Map(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  const agent = { id: 'session-fixture', session: { id: 'session-fixture' } };
  const toolSet = {};
  let listed = false;
  let bridge;
  let server;
  try {
    bridge = await createOpenCodeMcpBridge({
      agent,
      agents: new Map([[agent.id, agent]]),
      toolSet,
      tools: {
        schemas(caller, admission) {
          listed = caller === agent && admission === toolSet;
          return [{ name: 'ac_context', description: 'Read fixture capabilities', parameters: { type: 'object' } }];
        },
      },
    });
    server = await createOpenCodeMcpServer({
      bin: resolve(realOpenCodeBin), cwd, timeoutMs: 40_000,
      config: openCodeMcpConfig({
        ...bridge,
        bridgeScript: fileURLToPath(new URL('../dsh-memory-stdio.mjs', import.meta.url)),
      }),
    });
    assert.equal(listed, true);
  } finally {
    await Promise.all([server?.close(), bridge?.close()]);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(cwd, { recursive: true });
  }
});
