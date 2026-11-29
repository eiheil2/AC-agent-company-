import { randomUUID } from 'node:crypto';
import { hash, stable } from './core.mjs';

export class TaskError extends Error {
  constructor(code, message) { super(message); this.name = 'TaskError'; this.code = code; }
}
const fail = (code, message) => { throw new TaskError(code, message); };
const objectId = (value, name) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) fail('INVALID', `Invalid ${name}`);
  return value;
};
const text = (value, name, max = 4096) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) fail('INVALID', `Invalid ${name}`);
  return value;
};
const positive = value => Number.isSafeInteger(value) && value > 0;
const toJson = stable;
const parse = JSON.parse;
const modes = new Set(['normal', 'read_only', 'no_memory', 'isolated']);
const settled = new Set(['completed', 'cancelled', 'failed']);
export const TASK_GATE_TYPES = Object.freeze(['safety', 'budget', 'approval', 'acceptance', 'review', 'merge']);
const finishGateOrder = ['review', 'acceptance', 'merge'];

export function migrateTasks(db) {
  const nested = db.isTransaction;
  db.exec(nested ? 'SAVEPOINT ac_task_schema' : 'BEGIN IMMEDIATE');
  try {
    installTaskSchema(db);
    db.exec(nested ? 'RELEASE ac_task_schema' : 'COMMIT');
  } catch (error) {
    db.exec(nested ? 'ROLLBACK TO ac_task_schema; RELEASE ac_task_schema' : 'ROLLBACK');
    throw error;
  }
}

function installTaskSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_task (
      task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_task_id TEXT REFERENCES ac_task(task_id),
      revision INTEGER NOT NULL, objective TEXT NOT NULL, assignee_agent_id TEXT NOT NULL,
      memory_mode TEXT NOT NULL, risk_level TEXT NOT NULL, acceptance_ref TEXT NOT NULL,
      config_version INTEGER NOT NULL, capability_ceiling_ref TEXT NOT NULL, blocked_reason TEXT,
      state TEXT NOT NULL, current_attempt_id TEXT, current_checkpoint_id TEXT, fence INTEGER NOT NULL DEFAULT 0,
      result_artifacts TEXT NOT NULL DEFAULT '[]', created_by TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_task_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL REFERENCES ac_task(task_id),
      type TEXT NOT NULL, actor_id TEXT NOT NULL, expected_revision INTEGER NOT NULL,
      task_revision INTEGER NOT NULL, at INTEGER NOT NULL, details TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_task_event_watermark ON ac_task_event(task_id,seq);
    CREATE TABLE IF NOT EXISTS ac_task_dependency (
      predecessor_id TEXT NOT NULL REFERENCES ac_task(task_id), successor_id TEXT NOT NULL REFERENCES ac_task(task_id),
      required_artifacts TEXT NOT NULL, PRIMARY KEY(predecessor_id,successor_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_task_dependency_successor ON ac_task_dependency(successor_id,predecessor_id);
    CREATE TABLE IF NOT EXISTS ac_task_gate (
      task_id TEXT NOT NULL REFERENCES ac_task(task_id), gate TEXT NOT NULL, phase TEXT NOT NULL,
      decision TEXT, evidence_ref TEXT, decided_by TEXT, attempt_id TEXT,
      PRIMARY KEY(task_id,gate)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_task_attempt (
      attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES ac_task(task_id), task_revision INTEGER NOT NULL,
      agent_id TEXT NOT NULL, runtime_id TEXT NOT NULL, adapter_version TEXT NOT NULL,
      config_version INTEGER NOT NULL, preset_id TEXT, role_id TEXT, fence INTEGER NOT NULL, leased_at INTEGER NOT NULL, lease_until INTEGER NOT NULL,
      started_at INTEGER, ended_at INTEGER, end_reason TEXT, recovered_checkpoint_id TEXT,
      UNIQUE(task_id, fence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_execution_checkpoint (
      checkpoint_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES ac_task(task_id),
      attempt_id TEXT NOT NULL REFERENCES ac_task_attempt(attempt_id), event_watermark INTEGER NOT NULL,
      artifact_refs TEXT NOT NULL, recovery_ref TEXT NOT NULL, digest TEXT NOT NULL, created_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_task_control (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), stopped INTEGER NOT NULL CHECK(stopped IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_task_control_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, actor_id TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO ac_task_control VALUES(1,0);
  `);
  if (!db.prepare('PRAGMA table_info(ac_task)').all().some(column => column.name === 'next_eligible_at')) {
    db.exec('ALTER TABLE ac_task ADD COLUMN next_eligible_at INTEGER NOT NULL DEFAULT 0 CHECK(next_eligible_at>=0)');
  }
  const gateColumns = new Set(db.prepare('PRAGMA table_info(ac_task_gate)').all().map(column => column.name));
  if (!gateColumns.has('attested_revision')) db.exec('ALTER TABLE ac_task_gate ADD COLUMN attested_revision INTEGER');
  if (!gateColumns.has('attested_attempt_id')) db.exec('ALTER TABLE ac_task_gate ADD COLUMN attested_attempt_id TEXT');
  if (!db.prepare('PRAGMA table_info(ac_execution_checkpoint)').all().some(column => column.name === 'execution_json')) {
    db.exec('ALTER TABLE ac_execution_checkpoint ADD COLUMN execution_json TEXT');
  }
  db.exec('CREATE INDEX IF NOT EXISTS ac_task_next_start ON ac_task(project_id,state,next_eligible_at,task_id)');
}

/** Trusted host only. Authorization callbacks must check current policy, not model-supplied claims. */
export function createTaskService(db, options = {}) {
  migrateTasks(db);
  const { authorize = () => false, verifyEvidence = () => false, recoveryBlockers = () => undefined,
    onLease = () => true, verifyRuntimePause = () => false, canDispatch = () => true,
    isGateCurrent = () => true, captureExecutionLedger, isQuarantined = () => false, clock = Date.now } = options;
  const now = () => {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0) fail('INVALID_CLOCK', 'Task clock must return epoch milliseconds');
    return time;
  };
  const row = taskId => db.prepare('SELECT * FROM ac_task WHERE task_id=?').get(taskId);
  const requireTask = taskId => {
    const task = row(objectId(taskId, 'task ID'));
    if (!task) fail('NOT_FOUND', 'Task is not available');
    return task;
  };
  const taskView = task => ({ ...task, result_artifacts: parse(task.result_artifacts) });
  const getAttempt = attemptId => db.prepare('SELECT * FROM ac_task_attempt WHERE attempt_id=?').get(attemptId ?? null);
  const actorId = actor => objectId(actor?.principal_id, 'actor');
  const who = (action, actor, task, extra = {}) => {
    const id = actorId(actor);
    if (authorize({ action, actor, task: task ? taskView(task) : null, ...extra }) !== true) fail('DENIED', 'Task operation is not authorized');
    return id;
  };
  const checkEvidence = (operation, detail) => {
    if (verifyEvidence({ operation, ...detail }) !== true) fail('EVIDENCE', 'Evidence attestation failed');
  };
  const tx = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const stopped = () => db.prepare('SELECT stopped FROM ac_task_control WHERE singleton=1').get().stopped === 1;
  const available = () => { if (stopped()) fail('STOPPED', 'Task dispatcher is stopped'); };
  const version = (task, expected) => {
    if (!positive(expected) || task.revision !== expected) fail('CONFLICT', 'Task revision changed');
  };
  const refs = (value = []) => {
    if (!Array.isArray(value) || value.length > 64) fail('INVALID', 'Expected bounded artifact references');
    return [...new Set(value.map(ref => text(ref, 'artifact reference', 512)))].sort();
  };
  const event = (task, type, actor, details, expectedRevision = task.revision) => {
    const result = db.prepare('INSERT INTO ac_task_event(task_id,type,actor_id,expected_revision,task_revision,at,details) VALUES(?,?,?,?,?,?,?)')
      .run(task.task_id, type, actor, expectedRevision, task.revision, now(), toJson(details));
    return Number(result.lastInsertRowid);
  };
  const watermark = taskId => db.prepare('SELECT COALESCE(MAX(seq),0) AS value FROM ac_task_event WHERE task_id=?').get(taskId).value;
  function mutate(task, columns, type, actor, details = {}) {
    const fields = Object.keys(columns);
    db.prepare(`UPDATE ac_task SET revision=revision+1${fields.map(name => `,${name}=?`).join('')} WHERE task_id=? AND revision=?`)
      .run(...Object.values(columns), task.task_id, task.revision);
    const next = requireTask(task.task_id);
    event(next, type, actor, details, task.revision);
    return next;
  }
  function dependenciesSatisfied(taskId) {
    // CTE uses UNION over IDs, so downstream validation is bounded by persisted task count.
    const unmet = db.prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT ? UNION SELECT d.predecessor_id FROM ac_task_dependency d JOIN ancestors a ON a.id=d.successor_id
    ) SELECT p.*,d.required_artifacts FROM ancestors a
      JOIN ac_task_dependency d ON d.successor_id=a.id JOIN ac_task p ON p.task_id=d.predecessor_id`).all(taskId);
    return unmet.every(dep => {
      if (dep.state !== 'completed' || isQuarantined(dep.task_id) === true) return false;
      const accepted = gates(dep.task_id).filter(gate => gate.phase === 'finish' || gate.phase === 'start');
      if (!accepted.some(gate => gate.gate === 'acceptance') || accepted.some(gate => !approvedGate(dep, gate))) return false;
      const artifacts = new Set(parse(dep.result_artifacts));
      return parse(dep.required_artifacts).every(ref => artifacts.has(ref));
    });
  }
  const gates = taskId => db.prepare('SELECT * FROM ac_task_gate WHERE task_id=? ORDER BY gate').all(taskId);
  const approvedGate = (task, gate) => gate.decision === 'approved' && isGateCurrent({ task: taskView(task), gate: { ...gate } }) === true;
  function blockers(task) {
    if (stopped()) return ['emergency_stop'];
    const result = [];
    if (canDispatch(taskView(task)) !== true) result.push('operating_mode');
    if (isQuarantined(task.task_id) === true) result.push('security_quarantine');
    if (task.next_eligible_at > now()) result.push('not_due');
    if (!dependenciesSatisfied(task.task_id)) result.push('dependency');
    if (gates(task.task_id).some(gate => gate.phase === 'start' && !approvedGate(task, gate))) result.push('start_gate');
    if (authorize({ action: 'assignee_eligible', actor: null, task: taskView(task), agentId: task.assignee_agent_id }) !== true) result.push('assignee_policy');
    return result;
  }
  function refresh(task, actor) {
    if (!['draft', 'ready', 'blocked'].includes(task.state)) return task;
    const causes = blockers(task);
    const next = causes.length ? 'blocked' : 'ready';
    const why = causes.length ? causes.join(',') : null;
    return next === task.state && why === task.blocked_reason ? task : mutate(task, { state: next, blocked_reason: why }, 'readiness_changed', actor, { causes });
  }
  function refreshDependents(taskId, actor) {
    const descendants = db.prepare(`WITH RECURSIVE successors(id) AS (
      SELECT successor_id FROM ac_task_dependency WHERE predecessor_id=?
      UNION SELECT d.successor_id FROM ac_task_dependency d JOIN successors s ON d.predecessor_id=s.id
    ) SELECT id FROM successors`).all(taskId);
    for (const { id } of descendants) refresh(requireTask(id), actor);
  }
  function checkRecovery(taskId) {
    const pending = recoveryBlockers(taskId);
    if (!Array.isArray(pending)) fail('RECOVERY_UNAVAILABLE', 'External action reconciliation is unavailable');
    if (pending.length) fail('RECONCILIATION_REQUIRED', 'External action state requires reconciliation');
  }
  function live({ taskId, attemptId, agentId, fence }, states = ['leased', 'running']) {
    if (stopped() || !positive(fence)) return null;
    const task = row(taskId);
    const attempt = getAttempt(attemptId);
    if (!task || !attempt || !states.includes(task.state) || task.current_attempt_id !== attemptId ||
        task.fence !== fence || attempt.task_id !== taskId || attempt.fence !== fence ||
        attempt.agent_id !== task.assignee_agent_id || (agentId !== undefined && attempt.agent_id !== agentId) ||
        attempt.ended_at !== null || attempt.lease_until <= now() || blockers(task).length) return null;
    return attempt;
  }
  function requireLive(task, args, states) {
    const attempt = live({ taskId: task.task_id, attemptId: args.attemptId, fence: args.fence }, states);
    if (!attempt) fail('STALE_ATTEMPT', 'Attempt, fence, eligibility or lease is no longer valid');
    return attempt;
  }
  function checkpointView(cp) {
    return { taskId: cp.task_id, attemptId: cp.attempt_id, eventWatermark: cp.event_watermark,
      artifactRefs: parse(cp.artifact_refs), recoveryRef: cp.recovery_ref,
      ...(cp.execution_json === null ? {} : { execution: parse(cp.execution_json) }) };
  }
  function captureCheckpoint(actor, args) {
    const task = requireTask(args.taskId);
    const id = who('execution_checkpoint', actor, task);
    version(task, args.expectedRevision);
    const attempt = requireLive(task, args, ['running', 'pausing']);
    if (args.eventWatermark !== watermark(task.task_id)) fail('CONFLICT', 'Execution event watermark changed');
    const snapshot = { taskId: task.task_id, attemptId: attempt.attempt_id, eventWatermark: args.eventWatermark,
      recoveryRef: text(args.recoveryRef, 'recovery reference', 512), artifactRefs: refs(args.artifactRefs) };
    if (captureExecutionLedger) {
      const ledger = captureExecutionLedger(task.task_id);
      if (!ledger || !Array.isArray(ledger.pendingCalls) || !Array.isArray(ledger.pendingApprovals)) {
        fail('RECOVERY_UNAVAILABLE', 'Execution ledger references are unavailable');
      }
      snapshot.execution = { version: 1, taskRevision: task.revision, fence: attempt.fence,
        configVersion: attempt.config_version, ledger };
    }
    return { task, id, snapshot };
  }
  function checkpointFor(task, actor, operation, handoff) {
    const checkpointId = handoff?.recovered_checkpoint_id ?? task.current_checkpoint_id;
    const cp = db.prepare('SELECT * FROM ac_execution_checkpoint WHERE checkpoint_id=?').get(checkpointId ?? null);
    if (!cp || cp.task_id !== task.task_id || (!handoff && cp.attempt_id !== task.current_attempt_id)) {
      fail('CHECKPOINT_REQUIRED', 'A current execution checkpoint is required');
    }
    const position = db.prepare('SELECT task_id,task_revision FROM ac_task_event WHERE seq=?').get(cp.event_watermark);
    const snapshot = checkpointView(cp);
    const prior = getAttempt(cp.attempt_id);
    if (!prior || prior.task_id !== task.task_id || position?.task_id !== task.task_id || hash(snapshot) !== cp.digest) {
      fail('INTEGRITY', 'Execution checkpoint integrity check failed');
    }
    if (snapshot.execution && (snapshot.execution.version !== 1 || snapshot.execution.fence !== prior.fence ||
        snapshot.execution.configVersion !== prior.config_version || snapshot.execution.taskRevision !== position.task_revision)) {
      fail('INTEGRITY', 'Execution checkpoint does not match the prior attempt');
    }
    const subsequent = db.prepare('SELECT seq,type,task_revision,details FROM ac_task_event WHERE task_id=? AND seq>? ORDER BY seq LIMIT 257')
      .all(task.task_id, cp.event_watermark).map(item => ({ ...item, details: parse(item.details) }));
    if (subsequent.length > 256) fail('CHECKPOINT_STALE', 'Execution checkpoint needs bounded tail verification');
    const first = subsequent[0];
    if (!first || first.type !== 'execution_checkpoint_saved' || first.details.checkpointId !== cp.checkpoint_id) {
      fail('INTEGRITY', 'Execution checkpoint save event does not match');
    }
    if (handoff) {
      let from = prior;
      let observed = false;
      const rest = [];
      for (const item of subsequent) {
        if (item.type !== 'task_handoff') { rest.push(item); continue; }
        const transition = item.details;
        const next = typeof transition.attemptId === 'string' ? getAttempt(transition.attemptId) : null;
        if (!next || next.task_id !== task.task_id || next.recovered_checkpoint_id !== cp.checkpoint_id ||
            next.task_revision !== item.task_revision || next.fence !== transition.fence || next.fence <= from.fence ||
            transition.priorAttemptId !== from.attempt_id || transition.checkpointId !== cp.checkpoint_id ||
            (observed && from.started_at !== null)) fail('CHECKPOINT_STALE', 'Handoff lineage cannot be verified');
        from = next;
        observed = true;
      }
      if (!observed || from.attempt_id !== handoff.attempt_id || from.started_at !== null) {
        fail('CHECKPOINT_STALE', 'Handoff checkpoint is no longer current');
      }
      checkEvidence(operation, { actor, task: taskView(task), checkpoint: snapshot, currentWatermark: watermark(task.task_id),
        subsequentEvents: rest });
      return cp;
    }
    checkEvidence(operation, { actor, task: taskView(task), checkpoint: snapshot, currentWatermark: watermark(task.task_id),
      subsequentEvents: subsequent });
    return cp;
  }
  const expire = (attempt, reason) => {
    db.prepare('UPDATE ac_task_attempt SET ended_at=?,end_reason=? WHERE attempt_id=? AND ended_at IS NULL').run(now(), reason, attempt.attempt_id);
  };

  return Object.freeze({
    createTask(actor, input) {
      return tx(() => {
        const { taskId, projectId, parentTaskId, assigneeAgentId, objective, acceptanceRef, configVersion,
          capabilityCeilingRef, riskLevel = 'normal', memoryMode = 'normal', startGates = [], finishGates = [] } = input;
        const task = { task_id: objectId(taskId, 'task ID'), project_id: objectId(projectId, 'project ID'),
          parent_task_id: parentTaskId == null ? null : objectId(parentTaskId, 'parent task ID'),
          assignee_agent_id: objectId(assigneeAgentId, 'assignee'), objective: text(objective, 'objective'),
          acceptance_ref: text(acceptanceRef, 'acceptance reference', 512), capability_ceiling_ref: text(capabilityCeilingRef, 'capability ceiling reference', 512),
          config_version: configVersion, memory_mode: memoryMode, risk_level: riskLevel, result_artifacts: '[]' };
        const id = who('create', actor, task);
        if (!positive(configVersion) || !modes.has(memoryMode) || !['normal', 'elevated'].includes(riskLevel)) fail('INVALID', 'Invalid task configuration');
        if (row(taskId)) fail('CONFLICT', 'Task already exists');
        if (task.parent_task_id && requireTask(task.parent_task_id).project_id !== projectId) fail('DENIED', 'Task parent is not in the same project');
        if (!Array.isArray(startGates) || startGates.length > 3 || startGates.some(g => !['safety', 'budget', 'approval'].includes(g))) fail('INVALID', 'Invalid start gates');
        if (!Array.isArray(finishGates) || finishGates.length > 2 || finishGates.some(gate => !['review', 'merge'].includes(gate))) {
          fail('INVALID', 'Invalid finish gates');
        }
        const required = new Set(startGates);
        const finish = new Set(['acceptance', ...finishGates]);
        if (riskLevel === 'elevated') { required.add('safety'); required.add('approval'); }
        db.prepare(`INSERT INTO ac_task(task_id,project_id,parent_task_id,revision,objective,assignee_agent_id,memory_mode,risk_level,
          acceptance_ref,config_version,capability_ceiling_ref,state,created_by,created_at) VALUES(?,?,?,1,?,?,?,?,?,?,?,'draft',?,?)`)
          .run(taskId, projectId, task.parent_task_id, task.objective, task.assignee_agent_id, memoryMode, riskLevel,
            task.acceptance_ref, configVersion, task.capability_ceiling_ref, id, now());
        for (const gate of required) db.prepare("INSERT INTO ac_task_gate(task_id,gate,phase) VALUES(?,?,'start')").run(taskId, gate);
        for (const gate of finish) db.prepare("INSERT INTO ac_task_gate(task_id,gate,phase) VALUES(?,?,'finish')").run(taskId, gate);
        const created = requireTask(taskId);
        event(created, 'task_created', id, {}, 0);
        return taskView(created);
      });
    },
    getTask(actor, { taskId }) {
      const task = requireTask(taskId);
      who('read', actor, task);
      return { ...taskView(task), scheduling_blockers: blockers(task), event_watermark: watermark(taskId) };
    },
    listEvents(actor, { taskId, after = 0 }) {
      const task = requireTask(taskId);
      who('events', actor, task);
      if (!Number.isSafeInteger(after) || after < 0) fail('INVALID', 'Invalid event cursor');
      return db.prepare('SELECT * FROM ac_task_event WHERE task_id=? AND seq>? ORDER BY seq LIMIT 200')
        .all(taskId, after).map(item => ({ ...item, details: parse(item.details) }));
    },
    addDependency(actor, { taskId, expectedRevision, predecessorId, requiredArtifacts }) {
      return tx(() => {
        const task = requireTask(taskId);
        const id = who('dependency', actor, task);
        version(task, expectedRevision);
        if (!['draft', 'blocked', 'ready'].includes(task.state)) fail('STATE', 'Dependencies can only be changed before a lease');
        const predecessor = requireTask(predecessorId);
        who('read', actor, predecessor);
        if (predecessor.project_id !== task.project_id) fail('DENIED', 'Dependencies must be within the project');
        const already = db.prepare('SELECT required_artifacts FROM ac_task_dependency WHERE predecessor_id=? AND successor_id=?').get(predecessorId, taskId);
        const artifacts = toJson(refs(requiredArtifacts));
        if (already?.required_artifacts === artifacts) return taskView(task);
        if (already) fail('CONFLICT', 'Dependency exists with different artifact requirements');
        const cycle = db.prepare(`WITH RECURSIVE descendants(id) AS (SELECT ? UNION
          SELECT d.successor_id FROM ac_task_dependency d JOIN descendants p ON p.id=d.predecessor_id)
          SELECT 1 FROM descendants WHERE id=?`).get(taskId, predecessorId);
        if (cycle) fail('CYCLE', 'Task dependency would create a cycle');
        db.prepare('INSERT INTO ac_task_dependency VALUES(?,?,?)').run(predecessorId, taskId, artifacts);
        return taskView(refresh(mutate(task, {}, 'dependency_added', id, { predecessorId, requiredArtifacts: parse(artifacts) }), id));
      });
    },
    schedule(actor, { taskId, expectedRevision, eligibleAt, reason }) {
      return tx(() => {
        const task = requireTask(taskId);
        const id = who('set_schedule', actor, task);
        version(task, expectedRevision);
        if (!['draft', 'blocked', 'ready', 'paused', 'unknown'].includes(task.state)) fail('STATE', 'Task schedule cannot be changed in this state');
        if (!Number.isSafeInteger(eligibleAt) || eligibleAt < 0) fail('INVALID', 'Invalid schedule timestamp');
        const why = text(reason, 'schedule reason', 512);
        if (task.next_eligible_at === eligibleAt) return taskView(task);
        return taskView(refresh(mutate(task, { next_eligible_at: eligibleAt }, 'task_scheduled', id, { eligibleAt, reason: why }), id));
      });
    },
    scanDue(actor, { projectId, limit = 20, offset = 0 }) {
      objectId(projectId, 'project ID');
      if (!positive(limit) || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) fail('INVALID', 'Invalid scheduler page');
      who('scan_due', actor, null, { projectId });
      if (stopped()) return { tasks: [], nextOffset: null };
      const candidates = db.prepare(`SELECT * FROM ac_task WHERE project_id=? AND next_eligible_at<=?
        AND state IN ('draft','blocked','ready') ORDER BY next_eligible_at,task_id LIMIT ? OFFSET ?`)
        .all(projectId, now(), limit + 1, offset);
      const tasks = candidates.slice(0, limit)
        .filter(task => authorize({ action: 'schedule', actor, task: taskView(task) }) === true && blockers(task).length === 0)
        .map(task => ({ taskId: task.task_id, revision: task.revision, state: task.state, nextEligibleAt: task.next_eligible_at }));
      return { tasks, nextOffset: candidates.length > limit ? offset + limit : null };
    },
    refreshReadiness(actor, { taskId, expectedRevision }) {
      return tx(() => {
        const task = requireTask(taskId);
        const id = who('schedule', actor, task);
        version(task, expectedRevision);
        return taskView(refresh(task, id));
      });
    },
    decideGate(actor, { taskId, expectedRevision, gate, decision, evidenceRef }) {
      return tx(() => {
        const task = requireTask(taskId);
        const id = who(`gate:${gate}`, actor, task);
        version(task, expectedRevision);
        if (!TASK_GATE_TYPES.includes(gate) || !['approved', 'rejected', 'revoked'].includes(decision)) fail('INVALID', 'Invalid Gate decision');
        const rule = db.prepare('SELECT * FROM ac_task_gate WHERE task_id=? AND gate=?').get(taskId, gate);
        if (!rule) fail('STATE', 'Gate is not required by the task');
        if (rule.phase === 'finish') {
          if (id === task.assignee_agent_id || db.prepare('SELECT 1 FROM ac_task_attempt WHERE task_id=? AND agent_id=?').get(taskId, id)) {
            fail('INDEPENDENCE', 'A task implementer cannot decide its acceptance');
          }
          if (task.state !== 'waiting_review' && !(task.state === 'completed' && decision === 'revoked')) fail('STATE', 'No current work is awaiting acceptance');
          if (decision === 'approved') {
            if (blockers(task).length) fail('GATE', 'A dependency or start Gate failed');
            const earlier = gates(taskId).filter(item => item.phase === 'finish' && finishGateOrder.indexOf(item.gate) < finishGateOrder.indexOf(gate));
            if (earlier.some(item => !approvedGate(task, item) || item.attempt_id !== task.current_attempt_id)) {
              fail('GATE', 'An earlier finish Gate is unverified');
            }
            checkRecovery(taskId);
          }
        }
        const ref = text(evidenceRef, 'Gate evidence reference', 512);
        checkEvidence('gate', { actor, task: taskView(task), gate, decision, evidenceRef: ref });
        const attemptId = rule.phase === 'finish' ? task.current_attempt_id : null;
        db.prepare(`UPDATE ac_task_gate SET decision=?,evidence_ref=?,decided_by=?,attempt_id=?,attested_revision=?,attested_attempt_id=?
          WHERE task_id=? AND gate=?`).run(decision, ref, id, attemptId, task.revision, task.current_attempt_id, taskId, gate);
        const patch = {};
        let invalidated = [];
        if (rule.phase === 'finish') {
          const rules = gates(taskId).filter(item => item.phase === 'finish');
          const later = rules.filter(item => item.decision === 'approved' && finishGateOrder.indexOf(item.gate) > finishGateOrder.indexOf(gate));
          for (const item of later) db.prepare("UPDATE ac_task_gate SET decision='revoked' WHERE task_id=? AND gate=?").run(taskId, item.gate);
          invalidated = later.map(item => item.gate);
          if (decision === 'approved' && !invalidated.length && rules.every(item => approvedGate(task, item) && item.attempt_id === task.current_attempt_id)) {
            patch.state = 'completed';
          } else if (task.state === 'completed') {
            patch.state = 'waiting_review';
          }
        }
        if (rule.phase === 'start' && decision !== 'approved') {
          if (['leased', 'running', 'pausing'].includes(task.state)) {
            expire(getAttempt(task.current_attempt_id), 'start_gate_revoked');
            Object.assign(patch, { state: 'unknown', fence: task.fence + 1 });
          } else if (['completed', 'waiting_review'].includes(task.state)) {
            invalidated = gates(taskId).filter(item => item.phase === 'finish' && item.decision === 'approved').map(item => item.gate);
            db.prepare("UPDATE ac_task_gate SET decision='revoked' WHERE task_id=? AND phase='finish' AND decision='approved'").run(taskId);
            patch.state = 'waiting_review';
          }
        }
        const next = refresh(mutate(task, patch, 'gate_decided', id, { gate, decision, attemptId, invalidated }), id);
        if (task.state !== next.state) refreshDependents(taskId, id);
        return taskView(next);
      });
    },
    lease(actor, { taskId, expectedRevision, runtimeId, adapterVersion, leaseMs = 60_000, nextAgentId, presetId, roleId }) {
      return tx(() => {
        available();
        const task = requireTask(taskId);
        const id = who('lease', actor, task);
        version(task, expectedRevision);
        const at = now();
        if (!positive(leaseMs) || leaseMs > 3_600_000 || !Number.isSafeInteger(at + leaseMs)) fail('INVALID', 'Invalid lease duration');
        const prior = getAttempt(task.current_attempt_id);
        const agentId = nextAgentId === undefined ? task.assignee_agent_id : objectId(nextAgentId, 'new assignee');
        let recovered = null;
        if (prior) {
          const recoverable = ['paused', 'unknown'].includes(task.state) ||
            (['leased', 'running'].includes(task.state) && prior.lease_until <= at);
          if (!recoverable) fail('STATE', 'Task is not available for recovery');
          who('handoff', actor, task, { agentId });
          checkRecovery(taskId);
          if (prior.started_at !== null || task.current_checkpoint_id !== null) {
            recovered = checkpointFor(task, actor, 'recover_execution');
          } else if (prior.recovered_checkpoint_id !== null) {
            recovered = checkpointFor(task, actor, 'recover_execution', prior);
          }
        } else if (task.state !== 'ready') fail('STATE', 'Task is not ready');
        if (!prior && agentId !== task.assignee_agent_id) fail('DENIED', 'Initial lease must use the assigned agent');
        if (blockers({ ...task, assignee_agent_id: agentId }).length) fail('GATE', 'Task cannot be dispatched with current prerequisites');
        if ((presetId === undefined) !== (roleId === undefined)) fail('INVALID', 'Preset and role must be supplied together');
        if (presetId !== undefined) {
          objectId(presetId, 'preset ID');
          objectId(roleId, 'role ID');
        }
        const selectedRuntime = objectId(runtimeId, 'runtime ID');
        who('attempt_config', actor, task, { agentId, runtimeId: selectedRuntime, presetId, roleId });
        const attemptId = randomUUID();
        const fence = task.fence + 1;
        if (prior) expire(prior, 'superseded');
        db.prepare(`INSERT INTO ac_task_attempt(attempt_id,task_id,task_revision,agent_id,runtime_id,adapter_version,config_version,
          preset_id,role_id,fence,leased_at,lease_until,recovered_checkpoint_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(attemptId, taskId, task.revision + 1, agentId, selectedRuntime, text(adapterVersion, 'adapter version', 128),
            task.config_version, presetId ?? null, roleId ?? null, fence, at, at + leaseMs, recovered?.checkpoint_id ?? null);
        const next = mutate(task, { state: 'leased', assignee_agent_id: agentId, current_attempt_id: attemptId,
          current_checkpoint_id: null, fence, blocked_reason: null }, prior ? 'task_handoff' : 'attempt_leased', id,
        { attemptId, priorAttemptId: prior?.attempt_id ?? null, checkpointId: recovered?.checkpoint_id ?? null, fence });
        const savedAttempt = { ...getAttempt(attemptId) };
        if (onLease({ actor, task: taskView(next), attempt: savedAttempt }) !== true) fail('ATTEMPT_CONFIG', 'Runtime configuration could not be pinned');
        return { task: taskView(next), attempt: savedAttempt };
      });
    },
    readHandoffCheckpoint(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        who('recovery_checkpoint', actor, task, { attemptId: args.attemptId, fence: args.fence });
        const attempt = requireLive(task, args, ['leased']);
        if (!attempt.recovered_checkpoint_id) return null;
        checkRecovery(task.task_id);
        const checkpoint = checkpointFor(task, actor, 'recover_execution', attempt);
        const current = captureExecutionLedger ? captureExecutionLedger(task.task_id) : null;
        return { checkpointId: checkpoint.checkpoint_id, checkpointHash: checkpoint.digest,
          snapshot: checkpointView(checkpoint), currentLedger: current, sendEligible: false };
      });
    },
    start(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('start', actor, task);
        version(task, args.expectedRevision);
        const attempt = requireLive(task, args, ['leased']);
        if (attempt.recovered_checkpoint_id) {
          checkRecovery(task.task_id);
          checkpointFor(task, actor, 'recover_execution', attempt);
        }
        db.prepare('UPDATE ac_task_attempt SET started_at=? WHERE attempt_id=?').run(now(), attempt.attempt_id);
        return taskView(mutate(task, { state: 'running' }, 'attempt_started', id, { attemptId: attempt.attempt_id }));
      });
    },
    renewLease(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('renew_lease', actor, task);
        const attempt = requireLive(task, args);
        const at = now();
        if (!positive(args.leaseMs) || args.leaseMs > 3_600_000 || !Number.isSafeInteger(at + args.leaseMs)) fail('INVALID', 'Invalid lease duration');
        const leaseUntil = Math.max(attempt.lease_until, at + args.leaseMs);
        db.prepare('UPDATE ac_task_attempt SET lease_until=? WHERE attempt_id=?').run(leaseUntil, attempt.attempt_id);
        event(task, 'lease_renewed', id, { attemptId: attempt.attempt_id, leaseUntil });
        return { leaseUntil };
      });
    },
    prepareExecutionCheckpoint(actor, args) {
      return tx(() => {
        const { snapshot } = captureCheckpoint(actor, args);
        return { snapshot, checkpointHash: hash(snapshot) };
      });
    },
    saveExecutionCheckpoint(actor, args) {
      return tx(() => {
        const { task, id, snapshot } = captureCheckpoint(actor, args);
        const checkpointHash = hash(snapshot);
        if (args.checkpointHash !== undefined && args.checkpointHash !== checkpointHash) {
          fail('CHECKPOINT_STALE', 'Execution checkpoint references changed');
        }
        checkEvidence('save_execution', { actor, task: taskView(task), checkpoint: snapshot });
        const checkpointId = randomUUID();
        db.prepare(`INSERT INTO ac_execution_checkpoint(checkpoint_id,task_id,attempt_id,event_watermark,
          artifact_refs,recovery_ref,digest,created_at,execution_json) VALUES(?,?,?,?,?,?,?,?,?)`)
          .run(checkpointId, task.task_id, snapshot.attemptId, snapshot.eventWatermark, toJson(snapshot.artifactRefs),
            snapshot.recoveryRef, checkpointHash, now(), snapshot.execution ? toJson(snapshot.execution) : null);
        const next = mutate(task, { current_checkpoint_id: checkpointId }, 'execution_checkpoint_saved', id, { checkpointId, eventWatermark: snapshot.eventWatermark });
        return { checkpointId, checkpointHash, task: taskView(next) };
      });
    },
    verifyContextExecution(actor, args) {
      const verify = () => {
        const task = requireTask(args.taskId);
        who('context_execution', actor, task);
        requireLive(task, args, ['running']);
        if (task.current_checkpoint_id !== args.checkpointId) fail('CHECKPOINT_STALE', 'Context uses a stale execution checkpoint');
        checkRecovery(task.task_id);
        const cp = checkpointFor(task, actor, 'context_execution');
        if (cp.digest !== args.checkpointHash) fail('INTEGRITY', 'Execution checkpoint hash does not match');
        return true;
      };
      if (db.isTransaction) return verify();
      db.exec('BEGIN');
      try {
        const result = verify();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    requestPause(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('pause', actor, task);
        version(task, args.expectedRevision);
        const attempt = requireLive(task, args, ['running']);
        const reason = text(args.reason, 'pause reason', 512);
        return taskView(mutate(task, { state: 'pausing' }, 'pause_requested', id, { attemptId: attempt.attempt_id, reason }));
      });
    },
    pause(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('pause', actor, task);
        version(task, args.expectedRevision);
        const attempt = getAttempt(args.attemptId);
        if (!attempt || task.current_attempt_id !== attempt.attempt_id || attempt.task_id !== task.task_id ||
            task.fence !== args.fence || attempt.fence !== args.fence || attempt.ended_at !== null ||
            !['leased', 'pausing'].includes(task.state)) fail('STALE_ATTEMPT', 'Attempt is not awaiting a pause');
        if (attempt.started_at !== null) {
          checkpointFor(task, actor, 'pause_execution');
          const evidenceRef = text(args.runtimeEvidenceRef, 'runtime stop evidence', 512);
          if (verifyRuntimePause({ actor, task: taskView(task), attempt: { ...attempt }, evidenceRef }) !== true) {
            fail('EVIDENCE', 'Runtime stop has not been verified');
          }
        }
        expire(attempt, 'paused');
        return taskView(mutate(task, { state: 'paused', fence: task.fence + 1 }, 'task_paused', id, { attemptId: attempt.attempt_id }));
      });
    },
    markAttemptUnknown(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('attempt_unknown', actor, task);
        version(task, args.expectedRevision);
        const attempt = getAttempt(args.attemptId);
        if (!attempt || task.current_attempt_id !== attempt.attempt_id || attempt.task_id !== task.task_id ||
            task.fence !== args.fence || attempt.fence !== args.fence || attempt.ended_at !== null ||
            !['leased', 'running', 'pausing'].includes(task.state)) fail('STALE_ATTEMPT', 'Attempt is no longer current');
        const reason = text(args.reason, 'observation reason', 512);
        expire(attempt, 'state_unverified');
        return taskView(mutate(task, { state: 'unknown', fence: task.fence + 1 }, 'attempt_state_unknown', id, {
          attemptId: attempt.attempt_id, reason,
        }));
      });
    },
    cancel(actor, { taskId, expectedRevision, reason }) {
      return tx(() => {
        const task = requireTask(taskId);
        const id = who('cancel', actor, task);
        version(task, expectedRevision);
        if (settled.has(task.state)) fail('STATE', 'Task has a final disposition');
        const why = text(reason, 'cancellation reason', 512);
        const attempt = getAttempt(task.current_attempt_id);
        if (attempt) expire(attempt, 'cancelled');
        const pending = recoveryBlockers(taskId);
        if (!Array.isArray(pending)) fail('RECOVERY_UNAVAILABLE', 'External action reconciliation is unavailable');
        const result = mutate(task, { state: 'cancelled', fence: task.fence + 1 }, 'task_cancelled', id, {
          reason: why, requiresReconciliation: pending.length > 0,
        });
        refreshDependents(taskId, id);
        return { task: taskView(result), requiresReconciliation: pending.length > 0 };
      });
    },
    submitForReview(actor, args) {
      return tx(() => {
        const task = requireTask(args.taskId);
        const id = who('submit', actor, task);
        version(task, args.expectedRevision);
        const attempt = requireLive(task, args, ['running']);
        const artifacts = refs(args.artifactRefs);
        if (!artifacts.length) fail('INVALID', 'Review requires at least one artifact reference');
        checkRecovery(task.task_id);
        checkEvidence('submit', { actor, task: taskView(task), attempt: { ...attempt }, artifactRefs: artifacts });
        expire(attempt, 'submitted');
        return taskView(mutate(task, { state: 'waiting_review', fence: task.fence + 1, result_artifacts: toJson(artifacts) },
          'review_requested', id, { attemptId: attempt.attempt_id, artifactRefs: artifacts }));
      });
    },
    /** Apply the quarantine in the transaction that records the incident. */
    applyTaskQuarantine({ actor, taskId, incidentId, signal, state, stillQuarantined }) {
      if (!db.isTransaction) fail('STATE', 'Incident fencing requires a committed audit transaction');
      const principal = actorId(actor);
      const task = requireTask(taskId);
      const details = { incidentId, signal, stillQuarantined };
      if (state === 'quarantined' && ['leased', 'running', 'pausing'].includes(task.state)) {
        expire(getAttempt(task.current_attempt_id), 'security_quarantine');
        mutate(task, { state: 'unknown', fence: task.fence + 1, blocked_reason: 'security_quarantine' },
          'security_incident_reported', principal, details);
      } else {
        event(task, state === 'quarantined' ? 'security_incident_reported' : 'security_incident_cleared', principal, details);
        const current = !stillQuarantined && task.blocked_reason === 'security_quarantine' && task.state === 'unknown'
          ? mutate(task, { blocked_reason: null }, 'quarantine_restriction_cleared', principal, details) : task;
        refresh(current, principal);
      }
      refreshDependents(taskId, principal);
    },
    /** Apply the operating restriction in the transaction that records the mode change. */
    applyOperatingMode({ actor, mode }) {
      if (!db.isTransaction) fail('STATE', 'Operating mode must be recorded atomically');
      const principal = actorId(actor);
      const dispatchable = mode === 'normal' || mode === 'efficiency';
      if (!dispatchable) {
        const running = db.prepare("SELECT * FROM ac_task WHERE state IN ('leased','running','pausing')").all();
        for (const task of running) {
          const attempt = getAttempt(task.current_attempt_id);
          expire(attempt, 'operating_mode');
          mutate(task, { state: 'unknown', fence: task.fence + 1, blocked_reason: 'operating_mode' },
            'attempt_fenced_by_mode', principal, { attemptId: attempt.attempt_id, mode });
        }
      }
      const pending = db.prepare("SELECT * FROM ac_task WHERE state IN ('ready','blocked')").all();
      for (const task of pending) refresh(task, principal);
    },
    emergencyStop(actor, { reason }) {
      return tx(() => {
        const id = who('emergency_stop', actor, null);
        const why = text(reason, 'emergency reason', 512);
        db.prepare('UPDATE ac_task_control SET stopped=1 WHERE singleton=1').run();
        db.prepare('INSERT INTO ac_task_control_event(action,actor_id,reason,at) VALUES(?,?,?,?)').run('emergency_stop', id, why, now());
        const tasks = db.prepare("SELECT * FROM ac_task WHERE state IN ('leased','running','pausing','ready')").all();
        for (const task of tasks) {
          if (task.state === 'ready') { refresh(task, id); continue; }
          const attempt = getAttempt(task.current_attempt_id);
          expire(attempt, 'emergency_stop');
          mutate(task, { state: 'unknown', fence: task.fence + 1, blocked_reason: 'emergency_stop' }, 'emergency_stopped', id, { reason: why });
        }
        return { stopped: true, affected: tasks.length };
      });
    },
    clearEmergency(actor, { reason }) {
      return tx(() => {
        const id = who('clear_emergency_stop', actor, null);
        const why = text(reason, 'reason', 512);
        db.prepare('UPDATE ac_task_control SET stopped=0 WHERE singleton=1').run();
        db.prepare('INSERT INTO ac_task_control_event(action,actor_id,reason,at) VALUES(?,?,?,?)').run('clear_emergency_stop', id, why, now());
        for (const task of db.prepare("SELECT * FROM ac_task WHERE state='blocked'").all()) refresh(task, id);
        return { stopped: false };
      });
    },
    hasMergeGate(taskId) {
      return gates(taskId).some(gate => gate.gate === 'merge');
    },
    isSubmittedPatchCurrent({ projectId, taskId, attemptId, agentId, fence, patchId }, { requireAccepted = false } = {}) {
      const task = row(taskId);
      const attempt = getAttempt(attemptId);
      if (!task || !attempt || task.project_id !== projectId || task.state !== 'waiting_review' || task.current_attempt_id !== attemptId ||
          task.fence !== fence + 1 || attempt.task_id !== taskId || attempt.agent_id !== agentId ||
          attempt.fence !== fence || attempt.end_reason !== 'submitted' || !parse(task.result_artifacts).includes(patchId) || blockers(task).length) return false;
      const pending = recoveryBlockers(taskId);
      if (!Array.isArray(pending) || pending.length) return false;
      if (!requireAccepted) return true;
      const required = gates(taskId).filter(gate => gate.phase === 'finish' && gate.gate !== 'merge');
      return required.every(gate => approvedGate(task, gate) && gate.attempt_id === attemptId);
    },
    verifyLiveAttempt(input) { return live(input, input.requireRunning ? ['running'] : undefined) !== null; },
    liveAttempt(input) {
      const attempt = getAttempt(input.attemptId);
      if (!attempt) return null;
      const current = live({ ...input, fence: input.fence ?? attempt.fence }, input.requireRunning ? ['running'] : undefined);
      return current ? { ...current } : null;
    },
    hasAttempt({ attemptId, taskId, agentId }) {
      const attempt = getAttempt(attemptId);
      return !!attempt && attempt.task_id === taskId && attempt.agent_id === agentId;
    },
    /** Only call while an external ledger mutation holds the same DB transaction. */
    appendExternalEvent(input) {
      if (!db.isTransaction) fail('STATE', 'External event must be part of its ledger transaction');
      const task = requireTask(input.taskId);
      if (input.projectId !== task.project_id || (settled.has(task.state) && input.type === 'action.dispatched')) {
        fail('STATE', 'External event does not match an actionable task');
      }
      const details = { intentId: input.intentId, dispatchId: input.dispatchId ?? null, approvalId: input.approvalId ?? null,
        state: input.state ?? null, attemptId: input.attemptId ?? null, fence: input.fence ?? null,
        ...(input.reasonHash ? { reasonHash: input.reasonHash } : {}) };
      return event(task, text(input.type, 'event type', 128), input.actorId ? actorId({ principal_id: input.actorId }) : 'action-ledger', details);
    },
  });
}
