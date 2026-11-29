import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

export async function createOpenCodeMcpServer({ bin = 'opencode', cwd, signal, config, timeoutMs = 35_000 }) {
  const servers = Object.entries(config.mcp.servers);
  const password = randomBytes(32).toString('hex');
  const clientEnv = { OPENCODE_PASSWORD: password };
  const env = { ...process.env, ...clientEnv, PWD: cwd };
  const startup = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  startup.throwIfAborted();
  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', '0', '--print-logs', '--log-level', 'debug'], {
    cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stderr.resume();
  const exited = new Promise(resolve => child.once('close', resolve));
  let closing;
  const close = () => closing ??= (async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 1_500);
    try { await exited; } finally { clearTimeout(timer); }
  })();
  let phase = 'server startup';
  try {
    const url = await new Promise((resolve, reject) => {
      let output = '';
      const onAbort = () => finish(startup.reason);
      const onClose = () => finish(new Error('Private OpenCode server exited during startup'));
      const onData = chunk => {
        output = (output + chunk.toString()).slice(-8192);
        const match = /server listening on http:\/\/127\.0\.0\.1:(\d{1,5})(?:\r?\n|\/)/u.exec(output);
        if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) finish(null, `http://127.0.0.1:${match[1]}`);
      };
      function finish(error, url) {
        startup.removeEventListener('abort', onAbort);
        child.off('close', onClose);
        child.stdout.off('data', onData);
        child.stdout.resume();
        if (error) reject(error);
        else resolve(url);
      }
      child.once('error', finish);
      child.once('close', onClose);
      child.stdout.on('data', onData);
      startup.addEventListener('abort', onAbort, { once: true });
      if (startup.aborted) onAbort();
    });
    phase = 'MCP registration';
    const query = new URLSearchParams({ 'location[directory]': cwd });
    const headers = { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' };
    const request = (path, init = {}) => fetch(`${url}${path}?${query}`, {
      ...init, headers, signal: AbortSignal.any([startup, AbortSignal.timeout(3_000)]), redirect: 'error',
    });
    for (const [name, server] of servers) {
      let response;
      try {
        response = await request(`/api/experimental/mcp/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ config: server }) });
      } catch (error) {
        startup.throwIfAborted();
        if (error.name !== 'TimeoutError') throw error;
        // The CLI can install the runtime registration even when the reply times out.
        // Confirm connection through the status API without issuing a second PUT.
      }
      if (response && !response.ok) throw new Error(`OpenCode MCP registration failed (${response.status})`);
    }
    phase = 'MCP connection';
    while (true) {
      await delay(150, undefined, { signal: startup });
      let response;
      try { response = await request('/api/mcp'); }
      catch (error) {
        startup.throwIfAborted();
        if (error.name === 'TimeoutError') continue;
        throw error;
      }
      if (!response.ok) throw new Error(`OpenCode MCP status failed (${response.status})`);
      const { data } = await response.json();
      if (!Array.isArray(data)) throw new Error('Invalid OpenCode MCP status response');
      const states = servers.map(([name]) => data.find(row => row.name === name)?.status?.status);
      if (states.every(state => state === 'connected')) break;
      if (states.some(state => ['failed', 'disabled', 'needs_auth'].includes(state))) {
        throw new Error(`OpenCode MCP server status is ${states.join(', ')}`);
      }
    }
    return { url, env: clientEnv, close };
  } catch (error) {
    await close();
    if (signal?.aborted) throw signal.reason;
    throw new Error(`OpenCode ${phase} failed: ${error.message}`, { cause: error });
  }
}
