import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { types } from 'node:util';

const VERSION = 1;
const SCAN_LIMIT = 200;
const PAGE_LIMIT = 100;
const CONTEXT_PAGE_LIMIT = 50;
const CONTEXT_PHASES = new Set(['retrieved', 'prepared', 'handed_to_transport', 'provider_confirmed']);
const CURSOR_PAYLOAD_BYTES = 129;
const CURSOR_LENGTH = Math.ceil((12 + CURSOR_PAYLOAD_BYTES + 16) * 4 / 3);
const BLOCKERS = new Set(['emergency_stop', 'dependency', 'start_gate', 'assignee_policy', 'not_due', 'operating_mode', 'security_quarantine']);
const LEDGER_TABLES = ['ac_action_intents', 'ac_action_dispatches', 'ac_action_observations', 'ac_action_approvals'];
const TASK_COLUMNS = `task_id,project_id,revision,state,assignee_agent_id,memory_mode,risk_level,
  config_version,blocked_reason,current_attempt_id,current_checkpoint_id,fence,created_at`;

export class ConsoleError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConsoleError';
    this.code = code;
  }
}

function fail(code, message) {
  throw new ConsoleError(code, message);
}

function identifier(value, name) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)) {
    fail('INVALID', `Invalid ${name}`);
  }
  return value;
}

function integer(value, name, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail('INVALID', `Invalid ${name}`);
  }
  return value;
}

function contextId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) {
    fail('INVALID', 'Invalid context reference identity');
  }
  return value;
}

function contextHash(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('INVALID', 'Invalid context reference hash');
  return value;
}

function authorizeRead(authorize, context) {
  let result;
  try {
    result = authorize(Object.freeze(context));
    if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
  } catch {
    return false;
  }
  return result === true;
}

function needAccess(allowed) {
  if (!allowed) fail('UNAVAILABLE', 'Console view is unavailable');
}

/** Read one committed SQLite snapshot per call. This API does not join caller writes. */
function snapshot(db, callback) {
  if (db.isTransaction) fail('CONSOLE_TRANSACTION', 'Console requires its own read transaction');
  db.exec('BEGIN DEFERRED');
  try {
    const view = callback();
    db.exec('COMMIT');
    return view;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function viewTask(task) {
  const { blocked_reason: reason, ...fields } = task;
  const tokens = reason?.split(',') ?? [];
  return {
    ...fields,
    recorded_blockers: tokens.filter(token => BLOCKERS.has(token)),
    recorded_blockers_complete: tokens.every(token => BLOCKERS.has(token)),
  };
}

function unmeasured() {
  return {
    cost: { status: 'unknown', total: null, currency: null, reason: 'cost_source_unavailable' },
    actual_memory_usage: { status: 'unknown', references: null, reason: 'invocation_source_unavailable' },
  };
}

function freshness(asOf, eventWatermark) {
  return { source: 'task_events', projection_version: VERSION, generated_at: asOf,
    event_watermark: eventWatermark, validity: 'as_of_snapshot' };
}

function cursorCodec() {
  const key = randomBytes(32);
  const aad = (principalId, projectId) => JSON.stringify([VERSION, principalId, projectId]);
  return {
    encode(taskId, principalId, projectId) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(aad(principalId, projectId)));
      const task = Buffer.from(taskId, 'utf8');
      const payload = Buffer.alloc(CURSOR_PAYLOAD_BYTES);
      payload[0] = task.length;
      task.copy(payload, 1);
      const data = Buffer.concat([cipher.update(payload), cipher.final()]);
      return Buffer.concat([iv, data, cipher.getAuthTag()]).toString('base64url');
    },
    decode(cursor, principalId, projectId) {
      if (typeof cursor !== 'string' || cursor.length !== CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) {
        fail('INVALID_CURSOR', 'Invalid console cursor');
      }
      try {
        const bytes = Buffer.from(cursor, 'base64url');
        if (bytes.toString('base64url') !== cursor) fail('INVALID_CURSOR', 'Invalid console cursor');
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAAD(Buffer.from(aad(principalId, projectId)));
        decipher.setAuthTag(bytes.subarray(-16));
        const payload = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
        const taskId = payload.subarray(1, 1 + payload[0]).toString('utf8');
        return identifier(taskId, 'cursor task ID');
      } catch {
        fail('INVALID_CURSOR', 'Invalid console cursor');
      }
    },
  };
}

/**
 * Trusted host projection. Callbacks must be synchronous and read-only. For SQLite-based
 * ACLs, query the supplied database connection inside the callback to share the snapshot.
 * The project listing and each task row have separate authorization checks. Exact task
 * reads include the project ID for policy evaluation. Ledger status requires `readActions`.
 * inspectScheduling may read the orchestrator's current scheduling_blockers in the snapshot.
 */
export function createConsoleService(db, { authorize = () => false, inspectScheduling, inspectContextUsage,
  inspectContextReferences, inspectUsage, clock = Date.now } = {}) {
  if (typeof authorize !== 'function' || typeof clock !== 'function' ||
      [inspectScheduling, inspectContextUsage, inspectContextReferences, inspectUsage].some(hook => hook !== undefined && typeof hook !== 'function')) {
    fail('INVALID', 'Invalid console hooks');
  }
  const cursor = cursorCodec();
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const now = () => integer(clock(), 'console clock');
  const canRead = (action, actor, projectId, task) => authorizeRead(authorize, {
    action, actor, projectId, ...(task && { task: Object.freeze(viewTask(task)) }),
  });
  const taskEvents = taskId => get('SELECT COUNT(*) AS count, MAX(seq) AS watermark FROM main.ac_task_event WHERE task_id=?', taskId);
  const eventWatermark = taskId => get('SELECT MAX(seq) AS watermark FROM main.ac_task_event WHERE task_id=?', taskId).watermark;
  const taskCount = (sql, taskId) => get(sql, taskId).count;

  function scheduling(actor, projectId, task) {
    const unknown = { status: 'unknown', blockers: null };
    if (!inspectScheduling) return unknown;
    try {
      const blockers = inspectScheduling({ actor, projectId, taskId: task.task_id });
      if (types.isPromise(blockers)) Promise.prototype.catch.call(blockers, () => {});
      if (!Array.isArray(blockers) || blockers.length > BLOCKERS.size ||
          Array.from(blockers).some(blocker => !BLOCKERS.has(blocker))) return unknown;
      return { status: 'observed', blockers: [...new Set(blockers)] };
    } catch {
      return unknown;
    }
  }

  function usageObservation(actor, projectId, taskId) {
    if (!inspectUsage) return unmeasured().cost;
    try {
      const report = inspectUsage({ actor, projectId, rootTaskId: taskId });
      if (types.isPromise(report)) Promise.prototype.catch.call(report, () => {});
      if (!report || !['unknown', 'recorded'].includes(report.costStatus) || !Number.isSafeInteger(report.records) || report.records < 1 ||
          !Number.isSafeInteger(report.unknownCostRecords) || report.unknownCostRecords < 0 || report.unknownCostRecords > report.records) {
        return unmeasured().cost;
      }
      const known = Object.entries(report.knownMicrosByCurrency ?? {});
      if (known.length > 32 || known.some(([currency, amount]) => !/^[A-Z]{3}$/.test(currency) ||
          typeof amount !== 'string' || !/^\d{1,30}$/.test(amount))) return unmeasured().cost;
      return { status: report.costStatus, records: report.records, unknown_records: report.unknownCostRecords,
        known_micros_by_currency: Object.fromEntries(known) };
    } catch {
      return unmeasured().cost;
    }
  }

  function contextObservation(actor, projectId, taskId) {
    if (!inspectContextUsage) return unmeasured().actual_memory_usage;
    try {
      const observation = inspectContextUsage({ actor, projectId, taskId });
      if (types.isPromise(observation)) Promise.prototype.catch.call(observation, () => {});
      if (!observation || observation.status !== 'observed' || !Number.isSafeInteger(observation.watermark) || observation.watermark < 1) {
        return unmeasured().actual_memory_usage;
      }
      const phases = ['retrieved', 'prepared', 'handed_to_transport', 'provider_confirmed'];
      const counts = Object.fromEntries(phases.map(phase => [phase, observation.invocation_counts?.[phase]]));
      if (Object.values(counts).some(count => !Number.isSafeInteger(count) || count < 0)) return unmeasured().actual_memory_usage;
      return { status: 'observed', watermark: observation.watermark, invocation_counts: counts };
    } catch {
      return unmeasured().actual_memory_usage;
    }
  }

  function contextReferences(actor, projectId, task, after, asOf) {
    const unavailable = { status: 'unavailable', entries: null, next_after_seq: null };
    if (!inspectContextReferences || !canRead('readContextUsage', actor, projectId, task)) return unavailable;
    try {
      const rows = inspectContextReferences({ actor, projectId, taskId: task.task_id, after });
      if (types.isPromise(rows)) Promise.prototype.catch.call(rows, () => {});
      if (!Array.isArray(rows) || rows.length > CONTEXT_PAGE_LIMIT) return unavailable;
      let previous = after;
      const entries = Array.from(rows, row => {
        const seq = integer(row.seq, 'context sequence', previous + 1);
        previous = seq;
        if (!CONTEXT_PHASES.has(row.phase) || !Array.isArray(row.references) || row.references.length > 64) {
          fail('INVALID', 'Invalid context reference observation');
        }
        return { seq, attempt_id: contextId(row.attempt_id), invocation_id: contextId(row.invocation_id),
          phase: row.phase, at: integer(row.at, 'context observation time'),
          references: Array.from(row.references, ref => ({ memoryId: contextId(ref.memoryId),
            revision: integer(ref.revision, 'memory revision', 1), contentHash: contextHash(ref.contentHash),
            ...(row.phase === 'retrieved' ? {} : { messageId: contextId(ref.messageId), messageHash: contextHash(ref.messageHash) }),
          })) };
      });
      return { status: 'observed', entries,
        next_after_seq: rows.length === CONTEXT_PAGE_LIMIT ? previous : null,
        freshness: { source: 'context_usage_observations', generated_at: asOf, validity: 'authorized_at_read' } };
    } catch {
      return unavailable;
    }
  }

  function actions(projectId, taskId, asOf) {
    const tables = get(`SELECT COUNT(*) AS count FROM main.sqlite_schema WHERE type='table'
      AND name IN (${LEDGER_TABLES.map(() => '?').join(',')})`, ...LEDGER_TABLES).count;
    if (tables === 0) return { status: 'unknown', requires_reconciliation: null, counts: null, approvals: null };
    if (tables !== LEDGER_TABLES.length) fail('CONSOLE_INTEGRITY', 'Action ledger tables are incomplete');
    const counts = { unknown: 0, pending: 0, partial: 0, postexecution_failed: 0 };
    for (const result of all(`SELECT COALESCE(o.state,'unknown') AS state, COUNT(*) AS count
      FROM main.ac_action_intents i
      JOIN main.ac_action_dispatches d ON d.dispatch_seq=(
        SELECT MAX(latest.dispatch_seq) FROM main.ac_action_dispatches latest WHERE latest.intent_id=i.intent_id)
      LEFT JOIN main.ac_action_observations o ON o.observation_seq=(
        SELECT MAX(latest.observation_seq) FROM main.ac_action_observations latest WHERE latest.dispatch_id=d.dispatch_id)
      WHERE i.project_id=? AND i.task_id=?
        AND (o.state IS NULL OR o.state IN ('pending','partial','postexecution_failed'))
      GROUP BY COALESCE(o.state,'unknown')`, projectId, taskId)) {
      counts[result.state] = result.count;
    }
    const approvals = get(`SELECT COUNT(*) FILTER (WHERE a.approved_at IS NULL) AS pending,
      COUNT(*) FILTER (WHERE a.approved_at IS NOT NULL) AS approved_unconsumed
      FROM main.ac_action_intents i JOIN main.ac_action_approvals a ON a.intent_id=i.intent_id
      WHERE i.project_id=? AND i.task_id=? AND a.expires_at>? AND a.revoked_at IS NULL AND a.consumed_at IS NULL`, projectId, taskId, asOf);
    return { status: 'observed', requires_reconciliation: Object.values(counts).some(count => count > 0),
      counts, approvals: { ...approvals } };
  }

  return Object.freeze({
    listTasks(actor, { projectId, afterTaskId, cursor: token, limit = 25 } = {}) {
      const principalId = identifier(actor?.principal_id, 'principal ID');
      identifier(projectId, 'project ID');
      integer(limit, 'page limit', 1, PAGE_LIMIT);
      if (afterTaskId !== undefined && token !== undefined) fail('INVALID', 'Supply one pagination position');
      return snapshot(db, () => {
        needAccess(canRead('listTasks', actor, projectId));
        const after = token !== undefined ? cursor.decode(token, principalId, projectId)
          : afterTaskId === undefined ? '' : identifier(afterTaskId, 'task cursor');
        const asOf = now();
        const rows = all(`SELECT ${TASK_COLUMNS} FROM main.ac_task
          WHERE project_id=? AND task_id>? ORDER BY task_id LIMIT ?`, projectId, after, SCAN_LIMIT);
        const tasks = [];
        const byState = Object.create(null);
        let scanned = 0;
        let maxWatermark = null;
        for (const task of rows) {
          scanned++;
          if (!canRead('readTask', actor, projectId, task)) continue;
          const watermark = eventWatermark(task.task_id);
          if (watermark !== null && (maxWatermark === null || watermark > maxWatermark)) maxWatermark = watermark;
          tasks.push({ ...viewTask(task), event_watermark: watermark });
          byState[task.state] = (byState[task.state] ?? 0) + 1;
          if (tasks.length === limit) break;
        }
        return {
          project_id: projectId, tasks,
          page_counts: { tasks: tasks.length, by_state: { ...byState } },
          freshness: freshness(asOf, maxWatermark),
          // A full page may end exactly at the last row. Let the next read establish exhaustion.
          next_cursor: tasks.length === limit || scanned === SCAN_LIMIT
            ? cursor.encode(rows[scanned - 1].task_id, principalId, projectId) : null,
        };
      });
    },

    getTaskDetail(actor, { projectId, taskId, afterEventSeq = 0, afterContextSeq = 0, eventLimit = 50 } = {}) {
      identifier(actor?.principal_id, 'principal ID');
      identifier(projectId, 'project ID');
      identifier(taskId, 'task ID');
      integer(afterEventSeq, 'event cursor');
      integer(afterContextSeq, 'context cursor');
      integer(eventLimit, 'event limit', 1, PAGE_LIMIT);
      return snapshot(db, () => {
        const task = get(`SELECT ${TASK_COLUMNS} FROM main.ac_task WHERE project_id=? AND task_id=?`, projectId, taskId);
        needAccess(task && canRead('readTask', actor, projectId, task));
        const asOf = now();
        const attempt = get(`SELECT attempt_id,task_revision,agent_id,runtime_id,adapter_version,config_version,
          fence,leased_at,lease_until,started_at,ended_at
          FROM main.ac_task_attempt WHERE task_id=? AND attempt_id=?`, taskId, task.current_attempt_id);
        const checkpoint = get(`SELECT checkpoint_id,attempt_id,event_watermark,created_at
          FROM main.ac_execution_checkpoint WHERE task_id=? AND checkpoint_id=?`, taskId, task.current_checkpoint_id);
        const gates = all(`SELECT gate,phase,decision,attempt_id FROM main.ac_task_gate WHERE task_id=? ORDER BY gate`, taskId);
        const { count, watermark } = taskEvents(taskId);
        const events = all(`SELECT seq,type,expected_revision,task_revision,at FROM main.ac_task_event
          WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?`, taskId, afterEventSeq, eventLimit + 1);
        const next = events.length > eventLimit ? events[eventLimit - 1].seq : null;
        const actionsView = canRead('readActions', actor, projectId, task)
          ? actions(projectId, taskId, asOf)
          : { status: 'unavailable', requires_reconciliation: null, counts: null, approvals: null };
        const stopped = get('SELECT stopped FROM main.ac_task_control WHERE singleton=1')?.stopped;
        if (stopped !== 0 && stopped !== 1) fail('CONSOLE_INTEGRITY', 'Emergency stop state is unavailable');
        return {
          task: viewTask(task),
          freshness: freshness(asOf, watermark),
          dispatcher_stopped: stopped === 1,
          attempt: attempt ? { ...attempt, lease_time_status: attempt.ended_at !== null ? 'ended'
            : attempt.lease_until <= asOf ? 'expired' : 'unexpired' } : null,
          gates: gates.map(gate => ({ ...gate })),
          counts: {
            attempts: taskCount('SELECT COUNT(*) AS count FROM main.ac_task_attempt WHERE task_id=?', taskId),
            dependencies: taskCount('SELECT COUNT(*) AS count FROM main.ac_task_dependency WHERE successor_id=?', taskId),
            gates: gates.length,
            events: count,
          },
          events: { entries: events.slice(0, eventLimit).map(event => ({ ...event })), next_after_seq: next },
          scheduling: scheduling(actor, projectId, task),
          pending_actions: actionsView,
          execution_checkpoint: checkpoint ? { ...checkpoint, durability: 'persisted_locally', current_verification: 'unknown' } : null,
          cost: usageObservation(actor, projectId, taskId),
          actual_memory_usage: contextObservation(actor, projectId, taskId),
          memory_reference_page: contextReferences(actor, projectId, task, afterContextSeq, asOf),
        };
      });
    },
  });
}
