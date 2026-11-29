import { randomUUID } from 'node:crypto';
import { hash } from './core.mjs';

const token = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const digest = /^[a-f0-9]{64}$/;
const signals = new Set(['prompt_injection', 'unauthorized_disclosure', 'tool_policy_violation', 'runtime_integrity']);
function fail(code, message) { throw Object.assign(new Error(message), { code }); }
function fields(value, names) {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    fail('INVALID_SECURITY_EVENT', 'Expected a plain incident request');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const properties = Reflect.ownKeys(descriptors);
  if (properties.length !== names.length || properties.some(name => !names.includes(name) || !Object.hasOwn(descriptors[name], 'value'))) {
    fail('INVALID_SECURITY_EVENT', 'Unexpected or missing incident fields');
  }
  return Object.fromEntries(names.map(name => [name, descriptors[name].value]));
}

/** Store incident references and status. The original source stays in its authorized store. */
export function createTaskQuarantine(db, { authorize = () => false, verify = () => false, onChange = () => {}, clock = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_task_quarantine (
      incident_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES ac_task(task_id),
      signal TEXT NOT NULL, source_hash TEXT NOT NULL, evidence_ref TEXT NOT NULL, fingerprint TEXT NOT NULL,
      reported_by TEXT NOT NULL, report_key TEXT NOT NULL, reported_at INTEGER NOT NULL,
      cleared_by TEXT, cleared_at INTEGER, clearance_ref TEXT,
      UNIQUE (task_id,reported_by,report_key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_task_quarantine_current ON ac_task_quarantine(task_id,cleared_at);
  `);
  const taskProject = db.prepare('SELECT project_id FROM ac_task WHERE task_id=?');
  const active = db.prepare('SELECT 1 FROM ac_task_quarantine WHERE task_id=? AND cleared_at IS NULL LIMIT 1');
  const find = db.prepare('SELECT * FROM ac_task_quarantine WHERE incident_id=?');
  function scope(input) {
    const { projectId, taskId } = input;
    if ([projectId, taskId].some(value => typeof value !== 'string' || !token.test(value))) fail('INVALID_SECURITY_EVENT', 'Expected an exact project and task');
    if (taskProject.get(taskId)?.project_id !== projectId) fail('DENIED', 'Incident is unavailable');
    return { projectId, taskId };
  }
  function allowed(action, actor, target, details = {}) {
    if (typeof actor?.principal_id !== 'string' || !token.test(actor.principal_id) ||
        authorize({ action, actor, ...target, ...details }) !== true) fail('DENIED', 'Incident operation is unavailable');
  }
  function evidenceRef(value) {
    if (typeof value !== 'string' || !token.test(value)) fail('INVALID_SECURITY_EVENT', 'Expected an opaque evidence reference');
    return value;
  }
  function now() {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) fail('INVALID_CLOCK', 'Incident clock is unavailable');
    return at;
  }
  function transaction(fn) {
    if (db.isTransaction) fail('STATE', 'Incident operation requires its own transaction');
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  const summary = row => ({ incidentId: row.incident_id, projectId: row.project_id, taskId: row.task_id,
    signal: row.signal, sourceHash: row.source_hash, state: row.cleared_at === null ? 'quarantined' : 'cleared', at: row.reported_at,
    clearedAt: row.cleared_at });

  return Object.freeze({
    isQuarantined(taskId) { return !!active.get(taskId); },
    report(actor, input) {
      const requestFields = fields(input, ['projectId', 'taskId', 'signal', 'sourceHash', 'reportKey', 'evidenceRef']);
      return transaction(() => {
        const target = scope(requestFields);
        allowed('report', actor, target);
        const { signal, sourceHash, reportKey } = requestFields;
        if (!signals.has(signal) || typeof sourceHash !== 'string' || !digest.test(sourceHash) ||
            typeof reportKey !== 'string' || !token.test(reportKey)) fail('INVALID_SECURITY_EVENT', 'Expected an incident signal, source hash, and report key');
        const ref = evidenceRef(requestFields.evidenceRef);
        const request = { ...target, signal, sourceHash, evidenceRef: ref };
        if (verify({ action: 'report', actor, ...request }) !== true) fail('SECURITY_EVIDENCE', 'Incident evidence is unverified');
        const fingerprint = hash(request);
        const old = db.prepare('SELECT * FROM ac_task_quarantine WHERE task_id=? AND reported_by=? AND report_key=?')
          .get(target.taskId, actor.principal_id, reportKey);
        if (old) {
          if (old.fingerprint !== fingerprint) fail('CONFLICT', 'Incident report key is already in use');
          return summary(old);
        }
        const incidentId = randomUUID();
        db.prepare(`INSERT INTO ac_task_quarantine(incident_id,project_id,task_id,signal,source_hash,evidence_ref,fingerprint,reported_by,report_key,reported_at)
          VALUES(?,?,?,?,?,?,?,?,?,?)`).run(incidentId, target.projectId, target.taskId, signal, sourceHash, ref, fingerprint, actor.principal_id, reportKey, now());
        onChange({ actor, ...target, incidentId, signal, state: 'quarantined', stillQuarantined: true });
        return summary(find.get(incidentId));
      });
    },
    clear(actor, input) {
      return transaction(() => {
        const target = scope(input);
        allowed('clear', actor, target);
        const incidentId = evidenceRef(input.incidentId);
        const row = find.get(incidentId);
        if (!row || row.task_id !== target.taskId || row.reported_by === actor.principal_id) fail('DENIED', 'Independent incident review is required');
        const ref = evidenceRef(input.evidenceRef);
        if (row.cleared_at !== null) {
          if (row.clearance_ref !== ref || row.cleared_by !== actor.principal_id) fail('CONFLICT', 'Incident was already resolved');
          return summary(row);
        }
        if (verify({ action: 'clear', actor, ...target, incident: summary(row), evidenceRef: ref }) !== true) {
          fail('SECURITY_EVIDENCE', 'Clearance evidence is unverified');
        }
        db.prepare('UPDATE ac_task_quarantine SET cleared_by=?,cleared_at=?,clearance_ref=? WHERE incident_id=?')
          .run(actor.principal_id, now(), ref, incidentId);
        onChange({ actor, ...target, incidentId, signal: row.signal, state: 'cleared', stillQuarantined: !!active.get(target.taskId) });
        return summary(find.get(incidentId));
      });
    },
    list(actor, input) {
      const target = scope(input);
      allowed('list', actor, target);
      return db.prepare('SELECT * FROM ac_task_quarantine WHERE task_id=? ORDER BY reported_at DESC,incident_id LIMIT 100')
        .all(target.taskId).map(summary);
    },
  });
}
