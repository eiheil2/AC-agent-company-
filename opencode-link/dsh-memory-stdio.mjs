import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';

const base = process.env.DSH_MCP_URL ?? '';
const token = process.env.DSH_MCP_TOKEN ?? '';
const post = (path, value) => new Promise((resolve, reject) => {
  if (!base || !token) return reject(new Error('DSH memory bridge is not configured'));
  const data = JSON.stringify(value), url = new URL(base);
  const req = httpRequest({ hostname: url.hostname, port: url.port || 80, method: 'POST', path, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
    const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => { try { resolve({ status: res.statusCode, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
  });
  req.on('error', reject); req.setTimeout(600000, () => req.destroy(new Error('DSH memory bridge timed out'))); req.end(data);
});
const send = (id, result, error) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) })}\n`);
let cache;
async function tools() { if (!cache) { const result = await post('/tools', {}); if (result.status !== 200) throw new Error(JSON.stringify(result.value)); cache = result.value.tools ?? []; } return cache; }
async function handle(message) {
  const { id, method, params = {} } = message;
  if (method === 'initialize') {
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
    const protocolVersion = supported.includes(params.protocolVersion) ? params.protocolVersion : supported[0];
    return send(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'dsh-memory', version: '0.1.0' } });
  }
  if (method?.startsWith('notifications/')) return;
  if (method === 'ping') return send(id, {});
  if (method === 'tools/list') return send(id, { tools: (await tools()).map(({ dshName, ...schema }) => schema) });
  if (method === 'tools/call') {
    const hit = (await tools()).find(tool => tool.name === params.name); if (!hit) return send(id, null, { code: -32602, message: `unknown tool: ${params.name}` });
    const result = await post('/call', { dshName: hit.dshName, arguments: params.arguments ?? {} });
    if (result.status !== 200 || result.value.ok !== true) return send(id, { content: [{ type: 'text', text: `ERROR: ${JSON.stringify(result.value)}` }], isError: true });
    return send(id, { content: [{ type: 'text', text: result.value.text ?? '' }] });
  }
  return send(id, null, { code: -32601, message: `method not found: ${method}` });
}
const readline = createInterface({ input: process.stdin, terminal: false });
readline.on('line', line => { if (!line.trim()) return; try { const message = JSON.parse(line); Promise.resolve(handle(message)).catch(error => send(message.id, { content: [{ type: 'text', text: `ERROR: ${String(error.message ?? error)}` }], isError: true })); } catch (error) { send(null, null, { code: -32700, message: String(error.message ?? error) }); } });
