import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createOpenCodeAdapter, OpenCodeAdapterError } from '../src/ac-opencode.mjs';

const MODEL = 'opencode/deepseek-v4.1-flash-free';
const REQUEST = { model: MODEL, prompt: '仅返回 AC_OK' };

function adapterWith(sendText, options = {}) {
  return createOpenCodeAdapter({ freeModels: [MODEL], transport: { toolFree: true, sendText }, ...options });
}

function errorCode(code) {
  return error => error instanceof OpenCodeAdapterError && error.code === code;
}

test('declares unsupported recovery, session, retention, tools and quota features without inference', async () => {
  const adapter = createOpenCodeAdapter({ freeModels: [MODEL] });
  assert.deepEqual(adapter.healthCheck(), {
    status: 'unavailable', providerConnectivity: 'unknown', quotaRemaining: null,
  });
  const capability = adapter.capabilities;
  assert.equal(capability.send_task, false);
  assert.equal(capability.history_owner, 'unknown');
  assert.equal(capability.checkpoint_durability, 'none');
  for (const action of [
    'pause', 'resume', 'session_export', 'session_restore', 'execution_checkpoint_export',
    'execution_checkpoint_restore', 'pending_request_list', 'pending_request_resume',
    'pending_request_export', 'pending_request_cancel', 'context_compact', 'delete_verification',
    'quota_read', 'tool_policy_hook', 'stream_events', 'cancel',
  ]) assert.equal(capability[action], false, action);
  assert.equal(capability.quota_reset_time, null);
  assert.equal(capability.delete_scope, 'none');
  assert.throws(() => { capability.free_models.push('opencode/other'); }, TypeError);
  assert.throws(() => { capability.send_task = true; }, TypeError);
  await assert.rejects(adapter.sendTask(REQUEST), errorCode('UNAVAILABLE'));
});

test('requires explicit tool-free attestation and a bounded, unique, exact OpenCode allowlist', async () => {
  const sendText = async () => { assert.fail('malformed configuration cannot dispatch'); };
  for (const transport of [{ sendText }, { toolFree: false, sendText }, { toolFree: true, sendText, bin: '/tmp/cli' }]) {
    assert.throws(() => createOpenCodeAdapter({ freeModels: [MODEL], transport }), errorCode('INVALID_CONFIG'));
  }
  for (const freeModels of [
    [MODEL, MODEL], ['opencode/*'], ['opencode/example#variant'], ['other/example-free'], [`${MODEL}\n`],
    [','], new Array(1), Array.from({ length: 33 }, (_, i) => `opencode/free-${i}`),
  ]) assert.throws(() => createOpenCodeAdapter({ freeModels }), errorCode('INVALID_CONFIG'));
  const routes = [MODEL];
  const adapter = adapterWith(sendText, { freeModels: routes });
  routes.push('opencode/new-route');
  assert.deepEqual(adapter.capabilities.free_models, [MODEL]);
  await assert.rejects(adapter.sendTask({ ...REQUEST, model: 'opencode/new-route' }), errorCode('ROUTE_NOT_APPROVED'));
});

test('sends only the approved model and bounded text, treats a flag-looking prompt as data', async () => {
  let calls = 0;
  const prompt = '--auto\n请回复 AC_OK';
  const adapter = adapterWith(async input => {
    calls++;
    assert.deepEqual(Object.keys(input).sort(), ['maxOutputBytes', 'model', 'prompt', 'signal'].sort());
    assert.ok(Object.isFrozen(input));
    assert.equal(input.model, MODEL);
    assert.equal(input.prompt, prompt);
    assert.ok(input.signal instanceof AbortSignal);
    assert.equal(input.maxOutputBytes, 256 * 1024);
    return { model: MODEL, text: '{"tool_call":"text stays inert"}' };
  });
  assert.equal(adapter.healthCheck().status, 'configured');
  assert.equal(adapter.healthCheck().providerConnectivity, 'unknown');
  assert.equal(calls, 0);
  const result = await adapter.sendTask({ ...REQUEST, prompt });
  assert.equal(calls, 1);
  assert.equal(result.text, '{"tool_call":"text stays inert"}');
  assert.equal(result.content_is_untrusted_data, true);
  assert.equal(result.model, MODEL);
  assert.equal(result.usage.status, 'unknown');
  assert.equal(result.usage.totalTokens, null);
  assert.deepEqual(result.cost, { status: 'unknown', source: null, amount: null, currency: null });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test('rejects unapproved routes and model-supplied execution settings before dispatch', async () => {
  const adapter = adapterWith(() => { assert.fail('invalid request dispatched'); });
  for (const model of ['deepseek-v4.1-flash-free', `${MODEL}#fast`, ` ${MODEL}`, null]) {
    await assert.rejects(adapter.sendTask({ ...REQUEST, model }), errorCode('ROUTE_NOT_APPROVED'));
  }
  for (const key of ['cwd', 'args', 'bin', 'tools', 'permission', 'sessionID', 'fallback', 'files']) {
    await assert.rejects(adapter.sendTask({ ...REQUEST, [key]: null }), errorCode('INVALID_REQUEST'));
  }
  for (const prompt of [' ', '\u0000', '\ud800', '界'.repeat(20_001), { text: 'input' }]) {
    await assert.rejects(adapter.sendTask({ ...REQUEST, prompt }), errorCode('INVALID_REQUEST'));
  }
  const inaccessible = { model: MODEL, get prompt() { assert.fail('request getter invoked'); } };
  await assert.rejects(adapter.sendTask(inaccessible), errorCode('INVALID_REQUEST'));
  const proxy = new Proxy(REQUEST, { getPrototypeOf() { assert.fail('request proxy invoked'); } });
  await assert.rejects(adapter.sendTask(proxy), errorCode('INVALID_REQUEST'));
  await assert.rejects(adapter.sendTask(Object.assign(Object.create({ cwd: '/tmp' }), REQUEST)), errorCode('INVALID_REQUEST'));
  await assert.rejects(adapter.sendTask(REQUEST, { timeoutMs: 600_001 }), errorCode('INVALID_REQUEST'));
  await assert.rejects(adapter.sendTask(REQUEST, { signal: {} }), errorCode('INVALID_REQUEST'));
});

test('reports only observed token and cost fields, preserving reported zero and absent counters', async () => {
  const adapter = adapterWith(() => ({
    model: MODEL, text: 'AC_OK', usage: { inputTokens: 7, outputTokens: 0, cacheReadTokens: 3 },
    cost: { amount: 0, currency: 'USD' },
  }));
  const { usage, cost } = await adapter.sendTask(REQUEST);
  assert.deepEqual(usage, {
    status: 'reported', source: 'transport', inputTokens: 7, outputTokens: 0, reasoningTokens: null,
    cacheReadTokens: 3, cacheWriteTokens: null, totalTokens: null,
  });
  assert.deepEqual(cost, { status: 'reported', source: 'transport', amount: 0, currency: 'USD' });
  assert.ok(Object.isFrozen(usage));
  assert.ok(Object.isFrozen(cost));
});

test('rejects fallback routes, structured tool replies and malformed or oversized transport output', async () => {
  for (const malformed of [
    { model: MODEL, text: '界'.repeat(90_000) }, { model: MODEL, text: '\u0000' },
    { model: MODEL, text: '\ud800' }, { model: MODEL, text: { role: 'assistant' } },
    { model: MODEL, text: '', toolCalls: [] }, { model: MODEL, text: 'ok', usage: { inputTokens: -1 } },
    { model: MODEL, text: 'ok', usage: { totalTokens: Infinity } },
    { model: MODEL, text: 'ok', cost: { amount: 0, currency: '' } },
    { model: MODEL, text: 'ok', get usage() { assert.fail('response getter invoked'); } },
    { model: MODEL, text: 'ok', get then() { assert.fail('then accessor invoked'); } },
    new Proxy({ model: MODEL, text: 'ok' }, { getPrototypeOf() { assert.fail('response proxy invoked'); } }),
  ]) {
    await assert.rejects(adapterWith(() => malformed).sendTask(REQUEST), errorCode('INVALID_RESPONSE'));
  }
  await assert.rejects(adapterWith(() => ({ model: 'opencode/fallback', text: 'ok' })).sendTask(REQUEST),
    errorCode('ROUTE_MISMATCH'));
});

test('pre-abort prevents dispatch and mid-flight cancellation stops waiting for an uncooperative transport', async () => {
  const controller = new AbortController();
  let transportSignal;
  let finish;
  let calls = 0;
  const adapter = adapterWith(({ signal }) => {
    calls++;
    transportSignal = signal;
    return new Promise((_, reject) => { finish = reject; });
  });
  const pending = adapter.sendTask(REQUEST, { signal: controller.signal });
  await nextTurn();
  assert.equal(calls, 1);
  controller.abort(new Error('secret abort detail'));
  await assert.rejects(pending, error => errorCode('CANCELLED')(error) && !error.message.includes('secret'));
  assert.equal(transportSignal.aborted, true);
  finish(new Error('late transport failure'));
  await nextTurn();
  await assert.rejects(adapter.sendTask(REQUEST, { signal: controller.signal }), errorCode('CANCELLED'));
  assert.equal(calls, 1);
});

test('deadline aborts the transport signal and never retries a request', async () => {
  let signal;
  let calls = 0;
  const adapter = adapterWith(input => {
    calls++;
    signal = input.signal;
    return new Promise(() => {});
  }, { timeoutMs: 1000 });
  await assert.rejects(adapter.sendTask(REQUEST, { timeoutMs: 30 }), errorCode('TIMEOUT'));
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
  await assert.rejects(adapter.sendTask(REQUEST, { timeoutMs: 1001 }), errorCode('INVALID_REQUEST'));
  assert.equal(calls, 1);
});

test('returns only generic transport failures except for recognized quota and rate codes', async () => {
  for (const [providerCode, expectedCode] of [['QUOTA', 'QUOTA'], ['RATE_LIMIT', 'RATE_LIMIT'], ['arbitrary', 'TRANSPORT']]) {
    let calls = 0;
    const adapter = adapterWith(() => {
      calls++;
      throw Object.assign(new Error('secret stdout or stderr'), { code: providerCode });
    });
    await assert.rejects(adapter.sendTask(REQUEST), error => errorCode(expectedCode)(error) && !error.message.includes('secret'));
    assert.equal(calls, 1);
  }
});
