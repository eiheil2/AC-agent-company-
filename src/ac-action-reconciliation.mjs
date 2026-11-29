const outcomes = new Set(['pending', 'succeeded', 'preexecution_failed', 'partial', 'postexecution_failed', 'resolved']);
const outstanding = new Set(['unknown', 'pending', 'partial', 'postexecution_failed']);
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function unavailable() {
  throw Object.assign(new Error('Action reconciliation is unavailable'), { code: 'DENIED' });
}

/** A trusted provider adapter may inspect an existing action. This interface issues no dispatch tickets. */
export function createActionReconciler(actions, { authorize = () => false, resolveLookup = () => null, timeoutMs = 10_000 } = {}) {
  if ([authorize, resolveLookup].some(hook => typeof hook !== 'function') ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) throw new TypeError('Invalid action reconciliation settings');
  const activeLookups = new Set();
  function permit(action, actor, scope) {
    if (authorize({ action, actor, ...scope }) !== true) unavailable();
  }
  return Object.freeze({
    list(actor, { projectId, taskId, limit = 25 }) {
      if (!idPattern.test(projectId ?? '') || !idPattern.test(taskId ?? '') || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        throw new TypeError('An exact project and task and a bounded limit are required');
      }
      permit('list', actor, { projectId, taskId });
      const rows = actions.recoveryBlockers(taskId, limit + 1).filter(row => row.projectId === projectId);
      return { entries: rows.slice(0, limit).map(({ intentId, dispatchId, state, attemptId }) => ({ intentId, dispatchId, state, attemptId })),
        more: rows.length > limit };
    },
    async reconcile(actor, { projectId, taskId, dispatchId }, { signal } = {}) {
      if (![projectId, taskId, dispatchId].every(id => typeof id === 'string' && idPattern.test(id))) unavailable();
      permit('reconcile', actor, { projectId, taskId });
      signal?.throwIfAborted();
      const dispatch = actions.getDispatch(dispatchId);
      const intent = dispatch && actions.getIntent(dispatch.intentId);
      if (intent?.projectId !== projectId || intent.taskId !== taskId || intent.dispatchId !== dispatchId) unavailable();
      permit('reconcile', actor, { projectId, taskId, intent, dispatch });
      if (!outstanding.has(dispatch.state)) return { dispatchId, state: dispatch.state, disposition: 'already_observed' };
      if (activeLookups.has(dispatchId)) return { dispatchId, state: dispatch.state, disposition: 'lookup_in_progress' };
      const adapter = resolveLookup({ actor, intent, dispatch });
      if (!adapter || typeof adapter.lookup !== 'function') return { dispatchId, state: dispatch.state, disposition: 'manual_review' };
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
      const request = Object.freeze({ intentId: intent.intentId, dispatchId, idempotencyKey: intent.idempotencyKey,
        providerRequestId: dispatch.providerRequestId, providerOperationId: dispatch.providerOperationId,
        adapterRequestId: dispatch.adapterRequestId, signal: requestSignal });
      let removeAbort;
      let observation;
      try {
        const abort = new Promise((_, reject) => {
          const listener = () => reject(requestSignal.reason);
          if (requestSignal.aborted) listener();
          else requestSignal.addEventListener('abort', listener, { once: true });
          removeAbort = () => requestSignal.removeEventListener('abort', listener);
        });
        activeLookups.add(dispatchId);
        const lookup = Promise.resolve().then(() => {
          requestSignal.throwIfAborted();
          return adapter.lookup(request);
        });
        const clear = () => { activeLookups.delete(dispatchId); };
        lookup.then(clear, clear);
        observation = await Promise.race([lookup, abort]);
        requestSignal.throwIfAborted();
      } catch {
        signal?.throwIfAborted();
        return { dispatchId, state: dispatch.state, disposition: 'lookup_unavailable' };
      } finally {
        clearTimeout(timer);
        removeAbort?.();
      }
      permit('reconcile', actor, { projectId, taskId, intent, dispatch });
      const current = actions.getDispatch(dispatchId);
      if (!current || current.state !== dispatch.state || actions.getIntent(intent.intentId)?.dispatchId !== dispatchId) {
        return { dispatchId, state: current?.state ?? 'unknown', disposition: 'state_changed' };
      }
      if (!observation || observation.dispatchId !== dispatchId || !outcomes.has(observation.outcome) ||
          typeof observation.evidenceRef !== 'string' || !observation.evidenceRef) {
        return { dispatchId, state: dispatch.state, disposition: 'manual_review' };
      }
      const result = { actor, dispatchId, outcome: observation.outcome, evidenceRef: observation.evidenceRef,
        providerOperationId: observation.providerOperationId, observedResult: observation.observedResult,
        verificationMethod: observation.verificationMethod, errorClass: observation.errorClass };
      const updated = observation.outcome === 'pending' ? actions.recordReceipt(result) : observation.outcome === 'resolved' ?
        actions.resolvePostExecution(result) : actions.recordResult(result);
      return { dispatchId, state: updated.state, disposition: 'observed' };
    },
  });
}
