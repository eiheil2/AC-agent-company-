import { hash, MemoryError } from './core.mjs';

const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
function fail(code, message) { throw new MemoryError(code, message); }
function id(value, label) {
  if (typeof value !== 'string' || !idPattern.test(value)) fail('INVALID_CONSOLIDATION', `Invalid ${label}`);
  return value;
}
function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() || Buffer.byteLength(value) > max) {
    fail('INVALID_CONSOLIDATION', `Invalid ${label}`);
  }
  return value;
}
function fields(value, allowed) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    fail('INVALID_CONSOLIDATION', 'Expected consolidation arguments');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => !allowed.includes(key) || !Object.hasOwn(descriptors[key], 'value'))) {
    fail('INVALID_CONSOLIDATION', 'Unexpected consolidation argument');
  }
  return Object.fromEntries(Object.entries(descriptors).map(([key, entry]) => [key, entry.value]));
}

/** The host admits a task to the existing memory consolidation workflow. Generated text is candidate data. */
export function createConsolidationBridge(controlDb, { tasks, store, authorize = () => false } = {}) {
  const db = store?.db;
  if (!db || db === controlDb || !tasks) throw new TypeError('Consolidation requires a separate project memory store');
  db.exec(`CREATE TABLE IF NOT EXISTS ac_memory_consolidation_task (
    run_id TEXT PRIMARY KEY REFERENCES consolidation_run(run_id), project_id TEXT NOT NULL, task_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL, fence INTEGER NOT NULL, principal_id TEXT NOT NULL, scope TEXT NOT NULL
  ) STRICT`);
  const linked = db.prepare('SELECT * FROM ac_memory_consolidation_task WHERE run_id=?');
  const runView = db.prepare('SELECT scope_key,dependencies,state,fencing_token FROM consolidation_run WHERE run_id=?');
  const memoryTask = db.prepare('SELECT * FROM task_policies WHERE task_id=?');
  const taskFrom = controlDb.prepare('SELECT * FROM ac_task WHERE task_id=?');

  function current(actor, taskId) {
    const principalId = id(actor?.principal_id, 'principal');
    const task = taskFrom.get(taskId);
    const binding = memoryTask.get(taskId);
    if (!task || !binding || actor.task_id !== taskId || binding.principal_id !== principalId ||
        binding.project_id !== task.project_id || binding.mode !== task.memory_mode || !['normal', 'isolated'].includes(task.memory_mode)) {
      fail('DENIED', 'Task cannot modify memory');
    }
    return { task, binding, actor: { principal_id: principalId, task_id: taskId } };
  }
  function confirmWorker(actor, task, binding) {
    if (actor.attemptId !== binding.attemptId || actor.fence !== binding.fence ||
        !tasks.verifyLiveAttempt({ taskId: task.task_id, agentId: actor.principal_id, ...binding, requireRunning: true })) {
      fail('STALE_ATTEMPT', 'Consolidation requires the current worker attempt');
    }
  }
  function guard(action, actor, task, runId) {
    if (authorize({ action, actor, projectId: task.project_id, taskId: task.task_id, runId }) !== true) {
      fail('DENIED', 'Consolidation operation is unavailable');
    }
  }
  function withControl(operation) {
    if (controlDb.isTransaction || db.isTransaction) fail('STATE', 'Consolidation needs committed task and memory state');
    controlDb.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      controlDb.exec('COMMIT');
      return result;
    } catch (error) {
      if (controlDb.isTransaction) controlDb.exec('ROLLBACK');
      throw error;
    }
  }
  function withRun(actor, args, action, operation, writer = false) {
    const runId = id(args.runId, 'run ID');
    return withControl(() => {
      const membership = linked.get(runId);
      const state = runView.get(runId);
      if (!membership || !state || state.scope_key !== membership.scope) fail('DENIED', 'Consolidation run is unavailable');
      const context = current(actor, id(actor.task_id, 'task ID'));
      if (context.task.project_id !== membership.project_id) fail('DENIED', 'Consolidation run is unavailable');
      guard(action, actor, context.task, runId);
      if (writer) {
        if (membership.task_id !== context.task.task_id || membership.principal_id !== actor.principal_id ||
            args.fence !== membership.fence || args.attemptId !== membership.attempt_id) {
          fail('STALE_ATTEMPT', 'Consolidation writer changed');
        }
        confirmWorker(actor, context.task, { attemptId: membership.attempt_id, fence: membership.fence });
      } else if (state.state !== 'published' && !tasks.verifyLiveAttempt({ taskId: membership.task_id,
        attemptId: membership.attempt_id, agentId: membership.principal_id, fence: membership.fence, requireRunning: true })) {
        fail('STALE_ATTEMPT', 'Consolidation writer lease was invalidated');
      }
      return operation(context.actor, { run_id: runId, fencing_token: state.fencing_token }, membership, state);
    });
  }

  return Object.freeze({
    prepare(actor, input) {
      const args = fields(input, ['taskId', 'attemptId', 'fence', 'sourceIds', 'leaseMs', 'planKey', 'reason', 'modelVersion', 'promptVersion', 'tokenBudget']);
      const taskId = id(args.taskId, 'task ID');
      if (!Array.isArray(args.sourceIds) || args.sourceIds.length > 32 || new Set(args.sourceIds).size !== args.sourceIds.length ||
          !Number.isSafeInteger(args.tokenBudget) || args.tokenBudget < 0 || args.tokenBudget > 65536) {
        fail('INVALID_CONSOLIDATION', 'A bounded source list and token budget are required');
      }
      const sourceIds = args.sourceIds.map(value => id(value, 'source ID')).sort();
      const reason = text(args.reason, 'reason', 512);
      const key = id(args.planKey, 'stable plan key');
      return withControl(() => store.transaction(() => {
        const context = current(actor, taskId);
        const attempt = { attemptId: id(args.attemptId, 'attempt ID'), fence: args.fence };
        confirmWorker(actor, context.task, attempt);
        guard('prepare', actor, context.task);
        const scopes = [`project:${context.task.project_id}`, `task:${taskId}`, `agent:${actor.principal_id}`];
        const scope = context.binding.write_scope;
        if (!scopes.includes(scope)) fail('DENIED', 'Consolidation scope is unavailable to the task');
        const dependencies = sourceIds.map(memoryId => {
          const memory = store.get(context.actor, { memory_id: memoryId });
          if (memory.scope !== scope || memory.revision_state !== 'published') fail('DENIED', 'Consolidation requires published sources in its write scope');
          return { memory_id: memoryId, expected_revision: memory.revision };
        });
        const modelVersion = args.modelVersion === undefined ? 'unknown' : text(args.modelVersion, 'model version', 128);
        const promptVersion = args.promptVersion === undefined ? 'unknown' : text(args.promptVersion, 'prompt version', 128);
        const run = store.prepareConsolidation(context.actor, { scope_key: scope, dependencies, reason,
          model_profile_version: modelVersion, prompt_version: promptVersion, token_budget: args.tokenBudget,
          idempotency_key: hash([taskId, attempt.attemptId, key]), ...(args.leaseMs === undefined ? {} : { lease_ms: args.leaseMs }) });
        db.prepare('INSERT OR IGNORE INTO ac_memory_consolidation_task VALUES(?,?,?,?,?,?,?)')
          .run(run.run_id, context.task.project_id, taskId, attempt.attemptId, attempt.fence, actor.principal_id, scope);
        return { runId: run.run_id, state: run.state, leaseUntil: run.lease_until, sourceCount: dependencies.length };
      }));
    },
    stage(actor, input) {
      const args = fields(input, ['runId', 'attemptId', 'fence', 'reason', 'candidates']);
      const reason = text(args.reason, 'reason', 512);
      if (!Array.isArray(args.candidates) || args.candidates.length > 16) fail('INVALID_CONSOLIDATION', 'Expected a bounded candidate list');
      const drafts = args.candidates.map(value => {
        const draft = fields(value, ['title', 'content']);
        return { title: text(draft.title, 'title', 256), content: text(draft.content, 'content', 16_384) };
      });
      return withRun(actor, args, 'stage', (identity, run, membership, state) => {
        if (!drafts.length) return store.validateConsolidation(identity, { ...run, no_op_reason: reason });
        const sourceRefs = JSON.parse(state.dependencies).filter(dep => dep.memory_id).map(dep => ({
          source_kind: 'memory', source_id: dep.memory_id, source_version: dep.expected_revision, source_hash: dep.source_hash,
        }));
        if (!sourceRefs.length) fail('SOURCE_REQUIRED', 'Consolidation requires published evidence');
        const candidates = drafts.map(draft => ({ ...draft, scope: membership.scope, source_refs: sourceRefs,
          taint: ['untrusted:agent-submitted'], memory_type: 'summary' }));
        if (state.state === 'prepared') store.validateConsolidation(identity, { ...run, reason });
        return store.commitConsolidationCandidate(identity, { ...run, reason, candidates });
      }, true);
    },
    approve(actor, input) {
      const { runId, reason } = fields(input, ['runId', 'reason']);
      return withRun(actor, { runId }, 'approve', (identity, run) => store.approveConsolidation(identity, { ...run, reason: text(reason, 'reason', 512) }));
    },
    publish(actor, input) {
      const { runId, reason } = fields(input, ['runId', 'reason']);
      return withRun(actor, { runId }, 'publish', (identity, run, membership) => {
        if (identity.principal_id === membership.principal_id) fail('SELF_REVIEW', 'Consolidation writer cannot release candidates through the project bridge');
        return store.publishConsolidation(identity, { ...run, reason: text(reason, 'reason', 512) });
      });
    },
  });
}
