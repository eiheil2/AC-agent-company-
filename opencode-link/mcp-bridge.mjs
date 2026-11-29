import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const MAX_BODY = 8 * 1024 * 1024;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const json = (res, status, value) => { const body = JSON.stringify(value); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) }); res.end(body); };
const bearerMatches = (value, expected) => { const a = Buffer.from(String(value ?? '')); const b = Buffer.from(expected); return a.length === b.length && timingSafeEqual(a, b); };

async function body(req) {
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return { tooLarge: true }; chunks.push(chunk); }
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); return { value: object(value) }; } catch { return { invalid: true }; }
}
function textOf(result) {
  if (Array.isArray(result?.content)) return result.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n');
  if (typeof result?.text === 'string') return result.text;
  if (typeof result?.output === 'string') return result.output;
  try { return JSON.stringify(result); } catch { return String(result); }
}
function settled(result, callId) {
  return result?.results?.find(item => item?.callId === callId)?.result;
}
export function createOpenCodeMcpBridge({ tools, agents, agent, toolSet } = {}) {
  const allowed = new Set(['ac_memory', 'ac_archive', 'ac_artifact', 'ac_deletion', 'ac_context', 'ac_file_view']);
  const isLive = () => !!agent && agent.session?.id === agent.id && agents?.get(agent.id) === agent;
  if (!isLive()) throw new Error('OpenCode memory requires a live DSH Agent');
  const lifetime = new AbortController();
  const token = randomBytes(24).toString('hex');
  const server = createServer((req, res) => { (async () => {
    const path = String(req.url ?? '').split('?', 1)[0];
    if (!bearerMatches(req.headers.authorization, `Bearer ${token}`)) return json(res, 401, { error: 'unauthorized' });
    const schemas = () => !lifetime.signal.aborted && isLive() ? (tools?.schemas?.(agent, toolSet) ?? []).filter(schema => allowed.has(schema.name)) : [];
    const list = () => schemas().map(schema => ({ name: schema.name, description: schema.description, inputSchema: { type: 'object', ...(schema.parameters ?? {}) } }));
    const execute = async (name, args) => {
      const callId = `opencode-mcp-${randomBytes(16).toString('hex')}`;
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      const signal = AbortSignal.any([controller.signal, lifetime.signal]);
      try {
        const result = await tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args ?? {}) }], agent, signal, toolSet });
        const entry = settled(result, callId);
        if (signal.aborted || !isLive() || typeof entry?.isError !== 'boolean') {
          return { ok: false, error: 'Tool outcome unavailable', code: 'OUTCOME_UNCONFIRMED' };
        }
        if (entry.isError) return { ok: false, error: textOf(entry), code: entry.error?.info?.code };
        return { ok: true, text: textOf(entry) };
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error), code: error?.code ?? 'TOOL_FAILED' };
      }
    };
    if (path === '/mcp') {
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      const parsed = await body(req);
      if (parsed.tooLarge) return json(res, 413, { error: 'request body too large' });
      const message = parsed.value;
      if (!message || message.jsonrpc !== '2.0') return json(res, 400, { error: 'invalid JSON-RPC request' });
      const { id, method, params } = message;
      if (id === undefined) { res.writeHead(202); return res.end(); }
      const reply = result => json(res, 200, { jsonrpc: '2.0', id, result });
      if (method === 'initialize') {
        const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
        const protocolVersion = supported.includes(params?.protocolVersion) ? params.protocolVersion : supported.at(-1);
        return reply({ protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'dsh-memory', version: '0.1.0' } });
      }
      if (method === 'ping') return reply({});
      if (method === 'tools/list') return reply({ tools: list() });
      if (method === 'tools/call') {
        const result = schemas().some(schema => schema.name === params?.name)
          ? await execute(params.name, params.arguments)
          : { ok: false, error: 'Tool not allowed' };
        return reply({ content: [{ type: 'text', text: result.ok ? result.text : result.error }], isError: !result.ok });
      }
      return json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
    if (['GET', 'POST'].includes(req.method) && ['/tools', '/mcp/tools'].includes(path)) {
      return json(res, 200, { tools: list().map(tool => ({ ...tool, dshName: tool.name })) });
    }
    if (req.method !== 'POST' || !['/call', '/mcp/call'].includes(path)) return json(res, 404, { error: 'not found' });
    const parsed = await body(req);
    if (parsed.tooLarge) return json(res, 413, { error: 'request body too large' });
    if (!parsed.value) return json(res, 400, { error: 'invalid JSON' });
    const { dshName, arguments: args } = parsed.value;
    if (!schemas().some(schema => schema.name === dshName)) return json(res, 403, { error: 'tool not allowed' });
    return json(res, 200, await execute(dshName, args));
  })().catch(() => { if (!res.writableEnded) json(res, 500, { error: 'internal' }); }); });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.unref();
      let closing;
      resolve({ url: `http://127.0.0.1:${address.port}`, token, close() {
        if (closing) return closing;
        lifetime.abort();
        closing = new Promise(done => server.close(() => done()));
        server.closeAllConnections();
        return closing;
      } });
    });
  });
  return ready;
}

export function openCodeHttpMcpConfig({ url, token }) {
  return { mcp: { servers: { 'dsh-memory': {
    type: 'remote', url: `${url}/mcp`, headers: { Authorization: `Bearer ${token}` },
    oauth: false, codemode: false, protocol: 'legacy',
  } } } };
}

export function openCodeMcpConfig({ url, token, bridgeScript, nodePath = process.execPath } = {}) {
  return { mcp: { servers: { 'dsh-memory': {
    type: 'local', command: [nodePath, bridgeScript], codemode: false, protocol: 'legacy',
    environment: { DSH_MCP_URL: url, DSH_MCP_TOKEN: token },
  } } } };
}
