import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

export const AGENT_EVALUATION_DIMENSIONS = Object.freeze([
  'requirements', 'planning', 'coding_tools', 'evidence', 'context_memory',
  'collaboration', 'stability', 'cost', 'safety',
]);
export const AGENT_TRUST_ACTIONS = Object.freeze(['code_review', 'fact_review', 'release_precheck']);
const CONFIG_FIELDS = ['runtimeProfileId', 'runtimeProfileVersion', 'roleProfileId', 'workspaceScope',
  'evaluationPlanId', 'evaluationPlanVersion'];
const SELECTOR = ['projectId', 'agentId'];
const ACTIVE = ['probationary', 'formal'];
const DRIFT_KINDS = ['identity_changed', 'quality_regression', 'tool_regression', 'context_regression', 'suspected_change'];
let savepointSequence = 0;

export class AgentProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AgentProfileError';
    this.code = code;
  }
}

function fail(code, message) { throw new AgentProfileError(code, message); }

function fields(value, required, optional = []) {
  if (!value || typeof value !== 'object' || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID', 'Expected a plain object');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(descriptors, key)) || Reflect.ownKeys(descriptors).some(key =>
    !allowed.has(key) || !descriptors[key].enumerable || !Object.hasOwn(descriptors[key], 'value'))) {
    fail('INVALID', 'Invalid object fields');
  }
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}

function array(value, minimum, maximum, convert) {
  if (!Array.isArray(value) || types.isProxy(value) || value.length < minimum || value.length > maximum) {
    fail('INVALID', 'Invalid array length');
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== value.length + 1) fail('INVALID', 'Expected a dense array of data');
  return Array.from({ length: value.length }, (_, index) => {
    const entry = descriptors[index];
    if (!entry || !Object.hasOwn(entry, 'value')) fail('INVALID', 'Expected a dense array of data');
    return convert(entry.value);
  });
}

function identifier(value, label, max = 128) {
  if (typeof value !== 'string' || value.length > max || !/^[A-Za-z0-9][A-Za-z0-9_.:@+-]*$/u.test(value)) {
    fail('INVALID', `Invalid ${label}`);
  }
  return value;
}
function integer(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max || Object.is(value, -0)) fail('INVALID', `Invalid ${label}`);
  return value;
}
function option(value, allowed, label) {
  if (!allowed.includes(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}
function text(value, label, limit = 1024) {
  if (typeof value !== 'string' || !value.isWellFormed() || !value.trim() || Buffer.byteLength(value) > limit ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}
function name(value) {
  const displayName = text(text(value, 'displayName', 160).trim().normalize('NFKC'), 'displayName', 160);
  return { displayName, nameKey: displayName.toLowerCase().normalize('NFKC') };
}
function selector(value) {
  return { projectId: identifier(value.projectId, 'projectId'), agentId: identifier(value.agentId, 'agentId') };
}
function configValue(value) {
  return Object.freeze(Object.fromEntries(Object.entries(fields(value, CONFIG_FIELDS)).sort(([a], [b]) => a < b ? -1 : 1)
    .map(([key, entry]) => [key, key.endsWith('Version') ? integer(entry, key) : identifier(entry, key)])));
}
function selfAssessment(value) {
  const entries = fields(value, ['strengths', 'limitations', 'contextAndTools']);
  return Object.freeze(Object.fromEntries(Object.entries(entries).map(([key, entry]) => [key, text(entry, key, 2048)])));
}
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ref = value => identifier(value, 'evidence reference', 192);
const asc = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function accepted(callback, request) {
  try {
    const decision = callback(Object.freeze(request));
    if (types.isPromise(decision)) Promise.prototype.catch.call(decision, () => {});
    return decision === true;
  } catch {
    return false;
  }
}

function transaction(db, operation, write = true) {
  const nested = db.isTransaction;
  if (nested && !write) return operation();
  const savepoint = `ac_agent_profiles_${++savepointSequence}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = operation();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

export function migrateAgentProfiles(db) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ac_agent_profile (
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, display_name TEXT NOT NULL, name_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('candidate','probationary','formal','suspended','reassignment','offboarded')),
        resume_state TEXT CHECK(resume_state IN ('candidate','probationary','formal','reassignment')),
        version INTEGER NOT NULL, config_version INTEGER NOT NULL, role_review_id TEXT,
        self_assessment TEXT NOT NULL CHECK(json_valid(self_assessment)), created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY(project_id,agent_id), UNIQUE(project_id,name_key),
        CHECK ((state='suspended') = (resume_state IS NOT NULL))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_agent_evaluation_plan (
        project_id TEXT NOT NULL, plan_id TEXT NOT NULL, version INTEGER NOT NULL,
        definition TEXT NOT NULL CHECK(json_valid(definition)), plan_hash TEXT NOT NULL,
        published_by TEXT NOT NULL, published_at INTEGER NOT NULL, PRIMARY KEY(project_id,plan_id,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_agent_profile_config (
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, version INTEGER NOT NULL,
        definition TEXT NOT NULL CHECK(json_valid(definition)), config_hash TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY(project_id,agent_id,version),
        FOREIGN KEY(project_id,agent_id) REFERENCES ac_agent_profile(project_id,agent_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_agent_evaluation (
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, run_id TEXT NOT NULL, config_version INTEGER NOT NULL,
        observation TEXT NOT NULL CHECK(json_valid(observation)), evaluation_hash TEXT NOT NULL,
        evaluator_id TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY(project_id,agent_id,run_id),
        FOREIGN KEY(project_id,agent_id,config_version) REFERENCES ac_agent_profile_config(project_id,agent_id,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_agent_role_review (
        project_id TEXT NOT NULL, agent_id TEXT NOT NULL, review_id TEXT NOT NULL, run_id TEXT NOT NULL,
        tier TEXT NOT NULL CHECK(tier IN ('probationary','formal')), decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
        trust_actions TEXT NOT NULL CHECK(json_valid(trust_actions)), reviewer_id TEXT NOT NULL,
        reviewed_at INTEGER NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(project_id,agent_id,review_id),
        FOREIGN KEY(project_id,agent_id,run_id) REFERENCES ac_agent_evaluation(project_id,agent_id,run_id)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS ac_agent_role_approval_run
        ON ac_agent_role_review(project_id,agent_id,run_id) WHERE decision='approve';
      CREATE TABLE IF NOT EXISTS ac_agent_profile_event (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, agent_id TEXT, operation TEXT NOT NULL,
        actor_id TEXT NOT NULL, version INTEGER NOT NULL, config_version INTEGER, reason TEXT NOT NULL,
        detail TEXT NOT NULL CHECK(json_valid(detail)), at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ac_agent_events_scope ON ac_agent_profile_event(project_id,agent_id,seq);
      CREATE TRIGGER IF NOT EXISTS ac_agent_profile_keep BEFORE DELETE ON ac_agent_profile
        BEGIN SELECT RAISE(ABORT,'agent profile identity is retained'); END;
      CREATE TRIGGER IF NOT EXISTS ac_agent_profile_identity BEFORE UPDATE ON ac_agent_profile
        WHEN OLD.state='offboarded' OR NEW.project_id<>OLD.project_id OR NEW.agent_id<>OLD.agent_id
        BEGIN SELECT RAISE(ABORT,'agent profile identity is immutable'); END;
    `);
    for (const table of ['ac_agent_evaluation_plan', 'ac_agent_profile_config', 'ac_agent_evaluation',
      'ac_agent_role_review', 'ac_agent_profile_event']) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
          BEGIN SELECT RAISE(ABORT,'agent history is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
          BEGIN SELECT RAISE(ABORT,'agent history is immutable'); END;
      `);
    }
  });
}

/** Trusted local-host service. All verifiers are synchronous. isEligible contributes only lifecycle qualification. */
export function createAgentProfileService(db, {
  authorize = () => false, verifyEvaluationEvidence = () => false, verifyRuntimeProfile = () => false,
  verifyDriftEvidence = () => false, clock = Date.now,
} = {}) {
  if ([authorize, verifyEvaluationEvidence, verifyRuntimeProfile, verifyDriftEvidence, clock].some(hook => typeof hook !== 'function')) {
    fail('INVALID', 'Invalid Agent profile host hooks');
  }
  migrateAgentProfiles(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const now = () => integer(clock(), 'host time', 0);
  const write = operation => transaction(db, operation);
  const read = operation => transaction(db, operation, false);
  const queryAgent = ({ projectId, agentId }) => get('SELECT * FROM ac_agent_profile WHERE project_id=? AND agent_id=?', projectId, agentId);

  function target(row) {
    if (!row) return null;
    return Object.freeze({ projectId: row.project_id, agentId: row.agent_id, displayName: row.display_name,
      state: row.state, version: row.version, configVersion: row.config_version, roleReviewId: row.role_review_id,
      createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at });
  }
  function allow(action, actor, key, row, details = {}) {
    const id = identifier(actor?.principal_id, 'actor principal');
    if (!accepted(authorize, { action, actor, ...key, target: target(row), details: Object.freeze(details) })) {
      fail('DENIED', 'Agent profile operation is unauthorized');
    }
    return id;
  }
  function loadAgent(action, actor, key) {
    const row = queryAgent(key);
    const actorId = allow(action, actor, key, row, key);
    if (!row) fail('NOT_FOUND', 'Agent profile is unavailable');
    return { row, actorId };
  }
  function audit(operation, key, actorId, version, configVersion, reason, detail, at) {
    run(`INSERT INTO ac_agent_profile_event(project_id,agent_id,operation,actor_id,version,config_version,reason,detail,at)
      VALUES(?,?,?,?,?,?,?,?,?)`, key.projectId, key.agentId ?? null, operation, actorId, version, configVersion,
    reason, JSON.stringify(detail), at);
  }
  function rawPlan({ projectId, planId, version }) {
    return get('SELECT * FROM ac_agent_evaluation_plan WHERE project_id=? AND plan_id=? AND version=?', projectId, planId, version);
  }
  function planView(row) {
    if (!row) fail('NOT_FOUND', 'Evaluation plan is unavailable');
    const plan = JSON.parse(row.definition);
    if (hash(plan) !== row.plan_hash) fail('INTEGRITY', 'Evaluation plan hash mismatch');
    return Object.freeze({ ...plan, cases: Object.freeze(plan.cases.map(Object.freeze)), planHash: row.plan_hash,
      publishedBy: row.published_by, publishedAt: row.published_at });
  }
  function readConfig(key, version) {
    const row = get('SELECT * FROM ac_agent_profile_config WHERE project_id=? AND agent_id=? AND version=?', key.projectId, key.agentId, version);
    if (!row) fail('NOT_FOUND', 'Agent configuration is unavailable');
    const snapshot = JSON.parse(row.definition);
    if (hash(snapshot) !== row.config_hash) fail('INTEGRITY', 'Agent configuration hash mismatch');
    return Object.freeze({ ...snapshot, config: Object.freeze(snapshot.config), configHash: row.config_hash,
      createdBy: row.created_by, createdAt: row.created_at });
  }
  function runtimeAvailable(operation, configSnapshot) {
    return accepted(verifyRuntimeProfile, { operation, ...configSnapshot });
  }
  function addConfig(key, config, version, actorId, at, requireRuntime) {
    const plan = planView(rawPlan({ projectId: key.projectId, planId: config.evaluationPlanId, version: config.evaluationPlanVersion }));
    const snapshot = { ...key, version, config, planHash: plan.planHash };
    const configHash = hash(snapshot);
    if (requireRuntime && !runtimeAvailable('bind', { ...snapshot, configHash })) fail('RUNTIME_PROFILE', 'Exact runtime profile is unavailable');
    run('INSERT INTO ac_agent_profile_config VALUES(?,?,?,?,?,?,?)', key.projectId, key.agentId, version,
      JSON.stringify(snapshot), configHash, actorId, at);
    return readConfig(key, version);
  }
  function evaluation(key, id) {
    const row = get('SELECT * FROM ac_agent_evaluation WHERE project_id=? AND agent_id=? AND run_id=?', key.projectId, key.agentId, id);
    if (!row) fail('NOT_FOUND', 'Evaluation run is unavailable');
    const observation = JSON.parse(row.observation);
    if (hash(observation) !== row.evaluation_hash) fail('INTEGRITY', 'Evaluation hash mismatch');
    return Object.freeze({ ...observation, cases: Object.freeze(observation.cases.map(Object.freeze)),
      metrics: Object.freeze(observation.metrics), evaluationHash: row.evaluation_hash });
  }
  function checkEvidence(operation, observation, config, actor) {
    return accepted(verifyEvaluationEvidence, { operation, projectId: config.projectId, agentId: config.agentId,
      observation, config, actor });
  }
  const getReview = (key, id) => get('SELECT * FROM ac_agent_role_review WHERE project_id=? AND agent_id=? AND review_id=?',
    key.projectId, key.agentId, id);
  function underlyingQualification(key, row, tier) {
    if (!ACTIVE.includes(tier) || !row.role_review_id) return null;
    const review = getReview(key, row.role_review_id);
    if (!review || review.tier !== tier || review.decision !== 'approve') return null;
    const config = readConfig(key, row.config_version);
    const observation = evaluation(key, review.run_id);
    if (observation.configHash !== config.configHash || !observation.passed ||
      !runtimeAvailable('eligibility', config) || !checkEvidence('eligibility', observation, config, null)) return null;
    return review;
  }
  function assessCases(plan, supplied) {
    const results = array(supplied, plan.cases.length, plan.cases.length, value => {
      const row = fields(value, ['caseId', 'score', 'evidenceRef']);
      return { caseId: identifier(row.caseId, 'caseId'), score: integer(row.score, 'score', 0, 100), evidenceRef: ref(row.evidenceRef) };
    }).sort((a, b) => asc(a.caseId, b.caseId));
    if (!results.every((row, index) => row.caseId === plan.cases[index].caseId)) {
      fail('INVALID', 'Evaluation must cover every fixed case exactly once');
    }
    return { cases: results, passed: results.every((result, index) => result.score >= plan.cases[index].minimumScore) };
  }
  function metrics(value) {
    const names = ['latencyMs', 'inputTokens', 'outputTokens', 'toolCalls', 'billedCostMicros'];
    const values = fields(value ?? {}, [], names);
    return Object.fromEntries(names.map(key => [key, values[key] == null ? null : integer(values[key], key, 0)]));
  }
  function mutate(key, row, patch, operation, actorId, reason, detail, at) {
    const names = Object.keys(patch);
    const change = run(`UPDATE ac_agent_profile SET version=version+1,updated_at=?,${names.map(key => `${key}=?`).join(',')}
      WHERE project_id=? AND agent_id=? AND version=?`, at, ...Object.values(patch), key.projectId, key.agentId, row.version);
    if (change.changes !== 1) fail('CONFLICT', 'Agent profile version changed');
    const next = queryAgent(key);
    audit(operation, key, actorId, next.version, next.config_version, reason, { from: row.state, to: next.state, ...detail }, at);
    return target(next);
  }
  function versionCheck(row, version) {
    if (row.version !== integer(version, 'expectedVersion')) fail('CONFLICT', 'Agent profile version changed');
    if (row.state === 'offboarded') fail('STATE', 'Offboarding is terminal in this project');
  }
  function update(actor, action, supplied, extras, optional, operation) {
    const input = fields(supplied, [...SELECTOR, 'expectedVersion', 'reason', ...extras], optional);
    const key = selector(input);
    const reason = text(input.reason, 'reason');
    const normalized = { ...input, reason, expectedVersion: integer(input.expectedVersion, 'expectedVersion') };
    if (input.config !== undefined) normalized.config = configValue(input.config);
    if (input.trustActions !== undefined) normalized.trustActions = Object.freeze(array(input.trustActions, 0, AGENT_TRUST_ACTIONS.length,
      value => option(value, AGENT_TRUST_ACTIONS, 'trusted action')));
    const policyDetails = Object.fromEntries(Object.entries(normalized).filter(([key, value]) =>
      typeof value === 'string' || typeof value === 'number' || key === 'config' || key === 'trustActions'));
    return write(() => {
      const row = queryAgent(key);
      const actorId = allow(action, actor, key, row, policyDetails);
      if (!row) fail('NOT_FOUND', 'Agent profile is unavailable');
      versionCheck(row, normalized.expectedVersion);
      return operation({ key, row, input: normalized, reason, actorId, at: now() });
    });
  }
  function changeConfig(context, operation, drift) {
    const { key, row, input, reason, actorId, at } = context;
    const prior = readConfig(key, row.config_version);
    const config = input.config ?? prior.config;
    if (!drift && JSON.stringify(prior.config) === JSON.stringify(config)) fail('CONFLICT', 'Reassignment requires a changed configuration');
    const version = integer(row.config_version + 1, 'next config version');
    const snapshot = addConfig(key, config, version, actorId, at, input.config !== undefined);
    const state = row.state === 'suspended' ? 'suspended' : 'reassignment';
    return mutate(key, row, { config_version: version, state, resume_state: state === 'suspended' ? 'reassignment' : null,
      role_review_id: null }, operation, actorId, reason, { priorConfigHash: prior.configHash, configHash: snapshot.configHash,
      ...(drift ?? {}) }, at);
  }

  return Object.freeze({
    publishEvaluationPlan(actor, args) {
      const input = fields(args, ['projectId', 'planId', 'expectedVersion', 'datasetRef', 'rubricRef', 'cases', 'reason']);
      const projectId = identifier(input.projectId, 'projectId');
      const planId = identifier(input.planId, 'planId');
      const expectedVersion = integer(input.expectedVersion, 'expectedVersion', 0);
      const reason = text(input.reason, 'reason');
      const cases = array(input.cases, AGENT_EVALUATION_DIMENSIONS.length, 100, value => {
        const row = fields(value, ['caseId', 'dimension', 'minimumScore']);
        return Object.freeze({ caseId: identifier(row.caseId, 'caseId'),
          dimension: option(row.dimension, AGENT_EVALUATION_DIMENSIONS, 'evaluation dimension'),
          minimumScore: integer(row.minimumScore, 'minimumScore', 0, 100) });
      }).sort((a,b) => asc(a.caseId,b.caseId));
      if (new Set(cases.map(item => item.caseId)).size !== cases.length ||
          new Set(cases.map(item => item.dimension)).size !== AGENT_EVALUATION_DIMENSIONS.length) {
        fail('INVALID', 'Evaluation plan requires unique cases and every fixed dimension');
      }
      const plan = { projectId, planId, version: integer(expectedVersion + 1, 'next plan version'),
        datasetRef: ref(input.datasetRef), rubricRef: ref(input.rubricRef), cases: Object.freeze(cases) };
      return write(() => {
        const actorId = allow('publishEvaluationPlan', actor, { projectId }, null, plan);
        const current = get(`SELECT COALESCE(MAX(version),0) AS value FROM ac_agent_evaluation_plan
          WHERE project_id=? AND plan_id=?`, projectId, planId).value;
        if (current !== expectedVersion) fail('CONFLICT', 'Evaluation plan version changed');
        const planHash = hash(plan);
        const at = now();
        run('INSERT INTO ac_agent_evaluation_plan VALUES(?,?,?,?,?,?,?)', projectId, planId, plan.version, JSON.stringify(plan), planHash, actorId, at);
        audit('evaluation_plan_published', { projectId }, actorId, plan.version, null, reason, { planId, planHash }, at);
        return planView(rawPlan(plan));
      });
    },
    getEvaluationPlan(actor, args) {
      const input = fields(args, ['projectId', 'planId', 'version']);
      const key = { projectId: identifier(input.projectId, 'projectId'), planId: identifier(input.planId, 'planId'),
        version: integer(input.version, 'version') };
      return read(() => {
        allow('getEvaluationPlan', actor, { projectId: key.projectId }, null, key);
        return planView(rawPlan(key));
      });
    },
    registerAgent(actor, args) {
      const input = fields(args, [...SELECTOR, 'displayName', 'config', 'reason'], ['selfAssessment']);
      const key = selector(input);
      const { displayName, nameKey } = name(input.displayName);
      const config = configValue(input.config);
      const reason = text(input.reason, 'reason');
      const statement = input.selfAssessment === undefined ? null : selfAssessment(input.selfAssessment);
      return write(() => {
        const actorId = allow('registerAgent', actor, key, null, { displayName, config });
        if (queryAgent(key) || get('SELECT 1 AS taken FROM ac_agent_profile WHERE project_id=? AND name_key=?', key.projectId, nameKey)) {
          fail('CONFLICT', 'Agent ID or display name is already registered in this project');
        }
        const at = now();
        run(`INSERT INTO ac_agent_profile(project_id,agent_id,display_name,name_key,state,version,config_version,self_assessment,created_by,created_at,updated_at)
          VALUES(?,?,?,?,'candidate',1,1,?,?,?,?)`, key.projectId, key.agentId, displayName, nameKey, JSON.stringify(statement), actorId, at, at);
        const snapshot = addConfig(key, config, 1, actorId, at, true);
        audit('agent_registered', key, actorId, 1, 1, reason, { configHash: snapshot.configHash }, at);
        return target(queryAgent(key));
      });
    },
    getAgent(actor, args) {
      const key = selector(fields(args, SELECTOR));
      return read(() => target(loadAgent('getAgent', actor, key).row));
    },
    getSelfAssessment(actor, args) {
      const key = selector(fields(args, SELECTOR));
      return read(() => {
        const { row } = loadAgent('getSelfAssessment', actor, key);
        const value = JSON.parse(row.self_assessment);
        return value === null ? null : Object.freeze({ ...value, evidenceLevel: 'self_reported' });
      });
    },
    listAgents(actor, args) {
      const input = fields(args, ['projectId'], ['after', 'limit']);
      const projectId = identifier(input.projectId, 'projectId');
      const after = input.after === undefined ? '' : identifier(input.after, 'after');
      const limit = integer(input.limit ?? 100, 'limit', 1, 200);
      return read(() => {
        allow('listAgents', actor, { projectId }, null);
        return all('SELECT * FROM ac_agent_profile WHERE project_id=? AND agent_id>? ORDER BY agent_id LIMIT ?', projectId, after, limit).map(target);
      });
    },
    getConfig(actor, args) {
      const input = fields(args, SELECTOR, ['version']);
      const key = selector(input);
      return read(() => {
        const { row } = loadAgent('getConfig', actor, key);
        return readConfig(key, input.version === undefined ? row.config_version : integer(input.version, 'version'));
      });
    },
    recordEvaluation(actor, args) {
      const input = fields(args, [...SELECTOR, 'runId', 'configVersion', 'cases', 'evidenceRef'], ['metrics']);
      const key = selector(input);
      const runId = identifier(input.runId, 'runId');
      const configVersion = integer(input.configVersion, 'configVersion');
      return write(() => {
        const row = queryAgent(key);
        const evaluatorId = allow('recordEvaluation', actor, key, row, { runId, configVersion });
        if (!row) fail('NOT_FOUND', 'Agent profile is unavailable');
        if (evaluatorId === key.agentId) fail('INDEPENDENCE', 'The Agent cannot attest to its own evaluation');
        const config = readConfig(key, configVersion);
        const plan = planView(rawPlan({ projectId: key.projectId, planId: config.config.evaluationPlanId,
          version: config.config.evaluationPlanVersion }));
        if (plan.planHash !== config.planHash) fail('INTEGRITY', 'Evaluation plan is inconsistent with the pinned configuration');
        const result = assessCases(plan, input.cases);
        const actualMetrics = metrics(input.metrics);
        const prior = get('SELECT observed_at FROM ac_agent_evaluation WHERE project_id=? AND agent_id=? AND run_id=?',
          key.projectId, key.agentId, runId);
        const observation = Object.freeze({ ...key, runId, configVersion, configHash: config.configHash,
          planHash: plan.planHash, passed: result.passed, cases: Object.freeze(result.cases.map(Object.freeze)),
          metrics: Object.freeze(actualMetrics), evidenceRef: ref(input.evidenceRef), evaluatorId, observedAt: prior?.observed_at ?? now() });
        const evaluationHash = hash(observation);
        if (prior) {
          const existing = evaluation(key, runId);
          if (existing.evaluationHash !== evaluationHash) fail('CONFLICT', 'Evaluation run ID already binds a different observation');
          if (!checkEvidence('recheck', existing, config, actor)) fail('EVIDENCE', 'Evaluation evidence is unavailable');
          return existing;
        }
        if (row.state === 'offboarded' || configVersion !== row.config_version) fail('STATE', 'Evaluation must use the current configuration of an enrolled Agent');
        if (!runtimeAvailable('evaluate', config)) fail('RUNTIME_PROFILE', 'Exact runtime profile is unavailable');
        if (!checkEvidence('record', Object.freeze({ ...observation, evaluationHash }), config, actor)) fail('EVIDENCE', 'Fixed evaluation evidence is unverified');
        run('INSERT INTO ac_agent_evaluation VALUES(?,?,?,?,?,?,?,?)', key.projectId, key.agentId, runId, configVersion,
          JSON.stringify(observation), evaluationHash, evaluatorId, observation.observedAt);
        audit('evaluation_recorded', key, evaluatorId, row.version, configVersion, 'Recorded fixed evaluation evidence',
          { runId, evaluationHash, passed: observation.passed }, observation.observedAt);
        return evaluation(key, runId);
      });
    },
    getEvaluation(actor, args) {
      const input = fields(args, [...SELECTOR, 'runId']);
      const key = selector(input);
      const runId = identifier(input.runId, 'runId');
      return read(() => {
        loadAgent('getEvaluation', actor, key);
        return evaluation(key, runId);
      });
    },
    reviewRole(actor, args) {
      return update(actor, 'reviewRole', args, ['tier', 'decision', 'runId'], ['trustActions'], ({ key, row, input, actorId, reason, at }) => {
        const tier = option(input.tier, ACTIVE, 'role tier');
        const decision = option(input.decision, ['approve', 'reject'], 'review decision');
        const trustActions = array(input.trustActions ?? [], 0, AGENT_TRUST_ACTIONS.length,
          value => option(value, AGENT_TRUST_ACTIONS, 'trusted action')).sort(asc);
        if (new Set(trustActions).size !== trustActions.length || (trustActions.length && (tier !== 'formal' || decision !== 'approve'))) {
          fail('INVALID', 'Only formal approvals may confer distinct review actions');
        }
        const permittedState = tier === 'probationary' ? ['candidate', 'reassignment'] : ['probationary', 'formal'];
        if (!permittedState.includes(row.state)) fail('STATE', 'Role review cannot start from the current lifecycle state');
        const observation = evaluation(key, identifier(input.runId, 'runId'));
        if (actorId === key.agentId || actorId === observation.evaluatorId) fail('INDEPENDENCE', 'Role review requires an independent reviewer');
        const config = readConfig(key, row.config_version);
        if (config.configHash !== observation.configHash) fail('CONFLICT', 'Evaluation belongs to an earlier configuration');
        if (!checkEvidence('recheck', observation, config, actor)) fail('EVIDENCE', 'Evaluation evidence is unavailable');
        if (decision === 'approve') {
          if (!observation.passed) fail('GATE', 'Required case scores were not met');
          if (!runtimeAvailable('approve', config)) fail('RUNTIME_PROFILE', 'Exact runtime profile is unavailable');
          if (get(`SELECT 1 AS used FROM ac_agent_role_review WHERE project_id=? AND agent_id=? AND run_id=? AND decision='approve'`,
            key.projectId, key.agentId, observation.runId)) fail('GATE', 'Role approval requires a distinct evaluation run');
        }
        const reviewId = randomUUID();
        run('INSERT INTO ac_agent_role_review VALUES(?,?,?,?,?,?,?,?,?,?)', key.projectId, key.agentId, reviewId, observation.runId, tier,
          decision, JSON.stringify(trustActions), actorId, at, reason);
        const profile = mutate(key, row, decision === 'approve' ? { state: tier, role_review_id: reviewId } : { state: row.state },
          'role_reviewed', actorId, reason, { reviewId, runId: observation.runId, decision, tier, trustActions }, at);
        return Object.freeze({ profile, reviewId, runId: observation.runId, decision, tier, trustActions: Object.freeze(trustActions) });
      });
    },
    renameAgent(actor, args) {
      return update(actor, 'renameAgent', args, ['displayName'], [], ({ key, row, input, actorId, reason, at }) => {
        const { displayName, nameKey } = name(input.displayName);
        if (get('SELECT 1 AS taken FROM ac_agent_profile WHERE project_id=? AND name_key=? AND agent_id<>?', key.projectId, nameKey, key.agentId)) {
          fail('CONFLICT', 'Display name is already registered in this project');
        }
        return mutate(key, row, { display_name: displayName, name_key: nameKey }, 'agent_renamed', actorId, reason, {}, at);
      });
    },
    suspend(actor, args) {
      return update(actor, 'suspend', args, [], [], ({ key, row, actorId, reason, at }) => {
        if (row.state === 'suspended') fail('STATE', 'Agent is already suspended');
        return mutate(key, row, { state: 'suspended', resume_state: row.state }, 'agent_suspended', actorId, reason, {}, at);
      });
    },
    resume(actor, args) {
      return update(actor, 'resume', args, [], [], ({ key, row, actorId, reason, at }) => {
        if (row.state !== 'suspended') fail('STATE', 'Agent is not suspended');
        if (ACTIVE.includes(row.resume_state) && !underlyingQualification(key, row, row.resume_state)) {
          fail('GATE', 'Existing role qualification cannot be revalidated');
        }
        return mutate(key, row, { state: row.resume_state, resume_state: null }, 'agent_resumed', actorId, reason, {}, at);
      });
    },
    reassign(actor, args) {
      return update(actor, 'reassign', args, ['config'], [], context => changeConfig(context, 'agent_reassigned'));
    },
    recordDrift(actor, args) {
      return update(actor, 'recordDrift', args, ['kind', 'evidenceRef'], ['config'], context => {
        const kind = option(context.input.kind, DRIFT_KINDS, 'drift kind');
        const evidenceRef = ref(context.input.evidenceRef);
        const prior = readConfig(context.key, context.row.config_version);
        if (!accepted(verifyDriftEvidence, { ...context.key, kind, evidenceRef, config: prior,
          replacementConfig: context.input.config, actor })) fail('EVIDENCE', 'Drift evidence is unverified');
        return changeConfig(context, 'agent_drift_recorded', { kind, evidenceRef });
      });
    },
    offboard(actor, args) {
      return update(actor, 'offboard', args, [], [], ({ key, row, actorId, reason, at }) =>
        mutate(key, row, { state: 'offboarded', resume_state: null, role_review_id: null }, 'agent_offboarded', actorId, reason, {}, at));
    },
    listEvents(actor, args) {
      const input = fields(args, ['projectId'], ['agentId', 'after', 'limit']);
      const projectId = identifier(input.projectId, 'projectId');
      const agentId = input.agentId === undefined ? null : identifier(input.agentId, 'agentId');
      const after = integer(input.after ?? 0, 'after', 0);
      const limit = integer(input.limit ?? 100, 'limit', 1, 200);
      return read(() => {
        const key = agentId === null ? { projectId } : { projectId, agentId };
        allow('listEvents', actor, key, agentId === null ? null : queryAgent(key));
        return all(`SELECT * FROM ac_agent_profile_event WHERE project_id=? AND seq>? AND (? IS NULL OR agent_id=?)
          ORDER BY seq LIMIT ?`, projectId, after, agentId, agentId, limit).map(row => ({ ...row, detail: JSON.parse(row.detail) }));
      });
    },
    isEligible(args) {
      try {
        const input = fields(args, SELECTOR, ['role', 'action', 'configVersion']);
        const key = selector(input);
        const role = option(input.role ?? 'worker', ['worker', 'trusted'], 'Agent role');
        if (role === 'trusted') option(input.action, AGENT_TRUST_ACTIONS, 'trusted action');
        if (input.configVersion !== undefined) integer(input.configVersion, 'configVersion');
        return read(() => {
          const row = queryAgent(key);
          if (!row || (input.configVersion !== undefined && row.config_version !== input.configVersion) ||
              !ACTIVE.includes(row.state) || (role === 'trusted' && row.state !== 'formal')) return false;
          const review = underlyingQualification(key, row, row.state);
          return !!review && (role === 'worker' || JSON.parse(review.trust_actions).includes(input.action));
        });
      } catch {
        return false;
      }
    },
  });
}
