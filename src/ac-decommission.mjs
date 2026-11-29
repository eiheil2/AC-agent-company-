import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { hash, stable } from './core.mjs';

export const DECOMMISSION_CATEGORIES = Object.freeze([
  'account', 'device', 'session', 'signed_url', 'credential_ref', 'data_key', 'configuration', 'prompt',
  'model_profile', 'memory', 'task', 'checkpoint', 'action_ledger', 'backup', 'project_file', 'attachment',
  'artifact', 'audit', 'tombstone', 'framework', 'user_directory', 'cache', 'service', 'scheduled_task', 'registry',
]);
export const DECOMMISSION_PREREQUISITES = Object.freeze([
  'devices_revoked', 'sessions_revoked', 'signed_urls_revoked', 'credential_refs_detached',
  'dispatch_stopped', 'fence_advanced',
]);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const CATEGORIES = new Set(DECOMMISSION_CATEGORIES);
const SENSITIVE = new Set(['credential_ref', 'data_key', 'audit', 'tombstone']);
const UNRESOLVED = new Set(['unknown', 'provider_reported', 'partial']);
const RESULTS = new Set(['verified_processed', 'verified_not_processed', 'provider_reported', 'partial']);
const PLAN_TTL = 30 * 60_000;
const STEP_UP_TTL = 5 * 60_000;
const MAX_ASSETS = 512;
const MAX_EVENTS = 100;
const choices = new Set(['keep', 'process']);

export class DecommissionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DecommissionError';
    this.code = code;
  }
}

function fail(code, message) { throw new DecommissionError(code, message); }
const invalid = label => fail('INVALID_DECOMMISSION', `Invalid ${label}`);
const validTime = value => Number.isSafeInteger(value) && value >= 0;
function token(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(label);
  return value;
}
const id = (value, label) => token(value, ID, label);
const digest = (value, label) => token(value, DIGEST, label);

function fields(input, required, optional = []) {
  if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) invalid('request shape');
  const descriptors = Object.getOwnPropertyDescriptors(input);
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(descriptors, key)) || Reflect.ownKeys(descriptors).some(key =>
    !allowed.has(key) || !Object.hasOwn(descriptors[key], 'value') || !descriptors[key].enumerable)) invalid('request fields');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}

function immutable(value) {
  for (const item of Object.values(value)) {
    if (item && typeof item === 'object' && !Object.isFrozen(item)) immutable(item);
  }
  return Object.freeze(value);
}

function call(hook, request) {
  try {
    const result = hook(Object.freeze(request));
    if (types.isPromise(result)) {
      Promise.prototype.catch.call(result, () => {});
      return undefined;
    }
    return result;
  } catch {
    return undefined;
  }
}

function transaction(db, operation) {
  if (db.isTransaction) fail('DECOMMISSION_TRANSACTION', 'Decommission operations require a standalone transaction');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function migrateDecommission(db) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS main.ac_decommission_plan (
        plan_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, plan_hash TEXT NOT NULL,
        plan_json TEXT NOT NULL CHECK(json_valid(plan_json))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_decommission_confirmation (
        plan_id TEXT PRIMARY KEY REFERENCES ac_decommission_plan(plan_id), confirmed_by TEXT NOT NULL, confirmed_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_decommission_ticket (
        ticket_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL UNIQUE REFERENCES ac_decommission_confirmation(plan_id),
        proof_hash TEXT NOT NULL UNIQUE, prerequisite_hash TEXT NOT NULL, backup_hash TEXT,
        issued_by TEXT NOT NULL, issued_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_decommission_item (
        ticket_id TEXT NOT NULL REFERENCES ac_decommission_ticket(ticket_id), asset_id TEXT NOT NULL UNIQUE,
        version_hash TEXT NOT NULL, PRIMARY KEY(ticket_id,asset_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_decommission_observation (
        seq INTEGER PRIMARY KEY, ticket_id TEXT NOT NULL, asset_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('verified_processed','verified_not_processed','provider_reported','partial')),
        evidence_hash TEXT NOT NULL, observed_at INTEGER NOT NULL,
        FOREIGN KEY(ticket_id,asset_id) REFERENCES ac_decommission_item(ticket_id,asset_id)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS main.ac_decommission_observation_item ON ac_decommission_observation(ticket_id,asset_id,seq);
      CREATE TABLE IF NOT EXISTS main.ac_decommission_audit (
        seq INTEGER PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES ac_decommission_plan(plan_id),
        event TEXT NOT NULL, actor_hash TEXT NOT NULL, at INTEGER NOT NULL, detail_hash TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS main.ac_decommission_audit_plan ON ac_decommission_audit(plan_id,seq);
    `);
    for (const table of ['plan', 'confirmation', 'ticket', 'item', 'observation', 'audit']) {
      for (const statement of ['UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS main.ac_decommission_${table}_no_${statement}
          BEFORE ${statement} ON ac_decommission_${table} BEGIN SELECT RAISE(ABORT,'DECOMMISSION_IMMUTABLE'); END`);
      }
    }
  });
}

function inventorySnapshot(inventory) {
  if (inventory === undefined) fail('INVENTORY_UNAVAILABLE', 'Current decommission inventory is unavailable');
  const { assets, unresolvedActions } = fields(inventory, ['assets', 'unresolvedActions']);
  if (!Array.isArray(assets) || assets.length > MAX_ASSETS || !Array.isArray(unresolvedActions) ||
      unresolvedActions.length > MAX_ASSETS) invalid('inventory size');
  const normalizedAssets = Array.from(assets, raw => {
    const { assetId, category, versionHash, location, sensitive } = fields(raw, ['assetId', 'category', 'versionHash', 'location', 'sensitive']);
    if (!CATEGORIES.has(category) || !['local', 'remote'].includes(location) || typeof sensitive !== 'boolean') invalid('asset classification');
    return { assetId: id(assetId, 'opaque asset ID'), category, versionHash: digest(versionHash, 'asset version hash'),
      location, sensitive: sensitive || SENSITIVE.has(category) };
  }).sort((a, b) => a.assetId < b.assetId ? -1 : a.assetId > b.assetId ? 1 : 0);
  if (new Set(normalizedAssets.map(asset => asset.assetId)).size !== normalizedAssets.length) invalid('duplicate asset IDs');
  const actions = Array.from(unresolvedActions, entry => id(entry, 'opaque unresolved action ID')).sort();
  if (new Set(actions).size !== actions.length) invalid('duplicate unresolved action IDs');
  return immutable({ assets: normalizedAssets, unresolvedActions: actions });
}

function riskNotices(assets, unresolvedActions) {
  const categories = new Set(assets.map(asset => asset.category));
  const notices = [];
  if (categories.has('data_key')) notices.push('key_removal_can_make_encrypted_backups_unrecoverable');
  if (categories.has('audit') || categories.has('tombstone')) notices.push('audit_or_tombstone_loss_can_enable_old_backup_reappearance');
  if (assets.some(asset => asset.location === 'remote')) notices.push('remote_result_limited_to_verified_provider_scope');
  if (unresolvedActions.length) notices.push('unresolved_external_actions_may_survive_processing');
  if (assets.length) notices.push('processing_does_not_attest_physical_erasure');
  return notices;
}

function confirmationBinding(planHash, principal, at) {
  return hash(['ac-decommission-step-up-v1', planHash, principal, at]);
}

/**
 * Local host API. Hooks are synchronous and inspect authoritative state under the transaction.
 * The inventory enumerates scoped AC-managed assets and unresolved actions using opaque,
 * globally non-reused IDs. It remains stable across prerequisite revocations. A requested final
 * backup is separately retained and must remain recoverable after the selected operations.
 * Hooks attest exact request context. The executor may act on a newly issued ticket after commit.
 */
export function createDecommissionService(db, {
  authorize = () => false, readInventory = () => undefined, verifyStepUp = () => undefined,
  verifyPrerequisites = () => false, verifyBackup = () => false, verifyResult = () => false, clock = Date.now,
} = {}) {
  migrateDecommission(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function now() {
    const at = clock();
    if (!validTime(at) || !validTime(at + PLAN_TTL)) fail('INVALID_CLOCK', 'Decommission clock is unavailable');
    return at;
  }
  function actorId(actor) {
    if (actor?.kind !== 'human' || actor.local !== true || typeof actor.principal_id !== 'string' || !ID.test(actor.principal_id)) {
      fail('DENIED', 'Local administrator authorization is required');
    }
    return actor.principal_id;
  }
  function allow(action, actor, scopeId, detail = {}) {
    const principal = actorId(actor);
    if (call(authorize, { action, actor, scopeId, ...detail }) !== true) fail('DENIED', 'Decommission operation is unavailable');
    return principal;
  }
  const read = (actor, scopeId) => inventorySnapshot(call(readInventory, { actor, scopeId }));
  function audit(planId, event, principal, at, detail = null) {
    run('INSERT INTO main.ac_decommission_audit(plan_id,event,actor_hash,at,detail_hash) VALUES(?,?,?,?,?)',
      planId, event, hash(['ac-decommission-actor-v1', principal]), at, detail === null ? null : hash(detail));
  }
  function loadPlan(actor, action, planId) {
    actorId(actor);
    const row = get('SELECT * FROM main.ac_decommission_plan WHERE plan_id=?', id(planId, 'plan ID'));
    if (!row) fail('UNAVAILABLE', 'Decommission plan is unavailable');
    const principal = allow(action, actor, row.scope_id, { planId });
    const plan = JSON.parse(row.plan_json);
    if (hash(plan) !== row.plan_hash || plan.scopeId !== row.scope_id || plan.planId !== row.plan_id) {
      fail('INTEGRITY', 'Decommission plan integrity check failed');
    }
    return { plan: immutable({ ...plan, planHash: row.plan_hash }), principal };
  }
  function confirmed(planId) {
    return get('SELECT confirmed_by AS confirmedBy,confirmed_at AS confirmedAt FROM main.ac_decommission_confirmation WHERE plan_id=?', planId);
  }
  function ticket(planId) {
    return get('SELECT ticket_id AS ticketId,issued_at AS issuedAt FROM main.ac_decommission_ticket WHERE plan_id=?', planId);
  }
  function checkCurrent(actor, plan, planHash, at) {
    if (digest(planHash, 'plan hash') !== plan.planHash) fail('PLAN_MISMATCH', 'Plan hash changed');
    if (at < plan.createdAt || at >= plan.expiresAt) fail('PLAN_EXPIRED', 'Decommission preview expired');
    if (hash(read(actor, plan.scopeId)) !== plan.inventoryHash) fail('INVENTORY_CHANGED', 'Scoped inventory or unresolved actions changed');
  }
  function receipt(plan, issued) {
    const rows = all(`SELECT i.asset_id AS assetId,i.version_hash AS versionHash,
        COALESCE(o.outcome,'unknown') AS outcome,o.evidence_hash AS evidenceHash,o.observed_at AS observedAt
      FROM main.ac_decommission_item i LEFT JOIN main.ac_decommission_observation o ON o.seq=(
        SELECT MAX(seq) FROM main.ac_decommission_observation WHERE ticket_id=i.ticket_id AND asset_id=i.asset_id)
      WHERE i.ticket_id=? ORDER BY i.asset_id`, issued.ticketId);
    const assets = new Map(plan.assets.map(asset => [asset.assetId, asset]));
    const items = rows.map(row => {
      const asset = assets.get(row.assetId);
      if (!asset?.selected || asset.versionHash !== row.versionHash) fail('INTEGRITY', 'Ticket asset does not match the approved inventory');
      return { ...row, category: asset.category, location: asset.location };
    });
    if (items.length !== plan.assets.filter(asset => asset.selected).length) fail('INTEGRITY', 'Ticket asset inventory is incomplete');
    const unresolvedItems = items.filter(item => UNRESOLVED.has(item.outcome));
    return immutable({ planId: plan.planId, planHash: plan.planHash, receiptId: issued.ticketId, issuedAt: issued.issuedAt,
      status: unresolvedItems.length ? 'needs_reconciliation' : 'reconciled', items, unresolvedItems,
      remainingItems: items.filter(item => item.outcome !== 'verified_processed'),
      unresolvedActionsAtPreview: plan.unresolvedActions, riskNotices: plan.riskNotices });
  }

  return Object.freeze({
    preview(actor, input) {
      return transaction(db, () => {
        const { scopeId, mode, categoryDecisions, remoteDecision, sensitiveDecision, finalBackup } = fields(input,
          ['scopeId', 'mode', 'categoryDecisions', 'remoteDecision', 'sensitiveDecision', 'finalBackup']);
        id(scopeId, 'scope ID');
        if (!['destroy', 'uninstall'].includes(mode) || !choices.has(remoteDecision) || !choices.has(sensitiveDecision) ||
            !['create', 'skip'].includes(finalBackup)) invalid('mode or asset decisions');
        const principal = allow('preview', actor, scopeId, { mode });
        const inventory = read(actor, scopeId);
        const categories = [...new Set(inventory.assets.map(asset => asset.category))].sort();
        const decisions = fields(categoryDecisions, categories);
        if (Object.values(decisions).some(decision => !choices.has(decision))) invalid('category decision');
        const assets = inventory.assets.map(asset => ({ ...asset,
          selected: decisions[asset.category] === 'process' && (asset.location !== 'remote' || remoteDecision === 'process') &&
            (!asset.sensitive || sensitiveDecision === 'process') }));
        const selected = assets.filter(asset => asset.selected);
        const planId = randomUUID();
        const createdAt = now();
        const confirmationPhrase = `${mode === 'destroy' ? 'DESTROY' : 'UNINSTALL'} AC ${planId}`;
        const plan = { schemaVersion: 1, planId, scopeId, mode, createdAt, expiresAt: createdAt + PLAN_TTL,
          confirmationPhrase, inventoryHash: hash(inventory), assets, categoryDecisions: decisions, remoteDecision,
          sensitiveDecision, finalBackup, unresolvedActions: inventory.unresolvedActions,
          riskNotices: riskNotices(selected, inventory.unresolvedActions) };
        const planHash = hash(plan);
        run('INSERT INTO main.ac_decommission_plan VALUES(?,?,?,?)', planId, scopeId, planHash, stable(plan));
        audit(planId, 'previewed', principal, createdAt, { planHash, assetCount: assets.length, selectedCount: selected.length });
        return immutable({ ...plan, planHash });
      });
    },
    getPlan(actor, input) {
      const { planId } = fields(input, ['planId']);
      const { plan, principal } = loadPlan(actor, 'getPlan', planId);
      const issued = ticket(planId);
      const confirmation = confirmed(planId);
      const binding = confirmation?.confirmedBy === principal && !issued ? {
        confirmedAt: confirmation.confirmedAt,
        bindingHash: confirmationBinding(plan.planHash, principal, confirmation.confirmedAt),
      } : null;
      return immutable({ ...plan, state: issued ? 'issued' : confirmation ? 'confirmed' : 'previewed', confirmation: binding });
    },
    confirm(actor, input) {
      return transaction(db, () => {
        const { planId, planHash, phrase } = fields(input, ['planId', 'planHash', 'phrase']);
        const { plan, principal } = loadPlan(actor, 'confirm', planId);
        const at = now();
        checkCurrent(actor, plan, planHash, at);
        if (phrase !== plan.confirmationPhrase) fail('CONFIRMATION_REQUIRED', 'The exact confirmation phrase is required');
        if (!plan.assets.some(asset => asset.selected)) fail('NO_SELECTED_ASSETS', 'The plan selects no assets');
        if (confirmed(planId)) fail('CONFIRMATION_ALREADY_RECORDED', 'The plan has already been confirmed');
        const bindingHash = confirmationBinding(plan.planHash, principal, at);
        run('INSERT INTO main.ac_decommission_confirmation VALUES(?,?,?)', planId, principal, at);
        audit(planId, 'confirmed', principal, at, planHash);
        return Object.freeze({ planId, planHash, confirmedAt: at, bindingHash, expiresAt: plan.expiresAt });
      });
    },
    issueTicket(actor, input) {
      return transaction(db, () => {
        const { planId, planHash, stepUpRef, prerequisitesRef, backupRef } = fields(input,
          ['planId', 'planHash', 'stepUpRef', 'prerequisitesRef'], ['backupRef']);
        const { plan, principal } = loadPlan(actor, 'issueTicket', planId);
        const at = now();
        if (ticket(planId)) fail('TICKET_ALREADY_ISSUED', 'Use the receipt for reconciliation');
        checkCurrent(actor, plan, planHash, at);
        const confirmation = confirmed(planId);
        if (!confirmation || confirmation.confirmedBy !== principal || at < confirmation.confirmedAt) {
          fail('CONFIRMATION_REQUIRED', 'The confirming local administrator must issue the ticket');
        }
        const bindingHash = confirmationBinding(planHash, principal, confirmation.confirmedAt);
        const context = { actor, plan, bindingHash, confirmedAt: confirmation.confirmedAt, now: at };
        const proof = call(verifyStepUp, { ...context, stepUpRef: id(stepUpRef, 'opaque step-up reference') });
        if (!proof || proof.bindingHash !== bindingHash || !validTime(proof.authenticatedAt) || !validTime(proof.expiresAt) ||
            proof.authenticatedAt < confirmation.confirmedAt || proof.authenticatedAt > at || proof.expiresAt <= at ||
            proof.expiresAt - proof.authenticatedAt > STEP_UP_TTL || typeof proof.proofId !== 'string' || !ID.test(proof.proofId)) {
          fail('STEP_UP_REQUIRED', 'Fresh plan-bound local administrator authentication is required');
        }
        const proofHash = hash(['ac-decommission-proof-v1', proof.proofId]);
        if (get('SELECT 1 FROM main.ac_decommission_ticket WHERE proof_hash=?', proofHash)) fail('STEP_UP_REPLAY', 'Step-up proof was already consumed');
        const prereq = id(prerequisitesRef, 'opaque prerequisite evidence reference');
        if (call(verifyPrerequisites, { ...context, evidenceRef: prereq, required: DECOMMISSION_PREREQUISITES }) !== true) {
          fail('PREREQUISITES_UNVERIFIED', 'Revocation, dispatch stop and fencing must be verified');
        }
        let finalBackupHash = null;
        if (plan.finalBackup === 'create') {
          const ref = id(backupRef, 'opaque final backup evidence reference');
          if (call(verifyBackup, { ...context, evidenceRef: ref }) !== true) fail('BACKUP_UNVERIFIED', 'A verified and independently recoverable final backup is required');
          finalBackupHash = hash(ref);
        } else if (backupRef !== undefined) invalid('backup choice differs from the confirmed plan');
        const items = plan.assets.filter(asset => asset.selected);
        for (const item of items) {
          if (get('SELECT 1 FROM main.ac_decommission_item WHERE asset_id=?', item.assetId)) {
            fail('ASSET_ALREADY_TICKETED', 'An earlier ticket holds a selected asset');
          }
        }
        const issuedAt = now();
        if (issuedAt < at) fail('INVALID_CLOCK', 'Decommission time moved backwards');
        if (issuedAt >= plan.expiresAt) fail('PLAN_EXPIRED', 'Decommission preview expired');
        if (issuedAt >= proof.expiresAt) fail('STEP_UP_REQUIRED', 'Step-up authentication expired before issuance');
        const ticketId = randomUUID();
        run('INSERT INTO main.ac_decommission_ticket VALUES(?,?,?,?,?,?,?)', ticketId, planId, proofHash, hash(prereq), finalBackupHash, principal, issuedAt);
        const insert = db.prepare('INSERT INTO main.ac_decommission_item VALUES(?,?,?)');
        for (const item of items) insert.run(ticketId, item.assetId, item.versionHash);
        audit(planId, 'ticket_issued', principal, issuedAt, { ticketId, assetCount: items.length });
        return immutable({ ticketId, planId, planHash, scopeId: plan.scopeId, mode: plan.mode, issuedAt, items });
      });
    },
    recordResult(actor, input) {
      return transaction(db, () => {
        const { planId, planHash, ticketId, assetId, outcome, evidenceRef } = fields(input,
          ['planId', 'planHash', 'ticketId', 'assetId', 'outcome', 'evidenceRef']);
        const { plan, principal } = loadPlan(actor, 'recordResult', planId);
        if (digest(planHash, 'plan hash') !== plan.planHash) fail('PLAN_MISMATCH', 'Plan hash changed');
        if (!RESULTS.has(outcome)) invalid('processing result');
        id(ticketId, 'ticket ID');
        id(assetId, 'opaque asset ID');
        id(evidenceRef, 'opaque result evidence reference');
        const issued = ticket(planId);
        const item = plan.assets.find(asset => asset.assetId === assetId && asset.selected);
        if (issued?.ticketId !== ticketId || !item) fail('UNAVAILABLE', 'Processing item is unavailable');
        if (outcome === 'provider_reported' && item.location !== 'remote') invalid('provider result for local asset');
        const at = now();
        const evidenceHash = hash(evidenceRef);
        const previous = get(`SELECT outcome,evidence_hash AS evidenceHash,observed_at AS observedAt FROM main.ac_decommission_observation
          WHERE ticket_id=? AND asset_id=? ORDER BY seq DESC LIMIT 1`, ticketId, assetId);
        if (at < (previous?.observedAt ?? issued.issuedAt)) fail('INVALID_CLOCK', 'Processing observation time moved backwards');
        if (call(verifyResult, { actor, plan, item, ticketId, outcome, evidenceRef, now: at }) !== true) fail('RESULT_UNVERIFIED', 'Evidence does not verify the reported result');
        if (previous?.outcome === outcome && previous.evidenceHash === evidenceHash) return receipt(plan, issued);
        if (previous && (!UNRESOLVED.has(previous.outcome) || (previous.outcome === 'partial' && outcome === 'provider_reported'))) {
          fail('RESULT_ALREADY_FINAL', 'Processing disposition cannot be replaced by this result');
        }
        run('INSERT INTO main.ac_decommission_observation(ticket_id,asset_id,outcome,evidence_hash,observed_at) VALUES(?,?,?,?,?)',
          ticketId, assetId, outcome, evidenceHash, at);
        audit(planId, 'result_recorded', principal, at, { ticketId, assetId, outcome, evidenceHash });
        return receipt(plan, issued);
      });
    },
    getReceipt(actor, input) {
      const { planId } = fields(input, ['planId']);
      const { plan } = loadPlan(actor, 'getReceipt', planId);
      const issued = ticket(planId);
      if (!issued) fail('UNAVAILABLE', 'Processing receipt is unavailable');
      return receipt(plan, issued);
    },
    listAudit(actor, input) {
      const { planId, after = 0 } = fields(input, ['planId'], ['after']);
      loadPlan(actor, 'listAudit', planId);
      if (!validTime(after)) invalid('audit cursor');
      return all(`SELECT seq,event,actor_hash AS actorHash,at,detail_hash AS detailHash FROM main.ac_decommission_audit
        WHERE plan_id=? AND seq>? ORDER BY seq LIMIT ?`, planId, after, MAX_EVENTS);
    },
  });
}
