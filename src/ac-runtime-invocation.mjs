import { hash } from './core.mjs';
import { sha256EvidenceValue } from './ac-evidence.mjs';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const text = (value, name, max = 128) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) fail('INVALID_RUNTIME_CALL', `Invalid ${name}`);
  return value;
};

/** Persist an exact text invocation before entering the adapter. Reconciliation owns ambiguous returns. */
export function createRuntimeInvocationService(control, { resolveAdapter, attestReceipt, getPolicyEpoch, admitQuota, dispatchContext } = {}) {
  if ([resolveAdapter, attestReceipt, getPolicyEpoch].some(hook => typeof hook !== 'function') ||
      [admitQuota, dispatchContext].some(hook => hook !== undefined && typeof hook !== 'function')) {
    throw new TypeError('Runtime invocation requires route, receipt and policy authorities');
  }
  const { actions, tasks } = control;
  async function prepare(actor, input, signal) {
    signal?.throwIfAborted();
    const taskId = text(input.taskId, 'task ID');
    const attemptId = text(input.attemptId, 'attempt ID');
    const step = text(input.step, 'stable logical step');
    const usesContext = input.context !== undefined;
    if (usesContext && (!dispatchContext || input.prompt !== undefined || !input.context?.request)) {
      fail('CONTEXT_DISPATCH_UNAVAILABLE', 'Checked context requires a configured context transport and an exact request');
    }
    const prompt = usesContext ? null : text(input.prompt, 'text prompt', 60_000);
    let context;
    let requestHash;
    if (usesContext) {
      const { request, contextCheckpointId, references, preparedEvidence, handoffEvidence } = input.context;
      requestHash = sha256EvidenceValue(request);
      context = { request: structuredClone(request), contextCheckpointId: text(contextCheckpointId, 'context checkpoint ID'),
        references: structuredClone(references), preparedEvidence, handoffEvidence };
    } else {
      requestHash = hash(prompt);
    }
    const fence = input.fence;
    const coords = { taskId, attemptId, fence, agentId: actor?.agentId, requireRunning: true };
    const live = () => actor?.agentId && tasks.verifyLiveAttempt(coords);
    if (!live()) fail('STALE_ATTEMPT', 'A current running attempt is required');
    const task = tasks.getTask(actor, { taskId });
    const binding = await resolveAdapter(Object.freeze({ actor, task, ...coords }));
    signal?.throwIfAborted();
    const adapter = binding?.adapter;
    const route = binding?.route;
    if (!route || (usesContext ? typeof adapter?.sendContext !== 'function' : typeof adapter?.sendTask !== 'function')) {
      fail('RUNTIME_UNAVAILABLE', 'No verified runtime is available for this request');
    }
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
    if (context && (context.request.provider !== provider || context.request.model !== model ||
        !Array.isArray(context.request.tools) || context.request.tools.length !== 0)) {
      fail('INVALID_RUNTIME_CALL', 'Checked text context must match the leased route and have no tools');
    }
    const args = Object.freeze({ provider, model, runtimeId, adapterVersion, requestHash,
      ...(context === undefined ? {} : { contextCheckpointId: context.contextCheckpointId }),
      ...(quotaRouteId === undefined ? {} : { quotaRouteId }) });
    const logicalAction = `runtime.text:${step}`;
    const targetScope = `runtime:${provider}:${model}`;
    const intent = actions.createIntent({ projectId: task.project_id, taskId, logicalAction, targetScope, args,
      risk: task.risk_level, requiredApproval: task.risk_level === 'elevated' || route.requiresApproval === true,
      policyEpoch: getPolicyEpoch(), actor });
    return { adapter, attemptId, fence, model, prompt, context, args, intent, live };
  }
  return Object.freeze({
    async prepare(actor, input, { signal } = {}) {
      const { intent } = await prepare(actor, input, signal);
      return intent;
    },
    async invoke(actor, input, { signal } = {}) {
      const { adapter, attemptId, fence, model, prompt, context, args, intent, live } = await prepare(actor, input, signal);
      signal?.throwIfAborted();
      const invocationId = text(input.invocationId, 'invocation ID');
      const claim = { intentId: intent.intentId, attemptId, fence, args, invocationId,
        adapterRequestId: text(input.adapterRequestId, 'adapter request ID'), approvalId: input.approvalId, actor };
      let ticket;
      let contextSent = false;
      let response;
      try {
        if (context) {
          const scope = { projectId: intent.projectId, taskId: intent.taskId, attemptId, invocationId };
          response = await dispatchContext({ actor, scope, context, signal, fence,
            recordDispatch(outbound, validate) {
              if (sha256EvidenceValue(outbound) !== args.requestHash || ticket) {
                fail('CONTEXT_USAGE_UNVERIFIED', 'The final request differs from the action intent');
              }
              signal?.throwIfAborted();
              ticket = actions.dispatch(claim, validate);
            },
            send(outbound) {
              if (!ticket || contextSent || sha256EvidenceValue(outbound) !== args.requestHash) {
                fail('CONTEXT_USAGE_UNVERIFIED', 'A matching unused durable dispatch ticket is required');
              }
              signal?.throwIfAborted();
              if (!live()) fail('STALE_ATTEMPT', 'Attempt expired before the context handoff');
              contextSent = true;
              return adapter.sendContext(outbound, { signal });
            },
          });
          if (!contextSent) fail('CONTEXT_USAGE_UNVERIFIED', 'Checked context was not handed to the adapter');
        } else {
          ticket = actions.dispatch(claim);
          signal?.throwIfAborted();
          response = await adapter.sendTask({ model, prompt }, { signal });
        }
      } catch (error) {
        if (!ticket) throw error;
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
