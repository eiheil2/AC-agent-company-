const modes = new Set(['normal', 'efficiency', 'restricted', 'emergency', 'maintenance']);
const readActions = new Map([
  ['tasks', new Set(['read', 'events', 'context_execution', 'execution_checkpoint', 'attempt_unknown', 'emergency_stop', 'clear_emergency_stop'])],
  ['actions', new Set(['markUnknown', 'recordReceipt', 'recordResult', 'resolvePostExecution'])],
  ['action_reconciliation', new Set(['list'])],
  ['provider_quota', new Set(['read', 'record'])],
  ['evidence', new Set(['read', 'reattest', 'record'])],
  ['usage', new Set(['getReport', 'checkBudget', 'recordUsage'])],
  ['workspaces', new Set(['getHead', 'getCommit', 'getPatch', 'getVerification', 'readFile', 'readMergeFile'])],
  ['memory', new Set(['memory:get', 'memory:recall', 'memory:revisions', 'archive:search', 'artifact:get', 'deletion:status'])],
  ['context_usage', new Set(['read'])],
  ['context_selection', new Set(['getActive'])],
  ['presets', new Set(['getPreset', 'listPresets', 'getAgentInstance', 'getImport'])],
  ['agent_profiles', new Set(['getAgent', 'listAgents', 'getEvaluationPlan', 'getEvaluation', 'getConfig', 'listEvents'])],
  ['runtime_profiles', new Set(['get_version', 'get_active', 'get_attempt_pin'])],
  ['meetings', new Set(['getMeeting', 'getDecision', 'listAudit', 'listDueMeetings'])],
  ['releases', new Set(['getProposal', 'current'])],
  ['console', new Set(['listTasks', 'readTask', 'readActions'])],
  ['devices', new Set(['revokeDevice', 'listAudit'])],
  ['provider_deletes', new Set(['getTarget', 'listTargets', 'recordObservation'])],
]);

function fail(code, message) { throw Object.assign(new Error(message), { code }); }

/** Process-wide operating state for a single AC database. An independently managed emergency stop also applies. */
export function createOperatingModeService(db, { authorize = () => false, onChange = () => {}, clock = Date.now, readonly = false } = {}) {
  if (!readonly) db.exec(`
    CREATE TABLE IF NOT EXISTS ac_operating_mode (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), mode TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>=0), changed_at INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO ac_operating_mode VALUES(1,'normal',0,0);
    CREATE TABLE IF NOT EXISTS ac_operating_mode_audit (
      revision INTEGER PRIMARY KEY, actor_id TEXT NOT NULL, previous_mode TEXT NOT NULL, mode TEXT NOT NULL,
      reason TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_operating_mode_audit_no_update BEFORE UPDATE ON ac_operating_mode_audit
      BEGIN SELECT RAISE(ABORT,'mode audit is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_operating_mode_audit_no_delete BEFORE DELETE ON ac_operating_mode_audit
      BEGIN SELECT RAISE(ABORT,'mode audit is immutable'); END;
  `);

  function view() {
    const { mode, revision, changed_at: changedAt } = db.prepare('SELECT * FROM ac_operating_mode WHERE singleton=1').get() ?? {};
    if (!modes.has(mode) || !Number.isSafeInteger(revision)) fail('INTEGRITY', 'Operating mode is unavailable');
    return { mode, revision, changedAt };
  }

  return Object.freeze({
    current(actor) {
      if (authorize({ action: 'readOperatingMode', actor }) !== true) fail('DENIED', 'Operating mode is unavailable');
      return view();
    },
    set(actor, { mode, expectedRevision, reason }) {
      if (readonly) fail('DENIED', 'Operating mode is read only');
      if (!modes.has(mode) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 ||
          typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 512 || /[\x00-\x1f\x7f]/.test(reason)) {
        fail('INVALID_MODE', 'A mode, expected revision, and bounded reason are required');
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous = view();
        if (!actor?.principal_id || authorize({ action: 'setOperatingMode', actor, mode, previous }) !== true) {
          fail('DENIED', 'Operating mode change is unavailable');
        }
        if (previous.revision !== expectedRevision) fail('CONFLICT', 'Operating mode changed');
        if (previous.mode === mode) { db.exec('COMMIT'); return previous; }
        const revision = expectedRevision + 1;
        const at = clock();
        if (!Number.isSafeInteger(at) || at < previous.changedAt || !Number.isSafeInteger(revision)) fail('INVALID_CLOCK', 'Operating time is unavailable');
        db.prepare('UPDATE ac_operating_mode SET mode=?,revision=?,changed_at=? WHERE singleton=1').run(mode, revision, at);
        db.prepare('INSERT INTO ac_operating_mode_audit VALUES(?,?,?,?,?,?)').run(revision, actor.principal_id, previous.mode, mode, reason, at);
        const result = onChange({ actor, mode, previous, revision });
        if (result?.then) throw new TypeError('Operating mode hooks must finish synchronously');
        db.exec('COMMIT');
        return { mode, revision, changedAt: at };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    allows(domain, request) {
      const { mode } = view();
      if (mode === 'normal' || mode === 'efficiency') return true;
      return readActions.get(domain)?.has(request.operation ?? request.action) === true;
    },
  });
}
