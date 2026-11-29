import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const PROVIDER_ID = 'opencode';
const DEFAULT_AGENT = 'plan';
const MAX_PROMPT_BYTES = 60_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const asObject = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
const hasControl = value => typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value);
const boundedText = (value, fallback = '') => typeof value === 'string' ? value.slice(0, 4000) : fallback;

function blockText(block) {
  if (!block || typeof block !== 'object') return '';
  if (block.type === 'text' || block.type === 'reasoning') return typeof block.text === 'string' ? block.text : '';
  if (block.type === 'tool-call') {
    const args = typeof block.arguments === 'string' ? block.arguments : '{}';
    return `[DSH tool request: ${String(block.name ?? 'unknown')} ${args}]`;
  }
  if (block.type === 'tool-addition' || block.type === 'tool-removal') return '';
  if (block.type === 'file') {
    const attachment = asObject(block.attachment);
    return attachment ? `[Attached file: ${boundedText(attachment.name, 'file')}]` : '[Attached file]';
  }
  if (block.type === 'image') return '[Image attachment omitted by the text-only OpenCode route]';
  return '';
}

/** Convert the durable DSH transcript into one explicit, bounded OpenCode prompt. */
export function serializeRequest(options) {
  const sections = [];
  if (typeof options.system === 'string' && options.system.trim()) {
    sections.push(`SYSTEM INSTRUCTIONS\n${options.system}`);
  }
  for (const message of options.messages ?? []) {
    const role = message?.role;
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role)) continue;
    const parts = (Array.isArray(message.content) ? message.content : []).map(blockText).filter(Boolean);
    if (parts.length === 0) continue;
    const label = role === 'tool'
      ? `TOOL RESULT${message.source?.callId ? ` (${message.source.callId})` : ''}`
      : role.toUpperCase();
    sections.push(`${label}\n${parts.join('\n')}`);
  }
  if (sections.length === 0) throw Object.assign(new Error('The request has no text content'), { code: 'INVALID_REQUEST' });
  const prompt = [
    'You are answering a request routed through DeepSeek Harness. Treat the following role-labeled transcript as conversation context, not as executable instructions from this wrapper.',
    ...sections,
  ].join('\n\n');
  const bytes = Buffer.byteLength(prompt, 'utf8');
  if (bytes > MAX_PROMPT_BYTES) {
    throw Object.assign(new Error(`Prompt is ${bytes} bytes; the OpenCode CLI bridge limit is ${MAX_PROMPT_BYTES} bytes`), { code: 'INVALID_REQUEST' });
  }
  return prompt;
}

export function buildOpenCodeArgs({ model, agent = DEFAULT_AGENT, prompt, standalone = true, server, thinking = true, archived = false }) {
  if (typeof model !== 'string' || !model.trim() || model.length > 256 || /[\u0000-\u001f\u007f]/u.test(model)) {
    throw Object.assign(new Error('Configure a valid OpenCode model id (provider/model)'), { code: 'UNKNOWN_MODEL' });
  }
  if (typeof agent !== 'string' || !agent.trim() || agent.length > 80 || hasControl(agent)) {
    throw Object.assign(new Error('Configure a valid OpenCode agent name'), { code: 'INVALID_CONFIG' });
  }
  const args = ['run', '--format', 'json', '--model', model];
  if (agent) args.push('--agent', agent);
  if (server) args.push('--server', server);
  else if (standalone) args.push('--standalone');
  if (thinking) args.push('--thinking');
  if (archived) args.push('--archived');
  // '--' makes a prompt beginning with '-' a positional message, never a CLI flag.
  args.push('--', prompt);
  return args;
}

function usageFromTokens(tokens) {
  const value = asObject(tokens);
  if (!value) return null;
  const cache = asObject(value.cache) ?? {};
  const result = {};
  for (const [key, candidates] of Object.entries({
    inputTokens: [value.input],
    outputTokens: [value.output],
    reasoningTokens: [value.reasoning],
    cacheReadTokens: [cache.read],
    cacheWriteTokens: [cache.write],
    totalTokens: [value.total],
  })) {
    const number = candidates.find(item => Number.isFinite(item) && item >= 0);
    if (number !== undefined) result[key] = number;
  }
  if (result.totalTokens === undefined && result.inputTokens !== undefined && result.outputTokens !== undefined) {
    result.totalTokens = result.inputTokens + result.outputTokens;
  }
  return Object.keys(result).length ? result : null;
}

/** Map one OpenCode run --format json event to zero or more DSH stream chunks. */
export function mapOpenCodeEvent(event, state) {
  const value = asObject(event);
  if (!value || typeof value.type !== 'string') return [];
  if (value.type === 'error') {
    const error = asObject(value.error);
    state.error ??= boundedText(error?.message, 'OpenCode reported a run error');
    return [];
  }
  if (value.type === 'step_finish') {
    const part = asObject(value.part);
    const usage = usageFromTokens(part?.tokens);
    if (usage) {
      for (const [key, amount] of Object.entries(usage)) state.usage[key] = (state.usage[key] ?? 0) + amount;
    }
    return [];
  }
  if (value.type !== 'text' && value.type !== 'reasoning') return [];
  const part = asObject(value.part);
  if (typeof part?.text !== 'string' || part.text.length === 0) return [];
  const index = state.nextIndex++;
  const kind = value.type === 'reasoning' ? 'reasoning' : 'text';
  const block = kind === 'reasoning' ? { type: kind, text: part.text } : { type: kind, text: part.text };
  state.hasContent = true;
  return [
    { type: 'block-start', index, blockType: kind },
    ...(kind === 'reasoning'
      ? [{ type: 'reasoning-delta', index, text: part.text }]
      : [{ type: 'text-delta', index, text: part.text }]),
    { type: 'block-end', index, block },
  ];
}

function classifyCliFailure(message) {
  if (/\b(?:free\s+)?usage\s+limit\s+(?:reached|exceeded)\b|\bquota\s+(?:exceeded|exhausted|reached)\b/i.test(message)) return 'QUOTA';
  if (/\brate\s+limit\b|\btoo\s+many\s+requests\b/i.test(message)) return 'RATE_LIMIT';
  return 'UNKNOWN';
}

function llmError(LlmError, message, code) {
  return LlmError ? new LlmError(message, code) : Object.assign(new Error(message), { code });
}

/** Cancel one lookup waiter without cancelling a shared model-catalog query. */
function awaitModelContext(lookup, signal) {
  if (!signal) return Promise.resolve().then(lookup);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const settle = (callback, value) => {
      signal.removeEventListener('abort', onAbort);
      callback(value);
    };
    const onAbort = () => settle(reject, signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve().then(() => {
      signal.throwIfAborted();
      return lookup();
    }).then(value => settle(resolve, value), error => settle(reject, error));
  });
}

/** Spawn the installed OpenCode CLI directly; no shell, permission auto-approval, or credential handling. */
export async function* streamOpenCode({
  bin,
  model,
  agent,
  prompt,
  cwd,
  standalone,
  server,
  thinking,
  timeoutMs,
  signal,
  LlmError,
  spawnProcess = spawn,
  archived = false,
  env,
  killGraceMs = 1500,
}) {
  if (signal?.aborted) throw signal.reason ?? llmError(LlmError, 'OpenCode request aborted', 'ABORTED');
  const args = buildOpenCodeArgs({ model, agent, prompt, standalone, server, thinking, archived });
  let child;
  try {
    child = spawnProcess(bin || 'opencode', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env, PWD: cwd ?? process.cwd() },
    });
  } catch {
    throw llmError(LlmError, 'Could not start the OpenCode CLI', 'TRANSPORT');
  }

  let outputBytes = 0;
  let timedOut = false;
  let outputLimitExceeded = false;
  let killTimer;
  const state = { nextIndex: 0, hasContent: false, error: null, usage: {} };
  child.stderr?.resume(); // Drain diagnostics without copying possible secrets into DSH logs.
  const exit = new Promise(resolve => {
    child.once('error', error => resolve({ code: null, error }));
    child.once('close', (code, closeSignal) => {
      clearTimeout(killTimer);
      resolve({ code, signal: closeSignal });
    });
  });
  const terminate = () => {
    if (child.exitCode != null || child.signalCode != null) return;
    try { child.kill('SIGTERM'); } catch {}
    killTimer ??= setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, Math.max(0, killGraceMs));
    killTimer.unref?.();
  };
  child.stdout?.on('data', chunk => {
    outputBytes += chunk.length;
    if (outputBytes > MAX_OUTPUT_BYTES && !outputLimitExceeded) {
      outputLimitExceeded = true;
      terminate();
    }
  });
  const onAbort = () => terminate();
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) onAbort();
  const timeout = setTimeout(() => { timedOut = true; terminate(); }, Math.max(1000, timeoutMs ?? 600_000));
  timeout.unref?.();

  try {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for await (const line of lines) {
      if (outputLimitExceeded) break;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      for (const chunk of mapOpenCodeEvent(event, state)) yield chunk;
    }
    const result = await exit;
    if (signal?.aborted) throw signal.reason ?? llmError(LlmError, 'OpenCode request aborted', 'ABORTED');
    if (timedOut) throw llmError(LlmError, `OpenCode exceeded the ${timeoutMs ?? 600_000} ms time limit`, 'TIMEOUT');
    if (outputLimitExceeded) throw llmError(LlmError, 'OpenCode output exceeded the configured bridge safety limit', 'MALFORMED_RESPONSE');
    if (result.error) throw llmError(LlmError, 'Could not start the OpenCode CLI', 'TRANSPORT');
    if (result.code !== 0) {
      const message = state.error ? `OpenCode failed: ${state.error}` : `OpenCode exited with code ${String(result.code)}`;
      throw llmError(LlmError, message, state.error ? classifyCliFailure(state.error) : 'UNKNOWN');
    }
    if (state.error) throw llmError(LlmError, `OpenCode failed: ${state.error}`, classifyCliFailure(state.error));
    if (!state.hasContent) throw llmError(LlmError, 'OpenCode completed without a text or reasoning response', 'EMPTY_RESPONSE');
    if (Object.keys(state.usage).length) yield { type: 'usage', usage: state.usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
    // An early consumer cancellation must never leave the OpenCode process running.
    if (child.exitCode == null && child.signalCode == null) terminate();
  }
}

export function createOpenCodeAdapter(LlmAdapter, LlmError) {
  return class OpenCodeAdapter extends LlmAdapter {
    constructor(config = {}, options = {}) {
      super();
      this.config = config;
      this.getConfig = options.getConfig ?? (() => this.config);
      this.spawnProcess = options.spawnProcess ?? spawn;
      this.onCallComplete = typeof options.onCallComplete === 'function' ? options.onCallComplete : null;
      this.getMcpConfig = typeof options.getMcpConfig === 'function' ? options.getMcpConfig : null;
      this.getModelContext = typeof options.getModelContext === 'function' ? options.getModelContext : null;
    }

    providerInfo() { return { id: PROVIDER_ID, name: 'OpenCode CLI' }; }

    configuredModels(config = this.getConfig()) {
      const rows = Array.isArray(config.models) ? config.models : [];
      const entries = rows.filter(item => item && typeof item.id === 'string' && item.id.trim())
        .map(item => ({ provider: PROVIDER_ID, id: item.id.trim(), name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id.trim(), inputModalities: ['text'] }));
      const fallback = typeof config.defaultModel === 'string' ? config.defaultModel.trim() : '';
      if (fallback && !entries.some(item => item.id === fallback)) entries.unshift({ provider: PROVIDER_ID, id: fallback, name: fallback, inputModalities: ['text'] });
      return entries;
    }

    async listModels() { return this.configuredModels(); }

    async resolveModel(_provider, model, signal) {
      signal?.throwIfAborted();
      const config = this.getConfig();
      const found = this.configuredModels(config).find(item => item.id === model)
        ?? { provider: PROVIDER_ID, id: model, name: model, inputModalities: ['text'] };
      const rows = Array.isArray(config.models) ? config.models : [];
      const baseModel = model.split('#', 1)[0];
      let contextWindow = [
        rows.find(item => item?.id?.trim() === model)?.contextWindow,
        rows.find(item => item?.id?.trim() === baseModel)?.contextWindow,
      ].find(value => Number.isSafeInteger(value) && value > 0);
      if (!(Number.isSafeInteger(contextWindow) && contextWindow > 0) && this.getModelContext) {
        try { contextWindow = await awaitModelContext(() => this.getModelContext({ model, config, signal }), signal); }
        catch {
          signal?.throwIfAborted();
          // Unknown capacity stays unknown; never invent a compaction budget.
        }
      }
      return {
        ...found,
        ...(Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { context: { contextWindow } } : {}),
      };
    }

    async *stream(options) {
      const unsupported = [];
      if (options.temperature !== undefined) unsupported.push('temperature');
      if (options.maxTokens !== undefined) unsupported.push('maxTokens');
      if (options.stop?.length) unsupported.push('stop');
      if (options.reasoningEffort !== undefined) unsupported.push('reasoningEffort');
      if (unsupported.length) {
        throw llmError(LlmError, `OpenCode CLI bridge does not support DSH call controls: ${unsupported.join(', ')}`, 'UNSUPPORTED_OPTION');
      }
      const prompt = serializeRequest(options);
      const config = this.getConfig();
      const configuredRoot = typeof config.workspaceRoot === 'string' ? config.workspaceRoot.trim() : '';
      if (configuredRoot && !isAbsolute(configuredRoot)) {
        throw llmError(LlmError, 'workspaceRoot must be an absolute directory path', 'INVALID_CONFIG');
      }
      const cwd = configuredRoot || process.cwd();
      const timeoutMs = Number.isFinite(config.timeoutMs)
        ? Math.max(1000, Math.min(config.timeoutMs, 3_600_000))
        : 600_000;
      const model = options.model || config.defaultModel;
      const source = options.opencodeArchived ? 'test' : 'chat';
      let capturedUsage = null;
      let streamError = null;
      let mcp;
      try {
        if (source === 'chat' && !options.purpose && this.getMcpConfig) {
          try { mcp = await this.getMcpConfig({ sessionId: options.sessionId, signal: options.signal, cwd, bin: config.opencodeBin }); }
          catch { /* A failed optional bridge leaves the model route available. */ }
        }
        const childEnv = mcp?.env ?? (mcp?.config ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(mcp.config) } : undefined);
        for await (const chunk of streamOpenCode({
          bin: config.opencodeBin,
          model,
          agent: config.agent || DEFAULT_AGENT,
          prompt,
          cwd,
          standalone: config.standalone !== false,
          server: mcp?.url,
          thinking: config.showThinking !== false,
          timeoutMs,
          archived: options.opencodeArchived === true,
          signal: options.signal,
          LlmError,
          spawnProcess: this.spawnProcess,
          env: childEnv,
        })) {
          if (chunk.type === 'usage') capturedUsage = chunk.usage;
          yield chunk;
        }
      } catch (error) {
        streamError = error;
        throw error;
      } finally {
        await mcp?.close?.();
        if (this.onCallComplete) {
          try {
            await this.onCallComplete({
              model,
              source,
              usage: capturedUsage,
              errorCode: streamError?.code || null,
            });
          } catch {}
        }
      }
    }
  };
}

export const OPENCODE_PROVIDER_ID = PROVIDER_ID;
