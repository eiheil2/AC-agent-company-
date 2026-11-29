import { setTimeout as delay } from 'node:timers/promises';
import { createTaskScheduler, isRouteAdmitted } from './ac-scheduler.mjs';

const staleCodes = new Set(['DENIED', 'STALE_ATTEMPT', 'CONFLICT', 'STATE', 'STOPPED']);

function bound(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError(`Invalid ${label}`);
  return value;
}

/** Trusted local process runner. Each admitted host operation receives an exact live task lease. */
export function createCompanyHost({ tasks, resolveRoute, admitRoute, bindWorker, executeTask, resumeTask, observe = () => {},
  heartbeatMs = 1000, renewLeaseMs, maxExecutionMs = 60_000, pollMs = 1000 } = {}) {
  for (const callback of [resolveRoute, bindWorker, executeTask, observe]) {
    if (typeof callback !== 'function') throw new TypeError('Host callbacks must be functions');
  }
  if (resumeTask !== undefined && typeof resumeTask !== 'function') throw new TypeError('The recovery callback must be a function');
  bound(heartbeatMs, 'heartbeat', 50, 30_000);
  if (renewLeaseMs !== undefined) bound(renewLeaseMs, 'lease renewal', heartbeatMs * 2, 3_600_000);
  bound(maxExecutionMs, 'execution timeout', 100, 3_600_000);
  bound(pollMs, 'poll interval', 100, 60_000);
  const scheduler = createTaskScheduler(tasks, { resolveRoute, admitRoute });
  let running = false;
  let unfinished;

  async function runAdmitted(actor, { offset = 0, signal }, admit, execute = executeTask) {
    if (running) throw new Error('This host already has an active execution');
    signal?.throwIfAborted();
    if (unfinished) return { status: 'stopping', nextOffset: offset };
    running = true;
    try {
      const page = admit();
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
        const recovery = attempt.recovered_checkpoint_id ? tasks.readHandoffCheckpoint(worker, binding) : null;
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
          return execute({ worker, task: active, binding, recovery, signal: controller.signal });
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
  function runOnce(actor, { projectId, offset = 0, signal }) {
    return runAdmitted(actor, { offset, signal }, () => scheduler.tick(actor, { projectId, offset, leaseLimit: 1 }));
  }

  return Object.freeze({
    runOnce,
    resumeOnce(actor, { projectId, taskId, expectedRevision, nextAgentId, signal }) {
      if (!resumeTask) throw new TypeError('A trusted recovery callback is required');
      return runAdmitted(actor, { signal }, () => {
        const task = tasks.getTask(actor, { taskId });
        if (task.project_id !== projectId || task.current_attempt_id === null) {
          throw Object.assign(new Error('Task recovery is unavailable'), { code: 'STATE' });
        }
        if (task.revision !== expectedRevision) {
          throw Object.assign(new Error('Task revision changed before recovery'), { code: 'CONFLICT' });
        }
        const route = resolveRoute(Object.freeze({ actor, task: Object.freeze(task), nextAgentId, recovery: true }));
        if (!route || typeof route.then === 'function') {
          if (route instanceof Promise) route.catch(() => {});
          throw Object.assign(new Error('Recovery route is unavailable'), { code: 'ATTEMPT_CONFIG' });
        }
        if (!isRouteAdmitted(admitRoute, { actor, task, route, nextAgentId, recovery: true })) {
          throw Object.assign(new Error('The configured route is unavailable for recovery'), { code: 'QUOTA_PAUSED' });
        }
        const { runtimeId, adapterVersion, presetId, roleId, leaseMs } = route;
        const result = tasks.lease(actor, { taskId, expectedRevision, nextAgentId, runtimeId, adapterVersion, presetId, roleId, leaseMs });
        return { leased: [result] };
      }, resumeTask);
    },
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
