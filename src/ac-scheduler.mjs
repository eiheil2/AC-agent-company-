const expectedRefusals = new Set(['CONFLICT', 'STATE', 'DENIED', 'GATE', 'STOPPED', 'ATTEMPT_CONFIG', 'QUOTA_PAUSED']);

export function isRouteAdmitted(admitRoute, request) {
  if (!admitRoute) return request.route.quotaRouteId === undefined;
  const decision = admitRoute(request);
  if (decision instanceof Promise) decision.catch(() => {});
  return decision === true;
}

/** A trusted host calls tick when ready to start work. A tick never starts a model by itself. */
export function createTaskScheduler(tasks, { resolveRoute, admitRoute } = {}) {
  if (typeof resolveRoute !== 'function' || (admitRoute !== undefined && typeof admitRoute !== 'function')) {
    throw new TypeError('A trusted runtime route resolver and optional admission hook are required');
  }
  return Object.freeze({
    tick(actor, { projectId, limit = 10, offset = 0, leaseLimit = 1 }) {
      if (!Number.isInteger(leaseLimit) || leaseLimit < 1 || leaseLimit > 20) throw new RangeError('Invalid lease limit');
      const page = tasks.scanDue(actor, { projectId, limit, offset });
      const leased = [];
      const deferred = [];
      for (const candidate of page.tasks) {
        if (leased.length === leaseLimit) break;
        const { taskId } = candidate;
        try {
          const task = tasks.refreshReadiness(actor, { taskId, expectedRevision: candidate.revision });
          if (task.state !== 'ready') {
            deferred.push({ taskId, reason: 'not_ready' });
            continue;
          }
          const route = resolveRoute(Object.freeze({ actor, task: Object.freeze(task) }));
          if (!route || typeof route.then === 'function') {
            if (route instanceof Promise) route.catch(() => {});
            deferred.push({ taskId, reason: 'route_unavailable' });
            continue;
          }
          if (!isRouteAdmitted(admitRoute, { actor, task, route })) {
            deferred.push({ taskId, reason: 'quota_paused' });
            continue;
          }
          const { runtimeId, adapterVersion, presetId, roleId, leaseMs } = route;
          leased.push(tasks.lease(actor, { taskId, expectedRevision: task.revision, runtimeId, adapterVersion, presetId, roleId, leaseMs }));
        } catch (error) {
          if (!expectedRefusals.has(error.code)) throw error;
          deferred.push({ taskId, reason: error.code.toLowerCase() });
          if (error.code === 'STOPPED') break;
        }
      }
      return { leased, deferred, nextOffset: page.nextOffset };
    },
  });
}
