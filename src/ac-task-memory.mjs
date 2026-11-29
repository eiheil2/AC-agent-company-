import { ACTIONS, checkedPayload } from '../plugin/integration.mjs';

function reject(code, message) {
  throw Object.assign(new Error(message), { code });
}

/** Run an existing memory operation under both current AC authority and the store's own ACL. */
export function createTaskMemoryBridge(controlDb, { tasks, store, authorize = () => false } = {}) {
  if (!tasks || !store?.db || typeof authorize !== 'function' || store.db === controlDb) {
    throw new TypeError('Task memory bridge requires separate control and memory stores');
  }
  const memoryTask = store.db.prepare(`SELECT t.project_id,t.mode,t.principal_id,p.active,p.admin,p.kind
    FROM task_policies t JOIN principals p ON p.id=t.principal_id WHERE t.task_id=?`);
  const controlTask = controlDb.prepare('SELECT task_id,project_id,memory_mode,current_attempt_id,assignee_agent_id,fence FROM ac_task WHERE task_id=?');

  function call(actor, { taskId, attemptId, fence, family, action, payload = {} }, { signal } = {}) {
    signal?.throwIfAborted();
    const category = Object.hasOwn(ACTIONS, family) ? ACTIONS[family] : undefined;
    const operation = category && Object.hasOwn(category, action) ? category[action] : undefined;
    if (!operation || typeof store[operation.method] !== 'function') reject('UNSUPPORTED_ACTION', 'Memory operation is unavailable');
    const data = checkedPayload(payload, operation.fields, { mutating: operation.mutating });
    if (['recall', 'search'].includes(action) && (data.limit ?? 20) > 50) reject('INVALID_ARGUMENT', 'Search limit must not exceed 50');
    const isSubmittedContent = (family === 'memory' && ['remember', 'update'].includes(action)) ||
      (family === 'archive' && action === 'append') || (family === 'artifact' && action === 'put');
    if (isSubmittedContent) {
      if (data.taint !== undefined && (!Array.isArray(data.taint) || data.taint.some(label => typeof label !== 'string'))) {
        reject('INVALID_ARGUMENT', 'taint must be an array of labels');
      }
      data.taint = [...new Set([...(data.taint ?? []), 'untrusted:agent-submitted'])];
    }
    if (controlDb.isTransaction || store.db.isTransaction) reject('STATE', 'Memory bridge needs a committed policy baseline');
    controlDb.exec('BEGIN IMMEDIATE');
    try {
      const task = controlTask.get(taskId);
      if (!task || !actor?.principal_id || actor.principal_id !== actor.agentId || actor.task_id !== taskId ||
          !tasks.verifyLiveAttempt({ taskId, attemptId, fence, agentId: actor.principal_id, requireRunning: true }) ||
          authorize({ action: `${family}:${action}`, actor, task, projectId: task.project_id, taskId, attemptId, fence }) !== true) {
        reject('DENIED', 'Memory operation is unavailable to this attempt');
      }
      if (task.memory_mode === 'no_memory' || (task.memory_mode === 'read_only' && operation.mutating)) {
        reject('DENIED', 'Task memory mode forbids this operation');
      }
      store.flushTier2?.('task_memory_bridge');
      const result = store.transaction(() => {
        const binding = memoryTask.get(taskId);
        if (!binding || binding.principal_id !== actor.principal_id || binding.project_id !== task.project_id ||
            binding.mode !== task.memory_mode || !binding.active || binding.admin || binding.kind !== 'agent') {
          reject('DENIED', 'Memory authority does not match the current task');
        }
        signal?.throwIfAborted();
        return store[operation.method]({ principal_id: binding.principal_id, task_id: taskId }, data);
      });
      controlDb.exec('COMMIT');
      return { result, content_is_untrusted_data: true };
    } catch (error) {
      if (controlDb.isTransaction) controlDb.exec('ROLLBACK');
      throw error;
    }
  }
  return Object.freeze({ call });
}
