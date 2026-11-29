import { createHash } from 'node:crypto';
import { isPromise, isProxy } from 'node:util/types';

export const RUNTIME_CAPABILITIES = Object.freeze([
  'start', 'stop', 'pause', 'resume', 'health_check', 'send_task', 'stream_events', 'cancel',
  'history_export', 'session_export', 'session_restore', 'execution_checkpoint_export',
  'execution_checkpoint_restore', 'pending_request_list', 'pending_request_export',
  'pending_request_resume', 'pending_request_cancel', 'context_usage', 'context_compact',
  'delete_async_receipt', 'delete_verification', 'quota_read', 'quota_reset_time',
  'workspace_isolation', 'tool_policy_hook',
]);

const DIMENSIONS = Object.freeze({
  historyOwner: ['ac', 'runtime', 'provider', 'mixed'],
  checkpointDurability: ['memory', 'process_file', 'local_committed', 'local_verified', 'provider_persistent'],
  compactionKind: ['none', 'tool_result_mask', 'summary', 'provider_native', 'mixed'],
  compactionMutatesStorage: ['yes', 'no'],
  compactionAffectsCanonicalHistory: ['yes', 'no'],
  compactionExportability: ['yes', 'no'],
});
const CAPABILITY_STATES = ['supported', 'unsupported', 'unknown'];
const DRIFT_KINDS = ['identity_changed', 'quality_regression', 'tool_regression', 'context_regression', 'suspected_change'];
const ROUTE_FIELDS = ['runtimeId', 'adapterVersion', 'provider', 'model', 'modelRevision', 'channel', 'channelVersion', 'promptProfileId', 'promptVersion'];
const PROFILE_FIELDS = ['projectId', 'profileId', 'version'];
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export class RuntimeProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RuntimeProfileError';
    this.code = code;
  }
}

function fail(code, message) { throw new RuntimeProfileError(code, message); }

function record(value, required, optional, label) {
  if (!value || typeof value !== 'object' || isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    fail('INVALID', `Expected a plain ${label}`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = new Set([...required, ...optional]);
  if (Reflect.ownKeys(descriptors).some(key => !keys.has(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) fail('INVALID', `Unexpected ${label} fields`);
  return Object.fromEntries(Object.entries(descriptors).map(([key, property]) => [key, property.value]));
}

function identifier(value, label) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:@+-]{0,127}$/u.test(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID', `Invalid ${label}`);
  return value;
}

function version(value, allowZero = false) {
  return integer(value, allowZero ? 0 : 1, Number.MAX_SAFE_INTEGER, 'configuration version');
}

function timestamp(value) { return integer(value, 0, Number.MAX_SAFE_INTEGER, 'timestamp'); }

function exactRef(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,191}$/u.test(value)) fail('INVALID', 'Invalid evidence reference');
  return value;
}

const hashJson = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function identity(fields) {
  return { projectId: identifier(fields.projectId, 'projectId'), profileId: identifier(fields.profileId, 'profileId') };
}

function selector(fields) { return { ...identity(fields), version: version(fields.version) }; }

function route(value) {
  const fields = record(value, ROUTE_FIELDS, ['deployment', 'quantization', 'parameterProfileRef'], 'route');
  if (typeof fields.model !== 'string' || fields.model.length > 192 || !/^[a-zA-Z0-9][a-zA-Z0-9._@:+-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._@:+-]*)*$/u.test(fields.model)) {
    fail('INVALID', 'Invalid model identifier');
  }
  const selected = Object.fromEntries(ROUTE_FIELDS.map(key => [key,
    key === 'promptVersion' ? version(fields[key]) : key === 'model' ? fields[key] : identifier(fields[key], key)]));
  for (const key of ['deployment', 'quantization', 'parameterProfileRef']) {
    if (fields[key] !== undefined) selected[key] = identifier(fields[key], key);
  }
  return Object.freeze(selected);
}

function capabilityClaims(value) {
  const fields = record(value ?? {}, [], RUNTIME_CAPABILITIES, 'capability claims');
  const claims = {};
  for (const key of RUNTIME_CAPABILITIES) {
    const state = Object.hasOwn(fields, key) ? fields[key] : 'unknown';
    if (!CAPABILITY_STATES.includes(state)) fail('INVALID', `Invalid capability state for ${key}`);
    claims[key] = state;
  }
  return Object.freeze(claims);
}

function dimensions(value) {
  const fields = record(value ?? {}, [], Object.keys(DIMENSIONS), 'capability dimensions');
  const claims = {};
  for (const [key, allowed] of Object.entries(DIMENSIONS)) {
    const state = Object.hasOwn(fields, key) ? fields[key] : 'unknown';
    if (state !== 'unknown' && !allowed.includes(state)) fail('INVALID', `Invalid capability dimension ${key}`);
    claims[key] = state;
  }
  return Object.freeze(claims);
}

function contextLimit(value) {
  return value == null ? null : integer(value, 1, 100_000_000, 'context token limit');
}

function claims(fields) {
  return Object.freeze({ capabilities: capabilityClaims(fields.capabilities), dimensions: dimensions(fields.dimensions),
    contextTokens: contextLimit(fields.contextTokens) });
}

let savepoint = 0;
function transact(db, operation, write = true) {
  if (db.isTransaction && !write) return operation();
  const nested = db.isTransaction;
  const name = `ac_profile_${++savepoint}`;
  db.exec(nested ? `SAVEPOINT ${name}` : write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = operation();
    db.exec(nested ? `RELEASE ${name}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : 'ROLLBACK');
    throw error;
  }
}

export function migrateRuntimeProfiles(db) {
  transact(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ac_runtime_profile_version (
        project_id TEXT NOT NULL, profile_id TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
        previous_version INTEGER, configuration TEXT NOT NULL CHECK(json_valid(configuration)), config_hash TEXT NOT NULL,
        created_by TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(project_id, profile_id, version),
        FOREIGN KEY(project_id, profile_id, previous_version) REFERENCES ac_runtime_profile_version(project_id, profile_id, version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_runtime_profile_observation (
        project_id TEXT NOT NULL, profile_id TEXT NOT NULL, version INTEGER NOT NULL,
        observed_at INTEGER NOT NULL, recorded_at INTEGER NOT NULL, recorded_by TEXT NOT NULL,
        evidence_ref TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)), payload_hash TEXT NOT NULL,
        PRIMARY KEY(project_id,profile_id,version,observed_at), UNIQUE(project_id,evidence_ref),
        FOREIGN KEY(project_id,profile_id,version) REFERENCES ac_runtime_profile_version(project_id,profile_id,version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_runtime_profile_publication (
        publication_id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL, version INTEGER NOT NULL,
        previous_version INTEGER, calibration_at INTEGER NOT NULL, active_at INTEGER NOT NULL, operator_id TEXT NOT NULL,
        publication_kind TEXT NOT NULL CHECK(publication_kind IN ('activate','rollback')),
        FOREIGN KEY(project_id,profile_id,version,calibration_at)
          REFERENCES ac_runtime_profile_observation(project_id,profile_id,version,observed_at)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ac_profile_active_index ON ac_runtime_profile_publication(project_id,profile_id,publication_id DESC);
      CREATE TABLE IF NOT EXISTS ac_runtime_attempt_pin (
        attempt_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile_id TEXT NOT NULL, version INTEGER NOT NULL,
        task_id TEXT NOT NULL, agent_id TEXT NOT NULL, fence INTEGER NOT NULL, config_hash TEXT NOT NULL,
        publication_id INTEGER NOT NULL REFERENCES ac_runtime_profile_publication(publication_id),
        pinned_by TEXT NOT NULL, pinned_at INTEGER NOT NULL,
        FOREIGN KEY(project_id,profile_id,version) REFERENCES ac_runtime_profile_version(project_id,profile_id,version)
      ) STRICT;
    `);
    const immutableRows = {
      ac_runtime_profile_version: 'project_id=NEW.project_id AND profile_id=NEW.profile_id AND version=NEW.version',
      ac_runtime_profile_observation: `project_id=NEW.project_id AND (evidence_ref=NEW.evidence_ref OR
        (profile_id=NEW.profile_id AND version=NEW.version AND observed_at=NEW.observed_at))`,
      ac_runtime_profile_publication: 'publication_id=NEW.publication_id',
      ac_runtime_attempt_pin: 'attempt_id=NEW.attempt_id',
    };
    for (const [table, duplicate] of Object.entries(immutableRows)) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS ${table}_insert_guard BEFORE INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${duplicate})
        BEGIN SELECT RAISE(ABORT, 'Runtime profile history is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_update_guard BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'Runtime profile history is immutable'); END;
        CREATE TRIGGER IF NOT EXISTS ${table}_delete_guard BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT, 'Runtime profile history is immutable'); END;
      `);
    }
  });
}

function accepted(hook, input) {
  const result = hook(Object.freeze(input));
  if (isPromise(result)) Promise.prototype.catch.call(result, () => {});
  return result === true;
}

function profileView(row) {
  if (!row) fail('NOT_FOUND', 'Runtime profile is unavailable');
  const configuration = JSON.parse(row.configuration);
  const key = { projectId: row.project_id, profileId: row.profile_id, version: row.version };
  if (hashJson({ ...key, ...configuration }) !== row.config_hash) fail('INTEGRITY', 'Runtime profile contents changed');
  return Object.freeze({ ...key, route: route(configuration.route), declared: claims(configuration.declared),
    sourceRef: configuration.sourceRef, configHash: row.config_hash, previousVersion: row.previous_version,
    createdBy: row.created_by, createdAt: row.created_at });
}

function observationView(row, profile) {
  const contents = JSON.parse(row.payload);
  if (hashJson(contents) !== row.payload_hash || contents.configHash !== profile.configHash ||
      contents.observedAt !== row.observed_at || contents.evidenceRef !== row.evidence_ref) {
    fail('INTEGRITY', 'Runtime profile observation changed');
  }
  return Object.freeze({ ...contents, ...(contents.kind === 'calibration' ? { measured: claims(contents.measured) } : {}),
    observationHash: row.payload_hash, recordedBy: row.recorded_by, recordedAt: row.recorded_at });
}

function effectiveClaims(profile, observation) {
  const measured = observation?.measured;
  const capabilities = {};
  for (const key of RUNTIME_CAPABILITIES) {
    const declared = profile.declared.capabilities[key];
    const observed = measured?.capabilities[key];
    capabilities[key] = declared === 'unsupported' || observed === 'unsupported' ? 'unsupported' :
      declared === 'supported' && observed === 'supported' ? 'supported' : 'unknown';
  }
  const detail = {};
  for (const key of Object.keys(DIMENSIONS)) {
    const declared = profile.declared.dimensions[key];
    detail[key] = measured?.dimensions[key] === declared ? declared : 'unknown';
  }
  if (capabilities.execution_checkpoint_export !== 'supported' || capabilities.execution_checkpoint_restore !== 'supported') {
    detail.checkpointDurability = 'unknown';
  }
  if (capabilities.context_compact !== 'supported') {
    detail.compactionKind = capabilities.context_compact === 'unsupported' ? 'none' : 'unknown';
    for (const key of ['compactionMutatesStorage', 'compactionAffectsCanonicalHistory', 'compactionExportability']) detail[key] = 'unknown';
  }
  const limit = profile.declared.contextTokens;
  const measuredCapacity = measured?.contextTokens;
  return Object.freeze({ capabilities: Object.freeze(capabilities), dimensions: Object.freeze(detail),
    contextTokens: limit === null || measuredCapacity == null ? null : Math.min(limit, measuredCapacity) });
}

/** The host authenticates the actor and owns policy, canary evidence and attempt attestation. */
export function createRuntimeProfileService(db, {
  authorize = () => false, verifyEvidence = () => false, verifyAttempt = () => false,
  clock = Date.now, maxCalibrationAgeMs = SEVEN_DAYS_MS,
} = {}) {
  if ([authorize, verifyEvidence, verifyAttempt, clock].some(hook => typeof hook !== 'function')) fail('INVALID', 'Invalid runtime profile host hooks');
  integer(maxCalibrationAgeMs, 1, Number.MAX_SAFE_INTEGER, 'calibration maximum age');
  migrateRuntimeProfiles(db);
  const now = () => timestamp(clock());
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  const profileRow = key => get(`SELECT * FROM ac_runtime_profile_version WHERE project_id=? AND profile_id=? AND version=?`,
    key.projectId, key.profileId, key.version);
  const latestVersion = key => get(`SELECT MAX(version) AS version FROM ac_runtime_profile_version WHERE project_id=? AND profile_id=?`,
    key.projectId, key.profileId).version ?? 0;
  const activeRow = key => get(`SELECT * FROM ac_runtime_profile_publication WHERE project_id=? AND profile_id=? ORDER BY publication_id DESC LIMIT 1`,
    key.projectId, key.profileId);
  const latestObservation = key => get(`SELECT * FROM ac_runtime_profile_observation WHERE project_id=? AND profile_id=? AND version=?
    ORDER BY observed_at DESC LIMIT 1`, key.projectId, key.profileId, key.version);
  const pinRow = attemptId => get('SELECT * FROM ac_runtime_attempt_pin WHERE attempt_id=?', attemptId);

  function requirePolicy(action, actor, key, extra = {}) {
    const principalId = identifier(actor?.principal_id, 'authenticated actor');
    if (!accepted(authorize, { action, actor, ...key, ...extra })) fail('DENIED', 'Runtime profile operation is not authorized');
    return principalId;
  }

  function readiness(actor, profile) {
    const row = latestObservation(profile);
    if (!row) return { calibrationState: 'unknown', evaluation: null };
    const observation = observationView(row, profile);
    if (observation.kind === 'drift') return { calibrationState: 'drift', evaluation: null };
    if (!accepted(verifyEvidence, { operation: 'recheck', actor, profile, observation })) {
      return { calibrationState: 'unverified', evaluation: null };
    }
    const age = now() - observation.observedAt;
    if (age < 0 || age >= maxCalibrationAgeMs) return { calibrationState: 'stale', evaluation: null };
    return observation.outcome === 'pass' ? { calibrationState: 'verified', evaluation: observation } :
      { calibrationState: 'failed', evaluation: null };
  }

  function describe(actor, profile, publication, evaluationState = readiness(actor, profile)) {
    const { calibrationState, evaluation } = evaluationState;
    return Object.freeze({ ...profile, active: publication?.version === profile.version, calibrationState, calibration: evaluation,
      effective: effectiveClaims(profile, evaluation) });
  }

  function observe(actor, fields, observation) {
    return transact(db, () => {
      const key = selector(fields);
      const recordedBy = requirePolicy(`record_${observation.kind}`, actor, key);
      const profile = profileView(profileRow(key));
      if (fields.configHash !== profile.configHash) fail('CONFLICT', 'Calibration does not identify the exact runtime configuration');
      const recordedAt = now();
      const observedAt = timestamp(fields.observedAt);
      if (observedAt > recordedAt || observedAt < profile.createdAt) fail('INVALID_TIME', 'Observation falls outside the configuration lifetime');
      const content = Object.freeze({ ...observation, configHash: profile.configHash, observedAt, evidenceRef: exactRef(fields.evidenceRef) });
      const observationHash = hashJson(content);
      const prior = get('SELECT * FROM ac_runtime_profile_observation WHERE project_id=? AND evidence_ref=?', key.projectId, content.evidenceRef);
      if (prior && (prior.profile_id !== key.profileId || prior.version !== key.version || prior.payload_hash !== observationHash)) {
        fail('CONFLICT', 'Evidence is already bound to another observation');
      }
      const pending = Object.freeze({ ...content, observationHash, recordedBy, recordedAt });
      if (!accepted(verifyEvidence, { operation: 'record', actor, profile, observation: pending })) fail('EVIDENCE', 'Runtime observation evidence is unverified');
      if (prior) return observationView(prior, profile);
      const latest = latestObservation(key);
      if (latest && observedAt <= latest.observed_at) fail('CONFLICT', 'Observation is older than the current evaluation');
      run('INSERT INTO ac_runtime_profile_observation VALUES(?,?,?,?,?,?,?,?,?)', key.projectId, key.profileId, key.version,
        observedAt, recordedAt, recordedBy, content.evidenceRef, JSON.stringify(content), observationHash);
      return pending;
    });
  }

  function pinView(row) {
    const profile = profileView(profileRow({ projectId: row.project_id, profileId: row.profile_id, version: row.version }));
    const publication = get('SELECT * FROM ac_runtime_profile_publication WHERE publication_id=?', row.publication_id);
    if (row.config_hash !== profile.configHash || publication?.project_id !== row.project_id ||
        publication.profile_id !== row.profile_id || publication.version !== row.version) fail('INTEGRITY', 'Runtime attempt pin changed');
    return Object.freeze({ projectId: row.project_id, profileId: row.profile_id, version: row.version,
      taskId: row.task_id, attemptId: row.attempt_id, agentId: row.agent_id, fence: row.fence,
      route: profile.route, configHash: row.config_hash, publicationId: row.publication_id, pinnedAt: row.pinned_at });
  }

  return Object.freeze({
    createVersion(actor, input) {
      const fields = record(input, ['projectId', 'profileId', 'expectedVersion', 'route', 'sourceRef'], ['declared'], 'profile version');
      const key = identity(fields);
      const expected = version(fields.expectedVersion, true);
      const declared = fields.declared === undefined ? {} : record(fields.declared, [], ['capabilities', 'dimensions', 'contextTokens'], 'declared limits');
      const configuration = { route: route(fields.route), declared: claims(declared), sourceRef: exactRef(fields.sourceRef) };
      return transact(db, () => {
        const creator = requirePolicy('create_version', actor, key, { route: configuration.route, declared: configuration.declared });
        if (latestVersion(key) !== expected) fail('CONFLICT', 'Runtime profile version changed');
        const selected = { ...key, version: version(expected + 1) };
        const configHash = hashJson({ ...selected, ...configuration });
        run('INSERT INTO ac_runtime_profile_version VALUES(?,?,?,?,?,?,?,?)', key.projectId, key.profileId, selected.version,
          expected || null, JSON.stringify(configuration), configHash, creator, now());
        return describe(actor, profileView(profileRow(selected)), activeRow(key));
      });
    },
    getVersion(actor, input) {
      const key = selector(record(input, PROFILE_FIELDS, [], 'version selector'));
      return transact(db, () => {
        requirePolicy('get_version', actor, key);
        return describe(actor, profileView(profileRow(key)), activeRow(key));
      }, false);
    },
    recordCalibration(actor, input) {
      const fields = record(input, [...PROFILE_FIELDS, 'configHash', 'observedAt', 'evidenceRef', 'datasetRef', 'criteriaRef', 'outcome', 'sampleCount'],
        ['capabilities', 'dimensions', 'contextTokens', 'successBps', 'latencyP95Ms'], 'calibration observation');
      if (!['pass', 'fail'].includes(fields.outcome)) fail('INVALID', 'Calibration outcome must be pass or fail');
      return observe(actor, fields, { kind: 'calibration', datasetRef: exactRef(fields.datasetRef), criteriaRef: exactRef(fields.criteriaRef),
        outcome: fields.outcome, sampleCount: integer(fields.sampleCount, 1, 1_000_000, 'calibration sample count'),
        successBps: fields.successBps == null ? null : integer(fields.successBps, 0, 10_000, 'success basis points'),
        latencyP95Ms: fields.latencyP95Ms == null ? null : integer(fields.latencyP95Ms, 0, Number.MAX_SAFE_INTEGER, 'calibration p95 latency'),
        measured: claims(fields) });
    },
    recordDrift(actor, input) {
      const fields = record(input, [...PROFILE_FIELDS, 'configHash', 'observedAt', 'evidenceRef', 'reason'], [], 'drift observation');
      if (!DRIFT_KINDS.includes(fields.reason)) fail('INVALID', 'Invalid runtime profile drift reason');
      return observe(actor, fields, { kind: 'drift', reason: fields.reason });
    },
    listObservations(actor, input) {
      const fields = record(input, PROFILE_FIELDS, ['before'], 'observation selector');
      const key = selector(fields);
      return transact(db, () => {
        requirePolicy('list_observations', actor, key);
        const profile = profileView(profileRow(key));
        const before = fields.before === undefined ? null : timestamp(fields.before);
        return db.prepare(`SELECT * FROM ac_runtime_profile_observation WHERE project_id=? AND profile_id=? AND version=?
          AND (? IS NULL OR observed_at<?) ORDER BY observed_at DESC LIMIT 100`)
          .all(key.projectId, key.profileId, key.version, before, before).map(row => observationView(row, profile));
      }, false);
    },
    getActive(actor, input) {
      const key = identity(record(input, ['projectId', 'profileId'], [], 'active profile selector'));
      return transact(db, () => {
        requirePolicy('get_active', actor, key);
        const publication = activeRow(key);
        return publication ? describe(actor, profileView(profileRow({ ...key, version: publication.version })), publication) : null;
      }, false);
    },
    publishVersion(actor, input) {
      const fields = record(input, [...PROFILE_FIELDS, 'expectedActiveVersion'], ['rollback'], 'publication');
      const key = selector(fields);
      const expected = version(fields.expectedActiveVersion, true);
      if (fields.rollback !== undefined && typeof fields.rollback !== 'boolean') fail('INVALID', 'Invalid rollback option');
      return transact(db, () => {
        const kind = fields.rollback ? 'rollback' : 'activate';
        const operator = requirePolicy(kind === 'rollback' ? 'rollback_version' : 'publish_version', actor, key);
        const prior = activeRow(key);
        const priorVersion = prior?.version ?? 0;
        if (priorVersion !== expected) fail('CONFLICT', 'Active runtime configuration changed');
        if (key.version === priorVersion) fail('CONFLICT', 'Runtime configuration is already active');
        if (kind === 'rollback') {
          const published = get(`SELECT 1 FROM ac_runtime_profile_publication WHERE project_id=? AND profile_id=? AND version=?`,
            key.projectId, key.profileId, key.version);
          if (!published || key.version >= priorVersion) fail('STATE', 'Rollback requires an older published version');
        } else if (key.version <= priorVersion || key.version !== latestVersion(key)) fail('STATE', 'Only the latest staged version can be published');
        const profile = profileView(profileRow(key));
        const calibrated = readiness(actor, profile);
        if (!calibrated.evaluation) fail('CALIBRATION_REQUIRED', 'Publication requires a current, verified passing calibration');
        run(`INSERT INTO ac_runtime_profile_publication(project_id,profile_id,version,previous_version,calibration_at,
          active_at,operator_id,publication_kind) VALUES(?,?,?,?,?,?,?,?)`, key.projectId, key.profileId, key.version,
          priorVersion || null, calibrated.evaluation.observedAt, now(), operator, kind);
        return describe(actor, profile, activeRow(key), calibrated);
      });
    },
    bindAttempt(actor, input) {
      const fields = record(input, [...PROFILE_FIELDS, 'configHash', 'taskId', 'attemptId', 'agentId', 'fence'], [], 'attempt configuration');
      const key = selector(fields);
      const tuple = { taskId: identifier(fields.taskId, 'taskId'), attemptId: identifier(fields.attemptId, 'attemptId'),
        agentId: identifier(fields.agentId, 'agentId'), fence: integer(fields.fence, 1, Number.MAX_SAFE_INTEGER, 'attempt fence') };
      return transact(db, () => {
        const pinnedBy = requirePolicy('bind_attempt', actor, key, { ...tuple });
        const profile = profileView(profileRow(key));
        if (fields.configHash !== profile.configHash) fail('CONFLICT', 'Attempt config hash disagrees with the exact version');
        if (!accepted(verifyAttempt, { actor, ...key, ...tuple, route: profile.route, configHash: profile.configHash })) {
          fail('DENIED', 'Current task attempt is unverified');
        }
        const prior = pinRow(tuple.attemptId);
        if (prior) {
          const pin = pinView(prior);
          const match = { ...key, ...tuple, configHash: profile.configHash };
          if (Object.entries(match).some(([field, value]) => pin[field] !== value)) fail('CONFLICT', 'Attempt configuration is immutable');
          return pin;
        }
        const publication = activeRow(key);
        if (publication?.version !== key.version) fail('STATE', 'Attempt requires the active runtime profile version');
        if (!readiness(actor, profile).evaluation) fail('CALIBRATION_REQUIRED', 'Attempt requires a current, verified passing calibration');
        run('INSERT INTO ac_runtime_attempt_pin VALUES(?,?,?,?,?,?,?,?,?,?,?)', tuple.attemptId, key.projectId, key.profileId, key.version,
          tuple.taskId, tuple.agentId, tuple.fence, profile.configHash, publication.publication_id, pinnedBy, now());
        return pinView(pinRow(tuple.attemptId));
      });
    },
    getAttemptPin(actor, input) {
      const fields = record(input, ['projectId', 'attemptId'], [], 'attempt pin selector');
      const projectId = identifier(fields.projectId, 'projectId');
      const attemptId = identifier(fields.attemptId, 'attemptId');
      return transact(db, () => {
        const row = pinRow(attemptId);
        requirePolicy('get_attempt_pin', actor, { projectId, attemptId }, { taskId: row?.project_id === projectId ? row.task_id : null });
        if (!row || row.project_id !== projectId) fail('NOT_FOUND', 'Runtime attempt pin is unavailable');
        return pinView(row);
      }, false);
    },
  });
}
