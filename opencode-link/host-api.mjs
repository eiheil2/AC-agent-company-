import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createUsageMeter, parseOpenCodeStatsJson, TRACKED_CYCLES, TRACKED_UNITS } from './usage-meter.mjs';

const API = '/api/plugins/opencode-link';
const MAX_BODY_BYTES = 4096;
const MAX_MODEL_BYTES = 256;
const MODEL_LINE = /^[A-Za-z0-9][A-Za-z0-9._/:@+-]*(?:#[A-Za-z0-9._:-]+)?$/u;

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validModel = value => typeof value === 'string' && value.length > 0
  && Buffer.byteLength(value, 'utf8') <= MAX_MODEL_BYTES && MODEL_LINE.test(value);
const validContextWindow = value => Number.isSafeInteger(value) && value > 0;

function safeConfig(config) {
  const models = Array.isArray(config.models) ? config.models
    .filter(item => record(item) && validModel(item.id))
    .map(item => ({
      id: item.id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 120) : item.id,
      ...(validContextWindow(item.contextWindow) ? { contextWindow: item.contextWindow } : {}),
    }))
    : [];
  const modelIds = new Set(models.map(item => item.id));
  const defaultModel = validModel(config.defaultModel) ? config.defaultModel : '';
  if (defaultModel && !modelIds.has(defaultModel)) models.unshift({ id: defaultModel, name: defaultModel });
  return {
    defaultModel,
    models,
    agent: typeof config.agent === 'string' && config.agent.trim() ? config.agent.trim().slice(0, 80) : 'plan',
    standalone: config.standalone !== false,
    showThinking: config.showThinking !== false,
    timeoutMs: Number.isFinite(config.timeoutMs) ? Math.max(1000, Math.min(config.timeoutMs, 3_600_000)) : 600_000,
    opencodeBin: typeof config.opencodeBin === 'string' && config.opencodeBin.trim() ? config.opencodeBin.trim() : 'opencode',
    workspaceRoot: typeof config.workspaceRoot === 'string' ? config.workspaceRoot.trim() : '',
  };
}

function json(status, value) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
}

async function readJson(request, { allowedKeys = ['model'], rejectMessage = 'Only the model field is accepted' } = {}) {
  const contentType = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw Object.assign(new Error('Expected application/json'), { status: 415 });
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) throw Object.assign(new Error('Request body is too large'), { status: 413 });
  if (!request.body) throw Object.assign(new Error('Request body is required'), { status: 400 });
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        throw Object.assign(new Error('Request body is too large'), { status: 413 });
      }
      chunks.push(Buffer.from(item.value));
    }
  } finally { reader.releaseLock(); }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Invalid JSON body'), { status: 400 }); }
  if (!record(value) || Object.keys(value).some(key => !allowedKeys.includes(key))) {
    throw Object.assign(new Error(rejectMessage), { status: 400 });
  }
  return value;
}

function safeCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  if (['ABORTED', 'AUTH', 'EMPTY_RESPONSE', 'MISSING_CREDENTIAL', 'QUOTA', 'RATE_LIMIT', 'TIMEOUT', 'TRANSPORT', 'UNKNOWN', 'UNSUPPORTED_OPTION'].includes(code)) return code;
  return 'UNKNOWN';
}

function userMessage(code) {
  switch (code) {
    case 'QUOTA': return 'The selected model or provider reports that its usage quota is unavailable.';
    case 'AUTH': case 'MISSING_CREDENTIAL': return 'OpenCode needs a valid provider sign-in or configuration.';
    case 'RATE_LIMIT': return 'The provider rate limit was reached. Wait briefly and try again.';
    case 'TIMEOUT': return 'The OpenCode request timed out.';
    case 'TRANSPORT': return 'The OpenCode CLI could not be started or its transport failed.';
    case 'UNSUPPORTED_OPTION': return 'The selected model does not support this bridge request.';
    case 'EMPTY_RESPONSE': return 'OpenCode completed without returning text.';
    case 'ABORTED': return 'The request was cancelled.';
    default: return 'OpenCode did not complete the test. Check the OpenCode CLI in the DSH Host environment.';
  }
}

/** Spawn OpenCode without a shell and with bounded output, time, cancellation, and process cleanup. */
export function runOpenCodeCli({ bin, args, cwd, timeoutMs = 30_000, signal, spawnProcess = spawn }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('Aborted')); return; }
    let child;
    try {
      child = spawnProcess(bin, args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      reject(Object.assign(new Error('Could not start the OpenCode CLI'), { code: 'TRANSPORT' }));
      return;
    }
    const stdout = [];
    let stdoutBytes = 0;
    let timedOut = false;
    let overflow = false;
    let spawnFailed = false;
    let settled = false;
    let killTimer;
    let errorTimer;
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(errorTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const terminate = () => {
      if (child.exitCode != null || child.signalCode != null) return;
      try { child.kill('SIGTERM'); } catch {}
      killTimer ??= setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 1500);
      killTimer.unref?.();
    };
    const timer = setTimeout(() => { timedOut = true; terminate(); }, timeoutMs);
    const onAbort = () => terminate();
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    child.stderr?.resume(); // CLI stderr is drained, never sent to the browser.
    child.stdout?.on('data', chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += bytes.length;
      if (stdoutBytes > 512 * 1024) {
        overflow = true;
        terminate();
      } else stdout.push(bytes);
    });
    child.once('error', () => {
      spawnFailed = true;
      errorTimer ??= setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(Object.assign(new Error('Could not start the OpenCode CLI'), { code: 'TRANSPORT' }));
      }, 20);
      errorTimer.unref?.();
    });
    child.once('close', (exitCode, closeSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal?.aborted) { reject(signal.reason ?? Object.assign(new Error('Aborted'), { code: 'ABORTED' })); return; }
      if (timedOut) { reject(Object.assign(new Error('OpenCode CLI timed out'), { code: 'TIMEOUT' })); return; }
      if (overflow) { reject(Object.assign(new Error('OpenCode CLI output was too large'), { code: 'OUTPUT_LIMIT' })); return; }
      if (spawnFailed) { reject(Object.assign(new Error('Could not start the OpenCode CLI'), { code: 'TRANSPORT' })); return; }
      if (exitCode !== 0) {
        reject(Object.assign(new Error(`OpenCode CLI exited with code ${String(exitCode)}${closeSignal ? ` (${closeSignal})` : ''}`), { code: 'CLI_FAILED' }));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8'));
    });
  });
}

/** Keep only public model metadata; the CLI API can also return provider credentials. */
export function parseOpenCodeModelCatalog(output) {
  const value = JSON.parse(output);
  const rows = Array.isArray(value) ? value : value?.data;
  if (!Array.isArray(rows)) throw new Error('Invalid OpenCode model catalog');
  const models = new Map();
  for (const row of rows) {
    if (!record(row) || typeof row.providerID !== 'string' || typeof row.id !== 'string') continue;
    if (row.enabled === false || (row.type && row.type !== 'chat')) continue;
    const id = `${row.providerID}/${row.id}`;
    if (!validModel(id)) continue;
    models.set(id, {
      id,
      name: typeof row.name === 'string' && row.name.trim() ? row.name.trim().slice(0, 120) : id,
      ...(validContextWindow(row.limit?.context) ? { contextWindow: row.limit.context } : {}),
    });
  }
  return [...models.values()];
}

/** Resolve capacities through OpenCode, with shared in-flight work and a bounded cache. */
export function createOpenCodeModelCatalog({ spawnProcess = spawn, timeoutMs = 30_000, ttlMs = 5 * 60_000 } = {}) {
  const cached = new Map();
  const inflight = new Map();
  const list = async (config, { refresh = false } = {}) => {
    const cwd = config.workspaceRoot || process.cwd();
    const bin = config.opencodeBin || 'opencode';
    const key = `${bin}\0${cwd}`;
    const previous = cached.get(key);
    if (!refresh && previous && Date.now() - previous.scannedAt < ttlMs) return previous.models;
    if (inflight.has(key)) return inflight.get(key);
    const promise = (async () => {
      // A shared CLI API request uses OpenCode's own discovery and authentication.
      // Explicit location avoids borrowing capacities from a different workspace.
      const path = `/api/model?location%5Bdirectory%5D=${encodeURIComponent(cwd)}`;
      const run = args => runOpenCodeCli({ bin, args, cwd, timeoutMs, spawnProcess });
      const query = async () => parseOpenCodeModelCatalog(await run(['api', 'get', path]));
      let models;
      try { models = await query(); }
      catch { models = []; }
      if (!models.length) {
        // A cold location can return 503 or an empty catalog before activation.
        // The models command waits for activation; retry once after it completes.
        await run(['models']);
        models = await query();
      }
      cached.set(key, { models, scannedAt: Date.now() });
      if (cached.size > 4) cached.delete(cached.keys().next().value);
      return models;
    })().finally(() => { if (inflight.get(key) === promise) inflight.delete(key); });
    inflight.set(key, promise);
    return promise;
  };
  return Object.freeze({ list });
}

/** Authenticated Connection Fetch handlers; only API Gateway's owner Peer can invoke these routes. */
export function createOpenCodeHandlers({
  getConfig,
  OpenCodeAdapter,
  spawnProcess = spawn,
  runTest,
  usageMeter = createUsageMeter(),
  modelsTimeoutMs = 120_000,
  modelsCacheTtlMs = 5 * 60_000,
  modelCatalog,
} = {}) {
  let cachedCatalog = null;
  const inflightScans = new Map();

  const parseModelsQuery = url => {
    try {
      const parsed = new URL(url || '/', 'http://localhost');
      return {
        cachedOnly: parsed.searchParams.get('cached') === '1',
        refresh: parsed.searchParams.get('refresh') === '1',
      };
    } catch {
      return { cachedOnly: false, refresh: false };
    }
  };

  const scanModels = async ({ config, cacheKey, signal }) => {
    if (signal?.aborted) {
      const abortError = new Error('Model scan aborted.');
      abortError.code = 'ABORTED';
      throw abortError;
    }

    let entry = inflightScans.get(cacheKey);
    if (!entry) {
      const controller = new AbortController();
      const startedAt = Date.now();
      entry = {
        waiters: 0,
        controller,
        promise: (async () => {
          const output = await runOpenCodeCli({
            bin: config.opencodeBin,
            args: ['models', '--standalone'],
            cwd: config.workspaceRoot || process.cwd(),
            timeoutMs: modelsTimeoutMs,
            signal: controller.signal,
            spawnProcess,
          });
          const ids = [...new Set(output.split(/\r?\n/u).map(line => line.trim()).filter(validModel))].slice(0, 500);
          const metadata = await modelCatalog?.list(config, { refresh: true }).catch(() => []) ?? [];
          const capacities = new Map(metadata.map(item => [item.id, item.contextWindow]));
          const catalog = {
            key: cacheKey,
            models: ids.map(id => {
              const contextWindow = capacities.get(id) ?? capacities.get(id.split('#', 1)[0]);
              return { id, name: id, ...(validContextWindow(contextWindow) ? { contextWindow } : {}) };
            }),
            count: ids.length,
            scannedAt: Date.now(),
            durationMs: Math.max(1, Date.now() - startedAt),
          };
          cachedCatalog = catalog;
          return catalog;
        })().finally(() => {
          if (inflightScans.get(cacheKey) === entry) inflightScans.delete(cacheKey);
        }),
      };
      inflightScans.set(cacheKey, entry);
    }

    entry.waiters += 1;
    let settled = false;
    return await new Promise((resolve, reject) => {
      const onAbort = () => {
        if (settled) return;
        settled = true;
        entry.waiters -= 1;
        if (entry.waiters <= 0) {
          if (inflightScans.get(cacheKey) === entry) inflightScans.delete(cacheKey);
          entry.controller.abort();
        }
        const abortError = new Error('Model scan aborted.');
        abortError.code = 'ABORTED';
        reject(abortError);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        result => {
          if (settled) return;
          settled = true;
          entry.waiters -= 1;
          if (signal) signal.removeEventListener('abort', onAbort);
          resolve(result);
        },
        error => {
          if (settled) return;
          settled = true;
          entry.waiters -= 1;
          if (signal) signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  };

  const status = async request => {
    const config = safeConfig(getConfig());
    let cliAvailable = false;
    let cliVersion = '';
    try {
      const output = await runOpenCodeCli({
        bin: config.opencodeBin,
        args: ['--version'],
        cwd: config.workspaceRoot || process.cwd(),
        timeoutMs: 15_000,
        signal: request.signal,
        spawnProcess,
      });
      const firstLine = output.split(/\r?\n/u).map(line => line.trim()).find(Boolean) ?? '';
      cliAvailable = /^opencode\s+v?\d/u.test(firstLine);
      cliVersion = cliAvailable ? firstLine.slice(0, 80) : '';
    } catch { /* A missing or failing CLI is reported as a status, not an HTTP failure. */ }
    return json(200, {
      ok: true,
      provider: 'opencode',
      platform: process.platform,
      cliAvailable,
      cliVersion,
      defaultModel: config.defaultModel,
      models: config.models,
      agent: config.agent,
      standalone: config.standalone,
      showThinking: config.showThinking,
      cliConfigured: config.opencodeBin !== 'opencode',
      workspaceConfigured: Boolean(config.workspaceRoot),
    });
  };

  const models = async request => {
    const config = safeConfig(getConfig());
    const { cachedOnly, refresh } = parseModelsQuery(request?.url);
    const cacheKey = `${config.opencodeBin}\0${config.workspaceRoot || ''}`;
    const hasCacheForConfig = Boolean(cachedCatalog && cachedCatalog.key === cacheKey);
    const hasFreshCache = hasCacheForConfig && (Date.now() - cachedCatalog.scannedAt) < modelsCacheTtlMs;
    if (!refresh && (hasFreshCache || (cachedOnly && hasCacheForConfig))) {
      return json(200, {
        ok: true,
        models: cachedCatalog.models,
        count: cachedCatalog.count,
        cached: true,
        stale: !hasFreshCache,
        scannedAt: cachedCatalog.scannedAt,
        durationMs: cachedCatalog.durationMs,
      });
    }
    if (cachedOnly) {
      return json(200, {
        ok: true,
        models: [],
        count: 0,
        cached: false,
        scannedAt: 0,
        durationMs: 0,
      });
    }
    try {
      const catalog = await scanModels({ config, cacheKey, signal: request?.signal });
      return json(200, {
        ok: true,
        models: catalog.models,
        count: catalog.count,
        cached: false,
        scannedAt: catalog.scannedAt,
        durationMs: catalog.durationMs,
      });
    } catch (error) {
      const code = safeCode(error);
      return json(502, { ok: false, code: code === 'UNKNOWN' ? 'CLI_FAILED' : code, message: 'Could not list models. Check that the configured OpenCode CLI is available in the DSH Host environment.' });
    }
  };

  const test = async request => {
    let body;
    try { body = await readJson(request); }
    catch (error) {
      return json(error.status ?? 400, { ok: false, code: error.status === 413 ? 'BODY_TOO_LARGE' : 'INVALID_REQUEST', message: error.message });
    }
    const config = safeConfig(getConfig());
    const model = body.model;
    if (!validModel(model) || !config.models.some(item => item.id === model)) {
      return json(400, { ok: false, code: 'MODEL_NOT_CONFIGURED', message: 'Choose and save a model listed in this plugin configuration before testing.' });
    }
    try {
      const result = runTest
        ? await runTest({ config, model, signal: request.signal })
        : await testWithAdapter({ config, model, signal: request.signal, OpenCodeAdapter, spawnProcess });
      await usageMeter.recordCall({ model, usage: result.usage ?? null, errorCode: null });
      return json(200, { ok: true, model, response: result.response.slice(0, 2000), usage: result.usage ?? null });
    } catch (error) {
      const code = safeCode(error);
      await usageMeter.recordCall({ model, usage: null, errorCode: code });
      return json(code === 'ABORTED' ? 499 : 502, { ok: false, code, message: userMessage(code) });
    }
  };

  const validMetric = (value, max = 1_000_000_000) => {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 && num <= max ? num : null;
  };

  const usage = async request => {
    const method = String(request?.method || 'GET').toUpperCase();
    if (method === 'GET') {
      let sync = false;
      let days = 7;
      try {
        const parsed = new URL(request?.url || '/', 'http://localhost');
        sync = parsed.searchParams.get('sync') === '1';
        const rawDays = Number(parsed.searchParams.get('days'));
        if ([0, 1, 7, 30, 365].includes(rawDays)) days = rawDays;
      } catch {}

      if (sync) {
        const config = safeConfig(getConfig());
        try {
          const output = await runOpenCodeCli({
            bin: config.opencodeBin,
            args: ['stats', '--days', String(days), '--models', '--cost', '--json'],
            cwd: config.workspaceRoot || process.cwd(),
            timeoutMs: 25_000,
            signal: request?.signal,
            spawnProcess,
          });
          const parsedStats = parseOpenCodeStatsJson(output, days);
          const summary = await usageMeter.setCliStats(parsedStats);
          return json(200, { ok: true, summary });
        } catch (error) {
          const code = safeCode(error);
          return json(code === 'ABORTED' ? 499 : 502, {
            ok: false,
            code: code === 'UNKNOWN' ? 'CLI_FAILED' : code,
            message: 'Could not read local OpenCode CLI usage statistics.',
          });
        }
      }
      return json(200, { ok: true, summary: await usageMeter.snapshot() });
    }

    if (method === 'POST') {
      let body;
      try {
        body = await readJson(request, {
          allowedKeys: ['action', 'unit', 'cycle', 'limit', 'observedUsed', 'observedRemaining', 'note', 'resetDrift'],
          rejectMessage: 'Unsupported field in usage calibration request',
        });
      } catch (error) {
        return json(error.status ?? 400, {
          ok: false,
          code: error.status === 413 ? 'BODY_TOO_LARGE' : 'INVALID_REQUEST',
          message: error.message,
        });
      }

      if (body.unit !== undefined && !TRACKED_UNITS.includes(body.unit)) {
        return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Invalid tracked unit.' });
      }
      if (body.cycle !== undefined && !TRACKED_CYCLES.includes(body.cycle)) {
        return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Invalid tracking cycle.' });
      }
      const limit = body.limit !== undefined ? validMetric(body.limit) : undefined;
      if (body.limit !== undefined && limit === null) {
        return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Quota limit must be a non-negative number.' });
      }

      if (body.action === 'configure') {
        const summary = await usageMeter.configure({ unit: body.unit, cycle: body.cycle, limit });
        return json(200, { ok: true, summary });
      }
      if (body.action === 'calibrate') {
        const observedUsed = body.observedUsed !== undefined ? validMetric(body.observedUsed) : undefined;
        if (body.observedUsed !== undefined && observedUsed === null) {
          return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Observed usage must be a non-negative number.' });
        }
        const observedRemaining = body.observedRemaining !== undefined ? validMetric(body.observedRemaining) : undefined;
        if (body.observedRemaining !== undefined && observedRemaining === null) {
          return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Observed remaining quota must be a non-negative number.' });
        }
        if (observedUsed === undefined && observedRemaining === undefined) {
          return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Provide observedUsed or observedRemaining to calibrate.' });
        }
        if (observedUsed === undefined && observedRemaining !== undefined) {
          const current = await usageMeter.snapshot();
          const effectiveLimit = limit ?? current.budget.limit;
          if (!(effectiveLimit > 0)) {
            return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Set a positive quota limit before calibrating by remaining quota.' });
          }
        }
        const summary = await usageMeter.calibrate({
          observedUsed,
          observedRemaining,
          limit,
          unit: body.unit,
          cycle: body.cycle,
          note: typeof body.note === 'string' ? body.note : '',
        });
        return json(200, { ok: true, summary });
      }
      if (body.action === 'reset') {
        const summary = await usageMeter.resetCycle({ resetDrift: body.resetDrift === true });
        return json(200, { ok: true, summary });
      }
      return json(400, { ok: false, code: 'INVALID_REQUEST', message: 'Unknown usage action.' });
    }

    return json(405, { ok: false, code: 'INVALID_REQUEST', message: 'Method not allowed.' });
  };

  return Object.freeze({
    status: { path: `${API}/status`, methods: ['GET'], requestBody: 'buffered', fetch: status },
    models: { path: `${API}/models`, methods: ['GET'], requestBody: 'buffered', fetch: models },
    test: { path: `${API}/test`, methods: ['POST'], requestBody: 'streaming', fetch: test },
    usage: { path: `${API}/usage`, methods: ['GET', 'POST'], requestBody: 'buffered', fetch: usage },
  });
}

export function registerOpenCodeRoutes(connection, handlers) {
  const disposers = Object.values(handlers).map(route => connection.fetch.register(route));
  return async () => {
    for (const dispose of disposers.reverse()) await dispose();
  };
}

async function testWithAdapter({ config, model, signal, OpenCodeAdapter, spawnProcess }) {
  if (typeof OpenCodeAdapter !== 'function') throw Object.assign(new Error('OpenCode adapter is unavailable'), { code: 'TRANSPORT' });
  const directory = await mkdtemp(join(tmpdir(), 'dsh-opencode-link-test-'));
  try {
    const adapter = new OpenCodeAdapter({
      ...config,
      defaultModel: model,
      models: [{ id: model, name: model }],
      workspaceRoot: directory,
      agent: 'plan',
      standalone: true,
      showThinking: false,
      timeoutMs: Math.min(config.timeoutMs, 90_000),
    }, { spawnProcess });
    const text = [];
    let usage;
    for await (const chunk of adapter.stream({
      provider: 'opencode',
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'OpenCode connection test. Do not use tools or edit files. Reply with exactly OC_LINK_OK and no other text.' }] }],
      signal,
      opencodeArchived: true,
    })) {
      if (chunk.type === 'text-delta') text.push(chunk.text);
      else if (chunk.type === 'usage') usage = chunk.usage;
    }
    return { response: text.join(''), usage };
  } finally {
    const target = directory;
    await rm(target, { recursive: true, force: true });
  }
}
