import { types } from 'node:util';

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PolicyError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new PolicyError(code, message); };
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const validId = value => typeof value === 'string' && identifier.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const domains = new Set(['tasks', 'actions', 'workspaces', 'skills', 'presets', 'collaboration', 'console', 'evidence', 'usage', 'runtime_profiles', 'context_usage', 'context_selection', 'meetings', 'releases', 'memory', 'agent_profiles', 'backup_replicas', 'operating_mode', 'deletion_impact', 'memory_consolidation', 'memory_projection', 'action_reconciliation', 'task_security', 'artifact_links', 'provider_quota', 'runtime_receipts']);
const ownedTaskActions = new Set(['start', 'renew_lease', 'execution_checkpoint', 'context_execution', 'recovery_checkpoint', 'submit']);
const ownedWorkspaceActions = new Set(['readFile', 'writeFiles', 'submitPatch']);
const adminOnly = new Map([
  ['tasks', new Set(['gate:approval', 'gate:safety', 'gate:merge', 'emergency_stop', 'clear_emergency_stop'])],
  ['actions', new Set(['approve', 'revokeApproval', 'listPendingApprovals', 'resolvePostExecution'])],
  ['workspaces', new Set(['initializeProject', 'mergePatch'])],
  ['skills', new Set(['approve'])],
  ['runtime_profiles', new Set(['publish_version', 'rollback_version', 'record_drift'])],
  ['releases', new Set(['registerBaseline', 'startCanary', 'publish', 'rollback'])],
  ['agent_profiles', new Set(['publishEvaluationPlan', 'registerAgent', 'suspend', 'resume', 'reassign', 'offboard'])],
  ['backup_replicas', new Set(['registerBackup', 'prepareTransfer', 'upload', 'reconcile', 'readVerified'])],
  ['deletion_impact', new Set(['inspect_related_counts'])],
  ['task_security', new Set(['clear'])],
]);
const presetOperations = new Set(['createPreset', 'revisePreset', 'getPreset', 'listPresets', 'exportPreset',
  'stageImport', 'getImport', 'reviewImport', 'adoptImport', 'revokeImport', 'bindLocalRoute']);
const actionPattern = /^[A-Za-z][A-Za-z0-9_:]{0,79}$/;
let savepointSequence = 0;

function rolePermits(role, domain, action) {
  if (adminOnly.get(domain)?.has(action) && role !== 'admin') return false;
  if (role !== 'guest') return true;
  return (domain === 'tasks' && action === 'read') ||
    (domain === 'console' && ['readTask', 'listTasks'].includes(action));
}

function requireId(value, name) {
  if (!validId(value)) fail('INVALID_POLICY', `Invalid ${name}`);
  return value;
}

function requireReason(value) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > 1000 ||
      !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_POLICY', 'A bounded reason is required');
  }
  return value;
}

function atomic(db, operation) {
  const nested = db.isTransaction;
  const savepoint = `ac_policy_${++savepointSequence}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

export function migratePolicy(db) {
  atomic(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS ac_policy_clock (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      epoch INTEGER NOT NULL CHECK(epoch BETWEEN 0 AND 9007199254740991)
    ) STRICT;
    INSERT OR IGNORE INTO ac_policy_clock VALUES (1, 0);
    CREATE TABLE IF NOT EXISTS ac_policy_principal (
      principal_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('human','agent')),
      account_role TEXT CHECK((kind='human' AND account_role IS NOT NULL AND account_role IN ('admin','user','guest')) OR
        (kind='agent' AND account_role IS NULL)),
      active INTEGER NOT NULL CHECK(active IN (0,1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_policy_project (
      project_id TEXT PRIMARY KEY
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_policy_membership (
      project_id TEXT NOT NULL REFERENCES ac_policy_project(project_id),
      principal_id TEXT NOT NULL REFERENCES ac_policy_principal(principal_id),
      active INTEGER NOT NULL CHECK(active IN (0,1)),
      PRIMARY KEY (project_id, principal_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_policy_grant (
      project_id TEXT NOT NULL,
      principal_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      domain TEXT NOT NULL,
      action TEXT NOT NULL,
      PRIMARY KEY (project_id,principal_id,task_id,domain,action),
      FOREIGN KEY (project_id,principal_id) REFERENCES ac_policy_membership(project_id,principal_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_policy_audit (
      epoch INTEGER PRIMARY KEY,
      actor_id TEXT NOT NULL REFERENCES ac_policy_principal(principal_id),
      event_type TEXT NOT NULL,
      project_id TEXT REFERENCES ac_policy_project(project_id),
      target_principal_id TEXT REFERENCES ac_policy_principal(principal_id),
      reason TEXT NOT NULL,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      at INTEGER NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_policy_audit_append_only_update
      BEFORE UPDATE ON ac_policy_audit BEGIN SELECT RAISE(ABORT,'policy audit is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS ac_policy_audit_append_only_delete
      BEFORE DELETE ON ac_policy_audit BEGIN SELECT RAISE(ABORT,'policy audit is append-only'); END;
  `));
}

/**
 * Trusted local host. Authenticate the caller before issuing a handle with bindActor.
 * Copies preserve the private symbol only in-process. The proof binds identity and lease
 * coordinates and is never a remote bearer token. Serialize mutations and resource checks
 * on the same SQLite connection or within the same transaction domain.
 *
 * authorizeTrustedIdentity is for callbacks whose services have already authenticated the
 * caller and normalized a trusted identity, including persisted review attestations. Its
 * input is unsuitable for a model or public endpoint. Role, membership and grants are read
 * anew even for an old handle. The memory service retains its own memory ACL authority.
 */
export function createPolicyService(db, { clock = Date.now, verifyCapabilityCeiling = () => false, migrate = true } = {}) {
  if (typeof clock !== 'function' || typeof verifyCapabilityCeiling !== 'function') fail('INVALID_POLICY', 'Policy hooks must be functions');
  if (migrate) migratePolicy(db);
  const proofKey = Symbol('AC host identity');
  const issued = new WeakSet();
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const principalFor = id => get('SELECT * FROM ac_policy_principal WHERE principal_id=? AND active=1', id);
  const member = (projectId, principalId) => !!get('SELECT 1 FROM ac_policy_membership WHERE project_id=? AND principal_id=? AND active=1', projectId, principalId);
  const taskFor = id => validId(id) && get("SELECT 1 FROM main.sqlite_schema WHERE name='ac_task' AND type='table'")
    ? get('SELECT * FROM ac_task WHERE task_id=?', id) : undefined;
  const getEpoch = () => get('SELECT epoch FROM ac_policy_clock WHERE singleton=1').epoch;
  const hasGrant = (projectId, principalId, domain, action, taskId) => !!get(`SELECT 1 FROM ac_policy_grant
    WHERE project_id=? AND principal_id=? AND domain=? AND action=? AND task_id IN ('',?)`,
  projectId, principalId, domain, action, taskId ?? '');

  function audit(actorId, eventType, reason, { projectId = null, principalId = null, ...payload } = {}) {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) fail('INVALID_CLOCK', 'Policy clock must return epoch milliseconds');
    const epoch = get('UPDATE ac_policy_clock SET epoch=epoch+1 WHERE singleton=1 RETURNING epoch').epoch;
    run('INSERT INTO ac_policy_audit VALUES (?,?,?,?,?,?,?,?)', epoch, actorId, eventType, projectId, principalId, reason, JSON.stringify(payload), at);
    return { epoch };
  }

  function bindActor(principalId, { taskId = null, attemptId = null, fence = null } = {}) {
    requireId(principalId, 'principal ID');
    if (!principalFor(principalId)) fail('DENIED', 'Principal is unavailable');
    if (taskId !== null) requireId(taskId, 'task ID');
    if ((attemptId === null) !== (fence === null) || (attemptId !== null && (!taskId || !validId(attemptId) || !positive(fence)))) {
      fail('INVALID_POLICY', 'Lease binding requires task, attempt and fence');
    }
    const identity = Object.freeze({ principal_id: principalId, task_id: taskId, agentId: principalId, taskId, attemptId, fence });
    issued.add(identity);
    return Object.freeze({ ...identity, [proofKey]: identity });
  }

  function actorPrincipal(actor, trustedIdentity = false) {
    if (!validId(actor?.principal_id) || actor.break_glass_id || actor.breakGlassId ||
        (actor.agentId != null && actor.agentId !== actor.principal_id) ||
        (actor.taskId != null && actor.taskId !== actor.task_id)) return undefined;
    if (!trustedIdentity) {
      const proof = actor[proofKey];
      if (!issued.has(proof) || Object.keys(proof).some(field => actor[field] !== proof[field])) return undefined;
    }
    return principalFor(actor.principal_id);
  }

  function requireAdmin(actor) {
    const principal = actorPrincipal(actor);
    if (principal?.account_role !== 'admin') fail('DENIED', 'Active human administrator required');
    return principal.principal_id;
  }

  function eligible(request) {
    const { agentId, task } = request;
    if (!validId(agentId) || !validId(task?.project_id) || !validId(task?.task_id)) return false;
    const canonicalTask = taskFor(task.task_id);
    return canonicalTask?.project_id === task.project_id && principalFor(agentId)?.kind === 'agent' &&
      member(task.project_id, agentId) && hasGrant(task.project_id, agentId, 'tasks', 'start', task.task_id);
  }

  function resolveTarget(request, actor) {
    const { domain, task, intent, assignment, target, scope, binding, usage } = request;
    const taskIds = [task?.task_id, intent?.taskId, assignment?.taskId, request.taskId,
      target?.task_id, target?.taskId, binding?.taskId, usage?.taskId];
    const projectIds = [task?.project_id, intent?.projectId, assignment?.projectId, request.projectId,
      target?.project_id, target?.projectId, binding?.projectId, usage?.projectId];
    if (domain === 'usage') {
      const root = taskFor(request.rootTaskId);
      if (!root || (usage && usage.rootTaskId !== root.task_id)) return null;
      projectIds.push(root.project_id);
      if (!usage) taskIds.push(root.task_id);
    }
    if (domain === 'skills') {
      if (typeof scope !== 'string' || !actor.task_id) return null;
      taskIds.push(actor.task_id);
      const sameTaskScope = scope === `task:${actor.task_id}`;
      const sameOwnerScope = validId(request.owner_id) && scope === `agent:${request.owner_id}`;
      if (!sameTaskScope && !sameOwnerScope) return null;
    }
    if (domain === 'presets' && request.action === 'getAgentInstance') {
      const attemptId = request.args?.attemptId;
      if (!validId(attemptId) || !get("SELECT 1 FROM main.sqlite_schema WHERE name='ac_task_attempt' AND type='table'")) return null;
      const attempt = get('SELECT task_id FROM ac_task_attempt WHERE attempt_id=?', attemptId);
      if (!attempt) return null;
      taskIds.push(attempt.task_id);
    }
    const identifiers = values => [...new Set(values.filter(value => value != null))];
    const tasks = identifiers(taskIds);
    const taskId = tasks[0] ?? null;
    if (tasks.length > 1 || (taskId !== null && !validId(taskId))) return null;
    const canonicalTask = taskId === null ? undefined : taskFor(taskId);
    if (taskId !== null && !canonicalTask && !(domain === 'tasks' && request.action === 'create')) return null;
    const projects = identifiers([...projectIds, canonicalTask?.project_id]);
    if (projects.length !== 1 || !validId(projects[0])) return null;
    return { projectId: projects[0], taskId, task: canonicalTask ?? task };
  }

  function safeCeiling(request, principal, target) {
    const result = verifyCapabilityCeiling({ request, principal: { ...principal }, ...target, epoch: getEpoch() });
    if (types.isPromise(result)) result.catch(() => {});
    return result === true;
  }

  function evaluate(request, trustedIdentity) {
    const { domain, actor } = request ?? {};
    const action = ['actions', 'evidence', 'usage'].includes(domain) ? request.operation : request?.action;
    if (!domains.has(domain) || typeof action !== 'string' || !actionPattern.test(action)) return false;
    if (domain === 'tasks' && action === 'assignee_eligible' && actor === null) return eligible(request);
    const principal = actorPrincipal(actor, trustedIdentity);
    if (!principal) return false;
    const { principal_id: principalId, kind, account_role: role } = principal;
    if (!rolePermits(role, domain, action)) return false;
    if (domain === 'operating_mode') {
      return role === 'admin' && ['readOperatingMode', 'setOperatingMode'].includes(action);
    }
    if (domain === 'tasks' && ['emergency_stop', 'clear_emergency_stop'].includes(action)) return role === 'admin';
    if (domain === 'presets' && presetOperations.has(action)) return role === 'admin';
    if (domain === 'presets' && !['getAgentInstance', 'modelContext'].includes(action)) return false;
    if (domain === 'presets' && action === 'getAgentInstance' && role !== 'admin') return false;
    const target = resolveTarget(request, actor);
    if (!target || !member(target.projectId, principalId)) return false;
    if (domain === 'meetings' && request.participantId !== undefined &&
        (!validId(request.participantId) || !principalFor(request.participantId) || !member(target.projectId, request.participantId))) return false;
    if (actor.task_id && taskFor(actor.task_id)?.project_id !== target.projectId) return false;
    if (domain === 'skills' && !member(target.projectId, request.owner_id)) return false;
    if (!hasGrant(target.projectId, principalId, domain, action, target.taskId)) return false;
    if (domain === 'tasks' && action === 'create' && target.task?.parent_task_id) {
      const parent = taskFor(target.task.parent_task_id);
      if (parent?.project_id !== target.projectId || !hasGrant(target.projectId, principalId, 'tasks', 'read', parent.task_id)) return false;
    }
    const isOwnedTaskWork = domain === 'memory' ||
      (['deletion_impact', 'memory_consolidation', 'memory_projection', 'artifact_links'].includes(domain) && kind === 'agent') ||
      (domain === 'tasks' && ownedTaskActions.has(action)) ||
      (domain === 'workspaces' && ownedWorkspaceActions.has(action)) ||
      (domain === 'actions' && (action === 'dispatch' || (action === 'createIntent' && kind === 'agent'))) ||
      (domain === 'usage' && action === 'reserveBudget') || (domain === 'presets' && action === 'modelContext');
    if (isOwnedTaskWork) {
      if (kind !== 'agent' || target.task?.assignee_agent_id !== principalId || actor.task_id !== target.taskId ||
          !actor.attemptId || actor.attemptId !== target.task.current_attempt_id || actor.fence !== target.task.fence) return false;
      const binding = request.dispatch ?? request.assignment ?? request;
      if ((binding.attemptId != null && binding.attemptId !== actor.attemptId) ||
          (binding.fence != null && binding.fence !== actor.fence)) return false;
    }
    if (domain === 'actions') {
      if (action === 'refreshIntentPolicy') {
        return request.proposedIntent?.policyEpoch === getEpoch() && safeCeiling(request, principal, target);
      }
      if (['createIntent', 'approve', 'dispatch'].includes(action) && request.intent.policyEpoch !== getEpoch()) return false;
      if (action === 'createIntent' || action === 'dispatch') return safeCeiling(request, principal, target);
    }
    if (domain === 'workspaces' && (Array.isArray(request.paths) || request.assignment) && action !== 'initializeProject') {
      return safeCeiling(request, principal, target);
    }
    return true;
  }

  function authorize(request) {
    return evaluate(request, false);
  }

  function authorizeTrustedIdentity(request) {
    return evaluate(request, true);
  }

  return Object.freeze({
    bindActor, authorize, authorizeTrustedIdentity, getEpoch,
    isAuthenticated: actor => actorPrincipal(actor) !== undefined,
    isHumanAdmin: actor => actorPrincipal(actor)?.account_role === 'admin',
    isActiveHuman: principalId => validId(principalId) && principalFor(principalId)?.kind === 'human',
    bootstrapAdmin({ principalId, reason }) {
      requireId(principalId, 'principal ID');
      requireReason(reason);
      return atomic(db, () => {
        if (get('SELECT 1 FROM ac_policy_principal LIMIT 1')) fail('CONFLICT', 'Policy is already initialized');
        run("INSERT INTO ac_policy_principal VALUES (?,'human','admin',1)", principalId);
        return audit(principalId, 'admin_bootstrapped', reason, { principalId });
      });
    },
    createProject(actor, { projectId, reason }) {
      requireId(projectId, 'project ID');
      requireReason(reason);
      return atomic(db, () => {
        const admin = requireAdmin(actor);
        if (get('SELECT 1 FROM ac_policy_project WHERE project_id=?', projectId)) fail('CONFLICT', 'Project already exists');
        run('INSERT INTO ac_policy_project VALUES (?)', projectId);
        run('INSERT INTO ac_policy_membership VALUES (?,?,1)', projectId, admin);
        return audit(admin, 'project_created', reason, { projectId, principalId: admin });
      });
    },
    registerPrincipal(actor, { principalId, kind, accountRole = null, reason }) {
      requireId(principalId, 'principal ID');
      requireReason(reason);
      const roleValid = kind === 'human' ? ['admin', 'user', 'guest'].includes(accountRole) : kind === 'agent' && accountRole === null;
      if (!roleValid) fail('INVALID_POLICY', 'Account roles apply to human principals');
      return atomic(db, () => {
        const admin = requireAdmin(actor);
        if (get('SELECT 1 FROM ac_policy_principal WHERE principal_id=?', principalId)) fail('CONFLICT', 'Principal ID is already allocated');
        run('INSERT INTO ac_policy_principal VALUES (?,?,?,1)', principalId, kind, accountRole);
        return audit(admin, 'principal_registered', reason, { principalId, kind, accountRole });
      });
    },
    setMembership(actor, { projectId, principalId, active, reason }) {
      requireId(projectId, 'project ID');
      requireId(principalId, 'principal ID');
      requireReason(reason);
      if (typeof active !== 'boolean') fail('INVALID_POLICY', 'Membership requires a boolean decision');
      return atomic(db, () => {
        const admin = requireAdmin(actor);
        if (!principalFor(principalId) || !get('SELECT 1 FROM ac_policy_project WHERE project_id=?', projectId)) fail('UNAVAILABLE', 'Project or principal is unavailable');
        if (member(projectId, principalId) === active) return { epoch: getEpoch() };
        run(`INSERT INTO ac_policy_membership VALUES (?,?,?) ON CONFLICT(project_id,principal_id)
          DO UPDATE SET active=excluded.active`, projectId, principalId, Number(active));
        if (!active) run('DELETE FROM ac_policy_grant WHERE project_id=? AND principal_id=?', projectId, principalId);
        return audit(admin, active ? 'membership_added' : 'membership_revoked', reason, { projectId, principalId });
      });
    },
    setGrant(actor, { projectId, principalId, domain, action, taskId = null, allow, reason }) {
      requireId(projectId, 'project ID');
      requireId(principalId, 'principal ID');
      requireReason(reason);
      if (!domains.has(domain) || typeof action !== 'string' || !actionPattern.test(action) || typeof allow !== 'boolean') {
        fail('INVALID_POLICY', 'Grant requires an exact domain, action and decision');
      }
      if (taskId !== null) requireId(taskId, 'task ID');
      return atomic(db, () => {
        const admin = requireAdmin(actor);
        const principal = principalFor(principalId);
        if (!principal || !member(projectId, principalId) || (taskId !== null && taskFor(taskId)?.project_id !== projectId)) {
          fail('UNAVAILABLE', 'Grant must name an eligible project member and task');
        }
        if (allow && !rolePermits(principal.account_role, domain, action)) {
          fail('DENIED', 'Principal role does not permit the requested grant');
        }
        const key = [projectId, principalId, taskId ?? '', domain, action];
        const result = allow ? run('INSERT OR IGNORE INTO ac_policy_grant VALUES (?,?,?,?,?)', ...key) :
          run('DELETE FROM ac_policy_grant WHERE project_id=? AND principal_id=? AND task_id=? AND domain=? AND action=?', ...key);
        if (!result.changes) return { epoch: getEpoch() };
        return audit(admin, allow ? 'grant_added' : 'grant_revoked', reason, { projectId, principalId, domain, action, taskId });
      });
    },
    deactivatePrincipal(actor, { principalId, reason }) {
      requireId(principalId, 'principal ID');
      requireReason(reason);
      return atomic(db, () => {
        const admin = requireAdmin(actor);
        const principal = principalFor(principalId);
        if (!principal) fail('UNAVAILABLE', 'Principal is unavailable');
        if (principal.account_role === 'admin' && get("SELECT COUNT(*) AS n FROM ac_policy_principal WHERE active=1 AND account_role='admin'").n <= 1) {
          fail('DENIED', 'The last active administrator must remain available');
        }
        run('UPDATE ac_policy_principal SET active=0 WHERE principal_id=?', principalId);
        run('UPDATE ac_policy_membership SET active=0 WHERE principal_id=?', principalId);
        run('DELETE FROM ac_policy_grant WHERE principal_id=?', principalId);
        const tableExists = name => get("SELECT 1 FROM main.sqlite_schema WHERE name=? AND type='table'", name);
        if (principal.kind === 'human' && tableExists('ac_account_auth_session')) {
          const sessions = 'SELECT session_id FROM ac_account_auth_session WHERE account_id=?';
          run(`DELETE FROM ac_account_auth_proof WHERE session_id IN (${sessions})`, principalId);
          run(`DELETE FROM ac_account_auth_challenge WHERE session_id IN (${sessions})`, principalId);
          run('DELETE FROM ac_account_auth_session WHERE account_id=?', principalId);
        }
        if (principal.kind === 'human' && tableExists('ac_device_identity')) {
          const devices = 'SELECT device_id FROM ac_device_identity WHERE account_id=?';
          run(`DELETE FROM ac_device_request_replay WHERE session_id IN (SELECT session_id FROM ac_device_session WHERE device_id IN (${devices}))`, principalId);
          run(`DELETE FROM ac_device_challenge WHERE device_id IN (${devices})`, principalId);
          run(`DELETE FROM ac_device_session WHERE device_id IN (${devices})`, principalId);
          run("UPDATE ac_device_identity SET status='revoked', changed_at=? WHERE account_id=? AND status<>'revoked'", clock(), principalId);
        }
        return audit(admin, 'principal_deactivated', reason, { principalId });
      });
    },
    listAudit(actor, { afterEpoch = 0, limit = 100 } = {}) {
      requireAdmin(actor);
      if (!Number.isSafeInteger(afterEpoch) || afterEpoch < 0 || !positive(limit) || limit > 200) fail('INVALID_POLICY', 'Invalid audit cursor');
      return db.prepare('SELECT * FROM ac_policy_audit WHERE epoch>? ORDER BY epoch LIMIT ?').all(afterEpoch, limit)
        .map(row => ({ ...row, payload: JSON.parse(row.payload) }));
    },
  });
}
