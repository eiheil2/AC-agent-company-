import { hash } from './core.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const text = (value, name, max = 128) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) fail('INVALID_RUNTIME_CALL', `Invalid ${name}`);
  return value;
};

/** Persist an exact text invocation before entering the adapter. Reconciliation owns ambiguous returns. */
export function createRuntimeInvocationService(control, { resolveAdapter, attestReceipt, getPolicyEpoch, admitQuota } = {}) {
  if ([resolveAdapter, attestReceipt, getPolicyEpoch].some(hook => typeof hook !== 'function') ||
      (admitQuota !== undefined && typeof admitQuota !== 'function')) {
    throw new TypeError('Runtime invocation requires route, receipt and policy authorities');
  }
  const { actions, tasks } = control;
  async function prepare(actor, input, signal) {
    signal?.throwIfAborted();
    const taskId = text(input.taskId, 'task ID');
    const attemptId = text(input.attemptId, 'attempt ID');
    const step = text(input.step, 'stable logical step');
    const prompt = text(input.prompt, 'text prompt', 60_000);
    const fence = input.fence;
    const coords = { taskId, attemptId, fence, agentId: actor?.agentId, requireRunning: true };
    const live = () => actor?.agentId && tasks.verifyLiveAttempt(coords);
    if (!live()) fail('STALE_ATTEMPT', 'A current running attempt is required');
    const task = tasks.getTask(actor, { taskId });
    const binding = await resolveAdapter(Object.freeze({ actor, task, ...coords }));
    signal?.throwIfAborted();
    if (!binding?.adapter || typeof binding.adapter.sendTask !== 'function' || !binding.route) {
      fail('RUNTIME_UNAVAILABLE', 'No verified text runtime is available');
    }
    const { adapter, route } = binding;
    const provider = text(route.provider, 'provider');
    const model = text(route.model, 'model', 192);
    const runtimeId = text(route.runtimeId, 'runtime');
    const adapterVersion = text(route.adapterVersion, 'adapter version');
    const lease = tasks.liveAttempt(coords);
    if (!lease || lease.runtime_id !== runtimeId || lease.adapter_version !== adapterVersion) {
      fail('STALE_ATTEMPT', 'Runtime route does not match the current lease');
    }
    const quotaRouteId = route.quotaRouteId === undefined ? undefined : text(route.quotaRouteId, 'quota route ID', 160);
    if (quotaRouteId !== undefined && admitQuota?.({ actor, projectId: task.project_id, routeId: quotaRouteId }) !== true) {
      fail('QUOTA_PAUSED', 'The configured quota route is unavailable');
    }
    const args = Object.freeze({ provider, model, runtimeId, adapterVersion, requestHash: hash(prompt),
      ...(quotaRouteId === undefined ? {} : { quotaRouteId }) });
    const logicalAction = `runtime.text:${step}`;
    const targetScope = `runtime:${provider}:${model}`;
    const intent = actions.createIntent({ projectId: task.project_id, taskId, logicalAction, targetScope, args,
      risk: task.risk_level, requiredApproval: task.risk_level === 'elevated' || route.requiresApproval === true,
      policyEpoch: getPolicyEpoch(), actor });
    return { adapter, attemptId, fence, model, prompt, args, intent, live };
  }
  return Object.freeze({
    async prepare(actor, input, { signal } = {}) {
      const { intent } = await prepare(actor, input, signal);
      return intent;
    },
    async invoke(actor, input, { signal } = {}) {
      const { adapter, attemptId, fence, model, prompt, args, intent, live } = await prepare(actor, input, signal);
      signal?.throwIfAborted();
      const ticket = actions.dispatch({ intentId: intent.intentId, attemptId, fence, args, invocationId: text(input.invocationId, 'invocation ID'),
        adapterRequestId: text(input.adapterRequestId, 'adapter request ID'), approvalId: input.approvalId, actor });
      let response;
      try {
        signal?.throwIfAborted();
        response = await adapter.sendTask({ model, prompt }, { signal });
      } catch (error) {
        throw Object.assign(new Error('Runtime invocation requires reconciliation', { cause: error }), {
          code: 'RUNTIME_RECONCILIATION_REQUIRED', dispatchId: ticket.dispatchId,
        });
      }
      if (response?.model !== model || typeof response.text !== 'string' || Buffer.byteLength(response.text) > 256 * 1024) {
        fail('RUNTIME_RESPONSE_UNVERIFIED', 'Runtime response does not match the recorded request');
      }
      const observation = { responseHash: hash(response.text) };
      const evidenceRef = await attestReceipt({ actor, ticket, intent, response, observation });
      const receipt = actions.recordResult({ actor, dispatchId: ticket.dispatchId,
        outcome: 'succeeded', evidenceRef, observedResult: observation, verificationMethod: 'trusted_runtime_adapter' });
      if (!live()) return { state: 'expired', dispatchId: ticket.dispatchId, receipt, result: null };
      return { state: 'observed', dispatchId: ticket.dispatchId, receipt,
        result: { text: response.text, content_is_untrusted_data: true, usage: response.usage ?? null, cost: response.cost ?? null } };
    },
  });
}
