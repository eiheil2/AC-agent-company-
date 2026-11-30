import { createHash, randomUUID } from 'node:crypto';

const RETRYABLE_STATES = new Set(['ready', 'preexecution_failed']);
const RESULT_STATES = new Set(['succeeded', 'preexecution_failed', 'partial', 'postexecution_failed']);
const INCOMPLETE_STATES = new Set(['partial', 'postexecution_failed']);

export class ActionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'ActionError';
    this.code = code;
  }
}

function fail(code, message, options) {
  throw new ActionError(code, message, options);
}

function text(value, name, maxLength = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > maxLength ||
      !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value)) {
    fail('INVALID_ACTION_INPUT', `${name} must be nonempty text of at most ${maxLength} characters`);
  }
  return value;
}

function optionalText(value, name, maxLength) {
  return value == null ? null : text(value, name, maxLength);
}

function wholeNumber(value, name, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail('INVALID_ACTION_INPUT', `${name} must be a safe integer greater than or equal to ${minimum}`);
  }
  return value;
}

// Sort object keys and reject JavaScript values that cannot round-trip as JSON.
function canonicalJson(value, name, depth = 0, parents = new Set()) {
  const invalid = () => fail('INVALID_ACTION_INPUT', `${name} must be plain, acyclic JSON`);
  if (depth > 64) invalid();
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)) return JSON.stringify(value);
  if (typeof value !== 'object' || parents.has(value) || Object.getOwnPropertySymbols(value).length) invalid();
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) invalid();
  const keys = Object.getOwnPropertyNames(value).filter(key => !array || key !== 'length');
  if (array && (keys.length !== value.length || keys.some((key, index) => key !== String(index)))) invalid();
  if (!array) keys.sort();
  parents.add(value);
  try {
    const entries = keys.map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
      const encoded = canonicalJson(descriptor.value, name, depth + 1, parents);
      return array ? encoded : `${JSON.stringify(key)}:${encoded}`;
    });
    return array ? `[${entries.join(',')}]` : `{${entries.join(',')}}`;
  } finally {
    parents.delete(value);
  }
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function actionIdentity({ projectId, taskId, logicalAction, targetScope, args }) {
  text(projectId, 'projectId');
  text(taskId, 'taskId');
  text(logicalAction, 'logicalAction');
  text(targetScope, 'targetScope', 2048);
  const argsJson = canonicalJson(args, 'args');
  const normalizedArgsHash = hash(argsJson);
  const idempotencyKey = hash(JSON.stringify(['ac-action-v1', projectId, taskId, logicalAction, targetScope, normalizedArgsHash]));
  return { argsJson, normalizedArgsHash, idempotencyKey };
}

function frozenJson(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) frozenJson(child);
    Object.freeze(value);
  }
  return value;
}

function isAsyncResult(value) {
  if (value == null || typeof value.then !== 'function') return false;
  Promise.resolve(value).catch(() => {});
  return true;
}

function requireTrustedDecision(hook, context, code) {
  let decision;
  try {
    decision = hook?.(Object.freeze(context));
    isAsyncResult(decision);
  } catch (cause) {
    fail(code, `Trusted ${context.operation} check failed`, { cause });
  }
  if (decision !== true) fail(code, `Trusted ${context.operation} check did not approve`);
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS main.ac_action_intents (
    intent_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    logical_action TEXT NOT NULL,
    target_scope TEXT NOT NULL,
    normalized_args_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    risk TEXT NOT NULL,
    required_approval INTEGER NOT NULL CHECK (required_approval IN (0, 1)),
    policy_epoch INTEGER NOT NULL CHECK (policy_epoch >= 0),
    created_at INTEGER NOT NULL,
    UNIQUE (project_id, task_id, logical_action, target_scope, normalized_args_hash)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_action_task_intents ON ac_action_intents (task_id, intent_id);

  CREATE TABLE IF NOT EXISTS main.ac_action_intent_policy_epochs (
    intent_id TEXT NOT NULL REFERENCES ac_action_intents (intent_id),
    previous_policy_epoch INTEGER NOT NULL CHECK (previous_policy_epoch >= 0),
    policy_epoch INTEGER NOT NULL CHECK (policy_epoch > previous_policy_epoch),
    refreshed_at INTEGER NOT NULL,
    invalidated_approval_ids_json TEXT NOT NULL,
    PRIMARY KEY (intent_id, policy_epoch)
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS main.ac_action_keep_policy_epoch_update
    BEFORE UPDATE ON ac_action_intent_policy_epochs
    BEGIN SELECT RAISE(ABORT, 'action policy refresh history is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS main.ac_action_keep_policy_epoch_delete
    BEFORE DELETE ON ac_action_intent_policy_epochs
    BEGIN SELECT RAISE(ABORT, 'action policy refresh history is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS main.ac_action_keep_policy_epoch_replace
    BEFORE INSERT ON ac_action_intent_policy_epochs
    WHEN EXISTS (SELECT 1 FROM ac_action_intent_policy_epochs WHERE intent_id = NEW.intent_id AND policy_epoch = NEW.policy_epoch)
    BEGIN SELECT RAISE(ABORT, 'action policy refresh history is immutable'); END;

  CREATE TABLE IF NOT EXISTS main.ac_action_approvals (
    approval_id TEXT PRIMARY KEY NOT NULL,
    intent_id TEXT NOT NULL REFERENCES ac_action_intents (intent_id),
    normalized_args_hash TEXT NOT NULL,
    policy_epoch INTEGER NOT NULL,
    requested_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > requested_at),
    approved_at INTEGER,
    revoked_at INTEGER,
    consumed_at INTEGER,
    CHECK (consumed_at IS NULL OR (approved_at IS NOT NULL AND revoked_at IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_action_intent_approvals ON ac_action_approvals (intent_id, requested_at);

  CREATE TABLE IF NOT EXISTS main.ac_action_dispatches (
    dispatch_seq INTEGER PRIMARY KEY,
    dispatch_id TEXT NOT NULL UNIQUE,
    intent_id TEXT NOT NULL REFERENCES ac_action_intents (intent_id),
    attempt_id TEXT NOT NULL,
    fence INTEGER NOT NULL CHECK (fence > 0),
    invocation_id TEXT NOT NULL,
    adapter_request_id TEXT NOT NULL,
    provider_request_id TEXT,
    approval_id TEXT UNIQUE REFERENCES ac_action_approvals (approval_id),
    dispatched_at INTEGER NOT NULL,
    UNIQUE (intent_id, adapter_request_id)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_action_intent_dispatches ON ac_action_dispatches (intent_id, dispatch_seq);

  CREATE TABLE IF NOT EXISTS main.ac_action_observations (
    observation_seq INTEGER PRIMARY KEY,
    dispatch_id TEXT NOT NULL REFERENCES ac_action_dispatches (dispatch_id),
    state TEXT NOT NULL CHECK (state IN ('pending', 'succeeded', 'preexecution_failed', 'partial', 'postexecution_failed', 'resolved')),
    provider_operation_id TEXT,
    observed_result_json TEXT NOT NULL,
    evidence_ref TEXT NOT NULL,
    verification_method TEXT,
    error_class TEXT,
    observed_at INTEGER NOT NULL,
    UNIQUE (dispatch_id, state)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS main.ac_action_dispatch_observations ON ac_action_observations (dispatch_id, observation_seq);
`;

const INTENT_FIELDS = `intent_id AS intentId, project_id AS projectId, task_id AS taskId,
  logical_action AS logicalAction, target_scope AS targetScope, normalized_args_hash AS normalizedArgsHash,
  idempotency_key AS idempotencyKey, risk, required_approval AS requiredApproval,
  COALESCE((SELECT MAX(epochs.policy_epoch) FROM main.ac_action_intent_policy_epochs AS epochs
    WHERE epochs.intent_id = ac_action_intents.intent_id), policy_epoch) AS policyEpoch, created_at AS createdAt`;
const APPROVAL_FIELDS = `approval_id AS approvalId, intent_id AS intentId, normalized_args_hash AS normalizedArgsHash,
  policy_epoch AS policyEpoch, requested_at AS requestedAt, expires_at AS expiresAt, approved_at AS approvedAt,
  revoked_at AS revokedAt, consumed_at AS consumedAt`;
const DISPATCH_FIELDS = `dispatch_id AS dispatchId, intent_id AS intentId, attempt_id AS attemptId, fence,
  invocation_id AS invocationId, adapter_request_id AS adapterRequestId, provider_request_id AS providerRequestId,
  approval_id AS approvalId, dispatched_at AS dispatchedAt`;
const OBSERVATION_FIELDS = `state, provider_operation_id AS providerOperationId, evidence_ref AS evidenceRef,
  verification_method AS verificationMethod, error_class AS errorClass, observed_result_json AS resultJson,
  observed_at AS observedAt`;

export function approvalStepUpTarget({ projectId, taskId, approvalId, intentId, normalizedArgsHash, policyEpoch, expiresAt }) {
  text(projectId, 'projectId');
  text(taskId, 'taskId');
  text(approvalId, 'approvalId');
  text(intentId, 'intentId');
  if (typeof normalizedArgsHash !== 'string' || !/^[a-f0-9]{64}$/.test(normalizedArgsHash)) {
    fail('INVALID_ACTION_INPUT', 'Expected an exact arguments hash');
  }
  wholeNumber(policyEpoch, 'policyEpoch');
  wholeNumber(expiresAt, 'expiresAt', 1);
  return hash(JSON.stringify(['ac-action-approval-v1', projectId, taskId, approvalId, intentId, normalizedArgsHash, policyEpoch, expiresAt]));
}

function approvalStatus(approval, now) {
  if (approval.consumedAt !== null) return 'consumed';
  if (approval.revokedAt !== null) return 'revoked';
  if (approval.expiresAt <= now) return 'expired';
  return approval.approvedAt === null ? 'pending' : 'approved';
}

/**
 * Host-only, synchronous ledger on a caller-owned node:sqlite DatabaseSync.
 * authorize and verifyEvidence receive operation context and must return literal true.
 * onEvent runs in the same transaction and may write local task events and Outbox rows
 * on this connection. Hooks must finish synchronously and leave the transaction open.
 * clock returns Unix milliseconds. Use a persistent SQLite connection configured for
 * durable commits in production.
 *
 * Only a newly returned dispatch ticket permits a provider call. Pass its immutable
 * args and idempotencyKey through unchanged. An unknown, pending, or incomplete
 * outcome requires reconciliation against the recorded operation or human evidence.
 * refreshIntentPolicy authorizes the proposed epoch for the same payload and requires
 * fresh approval after an epoch change. Read methods can join the host's transaction.
 */
export function createActionService(db, { authorize, verifyEvidence, clock = Date.now, onEvent, migrate = true } = {}) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function' || typeof db.isTransaction !== 'boolean') {
    fail('INVALID_ACTION_CONFIG', 'A node:sqlite DatabaseSync connection is required');
  }
  for (const [name, hook] of Object.entries({ authorize, verifyEvidence, clock, onEvent })) {
    if (hook !== undefined && (typeof hook !== 'function' || hook.constructor?.name === 'AsyncFunction')) {
      fail('INVALID_ACTION_CONFIG', `${name} must be synchronous`);
    }
  }

  // A ticket must be returned only after this service's COMMIT succeeds.
  function write(fn) {
    if (db.isTransaction) fail('ACTION_TRANSACTION_ACTIVE', 'Ledger writes require a top-level transaction');
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (cause) {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK'); }
        catch (rollbackError) { throw new AggregateError([cause, rollbackError], 'Action ledger transaction and rollback failed'); }
      }
      throw cause;
    }
  }

  if (migrate) write(() => db.exec(SCHEMA));
  const now = () => wholeNumber(clock(), 'clock result');
  const get = (sql, ...values) => db.prepare(sql).get(...values);
  const all = (sql, ...values) => db.prepare(sql).all(...values);
  const run = (sql, ...values) => db.prepare(sql).run(...values);

  function gate(operation, actor, intent, at, details = {}) {
    requireTrustedDecision(authorize, { operation, actor, intent, now: at, ...details }, 'ACTION_NOT_AUTHORIZED');
  }

  function emit(type, intent, at, details = {}) {
    const event = Object.freeze({ type, taskId: intent.taskId, projectId: intent.projectId, intentId: intent.intentId, at, ...details });
    if (isAsyncResult(onEvent?.(event))) fail('INVALID_ACTION_CONFIG', 'onEvent must finish synchronously');
  }

  function latestObservation(dispatchId) {
    return get(`SELECT ${OBSERVATION_FIELDS} FROM main.ac_action_observations
      WHERE dispatch_id = ? ORDER BY observation_seq DESC LIMIT 1`, dispatchId);
  }

  function latestDispatch(intentId) {
    return get(`SELECT ${DISPATCH_FIELDS} FROM main.ac_action_dispatches
      WHERE intent_id = ? ORDER BY dispatch_seq DESC LIMIT 1`, intentId);
  }

  function intentView(row) {
    if (!row) return null;
    const dispatch = latestDispatch(row.intentId);
    const observation = dispatch && latestObservation(dispatch.dispatchId);
    return Object.freeze({ ...row, requiredApproval: Boolean(row.requiredApproval),
      state: observation?.state ?? (dispatch ? 'unknown' : 'ready'), dispatchId: dispatch?.dispatchId ?? null,
      providerOperationId: observation?.providerOperationId ?? null });
  }

  function getIntent(intentId) {
    return intentView(get(`SELECT ${INTENT_FIELDS} FROM main.ac_action_intents WHERE intent_id = ?`, text(intentId, 'intentId')));
  }

  function requireIntent(intentId) {
    const intent = getIntent(intentId);
    if (!intent) fail('ACTION_NOT_FOUND', 'Action intent does not exist');
    return intent;
  }

  function readApproval(approvalId, at) {
    const row = get(`SELECT ${APPROVAL_FIELDS} FROM main.ac_action_approvals WHERE approval_id = ?`, text(approvalId, 'approvalId'));
    return row ? Object.freeze({ ...row, state: approvalStatus(row, at) }) : null;
  }

  function requireApproval(approvalId, at) {
    const approval = readApproval(approvalId, at);
    if (!approval) fail('APPROVAL_NOT_FOUND', 'Action approval does not exist');
    return approval;
  }

  function dispatchView(row) {
    if (!row) return null;
    const observation = latestObservation(row.dispatchId);
    return Object.freeze({ ...row, observation: observation ? observationView(observation) : null,
      state: observation?.state ?? 'unknown', providerOperationId: observation?.providerOperationId ?? null });
  }

  function observationView({ resultJson, ...observation }) {
    return Object.freeze({ ...observation, finality: observation.state === 'pending' ? 'pending' : 'final',
      observedResult: frozenJson(JSON.parse(resultJson)) });
  }

  function getDispatch(dispatchId) {
    return dispatchView(get(`SELECT ${DISPATCH_FIELDS} FROM main.ac_action_dispatches WHERE dispatch_id = ?`, text(dispatchId, 'dispatchId')));
  }

  function currentDispatch(dispatchId) {
    const dispatch = getDispatch(dispatchId);
    if (!dispatch) fail('DISPATCH_NOT_FOUND', 'Action dispatch does not exist');
    const intent = requireIntent(dispatch.intentId);
    if (intent.dispatchId !== dispatchId) fail('ACTION_DISPATCH_STALE', 'A newer dispatch exists for this action');
    return { intent, dispatch };
  }

  function requireDispatchable(intent) {
    if (!RETRYABLE_STATES.has(intent.state)) fail('ACTION_DISPATCH_BLOCKED', `Action is ${intent.state}`);
  }

  function findByKey(idempotencyKey) {
    return intentView(get(`SELECT ${INTENT_FIELDS} FROM main.ac_action_intents WHERE idempotency_key = ?`, idempotencyKey));
  }

  function findIntent(identity) {
    return findByKey(actionIdentity(identity).idempotencyKey);
  }

  function createIntent({ projectId, taskId, logicalAction, targetScope, args, risk, requiredApproval, policyEpoch, actor }) {
    text(risk, 'risk');
    if (typeof requiredApproval !== 'boolean') fail('INVALID_ACTION_INPUT', 'requiredApproval must be boolean');
    wholeNumber(policyEpoch, 'policyEpoch');
    const { argsJson, normalizedArgsHash, idempotencyKey } = actionIdentity({ projectId, taskId, logicalAction, targetScope, args });
    return write(() => {
      const createdAt = now();
      const existing = findByKey(idempotencyKey);
      const intent = existing ?? Object.freeze({ intentId: randomUUID(), projectId, taskId, logicalAction, targetScope,
        normalizedArgsHash, idempotencyKey, risk, requiredApproval, policyEpoch, createdAt, state: 'ready',
        dispatchId: null, providerOperationId: null });
      gate('createIntent', actor, intent, createdAt, { args: frozenJson(JSON.parse(argsJson)) });
      if (existing) {
        if (existing.risk !== risk || existing.requiredApproval !== requiredApproval || existing.policyEpoch !== policyEpoch) {
          fail('ACTION_INTENT_CONFLICT', 'The logical action already has different policy metadata');
        }
        return existing;
      }
      run(`INSERT INTO main.ac_action_intents
        (intent_id, project_id, task_id, logical_action, target_scope, normalized_args_hash, idempotency_key,
          risk, required_approval, policy_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      intent.intentId, projectId, taskId, logicalAction, targetScope, normalizedArgsHash, idempotencyKey, risk, Number(requiredApproval),
      policyEpoch, createdAt);
      emit('action.intent_created', intent, createdAt, { state: 'ready' });
      return intent;
    });
  }

  function refreshIntentPolicy({ intentId, args, policyEpoch, actor }) {
    wholeNumber(policyEpoch, 'policyEpoch');
    const argsJson = canonicalJson(args, 'args');
    return write(() => {
      const intent = requireIntent(intentId);
      requireDispatchable(intent);
      if (hash(argsJson) !== intent.normalizedArgsHash) fail('ACTION_ARGUMENTS_CHANGED', 'Refresh arguments do not match the saved intent');
      const previousPolicyEpoch = intent.policyEpoch;
      if (policyEpoch < previousPolicyEpoch) fail('ACTION_POLICY_EPOCH_STALE', 'Action policy epoch cannot move backwards');
      const proposedIntent = Object.freeze({ ...intent, policyEpoch });
      const at = now();
      gate('refreshIntentPolicy', actor, intent, at, { proposedIntent, args: frozenJson(JSON.parse(argsJson)) });
      if (policyEpoch === previousPolicyEpoch) return intent;

      const revoked = all(`UPDATE main.ac_action_approvals SET revoked_at = ?
        WHERE intent_id = ? AND policy_epoch < ? AND consumed_at IS NULL AND revoked_at IS NULL
        RETURNING approval_id AS approvalId`, at, intentId, policyEpoch);
      const invalidatedApprovalIds = Object.freeze(revoked.map(row => row.approvalId).sort());
      run(`INSERT INTO main.ac_action_intent_policy_epochs
        (intent_id, previous_policy_epoch, policy_epoch, refreshed_at, invalidated_approval_ids_json) VALUES (?, ?, ?, ?, ?)`,
      intentId, previousPolicyEpoch, policyEpoch, at, JSON.stringify(invalidatedApprovalIds));
      emit('action.intent_policy_refreshed', proposedIntent, at, { previousPolicyEpoch, policyEpoch, invalidatedApprovalIds });
      return proposedIntent;
    });
  }

  function requestApproval({ intentId, expiresAt, actor }) {
    wholeNumber(expiresAt, 'expiresAt');
    return write(() => {
      const intent = requireIntent(intentId);
      requireDispatchable(intent);
      const at = now();
      const active = get(`SELECT ${APPROVAL_FIELDS} FROM main.ac_action_approvals
        WHERE intent_id = ? AND policy_epoch = ? AND expires_at > ? AND revoked_at IS NULL AND consumed_at IS NULL`,
      intentId, intent.policyEpoch, at);
      const approval = Object.freeze(active ? { ...active, state: approvalStatus(active, at) } : {
        approvalId: randomUUID(), intentId, normalizedArgsHash: intent.normalizedArgsHash, policyEpoch: intent.policyEpoch,
        requestedAt: at, expiresAt, approvedAt: null, revokedAt: null, consumedAt: null, state: 'pending',
      });
      gate('requestApproval', actor, intent, at, { approval });
      if (active) return approval;
      if (expiresAt <= at) fail('APPROVAL_EXPIRED', 'Approval expiry must be in the future');
      run(`INSERT INTO main.ac_action_approvals
        (approval_id, intent_id, normalized_args_hash, policy_epoch, requested_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)`,
      approval.approvalId, intentId, intent.normalizedArgsHash, intent.policyEpoch, at, expiresAt);
      emit('action.approval_requested', intent, at, { approvalId: approval.approvalId });
      return approval;
    });
  }

  function matchApproval(approval, intent, expected) {
    if (expected === undefined) return;
    if (!expected || expected.projectId !== intent.projectId || expected.taskId !== intent.taskId ||
        expected.normalizedArgsHash !== intent.normalizedArgsHash || expected.normalizedArgsHash !== approval.normalizedArgsHash ||
        expected.policyEpoch !== approval.policyEpoch || expected.expiresAt !== approval.expiresAt ||
        (expected.approvalState !== undefined && expected.approvalState !== approval.state)) {
      fail('APPROVAL_MISMATCH', 'Approval does not match the reviewed request');
    }
  }

  function approve({ approvalId, actor, expected, reason, stepUpProof }, validateReview) {
    if (validateReview !== undefined && typeof validateReview !== 'function') fail('INVALID_ACTION_INPUT', 'Invalid trusted approval validator');
    return write(() => {
      const at = now();
      const approval = requireApproval(approvalId, at);
      const intent = requireIntent(approval.intentId);
      matchApproval(approval, intent, expected);
      gate('approve', actor, intent, at, { approval, stepUpProof, expected });
      if (validateReview) requireTrustedDecision(validateReview, { operation: 'approve', actor, intent, approval }, 'ACTION_NOT_AUTHORIZED');
      if (approval.policyEpoch !== intent.policyEpoch) fail('APPROVAL_MISMATCH', 'Approval does not bind the current policy epoch');
      if (approval.state === 'expired') fail('APPROVAL_EXPIRED', 'Approval has expired');
      if (approval.state === 'approved') return approval;
      if (approval.state !== 'pending') fail('APPROVAL_UNAVAILABLE', `Approval is ${approval.state}`);
      requireDispatchable(intent);
      const approvedAt = now();
      if (approval.expiresAt <= approvedAt) fail('APPROVAL_EXPIRED', 'Approval has expired');
      run('UPDATE main.ac_action_approvals SET approved_at = ? WHERE approval_id = ?', approvedAt, approvalId);
      emit('action.approval_granted', intent, approvedAt, { approvalId, actorId: actor?.principal_id,
        reasonHash: reason === undefined ? null : hash(text(reason, 'review reason', 512)) });
      return requireApproval(approvalId, approvedAt);
    });
  }

  function revokeApproval({ approvalId, actor, expected, reason }, validateReview) {
    if (validateReview !== undefined && typeof validateReview !== 'function') fail('INVALID_ACTION_INPUT', 'Invalid trusted approval validator');
    return write(() => {
      const at = now();
      const approval = requireApproval(approvalId, at);
      const intent = requireIntent(approval.intentId);
      matchApproval(approval, intent, expected);
      gate('revokeApproval', actor, intent, at, { approval, expected });
      if (validateReview) requireTrustedDecision(validateReview, { operation: 'revokeApproval', actor, intent, approval }, 'ACTION_NOT_AUTHORIZED');
      if (approval.state === 'revoked') return approval;
      if (approval.state === 'consumed') fail('APPROVAL_UNAVAILABLE', 'Approval has already been consumed');
      run('UPDATE main.ac_action_approvals SET revoked_at = ? WHERE approval_id = ?', at, approvalId);
      emit('action.approval_revoked', intent, at, { approvalId, actorId: actor?.principal_id,
        reasonHash: reason === undefined ? null : hash(text(reason, 'review reason', 512)) });
      return requireApproval(approvalId, at);
    });
  }

  function dispatch({ intentId, args, attemptId, fence, invocationId, adapterRequestId, providerRequestId, approvalId, actor }, validateDispatch) {
    if (validateDispatch !== undefined && typeof validateDispatch !== 'function') fail('INVALID_ACTION_INPUT', 'Invalid trusted dispatch validator');
    text(attemptId, 'attemptId');
    wholeNumber(fence, 'fence', 1);
    text(invocationId, 'invocationId');
    text(adapterRequestId, 'adapterRequestId');
    providerRequestId = optionalText(providerRequestId, 'providerRequestId');
    approvalId = optionalText(approvalId, 'approvalId');
    const argsJson = canonicalJson(args, 'args');
    return write(() => {
      const intent = requireIntent(intentId);
      requireDispatchable(intent);
      if (hash(argsJson) !== intent.normalizedArgsHash) fail('ACTION_ARGUMENTS_CHANGED', 'Dispatch arguments do not match the saved intent');
      const at = now();
      const approval = approvalId === null ? null : requireApproval(approvalId, at);
      if (intent.requiredApproval && !approval) fail('APPROVAL_REQUIRED', 'This action requires approval');
      if (approval) {
        if (approval.intentId !== intentId || approval.normalizedArgsHash !== intent.normalizedArgsHash || approval.policyEpoch !== intent.policyEpoch) {
          fail('APPROVAL_MISMATCH', 'Approval does not bind this action and policy epoch');
        }
        if (approval.state === 'expired') fail('APPROVAL_EXPIRED', 'Approval has expired');
        if (approval.state !== 'approved') fail('APPROVAL_UNAVAILABLE', `Approval is ${approval.state}`);
      }
      if (get('SELECT 1 FROM main.ac_action_dispatches WHERE intent_id = ? AND adapter_request_id = ?', intentId, adapterRequestId)) {
        fail('DISPATCH_ALREADY_RECORDED', 'This adapter request was already recorded');
      }
      const args = frozenJson(JSON.parse(argsJson));
      const claim = Object.freeze({ dispatchId: randomUUID(), intentId, attemptId, fence, invocationId, adapterRequestId,
        providerRequestId, approvalId });
      gate('dispatch', actor, intent, at, { approval, dispatch: claim, args });
      if (validateDispatch) requireTrustedDecision(validateDispatch, { ...claim, operation: 'dispatch_validation' }, 'ACTION_NOT_AUTHORIZED');
      const dispatchedAt = now();
      if (approval?.expiresAt <= dispatchedAt) fail('APPROVAL_EXPIRED', 'Approval has expired');
      run(`INSERT INTO main.ac_action_dispatches
        (dispatch_id, intent_id, attempt_id, fence, invocation_id, adapter_request_id, provider_request_id, approval_id, dispatched_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      claim.dispatchId, intentId, attemptId, fence, invocationId, adapterRequestId, providerRequestId, approvalId, dispatchedAt);
      if (approval) run('UPDATE main.ac_action_approvals SET consumed_at = ? WHERE approval_id = ?', dispatchedAt, approvalId);
      emit('action.dispatched', intent, dispatchedAt, { dispatchId: claim.dispatchId, approvalId, attemptId, fence, state: 'unknown' });
      return Object.freeze({ ...claim, dispatchedAt, idempotencyKey: intent.idempotencyKey, args });
    });
  }

  function markUnknown({ dispatchId, actor }) {
    const { intent, dispatch } = currentDispatch(dispatchId);
    gate('markUnknown', actor, intent, now(), { dispatch });
    if (dispatch.state !== 'unknown') fail('ACTION_STATE_CONFLICT', `Dispatch is already ${dispatch.state}`);
    return dispatch;
  }

  function observe(operation, state, input) {
    return write(() => {
      let { dispatchId, providerOperationId, observedResult = null, evidenceRef, verificationMethod, errorClass, actor } =
        typeof input === 'function' ? input() : input;
      providerOperationId = optionalText(providerOperationId, 'providerOperationId');
      text(evidenceRef, 'evidenceRef', 4096);
      verificationMethod = optionalText(verificationMethod, 'verificationMethod');
      errorClass = optionalText(errorClass, 'errorClass');
      const resultJson = canonicalJson(observedResult, 'observedResult');
      const { intent, dispatch } = currentDispatch(dispatchId);
      const at = now();
      if (dispatch.providerOperationId && providerOperationId && dispatch.providerOperationId !== providerOperationId) {
        fail('PROVIDER_OPERATION_MISMATCH', 'Evidence must identify the recorded provider operation');
      }
      const row = { state, providerOperationId: dispatch.providerOperationId ?? providerOperationId,
        evidenceRef, verificationMethod, errorClass, resultJson, observedAt: at };
      const observation = observationView(row);
      gate(operation, actor, intent, at, { dispatch, observation });
      const previous = latestObservation(dispatchId);
      if (previous?.state === state && Object.keys(row).every(key => key === 'observedAt' || row[key] === previous[key])) {
        return dispatch;
      }
      const allowed = operation === 'resolvePostExecution' ? INCOMPLETE_STATES.has(dispatch.state)
        : dispatch.state === 'unknown' || (dispatch.state === 'pending' && state !== 'pending');
      if (!allowed) fail('ACTION_STATE_CONFLICT', `Cannot record ${state} from ${dispatch.state}`);
      if (state === 'pending' && row.providerOperationId === null) {
        fail('INVALID_ACTION_INPUT', 'Receipt requires providerOperationId');
      }
      requireTrustedDecision(verifyEvidence, { operation, actor, intent, dispatch, observation, now: at }, 'ACTION_EVIDENCE_UNVERIFIED');
      run(`INSERT INTO main.ac_action_observations (dispatch_id, state, provider_operation_id, observed_result_json,
        evidence_ref, verification_method, error_class, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      dispatchId, state, row.providerOperationId, resultJson, evidenceRef, verificationMethod, errorClass, at);
      emit(operation === 'recordReceipt' ? 'action.receipt_recorded' : operation === 'recordResult' ? 'action.result_recorded' : 'action.resolved',
        intent, at, { dispatchId, state, providerOperationId: row.providerOperationId });
      return getDispatch(dispatchId);
    });
  }

  function recoveryBlockers(taskId, limit) {
    text(taskId, 'taskId');
    if (limit !== undefined) wholeNumber(limit, 'limit', 1);
    const rows = all(`SELECT i.intent_id AS intentId, i.project_id AS projectId, i.task_id AS taskId,
        i.idempotency_key AS idempotencyKey, i.normalized_args_hash AS normalizedArgsHash,
        d.dispatch_id AS dispatchId, d.attempt_id AS attemptId, d.fence,
        d.invocation_id AS invocationId, d.adapter_request_id AS adapterRequestId, d.provider_request_id AS providerRequestId,
        o.provider_operation_id AS providerOperationId, o.evidence_ref AS evidenceRef, COALESCE(o.state, 'unknown') AS state
      FROM main.ac_action_intents AS i
      JOIN main.ac_action_dispatches AS d ON d.dispatch_seq = (
        SELECT MAX(recent.dispatch_seq) FROM main.ac_action_dispatches AS recent WHERE recent.intent_id = i.intent_id)
      LEFT JOIN main.ac_action_observations AS o ON o.observation_seq = (
        SELECT MAX(recent.observation_seq) FROM main.ac_action_observations AS recent WHERE recent.dispatch_id = d.dispatch_id)
      WHERE i.task_id = ? AND COALESCE(o.state, 'unknown') IN ('unknown', 'pending', 'partial', 'postexecution_failed')
      ORDER BY d.dispatch_seq LIMIT ?`, taskId, limit ?? -1);
    return Object.freeze(rows.map(row => Object.freeze({ ...row })));
  }

  function pendingApprovals({ projectId, taskId, actor, limit = 50, afterApprovalId }) {
    text(projectId, 'projectId');
    text(taskId, 'taskId');
    if (wholeNumber(limit, 'limit', 1) > 100) fail('INVALID_ACTION_INPUT', 'Approval page exceeds 100 entries');
    const at = now();
    const selector = { projectId, taskId };
    gate('listPendingApprovals', actor, selector, at);
    let after;
    if (afterApprovalId !== undefined) {
      text(afterApprovalId, 'approval page position', 128);
      // Resolve the position after authorization and retain it even after consumption or revocation.
      after = get(`SELECT a.requested_at AS requestedAt, a.approval_id AS approvalId
        FROM main.ac_action_approvals a JOIN main.ac_action_intents i USING(intent_id)
        WHERE i.project_id=? AND i.task_id=? AND a.approval_id=?`, projectId, taskId, afterApprovalId);
      if (!after) fail('APPROVAL_NOT_FOUND', 'Approval page position is unavailable');
    }
    const rows = all(`SELECT a.approval_id AS approvalId, a.intent_id AS intentId,
      a.normalized_args_hash AS normalizedArgsHash, a.policy_epoch AS policyEpoch,
      a.expires_at AS expiresAt, a.approved_at AS approvedAt, i.logical_action AS logicalAction, i.risk
      FROM main.ac_action_approvals AS a JOIN main.ac_action_intents AS i USING(intent_id)
      WHERE i.project_id=? AND i.task_id=? AND a.expires_at>? AND a.revoked_at IS NULL AND a.consumed_at IS NULL
        ${after ? 'AND (a.requested_at,a.approval_id)>(?,?)' : ''}
      ORDER BY a.requested_at,a.approval_id LIMIT ?`, projectId, taskId, at,
    ...(after ? [after.requestedAt, after.approvalId] : []), limit + 1);
    return { entries: rows.slice(0, limit).map(({ approvedAt, ...entry }) => ({ ...entry, state: approvedAt === null ? 'pending' : 'approved' })),
      more: rows.length > limit, nextAfterApprovalId: rows.length > limit ? rows[limit - 1].approvalId : null };
  }

  function checkpointReferences(taskId) {
    text(taskId, 'taskId');
    if (!db.isTransaction) fail('INVALID_ACTION_CONFIG', 'Checkpoint references require a consistent database transaction');
    const cap = 256;
    const pendingCalls = recoveryBlockers(taskId, cap + 1);
    const pendingApprovals = all(`SELECT a.approval_id AS approvalId, a.intent_id AS intentId,
      a.normalized_args_hash AS normalizedArgsHash, a.policy_epoch AS policyEpoch,
      a.requested_at AS requestedAt, a.expires_at AS expiresAt, a.approved_at AS approvedAt
      FROM main.ac_action_approvals AS a JOIN main.ac_action_intents AS i USING(intent_id)
      WHERE i.task_id=? AND a.expires_at>? AND a.revoked_at IS NULL AND a.consumed_at IS NULL
      ORDER BY a.requested_at,a.approval_id LIMIT ?`, taskId, now(), cap + 1);
    if (pendingCalls.length > cap || pendingApprovals.length > cap) fail('CHECKPOINT_LIMIT', 'Pending actions or approvals exceed the checkpoint limit');
    const dispatchWatermark = get(`SELECT COALESCE(MAX(d.dispatch_seq),0) AS value
      FROM main.ac_action_dispatches AS d JOIN main.ac_action_intents AS i USING(intent_id) WHERE i.task_id=?`, taskId).value;
    const observationWatermark = get(`SELECT COALESCE(MAX(o.observation_seq),0) AS value
      FROM main.ac_action_observations AS o JOIN main.ac_action_dispatches AS d USING(dispatch_id)
      JOIN main.ac_action_intents AS i USING(intent_id) WHERE i.task_id=?`, taskId).value;
    return { dispatchWatermark, observationWatermark, pendingCalls, pendingApprovals };
  }

  return Object.freeze({
    createIntent, findIntent, getIntent, refreshIntentPolicy, getDispatch, requestApproval, approve, revokeApproval,
    dispatch, markUnknown, recoveryBlockers, checkpointReferences, pendingApprovals,
    getApproval: approvalId => readApproval(approvalId, now()),
    listApprovals: intentId => {
      const at = now();
      const rows = all(`SELECT ${APPROVAL_FIELDS} FROM main.ac_action_approvals
        WHERE intent_id = ? ORDER BY requested_at, approval_id`, text(intentId, 'intentId'));
      return Object.freeze(rows.map(row => Object.freeze({ ...row, state: approvalStatus(row, at) })));
    },
    recordReceipt: input => observe('recordReceipt', 'pending', input),
    recordResult(input) {
      if (!RESULT_STATES.has(input.outcome)) fail('INVALID_ACTION_INPUT', 'Invalid action result outcome');
      return observe('recordResult', input.outcome, input);
    },
    // The trusted recovery service resolves and revalidates its stored proof under this write lock.
    recordRecoveredSuccess(prepare) {
      if (typeof prepare !== 'function') fail('INVALID_ACTION_INPUT', 'A recovery proof loader is required');
      return observe('recordResult', 'succeeded', prepare);
    },
    resolvePostExecution: input => observe('resolvePostExecution', 'resolved', input),
  });
}
