import { createHash, randomUUID } from 'node:crypto';

const CAPABILITY_STATES = new Set(['supported', 'unsupported', 'unknown']);
const OBSERVATION_STATES = new Set(['pending', 'requested_unverified', 'succeeded', 'failed', 'unknown']);
const FAILURE_DISPOSITIONS = new Set(['confirmed_no_execution', 'may_have_executed']);
const METHODS = new Set(['provider', 'manual', 'transport']);
const UNKNOWN_CAPABILITIES = Object.freeze({ deletion: 'unknown', verification: 'unknown', idempotency: 'unknown' });

export class ProviderDeletionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ProviderDeletionError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new ProviderDeletionError(code, message, cause === undefined ? undefined : { cause });
}

function text(value, label, length = 256) {
  if (typeof value !== 'string' || value.length > length || !value.trim() ||
      !value.isWellFormed() || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_DELETION_INPUT', `${label} must be nonempty text of at most ${length} characters`);
  }
  return value;
}

function integer(value, label, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail('INVALID_DELETION_INPUT', `${label} must be a safe integer greater than or equal to ${minimum}`);
  }
  return value;
}

function unavailable() {
  fail('DELETION_UNAVAILABLE', 'Provider deletion target or tombstone is unavailable');
}

function hashIdentity(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function synchronousCall(hook, context) {
  const result = hook?.(Object.freeze(context));
  if (result != null && typeof result.then === 'function') {
    Promise.resolve(result).catch(() => {});
    fail('INVALID_DELETION_CONFIG', 'Provider deletion hooks must finish synchronously');
  }
  return result;
}

function check(hook, context, code) {
  let decision;
  try {
    decision = synchronousCall(hook, context);
  } catch (error) {
    fail(code, 'Trusted provider deletion check failed', error);
  }
  if (decision !== true) fail(code, 'Trusted provider deletion check did not approve');
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS main.ac_provider_delete_targets (
    target_id TEXT PRIMARY KEY NOT NULL,
    tombstone_id TEXT NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    local_kind TEXT NOT NULL,
    local_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    provider TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    target_kind TEXT NOT NULL,
    target_ref TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    registered_at INTEGER NOT NULL,
    UNIQUE (tombstone_id, provider, owner_id, target_kind, target_ref)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_provider_delete_tombstone_targets
    ON ac_provider_delete_targets (tombstone_id, target_id);
  CREATE INDEX IF NOT EXISTS main.ac_provider_delete_remote_targets
    ON ac_provider_delete_targets (idempotency_key);

  CREATE TABLE IF NOT EXISTS main.ac_provider_delete_dispatches (
    dispatch_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_id TEXT NOT NULL UNIQUE,
    target_id TEXT NOT NULL REFERENCES ac_provider_delete_targets(target_id),
    dispatched_at INTEGER NOT NULL,
    capabilities_json TEXT NOT NULL CHECK (json_valid(capabilities_json))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_provider_delete_target_dispatches
    ON ac_provider_delete_dispatches (target_id, dispatch_seq);

  CREATE TABLE IF NOT EXISTS main.ac_provider_delete_observations (
    observation_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_id TEXT NOT NULL REFERENCES ac_provider_delete_dispatches(dispatch_id),
    outcome TEXT NOT NULL CHECK (outcome IN ('pending','requested_unverified','succeeded','failed','unknown')),
    state TEXT NOT NULL CHECK (state IN ('pending','requested_unverified','succeeded','failed','unknown')),
    evidence_ref TEXT NOT NULL,
    verification_method TEXT NOT NULL CHECK (verification_method IN ('provider','manual','transport')),
    provider_operation_id TEXT,
    error_code TEXT,
    failure_disposition TEXT CHECK (failure_disposition IN ('confirmed_no_execution','may_have_executed')),
    retry_at INTEGER CHECK (retry_at >= 0),
    observed_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_provider_delete_dispatch_observations
    ON ac_provider_delete_observations (dispatch_id, observation_seq);
`;

const TARGET_FIELDS = `target_id AS targetId, tombstone_id AS tombstoneId, generation, local_kind AS localKind,
  local_id AS localId, scope, provider, owner_id AS ownerId, target_kind AS targetKind, target_ref AS targetRef,
  idempotency_key AS idempotencyKey, registered_at AS registeredAt`;
const DISPATCH_FIELDS = `dispatch_id AS dispatchId, target_id AS targetId, dispatched_at AS dispatchedAt,
  capabilities_json AS capabilitiesJson`;
const OBSERVATION_FIELDS = `outcome, state, evidence_ref AS evidenceRef, verification_method AS verificationMethod,
  provider_operation_id AS providerOperationId, error_code AS errorCode, failure_disposition AS failureDisposition,
  retry_at AS retryAt, observed_at AS observedAt`;

function transaction(db, mode, operation) {
  db.exec(mode === 'write' ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'Provider deletion rollback failed');
      }
    }
    throw error;
  }
}

function capabilityView(capabilities) {
  if (capabilities == null) return UNKNOWN_CAPABILITIES;
  const result = {};
  for (const key of Object.keys(UNKNOWN_CAPABILITIES)) {
    const value = capabilities[key] ?? 'unknown';
    if (!CAPABILITY_STATES.has(value)) fail('INVALID_DELETION_CONFIG', `Invalid provider ${key} capability`);
    result[key] = value;
  }
  return Object.freeze(result);
}

function observationInput(input, previous) {
  const { outcome, verificationMethod, failureDisposition = null } = input;
  if (!OBSERVATION_STATES.has(outcome) || !METHODS.has(verificationMethod)) {
    fail('INVALID_DELETION_INPUT', 'Invalid provider deletion outcome or verification method');
  }
  const evidenceRef = text(input.evidenceRef, 'evidenceRef', 1024);
  const providerOperationId = input.providerOperationId == null ? previous?.providerOperationId ?? null :
    text(input.providerOperationId, 'providerOperationId');
  if (previous?.providerOperationId && providerOperationId !== previous.providerOperationId) {
    fail('DELETION_OBSERVATION_MISMATCH', 'Observation names a different provider operation');
  }
  if (outcome === 'pending' && !providerOperationId) {
    fail('INVALID_DELETION_INPUT', 'Pending provider deletion requires a provider operation ID');
  }
  if (verificationMethod === 'transport' && outcome !== 'unknown') {
    fail('INVALID_DELETION_INPUT', 'Transport evidence can report unknown outcomes only');
  }
  if (outcome === 'failed' ? !FAILURE_DISPOSITIONS.has(failureDisposition) : failureDisposition !== null) {
    fail('INVALID_DELETION_INPUT', 'Failure disposition is required for failed outcomes only');
  }
  const errorCode = input.errorCode ?? null;
  if (errorCode !== null && (typeof errorCode !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(errorCode))) {
    fail('INVALID_DELETION_INPUT', 'errorCode must be a bounded diagnostic identifier');
  }
  const retryAt = input.retryAt == null ? null : integer(input.retryAt, 'retryAt');
  if (retryAt !== null && failureDisposition !== 'confirmed_no_execution') {
    fail('INVALID_DELETION_INPUT', 'retryAt requires confirmed nonexecution');
  }
  return Object.freeze({ outcome, evidenceRef, verificationMethod, providerOperationId, errorCode, failureDisposition, retryAt });
}

/**
 * Local trusted-host component for a durable SQLite DatabaseSync connection.
 * actor must come from the host. All hooks run synchronously and return before the
 * transaction closes. onEvent may write same-connection audit and outbox rows.
 *
 * verifyTombstone(context) returns authoritative {tombstoneId,generation,localKind,
 * localId,scope,hidden,providerDeleteAuthorized} from the local deletion state. Keep
 * historical tombstone identity available so past dispatches remain reconcilable.
 * verifyTarget(context) returns true only for an exact provider owner and immutable
 * target scope/version authorized by the tombstone's deletion inventory.
 * authorize(context) and verifyObservation(context) require literal true. The latter
 * verifies persisted evidence against the exact target, dispatch, and outcome.
 * Provider request acceptance alone cannot establish succeeded or confirmed_nonexecution.
 *
 * Dispatch via the host only from a fresh prepareDispatch return, preserving owner,
 * target and idempotency key. Reads expose evidence but never reconstruct a ticket.
 */
export function createProviderDeletionService(db, {
  authorize, verifyTombstone, verifyTarget, getCapabilities, verifyObservation, clock = Date.now, onEvent,
} = {}) {
  if (!db || typeof db.isTransaction !== 'boolean' || typeof db.prepare !== 'function') {
    fail('INVALID_DELETION_CONFIG', 'A node:sqlite DatabaseSync connection is required');
  }
  for (const [name, hook] of Object.entries({ authorize, verifyTombstone, verifyTarget, getCapabilities, verifyObservation, clock, onEvent })) {
    if (hook !== undefined && (typeof hook !== 'function' || hook.constructor?.name === 'AsyncFunction')) {
      fail('INVALID_DELETION_CONFIG', `${name} must be a synchronous function`);
    }
  }
  const write = operation => {
    if (db.isTransaction) fail('DELETION_TRANSACTION_ACTIVE', 'Provider deletion writes require their own transaction');
    return transaction(db, 'write', operation);
  };
  const read = operation => db.isTransaction ? operation() : transaction(db, 'read', operation);
  write(() => db.exec(SCHEMA));
  const now = () => integer(clock(), 'clock result');
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function tombstoneFor(operation, actor, tombstoneId) {
    let record;
    try {
      record = synchronousCall(verifyTombstone, { operation, actor, tombstoneId });
    } catch (error) {
      fail('DELETION_UNAVAILABLE', 'Provider deletion tombstone could not be verified', error);
    }
    if (!record || record.tombstoneId !== tombstoneId) unavailable();
    return Object.freeze({ tombstoneId, generation: integer(record.generation, 'tombstone generation', 1),
      localKind: text(record.localKind, 'localKind'), localId: text(record.localId, 'localId'),
      scope: text(record.scope, 'scope'), hidden: record.hidden === true, providerDeleteAuthorized: record.providerDeleteAuthorized === true });
  }

  function sameTombstone(tombstone, target) {
    return ['tombstoneId', 'generation', 'localKind', 'localId', 'scope'].every(key => tombstone[key] === target[key]);
  }

  function policy(context) {
    check(authorize, context, 'DELETION_UNAVAILABLE');
  }

  function capabilitiesFor(context) {
    return capabilityView(synchronousCall(getCapabilities, context));
  }

  function requireActive(context) {
    if (!context.tombstone.hidden || !context.tombstone.providerDeleteAuthorized) {
      fail('DELETION_LOCAL_GATE', 'Provider deletion requires an authorized, locally hidden tombstone');
    }
    check(verifyTarget, context, 'DELETION_TARGET_UNVERIFIED');
  }

  function contextFor(operation, actor, targetId) {
    const row = get(`SELECT ${TARGET_FIELDS} FROM main.ac_provider_delete_targets WHERE target_id=?`, text(targetId, 'targetId'));
    if (!row) unavailable();
    const target = Object.freeze({ ...row });
    const tombstone = tombstoneFor(operation, actor, target.tombstoneId);
    const context = { operation, actor, target, tombstone };
    policy(context);
    if (!sameTombstone(tombstone, target)) unavailable();
    return context;
  }

  function latestDispatch(targetId) {
    const row = get(`SELECT ${DISPATCH_FIELDS} FROM main.ac_provider_delete_dispatches WHERE target_id=? ORDER BY dispatch_seq DESC LIMIT 1`, targetId);
    if (!row) return null;
    const { capabilitiesJson, ...dispatch } = row;
    return Object.freeze({ ...dispatch, capabilitiesAtDispatch: capabilityView(JSON.parse(capabilitiesJson)) });
  }

  function latestObservation(dispatchId) {
    const row = get(`SELECT ${OBSERVATION_FIELDS} FROM main.ac_provider_delete_observations WHERE dispatch_id=? ORDER BY observation_seq DESC LIMIT 1`, dispatchId);
    return row ? Object.freeze({ ...row }) : null;
  }

  function priorDispatchBlocks(target, capabilities) {
    return Boolean(get(`SELECT 1 FROM main.ac_provider_delete_targets AS prior
      JOIN main.ac_provider_delete_dispatches AS d ON d.dispatch_seq=(
        SELECT MAX(s.dispatch_seq) FROM main.ac_provider_delete_dispatches AS s WHERE s.target_id=prior.target_id)
      LEFT JOIN main.ac_provider_delete_observations AS o ON o.observation_seq=(
        SELECT MAX(s.observation_seq) FROM main.ac_provider_delete_observations AS s WHERE s.dispatch_id=d.dispatch_id)
      WHERE prior.idempotency_key=? AND prior.target_id<>? AND
        (o.failure_disposition IS NOT 'confirmed_no_execution' OR COALESCE(o.retry_at,0)>? OR ?<> 'supported')
      LIMIT 1`, target.idempotencyKey, target.targetId, now(), capabilities.idempotency));
  }

  function view(context, capabilities = capabilitiesFor(context)) {
    const { target, tombstone } = context;
    const dispatch = latestDispatch(target.targetId);
    const observation = dispatch ? latestObservation(dispatch.dispatchId) : null;
    const state = observation?.state ?? (dispatch ? 'unknown' : 'ready');
    const blockedByPriorDispatch = priorDispatchBlocks(target, capabilities);
    const retrySafe = tombstone.hidden && tombstone.providerDeleteAuthorized && state === 'failed' && !blockedByPriorDispatch &&
      observation.failureDisposition === 'confirmed_no_execution' && capabilities.deletion === 'supported' &&
      capabilities.idempotency === 'supported';
    const alert = ['unknown', 'pending', 'requested_unverified', 'failed'].includes(state) ||
      (state === 'ready' && (blockedByPriorDispatch || capabilities.deletion !== 'supported'));
    return Object.freeze({ ...target, localHidden: tombstone.hidden, capabilities, state, alert, blockedByPriorDispatch,
      verifiedDeleted: state === 'succeeded', retrySafe, latestDispatch: dispatch, latestObservation: observation });
  }

  function emit(type, target, at, extra = {}) {
    synchronousCall(onEvent, { type, at, targetId: target.targetId, tombstoneId: target.tombstoneId,
      generation: target.generation, provider: target.provider, ...extra });
  }

  return Object.freeze({
    registerTarget(actor, input) {
      const locator = Object.freeze({ provider: text(input?.provider, 'provider'), ownerId: text(input?.ownerId, 'ownerId'),
        targetKind: text(input?.targetKind, 'targetKind'), targetRef: text(input?.targetRef, 'targetRef', 1024) });
      const tombstoneId = text(input?.tombstoneId, 'tombstoneId');
      return write(() => {
        const operation = 'registerTarget';
        const tombstone = tombstoneFor(operation, actor, tombstoneId);
        const { generation, localKind, localId, scope } = tombstone;
        // A new local tombstone does not change the remote object's deletion identity.
        const idempotencyKey = hashIdentity(['ac-provider-delete-v1', locator.provider, locator.ownerId, locator.targetKind, locator.targetRef]);
        const old = get(`SELECT ${TARGET_FIELDS} FROM main.ac_provider_delete_targets
          WHERE tombstone_id=? AND provider=? AND owner_id=? AND target_kind=? AND target_ref=?`,
        tombstoneId, locator.provider, locator.ownerId, locator.targetKind, locator.targetRef);
        const target = Object.freeze(old ? { ...old } : { targetId: randomUUID(), tombstoneId, generation, localKind, localId, scope,
          ...locator, idempotencyKey, registeredAt: now() });
        const context = { operation, actor, tombstone, target };
        policy(context);
        requireActive(context);
        if (old) {
          if (old.idempotencyKey !== idempotencyKey || !sameTombstone(tombstone, target)) unavailable();
          return view(context);
        }
        run(`INSERT INTO main.ac_provider_delete_targets (target_id,tombstone_id,generation,local_kind,local_id,scope,provider,owner_id,
          target_kind,target_ref,idempotency_key,registered_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, target.targetId, tombstoneId,
        generation, localKind, localId, scope, locator.provider, locator.ownerId, locator.targetKind, locator.targetRef,
        idempotencyKey, target.registeredAt);
        emit('provider_deletion.target_registered', target, target.registeredAt);
        return view(context);
      });
    },

    getTarget(actor, { targetId }) {
      return read(() => view(contextFor('getTarget', actor, targetId)));
    },

    listTargets(actor, { tombstoneId, after = '', limit = 100 }) {
      tombstoneId = text(tombstoneId, 'tombstoneId');
      if (after) text(after, 'after');
      if (typeof after !== 'string' || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        fail('INVALID_DELETION_INPUT', 'Invalid provider deletion target page');
      }
      return read(() => {
        const operation = 'listTargets';
        const tombstone = tombstoneFor(operation, actor, tombstoneId);
        policy({ operation, actor, tombstone, target: null });
        const rows = db.prepare(`SELECT ${TARGET_FIELDS} FROM main.ac_provider_delete_targets
          WHERE tombstone_id=? AND target_id>? ORDER BY target_id LIMIT ?`).all(tombstoneId, after, limit + 1);
        const results = rows.slice(0, limit).map(row => {
          const target = Object.freeze({ ...row });
          const context = { operation: 'getTarget', actor, tombstone, target };
          policy(context);
          if (!sameTombstone(tombstone, target)) unavailable();
          return view(context);
        });
        return Object.freeze({ targets: Object.freeze(results), nextCursor: rows.length > limit ? results.at(-1).targetId : null });
      });
    },

    prepareDispatch(actor, { targetId }) {
      return write(() => {
        const context = contextFor('prepareDispatch', actor, targetId);
        requireActive(context);
        const { target } = context;
        const capabilities = capabilitiesFor(context);
        const status = view(context, capabilities);
        if (capabilities.deletion !== 'supported') {
          fail('DELETION_CAPABILITY_UNAVAILABLE', 'The provider has no confirmed deletion capability');
        }
        const dispatchedAt = now();
        if (status.blockedByPriorDispatch || (status.state !== 'ready' &&
            (!status.retrySafe || (status.latestObservation.retryAt ?? 0) > dispatchedAt))) {
          fail('DELETION_RECONCILIATION_REQUIRED', 'A new request is blocked until the recorded outcome permits retry');
        }
        const dispatchId = randomUUID();
        run(`INSERT INTO main.ac_provider_delete_dispatches (dispatch_id,target_id,dispatched_at,capabilities_json)
          VALUES (?,?,?,?)`, dispatchId, targetId, dispatchedAt, JSON.stringify(capabilities));
        emit('provider_deletion.dispatched', target, dispatchedAt, { dispatchId, state: 'unknown', alert: true });
        return Object.freeze({ ...target, dispatchId, dispatchedAt, capabilities });
      });
    },

    recordObservation(actor, input) {
      const dispatchId = text(input?.dispatchId, 'dispatchId');
      return write(() => {
        const context = contextFor('recordObservation', actor, input?.targetId);
        const { target } = context;
        const dispatch = latestDispatch(target.targetId);
        if (dispatch?.dispatchId !== dispatchId) {
          fail('DELETION_OBSERVATION_MISMATCH', 'Only the latest dispatch can be reconciled');
        }
        const previous = latestObservation(dispatchId);
        const observation = observationInput(input, previous);
        const capabilities = capabilitiesFor(context);
        if (observation.outcome === 'succeeded' && observation.verificationMethod === 'provider' &&
            capabilities.verification !== 'supported') {
          fail('DELETION_VERIFICATION_UNAVAILABLE', 'Provider deletion verification capability has not been confirmed');
        }
        check(verifyObservation, { ...context, dispatch, observation, previous }, 'DELETION_EVIDENCE_UNVERIFIED');
        if (previous && Object.keys(observation).every(key => observation[key] === previous[key])) return view(context, capabilities);
        if (previous?.outcome === 'succeeded' || previous?.failureDisposition === 'confirmed_no_execution') {
          fail('DELETION_OBSERVATION_CONFLICT', 'A confirmed dispatch disposition cannot be overwritten');
        }
        // A timeout changes the observation, while a prior receipt or failure stays visible.
        const state = observation.outcome === 'unknown' && previous ? previous.state : observation.outcome;
        const observedAt = now();
        run(`INSERT INTO main.ac_provider_delete_observations (dispatch_id,outcome,state,evidence_ref,verification_method,
          provider_operation_id,error_code,failure_disposition,retry_at,observed_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        dispatchId, observation.outcome, state, observation.evidenceRef, observation.verificationMethod, observation.providerOperationId,
        observation.errorCode, observation.failureDisposition, observation.retryAt, observedAt);
        emit('provider_deletion.observed', target, observedAt, { dispatchId, observedOutcome: observation.outcome, state,
          alert: state !== 'succeeded' });
        return view(context, capabilities);
      });
    },
  });
}
