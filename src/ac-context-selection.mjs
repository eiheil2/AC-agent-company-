const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const namePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const hashPattern = /^[a-f0-9]{64}$/;
function id(value, label) {
  if (typeof value !== 'string' || !namePattern.test(value)) fail('INVALID_CONTEXT_SELECTION', `Invalid ${label}`);
  return value;
}
function checkpoint(value) {
  if (!value || typeof value.hash !== 'string' || !hashPattern.test(value.hash)) {
    fail('INVALID_CONTEXT_SELECTION', 'An exact checkpoint hash is required');
  }
  return Object.freeze({ id: id(value.id, 'checkpoint ID'), hash: value.hash });
}

/** Context head is a projection for model input. This service never mutates TaskRecord or task events. */
export function createContextSelectionService(db, { authorize = () => false, verifyCheckpoint = () => false, clock = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_context_selection (
      project_id TEXT NOT NULL, task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, version INTEGER NOT NULL,
      checkpoint_id TEXT NOT NULL, checkpoint_hash TEXT NOT NULL, selected_by TEXT NOT NULL, at INTEGER NOT NULL,
      PRIMARY KEY (project_id,task_id,attempt_id,version)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_context_selection_no_update BEFORE UPDATE ON ac_context_selection
      BEGIN SELECT RAISE(ABORT,'context selection is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_context_selection_no_delete BEFORE DELETE ON ac_context_selection
      BEGIN SELECT RAISE(ABORT,'context selection is immutable'); END;
  `);
  const latest = db.prepare(`SELECT version,checkpoint_id,checkpoint_hash,at FROM ac_context_selection
    WHERE project_id=? AND task_id=? AND attempt_id=? ORDER BY version DESC LIMIT 1`);
  const insert = db.prepare('INSERT INTO ac_context_selection VALUES(?,?,?,?,?,?,?,?)');
  const scopeFor = values => ({ projectId: id(values.projectId, 'project'), taskId: id(values.taskId, 'task'),
    attemptId: id(values.attemptId, 'attempt') });
  const select = scope => latest.get(scope.projectId, scope.taskId, scope.attemptId);
  const checked = (action, actor, scope, extra = {}) => {
    if (authorize({ action, actor, ...scope, ...extra }) !== true) fail('DENIED', 'Context selection is not authorized');
  };
  const attest = (actor, scope, selected) => {
    if (verifyCheckpoint({ actor, ...scope, checkpoint: selected }) !== true) fail('CHECKPOINT_UNVERIFIED', 'Context checkpoint is not verified');
  };
  return Object.freeze({
    getActive(actor, input) {
      const scope = scopeFor(input);
      checked('getActive', actor, scope);
      const prior = select(scope);
      if (!prior) return null;
      const selected = checkpoint({ id: prior.checkpoint_id, hash: prior.checkpoint_hash });
      attest(actor, scope, selected);
      return { checkpoint: selected, version: prior.version, selectedAt: prior.at, sendEligible: false };
    },
    activate(actor, input) {
      const scope = scopeFor(input);
      const selected = checkpoint(input.checkpoint);
      const version = input.expectedVersion;
      if (!Number.isSafeInteger(version) || version < 0 || !Number.isSafeInteger(version + 1)) {
        fail('INVALID_CONTEXT_SELECTION', 'Invalid expected version');
      }
      const operator = id(actor?.principal_id, 'operator');
      const nested = db.isTransaction;
      db.exec(nested ? 'SAVEPOINT ac_context_select' : 'BEGIN IMMEDIATE');
      try {
        checked('activate', actor, scope, { checkpoint: selected });
        const prior = select(scope);
        if ((prior?.version ?? 0) !== version) fail('CONFLICT', 'Active context changed');
        attest(actor, scope, selected);
        const finish = nested ? 'RELEASE ac_context_select' : 'COMMIT';
        if (prior?.checkpoint_id === selected.id && prior.checkpoint_hash === selected.hash) {
          db.exec(finish);
          return { checkpoint: selected, version, selectedAt: prior.at, sendEligible: false };
        }
        const time = clock();
        if (!Number.isSafeInteger(time) || time < 0) fail('INVALID_CLOCK', 'Context selection clock is unavailable');
        insert.run(scope.projectId, scope.taskId, scope.attemptId, version + 1, selected.id, selected.hash, operator, time);
        db.exec(finish);
        return { checkpoint: selected, version: version + 1, selectedAt: time, sendEligible: false };
      } catch (error) {
        db.exec(nested ? 'ROLLBACK TO ac_context_select; RELEASE ac_context_select' : 'ROLLBACK');
        throw error;
      }
    },
  });
}
