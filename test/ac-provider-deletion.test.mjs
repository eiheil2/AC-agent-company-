import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MemoryStore } from '../src/core.mjs';
import { createProviderDeletionService } from '../src/ac-provider-deletion.mjs';

const operator = Object.freeze({ principal_id: 'operator' });
const outsider = Object.freeze({ principal_id: 'outsider' });
const sampleTombstone = Object.freeze({ tombstoneId: 'tomb-1', generation: 1, localKind: 'transcript',
  localId: 'local-copy', scope: 'project:sample', hidden: true, providerDeleteAuthorized: true });
const sampleTarget = Object.freeze({ tombstoneId: 'tomb-1', provider: 'mock-adapter', ownerId: 'service-account-1',
  targetKind: 'transcript', targetRef: 'remote-item-v1' });
const full = Object.freeze({ deletion: 'supported', verification: 'supported', idempotency: 'supported' });
const code = (operation, expected) => assert.throws(operation, { name: 'ProviderDeletionError', code: expected });

function diskDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
  return db;
}

function harness(db, options = {}) {
  const state = { tombstone: sampleTombstone, capabilities: full, revocation: false, now: 100 };
  const events = [];
  const service = createProviderDeletionService(db, {
    authorize: ({ actor }) => actor === operator && !state.revocation,
    verifyTombstone: ({ tombstoneId }) => state.tombstone?.tombstoneId === tombstoneId ? state.tombstone : null,
    verifyTarget: ({ target }) => target.ownerId === sampleTarget.ownerId && target.provider === sampleTarget.provider &&
      target.targetKind === sampleTarget.targetKind && ['remote-item-v1', 'remote-other-v1'].includes(target.targetRef),
    getCapabilities: () => state.capabilities,
    verifyObservation: ({ dispatch, observation }) => observation.evidenceRef === `${dispatch.dispatchId}:${observation.outcome}`,
    clock: () => state.now,
    onEvent: event => events.push(event),
    ...options,
  });
  return { service, events, state };
}

function observe(service, ticket, outcome, details = {}) {
  const { targetId, dispatchId } = ticket;
  return service.recordObservation(operator, { targetId, dispatchId, outcome, evidenceRef: `${dispatchId}:${outcome}`,
    verificationMethod: 'provider', ...details });
}

test('live authorizer and canonical tombstone bind the exact provider owner, target, and generation', () => {
  using db = new DatabaseSync(':memory:');
  const { service, state, events } = harness(db);
  code(() => service.registerTarget(operator, { ...sampleTarget, tombstoneId: 'missing' }), 'DELETION_UNAVAILABLE');
  code(() => service.registerTarget(outsider, sampleTarget), 'DELETION_UNAVAILABLE');
  code(() => service.registerTarget(operator, { ...sampleTarget, ownerId: 'guessed-owner' }), 'DELETION_TARGET_UNVERIFIED');
  state.tombstone = { ...sampleTombstone, hidden: false };
  code(() => service.registerTarget(operator, sampleTarget), 'DELETION_LOCAL_GATE');
  state.tombstone = { ...sampleTombstone, providerDeleteAuthorized: false };
  code(() => service.registerTarget(operator, sampleTarget), 'DELETION_LOCAL_GATE');
  state.tombstone = sampleTombstone;
  const target = service.registerTarget(operator, sampleTarget);
  assert.deepEqual(service.registerTarget(operator, sampleTarget), target);
  assert.equal(events.length, 1);
  const second = service.registerTarget(operator, { ...sampleTarget, targetRef: 'remote-other-v1' });
  assert.notEqual(second.idempotencyKey, target.idempotencyKey);
  const firstPage = service.listTargets(operator, { tombstoneId: target.tombstoneId, limit: 1 });
  assert.equal(firstPage.targets.length, 1);
  const lastPage = service.listTargets(operator, { tombstoneId: target.tombstoneId, after: firstPage.nextCursor });
  assert.equal(lastPage.targets.length, 1);
  assert.equal(lastPage.nextCursor, null);
  code(() => service.getTarget(outsider, target), 'DELETION_UNAVAILABLE');
  code(() => service.listTargets(outsider, target), 'DELETION_UNAVAILABLE');
  code(() => service.prepareDispatch(outsider, target), 'DELETION_UNAVAILABLE');
  state.tombstone = { ...sampleTombstone, generation: 2 };
  code(() => service.prepareDispatch(operator, target), 'DELETION_UNAVAILABLE');
  state.tombstone = { ...sampleTombstone, providerDeleteAuthorized: false };
  code(() => service.prepareDispatch(operator, target), 'DELETION_LOCAL_GATE');
  state.tombstone = sampleTombstone;
  const ticket = service.prepareDispatch(operator, target);
  state.revocation = true;
  code(() => observe(service, ticket, 'succeeded'), 'DELETION_UNAVAILABLE');
});

test('unknown capabilities remain explicit and an acknowledgement cannot stand for verified deletion', () => {
  using db = new DatabaseSync(':memory:');
  const { service, state, events } = harness(db);
  state.capabilities = undefined;
  const target = service.registerTarget(operator, sampleTarget);
  assert.deepEqual(target.capabilities, { deletion: 'unknown', verification: 'unknown', idempotency: 'unknown' });
  assert.equal(target.alert, true);
  code(() => service.prepareDispatch(operator, target), 'DELETION_CAPABILITY_UNAVAILABLE');
  state.capabilities = { deletion: 'supported', verification: 'unsupported' };
  const ticket = service.prepareDispatch(operator, target);
  assert.equal(ticket.capabilities.idempotency, 'unknown');
  const accepted = observe(service, ticket, 'requested_unverified');
  assert.equal(accepted.state, 'requested_unverified');
  assert.equal(accepted.alert, true);
  assert.equal(accepted.verifiedDeleted, false);
  code(() => observe(service, ticket, 'succeeded'), 'DELETION_VERIFICATION_UNAVAILABLE');
  code(() => observe(service, ticket, 'succeeded', { verificationMethod: 'manual', evidenceRef: 'fabricated' }),
    'DELETION_EVIDENCE_UNVERIFIED');
  code(() => service.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  const checked = observe(service, ticket, 'succeeded', { verificationMethod: 'manual' });
  assert.equal(checked.state, 'succeeded');
  assert.equal(checked.verifiedDeleted, true);
  assert.equal(checked.alert, false);
  assert.equal(events.at(-1).state, 'succeeded');
  assert.deepEqual(observe(service, ticket, 'succeeded', { verificationMethod: 'manual' }), checked);
  code(() => observe(service, ticket, 'failed', { failureDisposition: 'may_have_executed' }), 'DELETION_OBSERVATION_CONFLICT');
});

test('E20 preserves pending receipts across timeouts and allows only reattested, stable-key retry', () => {
  using db = new DatabaseSync(':memory:');
  const { service, state, events } = harness(db);
  const target = service.registerTarget(operator, sampleTarget);
  const other = service.registerTarget(operator, { ...sampleTarget, targetRef: 'remote-other-v1' });
  const ticket = service.prepareDispatch(operator, target);
  code(() => observe(service, { ...ticket, targetId: other.targetId }, 'succeeded'), 'DELETION_OBSERVATION_MISMATCH');
  code(() => observe(service, ticket, 'pending'), 'INVALID_DELETION_INPUT');
  const pending = observe(service, ticket, 'pending', { providerOperationId: 'op-1' });
  assert.equal(pending.state, 'pending');
  const timeout = observe(service, ticket, 'unknown', { verificationMethod: 'transport', errorCode: 'timeout' });
  assert.equal(timeout.state, 'pending');
  assert.equal(timeout.latestObservation.outcome, 'unknown');
  assert.equal(timeout.latestObservation.providerOperationId, 'op-1');
  assert.equal(timeout.alert, true);
  assert.equal(events.at(-1).state, 'pending');
  code(() => observe(service, ticket, 'succeeded', { providerOperationId: 'substituted-operation' }), 'DELETION_OBSERVATION_MISMATCH');
  code(() => service.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  const failed = observe(service, ticket, 'failed', { failureDisposition: 'may_have_executed', errorCode: 'partial_failure' });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.alert, true);
  assert.equal(failed.retrySafe, false);
  code(() => service.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  const notExecuted = observe(service, ticket, 'failed', { failureDisposition: 'confirmed_no_execution', errorCode: 'quota', retryAt: 200 });
  assert.equal(notExecuted.retrySafe, true);
  assert.equal(notExecuted.verifiedDeleted, false);
  code(() => service.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  state.now = 200;
  state.capabilities = { ...full, idempotency: 'unknown' };
  assert.equal(service.getTarget(operator, target).retrySafe, false);
  code(() => service.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  state.capabilities = full;
  const retried = service.prepareDispatch(operator, target);
  assert.notEqual(retried.dispatchId, ticket.dispatchId);
  assert.equal(retried.idempotencyKey, ticket.idempotencyKey);
  code(() => observe(service, ticket, 'succeeded'), 'DELETION_OBSERVATION_MISMATCH');
  assert.equal(observe(service, retried, 'succeeded').verifiedDeleted, true);
  assert.equal(service.getTarget(operator, other).state, 'ready');
  assert.equal(db.prepare('SELECT count(*) AS n FROM ac_provider_delete_dispatches').get().n, 2);
});

test('a new local tombstone cannot bypass an unresolved dispatch against the same remote object', () => {
  using db = new DatabaseSync(':memory:');
  const { service } = harness(db, {
    verifyTombstone: ({ tombstoneId }) => ({ ...sampleTombstone, tombstoneId, generation: tombstoneId === 'tomb-1' ? 1 : 2 }),
  });
  const first = service.registerTarget(operator, sampleTarget);
  const originalTicket = service.prepareDispatch(operator, first);
  const second = service.registerTarget(operator, { ...sampleTarget, tombstoneId: 'tomb-2' });
  assert.notEqual(first.targetId, second.targetId);
  assert.equal(first.idempotencyKey, second.idempotencyKey);
  assert.equal(second.blockedByPriorDispatch, true);
  assert.equal(second.alert, true);
  code(() => service.prepareDispatch(operator, second), 'DELETION_RECONCILIATION_REQUIRED');
  observe(service, originalTicket, 'failed', { failureDisposition: 'confirmed_no_execution' });
  const retry = service.prepareDispatch(operator, second);
  assert.equal(retry.idempotencyKey, originalTicket.idempotencyKey);
  assert.equal(retry.tombstoneId, 'tomb-2');
  code(() => service.prepareDispatch(operator, first), 'DELETION_RECONCILIATION_REQUIRED');
});

const crashProgram = `
  import { DatabaseSync } from 'node:sqlite';
  import { createProviderDeletionService } from ${JSON.stringify(new URL('../src/ac-provider-deletion.mjs', import.meta.url).href)};
  const [path, stage, targetId] = process.argv.slice(1);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
  const crash = () => process.kill(process.pid, 'SIGKILL');
  const service = createProviderDeletionService(db, {
    authorize: () => true, verifyTarget: () => true,
    verifyTombstone: () => (${JSON.stringify(sampleTombstone)}),
    getCapabilities: () => (${JSON.stringify(full)}),
    onEvent(event) { if (stage === 'before-dispatch-commit' && event.type === 'provider_deletion.dispatched') crash(); },
  });
  service.prepareDispatch({}, { targetId });
  crash();
`;

test('a writer crash around commit leaves either no dispatch or a durable unknown request', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-provider-delete-crash-'));
  const path = join(directory.path, 'test.db');
  using db = diskDatabase(path);
  const { service } = harness(db);
  const target = service.registerTarget(operator, sampleTarget);
  function crashAt(stage) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', crashProgram, path, stage, target.targetId],
      { encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.signal, 'SIGKILL', `${stage}: ${result.stderr}`);
  }
  crashAt('before-dispatch-commit');
  assert.equal(service.getTarget(operator, target).state, 'ready');
  crashAt('after-dispatch-commit');
  using reopened = diskDatabase(path);
  const { service: recovered } = harness(reopened);
  const residual = recovered.getTarget(operator, target);
  assert.equal(residual.state, 'unknown');
  assert.equal(residual.idempotencyKey, target.idempotencyKey);
  assert.equal(residual.alert, true);
  code(() => recovered.prepareDispatch(operator, target), 'DELETION_RECONCILIATION_REQUIRED');
  const checked = observe(recovered, { targetId: target.targetId, dispatchId: residual.latestDispatch.dispatchId }, 'succeeded');
  assert.equal(checked.verifiedDeleted, true);
});

test('audit callback rollback prevents disclosure of an uncommitted ticket', () => {
  using db = new DatabaseSync(':memory:');
  const { service } = harness(db, {
    onEvent(event) { if (event.type === 'provider_deletion.dispatched') throw new Error('local audit unavailable'); },
  });
  const target = service.registerTarget(operator, sampleTarget);
  db.exec('BEGIN');
  assert.equal(service.getTarget(operator, target).state, 'ready');
  code(() => service.prepareDispatch(operator, target), 'DELETION_TRANSACTION_ACTIVE');
  db.exec('COMMIT');
  assert.throws(() => service.prepareDispatch(operator, target), /local audit unavailable/);
  assert.equal(service.getTarget(operator, target).state, 'ready');
  const defaultDeny = createProviderDeletionService(db);
  code(() => defaultDeny.getTarget(operator, target), 'DELETION_UNAVAILABLE');
});

test('real local memory and FTS stay hidden after a simulated provider timeout', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-provider-delete-memory-'));
  const store = new MemoryStore({ directory: directory.path });
  try {
    const scope = 'project:ac-delete-fixture';
    const capabilities = ['read', 'write', 'review', 'delete'];
    for (const principal of ['operator', 'reviewer']) {
      store.registerPrincipal({ id: principal, kind: 'human', admin: principal === 'operator' });
      store.grant({ principal_id: principal, scope, actions: capabilities });
      store.configureTask({ task_id: principal, principal_id: principal, project_id: 'ac-delete-fixture', mode: 'normal',
        read_scopes: [scope], write_scope: scope, capabilities });
    }
    const actor = { ...operator, task_id: 'operator' };
    const added = store.remember(actor, { title: 'Fixture evidence', content: 'test report', visibility: 'project',
      idempotency_key: 'fixture-remember', reason: 'Test provider reconciliation with real local hide' });
    store.review({ principal_id: 'reviewer', task_id: 'reviewer' }, { memory_id: added.memory_id, revision: added.revision,
      decision: 'approve', idempotency_key: 'fixture-review', reason: 'Independent fixture review' });
    assert.equal(store.recall(actor, { query: 'Fixture' }).results.length, 1);
    const approval = store.issueApproval({ principal_id: actor.principal_id, action: 'delete', scope, object_id: added.memory_id,
      expires_at: new Date(Date.now() + 60_000).toISOString(), reason: 'Fixture deletion approval' });
    const hidden = store.requestDelete(actor, { memory_id: added.memory_id, approval_id: approval.approval_id,
      idempotency_key: 'fixture-delete', reason: 'Hide before provider dispatch' });
    const service = createProviderDeletionService(store.db, {
      authorize: ({ actor: current }) => current === actor,
      verifyTombstone({ tombstoneId }) {
        const row = store.db.prepare(`SELECT t.*,r.state AS local_state,r.delete_pending_review AS pending_review
          FROM tombstone t JOIN memory_record r ON r.memory_id=t.target_id AND r.tombstone_id=t.tombstone_id
          WHERE t.tombstone_id=?`).get(tombstoneId);
        const hidden = row?.local_state === 'pending_delete' && row.status === 'active';
        return row && { tombstoneId, generation: row.delete_generation, localKind: row.target_kind, localId: row.target_id,
          scope: row.scope, hidden, providerDeleteAuthorized: hidden && row.pending_review === 0 };
      },
      verifyTarget: ({ tombstone, target }) => tombstone.localId === added.memory_id && target.ownerId === 'fixture-account' &&
        target.targetRef === 'fixture-provider-object-v1',
      getCapabilities: () => full,
      verifyObservation: ({ observation }) => observation.outcome === 'unknown' && observation.evidenceRef === 'recorded-fixture-timeout',
    });
    const target = service.registerTarget(actor, { ...sampleTarget, tombstoneId: hidden.tombstone_id,
      ownerId: 'fixture-account', targetRef: 'fixture-provider-object-v1' });
    const ticket = service.prepareDispatch(actor, target);
    const observed = service.recordObservation(actor, { targetId: target.targetId, dispatchId: ticket.dispatchId,
      outcome: 'unknown', evidenceRef: 'recorded-fixture-timeout', verificationMethod: 'transport', errorCode: 'timeout' });
    assert.equal(observed.localHidden, true);
    assert.equal(observed.alert, true);
    assert.equal(observed.verifiedDeleted, false);
    assert.equal(store.recall(actor, { query: 'Fixture' }).results.length, 0);
    assert.throws(() => store.get(actor, { memory_id: added.memory_id }), { code: 'NOT_FOUND' });
    code(() => service.prepareDispatch(actor, target), 'DELETION_RECONCILIATION_REQUIRED');
  } finally {
    store.close();
  }
});
