import { addAbortListener } from 'node:events';
import { isPromise, isProxy } from 'node:util/types';

const MAX_MODELS = 32;
const MAX_PROMPT_BYTES = 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;
const OPEN_CODE_ROUTE = /^opencode\/[a-z0-9][a-z0-9._-]{0,127}$/u;
const isAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens'];
const SAFE_TRANSPORT_ERRORS = new Map([
  ['QUOTA', 'OpenCode reported a quota limit'],
  ['RATE_LIMIT', 'OpenCode reported a rate limit'],
  ['UNAVAILABLE', 'The OpenCode transport reported that inference is unavailable'],
]);

export class OpenCodeAdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'OpenCodeAdapterError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new OpenCodeAdapterError(code, message);
}

// Read data descriptors so a malformed request cannot invoke a getter or inherit
// options such as filenames, tools, session IDs, or executable paths.
function record(value, allowed, code, label) {
  if (!value || typeof value !== 'object' || isProxy(value)) fail(code, `${label} must be a plain record`);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail(code, `${label} must be a plain record`);
  const copy = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!allowed.includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) {
      fail(code, `${label} contains an unsupported field`);
    }
    copy[key] = descriptor.value;
  }
  return copy;
}

function checkTimeout(value, maximum, code) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    fail(code, `timeoutMs must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function checkText(value, maxBytes, code, label) {
  if (typeof value !== 'string' || value.length > maxBytes || !value.isWellFormed() ||
      !value.trim() || value.includes('\u0000') || Buffer.byteLength(value, 'utf8') > maxBytes) {
    fail(code, `${label} must be nonempty UTF-8 text within ${maxBytes} bytes`);
  }
  return value;
}

function transportError(error) {
  const descriptor = error && typeof error === 'object' && !isProxy(error)
    ? Object.getOwnPropertyDescriptor(error, 'code') : undefined;
  const code = descriptor?.value;
  return new OpenCodeAdapterError(SAFE_TRANSPORT_ERRORS.has(code) ? code : 'TRANSPORT',
    SAFE_TRANSPORT_ERRORS.get(code) ?? 'The OpenCode transport failed');
}

async function withDeadline(invoke, decode, signal, timeoutMs) {
  if (signal && isAborted.call(signal)) fail('CANCELLED', 'OpenCode inference was cancelled locally');
  const controller = new AbortController();
  const cancel = () => controller.abort(new OpenCodeAdapterError('CANCELLED', 'OpenCode inference was cancelled locally'));
  const timeout = () => controller.abort(new OpenCodeAdapterError('TIMEOUT', 'OpenCode inference exceeded its local deadline'));
  const expiresAt = performance.now() + timeoutMs;
  const timer = setTimeout(timeout, timeoutMs);
  let outerAbort;
  let localAbort;
  try {
    if (signal) outerAbort = addAbortListener(signal, cancel);
    const stopped = new Promise((_, reject) => {
      localAbort = addAbortListener(controller.signal, () => reject(controller.signal.reason));
    });
    const sent = Promise.resolve().then(async () => {
      if (performance.now() >= expiresAt) timeout();
      controller.signal.throwIfAborted();
      let value;
      try {
        const result = invoke(controller.signal);
        // A synchronous response is decoded before Promise resolution can read
        // an unexpected `then` accessor. The transport may also return a Promise.
        value = isPromise(result) ? await result : result;
      } catch (error) {
        if (controller.signal.aborted) throw controller.signal.reason;
        throw transportError(error);
      }
      return decode(value);
    });
    const value = await Promise.race([stopped, sent]);
    if (performance.now() >= expiresAt) timeout();
    controller.signal.throwIfAborted();
    return value;
  } finally {
    clearTimeout(timer);
    outerAbort?.[Symbol.dispose]();
    localAbort?.[Symbol.dispose]();
  }
}

function readUsage(value) {
  const reported = value == null ? {} : record(value, USAGE_FIELDS, 'INVALID_RESPONSE', 'Token usage');
  const usage = { status: 'unknown', source: null };
  for (const field of USAGE_FIELDS) {
    const amount = reported[field];
    if (amount != null && (!Number.isSafeInteger(amount) || amount < 0)) {
      fail('INVALID_RESPONSE', 'OpenCode returned invalid token usage');
    }
    usage[field] = amount ?? null;
    if (amount != null) {
      usage.status = 'reported';
      usage.source = 'transport';
    }
  }
  return Object.freeze(usage);
}

function readCost(value) {
  if (value == null) return Object.freeze({ status: 'unknown', source: null, amount: null, currency: null });
  const { amount, currency } = record(value, ['amount', 'currency'], 'INVALID_RESPONSE', 'Cost');
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 ||
      typeof currency !== 'string' || !/^[A-Z]{3}$/u.test(currency)) {
    fail('INVALID_RESPONSE', 'OpenCode returned invalid cost');
  }
  return Object.freeze({ status: 'reported', source: 'transport', amount, currency });
}

function responseFor(value, model) {
  const result = record(value, ['model', 'text', 'usage', 'cost'], 'INVALID_RESPONSE', 'OpenCode response');
  if (result.model !== model) fail('ROUTE_MISMATCH', 'The transport did not report the approved OpenCode model');
  return Object.freeze({
    model,
    text: checkText(result.text, MAX_OUTPUT_BYTES, 'INVALID_RESPONSE', 'Response'),
    usage: readUsage(result.usage),
    cost: readCost(result.cost),
    content_is_untrusted_data: true,
  });
}

/**
 * `freeModels` is the host's exact attestation of approved free routes. The
 * adapter cannot discover current billing or quota. Review this list separately
 * from untrusted task data and never feed it from a model request.
 *
 * `transport` is a trusted host integration, with `toolFree: true` attesting
 * that its entire inference path disables tools and ambient plugins/actions.
 * The adapter cannot verify a caller-supplied transport's isolation. It has no
 * CLI subprocess path. A generic `opencode run`, even with `plan`, is not a
 * valid transport. `sendText({ model, prompt, signal, maxOutputBytes })` must
 * verify the exact route before submission, prohibit fallbacks, and enforce
 * its own byte limit while reading. Return a plain `{ model, text, usage?, cost? }`
 * record with the route observed by the transport. The local abort signal is
 * forwarded, but upstream cancellation, charging and retention remain unknown.
 */
export function createOpenCodeAdapter(options = {}) {
  const config = record(options, ['freeModels', 'transport', 'timeoutMs'], 'INVALID_CONFIG', 'OpenCode configuration');
  const freeModels = config.freeModels === undefined ? [] : config.freeModels;
  const timeoutMs = config.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : config.timeoutMs;
  checkTimeout(timeoutMs, MAX_TIMEOUT_MS, 'INVALID_CONFIG');
  if (isProxy(freeModels) || !Array.isArray(freeModels) || freeModels.length > MAX_MODELS) {
    fail('INVALID_CONFIG', 'freeModels must be a bounded list of exact OpenCode route IDs');
  }
  const approved = new Set();
  for (let index = 0; index < freeModels.length; index++) {
    const model = Object.getOwnPropertyDescriptor(freeModels, String(index))?.value;
    if (typeof model !== 'string' || model.length > 137 || !OPEN_CODE_ROUTE.test(model) || approved.has(model)) {
      fail('INVALID_CONFIG', 'Each approved OpenCode model must be an exact, unique route ID');
    }
    approved.add(model);
  }
  let sendText;
  if (config.transport !== undefined) {
    const transport = record(config.transport, ['toolFree', 'sendText'], 'INVALID_CONFIG', 'OpenCode transport');
    if (transport.toolFree !== true || typeof transport.sendText !== 'function') {
      fail('INVALID_CONFIG', 'OpenCode transport requires the trusted host tool-free attestation and sendText');
    }
    sendText = transport.sendText;
  }
  const configured = Boolean(sendText) && approved.size > 0;
  const capabilities = Object.freeze({
    adapter_id: 'opencode',
    version: 1,
    free_models: Object.freeze([...approved]),
    start: false,
    stop: false,
    pause: false,
    resume: false,
    health_check: true,
    send_task: configured,
    stream_events: false,
    cancel: configured,
    cancel_scope: configured ? 'local_wait_and_transport_signal' : null,
    history_owner: 'unknown',
    history_export: false,
    history_read_scope: 'none',
    history_version: null,
    session_export: false,
    session_restore: false,
    session_format: null,
    session_schema_version: null,
    session_portability: 'none',
    execution_checkpoint_export: false,
    execution_checkpoint_restore: false,
    checkpoint_durability: 'none',
    checkpoint_verification: 'none',
    checkpoint_scope: 'none',
    pending_request_list: false,
    pending_request_export: false,
    pending_request_resume: false,
    pending_request_cancel: false,
    context_usage: 'reported_for_request_if_present',
    context_compact: false,
    compaction_kind: 'none',
    compaction_mutates_storage: false,
    compaction_affects_canonical_history: false,
    compaction_exportability: 'none',
    delete_scope: 'none',
    delete_async_receipt: false,
    delete_verification: false,
    delete_limitations: 'Provider retention and deletion status are unavailable',
    export_delete_linkage: false,
    quota_read: false,
    quota_reset_time: null,
    workspace_isolation: 'not_applicable',
    tool_policy_hook: false,
    limitations: Object.freeze([
      'Only host-attested tool-free text inference is supported',
      'Current free availability, provider connectivity and remote cancellation are unverified',
      'When pending actions exist, recover through the AC ledger and require independent evidence before retry',
    ]),
  });

  return Object.freeze({
    capabilities,
    healthCheck() {
      return Object.freeze({ status: configured ? 'configured' : 'unavailable', providerConnectivity: 'unknown', quotaRemaining: null });
    },
    async sendTask(request, runOptions = {}) {
      const { model, prompt } = record(request, ['model', 'prompt'], 'INVALID_REQUEST', 'OpenCode request');
      if (!approved.has(model)) fail('ROUTE_NOT_APPROVED', 'The exact OpenCode model is not approved as a free route');
      checkText(prompt, MAX_PROMPT_BYTES, 'INVALID_REQUEST', 'Prompt');
      const run = record(runOptions, ['signal', 'timeoutMs'], 'INVALID_REQUEST', 'OpenCode run options');
      if (run.signal !== undefined) {
        try { isAborted.call(run.signal); }
        catch { fail('INVALID_REQUEST', 'signal must be an AbortSignal'); }
      }
      const deadline = run.timeoutMs === undefined ? timeoutMs : checkTimeout(run.timeoutMs, timeoutMs, 'INVALID_REQUEST');
      if (!sendText) fail('UNAVAILABLE', 'A trusted tool-free OpenCode transport is not configured');
      return withDeadline(
        signal => sendText(Object.freeze({ model, prompt, signal, maxOutputBytes: MAX_OUTPUT_BYTES })),
        value => responseFor(value, model),
        run.signal,
        deadline,
      );
    },
  });
}
