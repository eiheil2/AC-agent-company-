import { setTimeout as delay } from 'node:timers/promises';
import { createTaskScheduler } from './ac-scheduler.mjs';

const staleCodes = new Set(['DENIED', 'STALE_ATTEMPT', 'CONFLICT', 'STATE', 'STOPPED']);

function bound(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`Invalid ${label}`);
  return value;
}

/** Trusted local process runner. Each admitted host operation receives an exact live task lease. */
export function createCompanyHost({ tasks, resolveRoute, bindWorker, executeTask, observe = () => {},
  heartbeatMs = 1000, renewLeaseMs, maxExecutionMs = 60_000, pollMs = 1000 } = {}) {
  for (const callback of [resolveRoute, bindWorker, executeTask, observe]) {
    if (typeof callback !== 'function') throw new TypeError('Host callbacks must be functions');
  }
  bound(heartbeatMs, 'heartbeat', 50, 30_000);
  if (renewLeaseMs !== undefined) bound(renewLeaseMs, 'lease renewal', heartbeatMs * 2, 3_600_000);
  bound(maxExecutionMs, 'execution timeout', 100, 3_600_000);
  bound(pollMs, 'poll interval', 100, 60_000);
  const scheduler = createTaskScheduler(tasks, { resolveRoute });
  let running = false;
  let unfinished;

  async function runOnce(actor, { projectId, offset = 0, signal }) {
    if (running) throw new Error('This host already has an active execution');
    signal?.throwIfAborted();
    if (unfinished) return { status: 'stopping', nextOffset: offset };
    running = true;
    try {
      const page = scheduler.tick(actor, { projectId, offset, leaseLimit: 1 });
      if (!page.leased.length) return { status: 'idle', nextOffset: page.nextOffset, deferred: page.deferred };
      const { task, attempt } = page.leased[0];
      const binding = { taskId: task.task_id, attemptId: attempt.attempt_id, fence: attempt.fence };
      const attemptView = { ...binding, agentId: attempt.agent_id, requireRunning: true };
      const controller = new AbortController();
      const stop = reason => { if (!controller.signal.aborted) controller.abort(new Error(reason)); };
      const onAbort = () => stop('Host stop requested');
      signal?.addEventListener('abort', onAbort, { once: true });
      const deadline = setTimeout(() => stop('Host execution deadline reached'), maxExecutionMs);
      let heartbeat;
      let abortListener;
      try {
        if (signal?.aborted) onAbort();
        controller.signal.throwIfAborted();
        const worker = bindWorker(Object.freeze({ ...binding, agentId: attempt.agent_id }));
        if (!worker) throw new Error('Worker identity is unavailable');
        const active = tasks.start(worker, { ...binding, expectedRevision: task.revision });
        heartbeat = setInterval(() => {
          try {
            if (!tasks.verifyLiveAttempt(attemptView)) {
              stop('Attempt fence is no longer active');
            } else if (renewLeaseMs !== undefined) {
              tasks.renewLease(worker, { ...binding, leaseMs: renewLeaseMs });
            }
          } catch { stop('Attempt fence could not be verified or renewed'); }
        }, heartbeatMs);
        const abort = new Promise((_, reject) => {
          abortListener = () => reject(controller.signal.reason);
          if (controller.signal.aborted) abortListener();
          else controller.signal.addEventListener('abort', abortListener, { once: true });
        });
        const execution = Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return executeTask({ worker, task: active, binding, signal: controller.signal });
        });
        unfinished = execution;
        const clearExecution = () => { if (unfinished === execution) unfinished = undefined; };
        execution.then(clearExecution, clearExecution);
        const result = await Promise.race([execution, abort]);
        controller.signal.throwIfAborted();
        if (!tasks.verifyLiveAttempt(attemptView)) throw new Error('Attempt is no longer active');
        const current = tasks.getTask(actor, { taskId: binding.taskId });
        const next = tasks.submitForReview(worker, { ...binding, expectedRevision: current.revision, artifactRefs: result?.artifactRefs });
        return { status: 'waiting_review', taskId: next.task_id, attemptId: binding.attemptId, nextOffset: 0 };
      } catch (executionError) {
        let status = 'unverified';
        try {
          const current = tasks.getTask(actor, { taskId: binding.taskId });
          if (current.state === 'pausing' && current.current_attempt_id === binding.attemptId && current.fence === binding.fence) {
            status = 'pausing';
          } else if (current.current_attempt_id === binding.attemptId && current.fence === binding.fence) {
            tasks.markAttemptUnknown(actor, { ...binding, expectedRevision: current.revision,
              reason: controller.signal.aborted ? 'Host stopped waiting for current runtime' : 'Host could not verify completed execution' });
            status = 'unknown';
          }
        } catch (error) {
          if (!staleCodes.has(error.code)) throw error;
        }
        const result = { status, ...binding, nextOffset: 0 };
        observe(Object.freeze({ ...result, errorCode: executionError?.code ?? 'RUNTIME_UNVERIFIED' }));
        return result;
      } finally {
        clearTimeout(deadline);
        clearInterval(heartbeat);
        if (abortListener) controller.signal.removeEventListener('abort', abortListener);
        signal?.removeEventListener('abort', onAbort);
      }
    } finally {
      running = false;
    }
  }
  return Object.freeze({
    runOnce,
    async run(actor, { projectId, signal }) {
      if (!(signal instanceof AbortSignal)) throw new TypeError('A host stop signal is required');
      let offset = 0;
      while (!signal.aborted) {
        const result = await runOnce(actor, { projectId, signal, offset });
        offset = result.nextOffset ?? 0;
        if (signal.aborted) break;
        try { await delay(pollMs, undefined, { signal }); }
        catch (error) { if (!signal.aborted) throw error; }
      }
    },
  });
}
