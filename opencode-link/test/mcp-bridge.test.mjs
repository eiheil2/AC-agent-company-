import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { createOpenCodeMcpBridge, openCodeMcpConfig } from '../mcp-bridge.mjs';

function call(url, token, path, body, session='session-1') {
  return new Promise((resolve, reject) => {
    const target = new URL(url), data = JSON.stringify(body);
    const req = request({ hostname: target.hostname, port: target.port, path, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-dsh-session': session } }, res => { const chunks=[];res.on('data', chunk=>chunks.push(chunk));res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))})); });
    req.on('error', reject);req.end(data);
  });
}

test('OpenCode MCP bridge lists only DSH memory tools and resolves the exact session Agent', async () => {
  const calls=[];const agent={id:'session-1',session:{id:'session-1'}};
  const bridge=await createOpenCodeMcpBridge({ agent, agents:new Map([['session-1',agent]]), tools:{ schemas: received => { calls.push(received); return [{name:'ac_memory',description:'memory',parameters:{type:'object'}},{name:'agy_ask',description:'blocked',parameters:{type:'object'}}]; } } });
  try { const result=await call(bridge.url,bridge.token,'/tools',{}); assert.equal(result.status,200);assert.deepEqual(result.body.tools.map(tool=>tool.name),['ac_memory']);assert.equal(calls[0],agent); const forged=await call(bridge.url,bridge.token,'/tools',{},'another-session'); assert.equal(forged.status,200); assert.equal(calls.at(-1),agent); } finally { await bridge.close(); }
});

test('OpenCode MCP bridge dispatches through DSH tools with caller identity and rejects unlisted tools', async () => {
  const seen=[];const agent={id:'session-1',session:{id:'session-1'}};
  const bridge=await createOpenCodeMcpBridge({ agent, agents:new Map([['session-1',agent]]), tools:{ schemas:()=>[{name:'ac_memory',description:'memory',parameters:{type:'object'}}], execute: payload => { seen.push(payload); return {results:[{callId:payload.calls[0].id,result:{isError:false,content:[{type:'text',text:'memory result'}]}}]}; } } });
  try { const ok=await call(bridge.url,bridge.token,'/call',{dshName:'ac_memory',arguments:{action:'recall',payload:{query:'x',limit:5}}});assert.equal(ok.body.ok,true);assert.equal(ok.body.text,'memory result');assert.equal(seen[0].agent,agent);const denied=await call(bridge.url,bridge.token,'/call',{dshName:'ac_archive',arguments:{}});assert.equal(denied.status,403); } finally { await bridge.close(); }
});

test('stdio child discovers and calls a Host-bound tool', { timeout: 10000 }, async () => {
  const agent = { id: 'session-root', session: { id: 'session-root' } };
  const toolSet = {};
  const bridge = await createOpenCodeMcpBridge({
    agent,
    toolSet,
    agents: new Map([[agent.id, agent]]),
    tools: {
      schemas: (_caller, admitted) => {
        assert.equal(admitted, toolSet);
        return [{ name: 'ac_context', description: 'Read capabilities', parameters: {} }];
      },
      execute: ({ calls, agent: caller, toolSet: admitted }) => {
        assert.equal(caller, agent);
        assert.equal(admitted, toolSet);
        return { results: [{ callId: calls[0].id, result: { isError: false, content: [{ type: 'text', text: 'fixture' }] } }] };
      },
    },
  });
  const child = spawn(process.execPath, [new URL('../dsh-memory-stdio.mjs', import.meta.url).pathname], {
    env: { ...process.env, DSH_MCP_URL: bridge.url, DSH_MCP_TOKEN: bridge.token },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  async function rpc(id, method, params) {
    const response = once(lines, 'line');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    const [line] = await response;
    const message = JSON.parse(line);
    assert.equal(message.id, id);
    return message.result;
  }
  try {
    assert.equal((await rpc(1, 'tools/list')).tools[0].name, 'ac_context');
    const result = await rpc(2, 'tools/call', { name: 'ac_context', arguments: { action: 'capabilities' } });
    assert.deepEqual(result.content, [{ type: 'text', text: 'fixture' }]);
  } finally {
    child.kill();
    await Promise.all([exited, bridge.close()]);
  }
});

test('HTTP MCP uses the same Host admission and reports refused calls as errors', async t => {
  const agent = { id: 'session-http', session: { id: 'session-http' } };
  const toolSet = {};
  const agents = new Map([[agent.id, agent]]);
  const tools = {
    schemas: () => [{ name: 'ac_context', description: 'Context', parameters: {} }],
    execute({ calls, agent: caller, toolSet: admitted }) {
      assert.equal(caller, agent);
      assert.equal(admitted, toolSet);
      return { results: [{ callId: calls[0].id, result: { isError: true, content: [{ type: 'text', text: 'DENIED' }] } }] };
    },
  };
  const bridge = await createOpenCodeMcpBridge({ agent, agents, toolSet, tools });
  t.after(() => bridge.close());
  const rpc = (method, params) => call(bridge.url, bridge.token, '/mcp', { jsonrpc: '2.0', id: 1, method, params });
  assert.equal((await rpc('tools/list')).body.result.tools[0].name, 'ac_context');
  assert.deepEqual((await rpc('tools/call', { name: 'ac_context' })).body.result, { isError: true, content: [{ type: 'text', text: 'DENIED' }] });
  agents.delete(agent.id);
  assert.deepEqual((await rpc('tools/list')).body.result.tools, []);
});

test('OpenCode treats a result without a confirmed DSH outcome as an error', async t => {
  const agent = { id: 'session-1', session: { id: 'session-1' } };
  const bridge = await createOpenCodeMcpBridge({
    agent,
    agents: new Map([[agent.id, agent]]),
    tools: {
      schemas: () => [{ name: 'ac_context' }],
      execute: ({ calls }) => ({ results: [{ callId: calls[0].id, result: {} }] }),
    },
  });
  t.after(() => bridge.close());
  const result = await call(bridge.url, bridge.token, '/call', { dshName: 'ac_context' });
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'OUTCOME_UNCONFIRMED');
});

test('OpenCode MCP config is process-scoped and carries only the bridge endpoint', () => {
  const config=openCodeMcpConfig({url:'http://127.0.0.1:1234',token:'secret',bridgeScript:'/tmp/bridge.mjs'});const server=config.mcp.servers['dsh-memory'];assert.equal(server.type,'local');assert.deepEqual(server.command,[process.execPath,'/tmp/bridge.mjs']);assert.equal(server.environment.DSH_MCP_TOKEN,'secret');
});
