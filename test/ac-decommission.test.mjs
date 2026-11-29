import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createDecommissionService, DECOMMISSION_PREREQUISITES, migrateDecommission } from '../src/ac-decommission.mjs';

const admin = { principal_id: 'local-admin', kind: 'human', local: true };
const otherAdmin = { principal_id: 'second-admin', kind: 'human', local: true };
const scopeId = 'fixture-scope';
const snapshot = () => ({
  assets: [
    { assetId: 'key-opaque', category: 'data_key', versionHash: 'a'.repeat(64), location: 'local', sensitive: false },
    { assetId: 'remote-opaque', category: 'backup', versionHash: 'b'.repeat(64), location: 'remote', sensitive: false },
    { assetId: 'file-opaque', category: 'project_file', versionHash: 'c'.repeat(64), location: 'local', sensitive: false },
    { assetId: 'local-backup-opaque', category: 'backup', versionHash: 'd'.repeat(64), location: 'local', sensitive: false },
  ],
  unresolvedActions: ['unresolved-opaque'],
});
function choices(overrides = {}) {
  return { scopeId, mode: 'destroy', categoryDecisions: { data_key: 'process', backup: 'process', project_file: 'process' },
    remoteDecision: 'process', sensitiveDecision: 'process', finalBackup: 'skip', ...overrides };
}
const planRef = plan => ({ planId: plan.planId, planHash: plan.planHash });
const confirm = (service, plan, actor = admin) => service.confirm(actor, { ...planRef(plan), phrase: plan.confirmationPhrase });
const ticketRequest = (plan, overrides = {}) => ({ ...planRef(plan), stepUpRef: 'opaque-step-proof', prerequisitesRef: 'opaque-prereq-proof', ...overrides });

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ac-decommission-'));
  const path = join(dir, 'ac.db');
  let db;
  const current = { at: 1000, inventory: snapshot(), authorized: true, fenced: true, backupsVerified: true,
    resultsVerified: true, proofValid: true, proofId: 'proof-1', adjustProof: {} };
  const options = {
    clock: () => current.at,
    authorize: ({ actor, scopeId: candidate }) => current.authorized && [admin, otherAdmin].includes(actor) && candidate === scopeId,
    readInventory: () => structuredClone(current.inventory),
    verifyStepUp: ({ bindingHash, now, stepUpRef }) => current.proofValid && stepUpRef === 'opaque-step-proof' ?
      { bindingHash, proofId: current.proofId, authenticatedAt: now, expiresAt: now + 100, ...current.adjustProof } : null,
    verifyPrerequisites: ({ required, evidenceRef }) => current.fenced && evidenceRef === 'opaque-prereq-proof' &&
      required === DECOMMISSION_PREREQUISITES,
    verifyBackup: ({ plan, evidenceRef }) => current.backupsVerified && plan.finalBackup === 'create' && evidenceRef === 'opaque-backup-proof',
    verifyResult: ({ evidenceRef }) => current.resultsVerified && evidenceRef.startsWith('opaque-result-'),
  };
  function reopen(override = {}) {
    if (db) db.close();
    db = new DatabaseSync(path);
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return createDecommissionService(db, { ...options, ...override });
  }
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { current, service: reopen(), reopen, db: () => db };
}

test('only a host-approved human local administrator can preview or inspect a plan', t => {
  const { service, current } = fixture(t);
  const plan = service.preview(admin, choices());
  for (const actor of [{ ...admin, kind: 'agent' }, { ...admin, local: false }, { ...admin }, null]) {
    assert.throws(() => service.preview(actor, choices()), { code: 'DENIED' });
    assert.throws(() => service.getPlan(actor, { planId: plan.planId }), { code: 'DENIED' });
  }
  current.authorized = false;
  assert.throws(() => confirm(service, plan), { code: 'DENIED' });
});

test('preview binds inventory, exact category decisions, remote and sensitive choices, and confirmation phrase', t => {
  const { service, current } = fixture(t);
  assert.throws(() => service.preview(admin, choices({ categoryDecisions: { project_file: 'process' } })), { code: 'INVALID_DECOMMISSION' });
  assert.throws(() => service.preview(admin, choices({ mode: 'emergency' })), { code: 'INVALID_DECOMMISSION' });
  const plan = service.preview(admin, choices({ remoteDecision: 'keep', sensitiveDecision: 'keep' }));
  assert.deepEqual(plan.assets.filter(asset => asset.selected).map(asset => asset.assetId), ['file-opaque', 'local-backup-opaque']);
  assert.equal(plan.assets.find(asset => asset.assetId === 'key-opaque').sensitive, true);
  assert.deepEqual(plan.unresolvedActions, ['unresolved-opaque']);
  assert.equal(Object.isFrozen(plan.assets[0]), true);
  assert.match(plan.planHash, /^[a-f0-9]{64}$/);
  assert.throws(() => service.confirm(admin, { ...planRef(plan), phrase: 'DESTROY AC' }), { code: 'CONFIRMATION_REQUIRED' });
  assert.throws(() => service.confirm(admin, { ...planRef(plan), planHash: '0'.repeat(64), phrase: plan.confirmationPhrase }), { code: 'PLAN_MISMATCH' });
  current.inventory.assets.reverse();
  assert.equal(confirm(service, plan).planHash, plan.planHash);
  const restoredConfirmation = service.getPlan(admin, { planId: plan.planId }).confirmation;
  assert.match(restoredConfirmation.bindingHash, /^[a-f0-9]{64}$/);
  assert.equal(service.getPlan(otherAdmin, { planId: plan.planId }).confirmation, null);
  assert.throws(() => confirm(service, plan), { code: 'CONFIRMATION_ALREADY_RECORDED' });
  current.inventory.unresolvedActions.push('more-unresolved');
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'INVENTORY_CHANGED' });
});

test('issue requires confirmation by the same local admin, fresh scoped one-use step-up, revoked access, and recoverable backup', t => {
  const { service, current } = fixture(t);
  const plan = service.preview(admin, choices({ finalBackup: 'create' }));
  const request = ticketRequest(plan, { backupRef: 'opaque-backup-proof' });
  assert.throws(() => service.issueTicket(admin, request), { code: 'CONFIRMATION_REQUIRED' });
  const confirmation = confirm(service, plan);
  assert.match(confirmation.bindingHash, /^[a-f0-9]{64}$/);
  assert.throws(() => service.issueTicket(otherAdmin, request), { code: 'CONFIRMATION_REQUIRED' });
  for (const adjustProof of [{ bindingHash: '0'.repeat(64) }, { authenticatedAt: 999 }, { authenticatedAt: 1001 },
    { expiresAt: 1000 }, { expiresAt: 999_999 }]) {
    current.adjustProof = adjustProof;
    assert.throws(() => service.issueTicket(admin, request), { code: 'STEP_UP_REQUIRED' });
  }
  current.adjustProof = {};
  current.fenced = false;
  assert.throws(() => service.issueTicket(admin, request), { code: 'PREREQUISITES_UNVERIFIED' });
  current.fenced = true;
  current.backupsVerified = false;
  assert.throws(() => service.issueTicket(admin, request), { code: 'BACKUP_UNVERIFIED' });
  current.backupsVerified = true;
  const ticket = service.issueTicket(admin, request);
  assert.deepEqual(ticket.items.map(item => item.assetId), ['file-opaque', 'key-opaque', 'local-backup-opaque', 'remote-opaque']);
  assert.ok(plan.riskNotices.includes('key_removal_can_make_encrypted_backups_unrecoverable'));
  assert.throws(() => service.issueTicket(admin, request), { code: 'TICKET_ALREADY_ISSUED' });
  const secondPlan = service.preview(admin, choices());
  confirm(service, secondPlan);
  assert.throws(() => service.issueTicket(admin, ticketRequest(secondPlan)), { code: 'STEP_UP_REPLAY' });
  current.proofId = 'proof-2';
  assert.throws(() => service.issueTicket(admin, ticketRequest(secondPlan)), { code: 'ASSET_ALREADY_TICKETED' });
});

test('confirmed plans expire, verified inventory drift denies dispatch, and explicit skip cannot be swapped for create', t => {
  const { service, current } = fixture(t);
  const plan = service.preview(admin, choices({ mode: 'uninstall' }));
  assert.match(plan.confirmationPhrase, /^UNINSTALL AC /);
  confirm(service, plan);
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan, { backupRef: 'opaque-backup-proof' })), { code: 'INVALID_DECOMMISSION' });
  current.inventory.assets[0].versionHash = 'e'.repeat(64);
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'INVENTORY_CHANGED' });
  current.inventory = snapshot();
  current.at = plan.expiresAt;
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'PLAN_EXPIRED' });
});

test('reopen reports unknown and provider-reported results for the same ticket, until independently verified', t => {
  let { service, reopen, current } = fixture(t);
  const plan = service.preview(admin, choices({ categoryDecisions: { data_key: 'keep', backup: 'process', project_file: 'keep' } }));
  confirm(service, plan);
  service.issueTicket(admin, ticketRequest(plan));
  // Simulate process failure after commit but before the ticket reaches the executor.
  service = reopen();
  const receipt = service.getReceipt(admin, { planId: plan.planId });
  assert.equal(receipt.status, 'needs_reconciliation');
  assert.deepEqual(receipt.unresolvedItems.map(item => item.outcome), ['unknown', 'unknown']);
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'TICKET_ALREADY_ISSUED' });
  const result = { ...planRef(plan), ticketId: receipt.receiptId, assetId: 'remote-opaque', outcome: 'provider_reported', evidenceRef: 'opaque-result-1' };
  assert.throws(() => service.recordResult(admin, { ...result, assetId: 'local-backup-opaque' }), { code: 'INVALID_DECOMMISSION' });
  const reported = service.recordResult(admin, result);
  assert.equal(reported.unresolvedItems[1].outcome, 'provider_reported');
  assert.equal(reported.status, 'needs_reconciliation');
  current.resultsVerified = false;
  assert.throws(() => service.recordResult(admin, { ...result, outcome: 'verified_processed' }), { code: 'RESULT_UNVERIFIED' });
  current.resultsVerified = true;
  const verified = { ...result, outcome: 'verified_processed', evidenceRef: 'opaque-result-2' };
  assert.equal(service.recordResult(admin, verified).remainingItems.length, 1);
  const before = service.listAudit(admin, { planId: plan.planId }).length;
  service.recordResult(admin, verified);
  assert.equal(service.listAudit(admin, { planId: plan.planId }).length, before);
  assert.throws(() => service.recordResult(admin, { ...verified, outcome: 'verified_not_processed' }), { code: 'RESULT_ALREADY_FINAL' });
  const final = service.recordResult(admin, { ...verified, assetId: 'local-backup-opaque', outcome: 'verified_not_processed' });
  assert.equal(final.status, 'reconciled');
  assert.equal(final.remainingItems[0].assetId, 'local-backup-opaque');
  const events = JSON.stringify(service.listAudit(admin, { planId: plan.planId }));
  for (const raw of [admin.principal_id, 'remote-opaque', 'opaque-result-1', 'opaque-step-proof', 'opaque-prereq-proof']) assert.ok(!events.includes(raw));
});

test('a proof expiring while prerequisites are checked cannot produce a ticket', t => {
  let { service, current, reopen } = fixture(t);
  const plan = service.preview(admin, choices());
  confirm(service, plan);
  service = reopen({ verifyPrerequisites() { current.at += 100; return true; } });
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'STEP_UP_REQUIRED' });
  assert.equal(service.getPlan(admin, { planId: plan.planId }).state, 'confirmed');
});

test('callbacks fail closed, append-only audit failure rolls back the ticket, and migrations are idempotent', async t => {
  let { service, reopen, db } = fixture(t);
  migrateDecommission(db());
  const plan = service.preview(admin, choices());
  confirm(service, plan);
  service = reopen({ verifyPrerequisites: () => Promise.reject(new Error('not a synchronous decision')) });
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'PREREQUISITES_UNVERIFIED' });
  await new Promise(resolve => setImmediate(resolve));
  service = reopen();
  db().exec(`CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON main.ac_decommission_audit WHEN NEW.event='ticket_issued'
    BEGIN SELECT RAISE(ABORT,'fixture audit failure'); END`);
  assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), /fixture audit failure/);
  assert.equal(service.getPlan(admin, { planId: plan.planId }).state, 'confirmed');
  db().exec('DROP TRIGGER fail_audit');
  service.issueTicket(admin, ticketRequest(plan));
  assert.throws(() => db().exec('DELETE FROM main.ac_decommission_ticket'), /DECOMMISSION_IMMUTABLE/);
  db().exec('BEGIN IMMEDIATE');
  try { assert.throws(() => service.issueTicket(admin, ticketRequest(plan)), { code: 'DECOMMISSION_TRANSACTION' }); }
  finally { db().exec('ROLLBACK'); }
});
