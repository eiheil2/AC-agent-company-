import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createActionService } from '../src/ac-actions.mjs';

const base = {
  projectId: 'project-1', taskId: 'task-1', logicalAction: 'publish-report', targetScope: 'provider:team-1',
  args: { labels: ['review', { b: 2, a: 1 }], report: 'r1' }, risk: 'high', requiredApproval: false, policyEpoch: 3,
};
const allow = () => true;
const trusted = { authorize: allow, verifyEvidence: allow };
const dispatchInput = (intent, overrides = {}) => ({ intentId: intent.intentId, args: base.args,
  attemptId: 'attempt-1', fence: 7, invocationId: 'invoke-1', adapterRequestId: 'request-1', ...overrides });
const denied = (fn, code) => assert.throws(fn, { name: 'ActionError', code });

function diskDatabase(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
  return db;
}

test('canonical identity survives reopening and binds project, task, target, logical action, and arguments', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-action-identity-'));
  const path = join(directory.path, 'ledger.db');
  let original;
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    original = service.createIntent(base);
    assert.deepEqual(service.recoveryBlockers(base.taskId), []);
  }
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    const reordered = { report: 'r1', labels: ['review', { a: 1, b: 2 }] };
    assert.deepEqual(service.createIntent({ ...base, args: reordered }), original);
    for (const changes of [
      { projectId: 'different-project' }, { taskId: 'different-task' }, { targetScope: 'provider:team-2' },
      { logicalAction: 'replace-report' }, { args: { ...reordered, report: 'r2' } },
      { args: { ...reordered, labels: [...reordered.labels].reverse() } },
    ]) {
      const distinct = service.createIntent({ ...base, ...changes });
      assert.notEqual(distinct.idempotencyKey, original.idempotencyKey);
      assert.notEqual(distinct.intentId, original.intentId);
    }
    denied(() => service.createIntent({ ...base, requiredApproval: true }), 'ACTION_INTENT_CONFLICT');
    denied(() => service.createIntent({ ...base, args: { invalid: undefined } }), 'INVALID_ACTION_INPUT');
    denied(() => service.dispatch(dispatchInput(original, { args: { ...base.args, report: 'r2' } })), 'ACTION_ARGUMENTS_CHANGED');
    const ticket = service.dispatch(dispatchInput(original, { args: reordered }));
    assert.equal(ticket.idempotencyKey, original.idempotencyKey);
    assert.deepEqual(ticket.args, reordered);
    assert.ok(Object.isFrozen(ticket.args.labels[1]));
    assert.equal(service.getIntent(original.intentId).state, 'unknown');
  }
});

// Kill the writer both inside its event callback (before commit) and right after
// committing a transition. No stage in this child calls a provider.
const crashProgram = `
  import { DatabaseSync } from 'node:sqlite';
  import { createActionService } from ${JSON.stringify(new URL('../src/ac-actions.mjs', import.meta.url).href)};
  const [path, stage, value] = process.argv.slice(1);
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL');
  const eventForStage = {
    'before-dispatch-commit': 'action.dispatched', 'before-receipt-commit': 'action.receipt_recorded',
    'before-result-commit': 'action.result_recorded',
  };
  const crash = () => process.kill(process.pid, 'SIGKILL');
  const service = createActionService(db, {
    authorize: () => true, verifyEvidence: () => true,
    onEvent(event) { if (eventForStage[stage] === event.type) crash(); },
  });
  const base = ${JSON.stringify(base)};
  if (stage === 'after-intent') {
    const intent = service.createIntent(base);
    process.stdout.write(JSON.stringify(intent), crash);
  } else if (stage.endsWith('dispatch') || stage === 'before-dispatch-commit') {
    service.dispatch({ intentId: value, args: base.args, attemptId: 'attempt-1', fence: 7,
      invocationId: 'invoke-1', adapterRequestId: 'request-1', providerRequestId: 'correlation-1' });
    crash();
  } else if (stage.endsWith('receipt') || stage === 'before-receipt-commit') {
    service.recordReceipt({ dispatchId: value, providerOperationId: 'provider-op', evidenceRef: 'proof:receipt' });
    crash();
  } else {
    service.recordResult({ dispatchId: value, outcome: 'succeeded', evidenceRef: 'proof:success' });
    crash();
  }
`;

function crashWriter(path, stage, value = '') {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', crashProgram, path, stage, value], { encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  assert.equal(result.signal, 'SIGKILL', `${stage}: ${result.stderr}`);
  return result.stdout;
}

test('E06 crash windows preserve stable identity and require reconciliation after dispatch', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-action-crash-'));
  const path = join(directory.path, 'ledger.db');
  const identity = JSON.parse(crashWriter(path, 'after-intent'));
  crashWriter(path, 'before-dispatch-commit', identity.intentId);
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    assert.deepEqual(service.createIntent(base), identity);
    assert.deepEqual(service.recoveryBlockers(base.taskId), []);
  }
  crashWriter(path, 'after-dispatch', identity.intentId);
  let dispatchId;
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    const [blocker] = service.recoveryBlockers(base.taskId);
    assert.equal(blocker.state, 'unknown');
    assert.equal(blocker.idempotencyKey, identity.idempotencyKey);
    assert.equal(blocker.providerRequestId, 'correlation-1');
    dispatchId = blocker.dispatchId;
    denied(() => service.dispatch(dispatchInput(identity, { attemptId: 'attempt-2' })), 'ACTION_DISPATCH_BLOCKED');
  }
  crashWriter(path, 'before-receipt-commit', dispatchId);
  {
    using db = diskDatabase(path);
    assert.equal(createActionService(db, trusted).getDispatch(dispatchId).state, 'unknown');
  }
  crashWriter(path, 'after-receipt', dispatchId);
  crashWriter(path, 'before-result-commit', dispatchId);
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    const [blocker] = service.recoveryBlockers(base.taskId);
    assert.equal(blocker.state, 'pending');
    assert.equal(blocker.providerOperationId, 'provider-op');
    denied(() => service.dispatch(dispatchInput(identity)), 'ACTION_DISPATCH_BLOCKED');
    assert.equal(service.getDispatch(dispatchId).observation.evidenceRef, 'proof:receipt');
  }
  crashWriter(path, 'after-result', dispatchId);
  {
    using db = diskDatabase(path);
    const service = createActionService(db, trusted);
    assert.deepEqual(service.recoveryBlockers(base.taskId), []);
    assert.equal(service.getIntent(identity.intentId).state, 'succeeded');
    assert.equal(service.getDispatch(dispatchId).observation.providerOperationId, 'provider-op');
    denied(() => service.dispatch(dispatchInput(identity)), 'ACTION_DISPATCH_BLOCKED');
  }
});

test('E07 blockers include unresolved execution, and only verified preexecution failure allows retry', () => {
  using db = new DatabaseSync(':memory:');
  let policyAllowsRetry = false;
  const service = createActionService(db, {
    authorize: ({ operation, intent }) => operation !== 'dispatch' || intent.state !== 'preexecution_failed' || policyAllowsRetry,
    verifyEvidence: ({ intent, dispatch, observation }) => observation.evidenceRef === `proof:${intent.intentId}:${dispatch.dispatchId}`,
  });
  const receipt = service.createIntent(base);
  const partial = service.createIntent({ ...base, logicalAction: 'upload-batch' });
  const postexecution = service.createIntent({ ...base, logicalAction: 'start-publish' });
  const retryable = service.createIntent({ ...base, logicalAction: 'update-report' });
  const unrelated = service.createIntent({ ...base, taskId: 'task-2' });
  for (const intent of [receipt, partial, postexecution, retryable, unrelated]) service.dispatch(dispatchInput(intent));
  assert.deepEqual(service.recoveryBlockers(base.taskId).map(entry => entry.state), Array(4).fill('unknown'));
  const evidenceFor = intent => {
    const { dispatchId } = service.getIntent(intent.intentId);
    return { dispatchId, evidenceRef: `proof:${intent.intentId}:${dispatchId}` };
  };
  const pending = { ...evidenceFor(receipt), providerOperationId: 'op1' };
  const accepted = service.recordReceipt(pending);
  assert.equal(accepted.observation.finality, 'pending');
  assert.deepEqual(service.recordReceipt(pending), accepted);
  denied(() => service.markUnknown(pending), 'ACTION_STATE_CONFLICT');
  denied(() => service.recordResult({ ...pending, providerOperationId: 'wrong-op', outcome: 'succeeded' }), 'PROVIDER_OPERATION_MISMATCH');
  assert.equal(service.recordResult({ ...evidenceFor(partial), outcome: 'partial', providerOperationId: 'op2',
    observedResult: { applied: ['item1'] } }).observation.observedResult.applied[0], 'item1');
  const postexecutionResult = service.recordResult({ ...evidenceFor(postexecution), outcome: 'postexecution_failed',
    verificationMethod: 'local-fixture', errorClass: 'aborted-after-commit' });
  assert.equal(postexecutionResult.observation.errorClass, 'aborted-after-commit');
  const preexecution = { ...evidenceFor(retryable), outcome: 'preexecution_failed' };
  denied(() => service.recordResult({ ...preexecution, evidenceRef: 'unverified-claim' }), 'ACTION_EVIDENCE_UNVERIFIED');
  assert.equal(service.getIntent(retryable.intentId).state, 'unknown');
  service.recordResult(preexecution);
  assert.deepEqual(service.recoveryBlockers(base.taskId).map(entry => entry.state), ['pending', 'partial', 'postexecution_failed']);
  for (const intent of [receipt, partial, postexecution]) {
    denied(() => service.dispatch(dispatchInput(intent, { adapterRequestId: 'request-2' })), 'ACTION_DISPATCH_BLOCKED');
  }
  const retry = dispatchInput(retryable, { attemptId: 'attempt-2', fence: 9, adapterRequestId: 'request-2' });
  denied(() => service.dispatch(retry), 'ACTION_NOT_AUTHORIZED');
  policyAllowsRetry = true;
  const ticket = service.dispatch(retry);
  assert.equal(ticket.idempotencyKey, retryable.idempotencyKey);
  assert.notEqual(ticket.dispatchId, preexecution.dispatchId);
  assert.equal(service.getDispatch(preexecution.dispatchId).state, 'preexecution_failed');
  denied(() => service.recordResult({ ...preexecution, outcome: 'succeeded' }), 'ACTION_DISPATCH_STALE');
  denied(() => service.resolvePostExecution({ ...evidenceFor(partial), evidenceRef: 'missing-proof' }), 'ACTION_EVIDENCE_UNVERIFIED');
  service.resolvePostExecution({ ...evidenceFor(partial), observedResult: { compensated: ['item1'] } });
  denied(() => service.dispatch(dispatchInput(partial)), 'ACTION_DISPATCH_BLOCKED');
  assert.deepEqual(service.recoveryBlockers(base.taskId).map(entry => entry.state), ['pending', 'postexecution_failed', 'unknown']);
});

test('E08 approvals retain identity and expiry across reopening and are consumed atomically once', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-action-approval-'));
  const path = join(directory.path, 'ledger.db');
  let at = 100;
  let liveFence = 7;
  const options = { clock: () => at, authorize({ operation, actor, dispatch }) {
    if (operation === 'approve' || operation === 'revokeApproval') return actor === 'reviewer';
    return operation !== 'dispatch' || (dispatch.fence === liveFence && dispatch.attemptId === 'attempt-1');
  }, verifyEvidence: allow };
  let intent;
  let approval;
  {
    using db = diskDatabase(path);
    const service = createActionService(db, options);
    intent = service.createIntent({ ...base, requiredApproval: true });
    approval = service.requestApproval({ intentId: intent.intentId, expiresAt: 200 });
    assert.equal(approval.normalizedArgsHash, intent.normalizedArgsHash);
    assert.equal(approval.policyEpoch, intent.policyEpoch);
  }
  {
    using db = diskDatabase(path);
    const service = createActionService(db, options);
    assert.deepEqual(service.getApproval(approval.approvalId), approval);
    assert.deepEqual(service.requestApproval({ intentId: intent.intentId, expiresAt: 900 }), approval);
    assert.deepEqual(service.listApprovals(intent.intentId), [approval]);
    const approvalId = approval.approvalId;
    denied(() => service.dispatch(dispatchInput(intent)), 'APPROVAL_REQUIRED');
    denied(() => service.dispatch(dispatchInput(intent, { approvalId })), 'APPROVAL_UNAVAILABLE');
    denied(() => service.approve({ approvalId, actor: 'executor' }), 'ACTION_NOT_AUTHORIZED');
    service.approve({ approvalId, actor: 'reviewer' });
    const newArgs = { report: 'r2' };
    const changed = service.createIntent({ ...base, args: newArgs, requiredApproval: true });
    denied(() => service.dispatch(dispatchInput(changed, { args: newArgs, approvalId })), 'APPROVAL_MISMATCH');
    denied(() => service.dispatch(dispatchInput(intent, { args: newArgs, approvalId })), 'ACTION_ARGUMENTS_CHANGED');
    liveFence = 8;
    denied(() => service.dispatch(dispatchInput(intent, { approvalId })), 'ACTION_NOT_AUTHORIZED');
    assert.equal(service.getApproval(approvalId).state, 'approved');
    at = 200;
    assert.equal(service.getApproval(approvalId).state, 'expired');
    denied(() => service.dispatch(dispatchInput(intent, { approvalId, fence: liveFence })), 'APPROVAL_EXPIRED');
    const revoked = service.requestApproval({ intentId: intent.intentId, expiresAt: 300 });
    service.approve({ approvalId: revoked.approvalId, actor: 'reviewer' });
    service.revokeApproval({ approvalId: revoked.approvalId, actor: 'reviewer' });
    denied(() => service.dispatch(dispatchInput(intent, { approvalId: revoked.approvalId, fence: liveFence })), 'APPROVAL_UNAVAILABLE');
    const fresh = service.requestApproval({ intentId: intent.intentId, expiresAt: 350 });
    service.approve({ approvalId: fresh.approvalId, actor: 'reviewer' });
    const gate = { approvalId: fresh.approvalId, fence: liveFence };
    const ticket = service.dispatch(dispatchInput(intent, gate));
    assert.equal(service.getApproval(fresh.approvalId).state, 'consumed');
    denied(() => service.approve({ approvalId: fresh.approvalId, actor: 'reviewer' }), 'APPROVAL_UNAVAILABLE');
    service.recordResult({ dispatchId: ticket.dispatchId, outcome: 'preexecution_failed', evidenceRef: 'proof:preexecution' });
    denied(() => service.dispatch(dispatchInput(intent, { ...gate, adapterRequestId: 'request-2' })), 'APPROVAL_UNAVAILABLE');
    const retryApproval = service.requestApproval({ intentId: intent.intentId, expiresAt: 350 });
    service.approve({ approvalId: retryApproval.approvalId, actor: 'reviewer' });
    const retry = service.dispatch(dispatchInput(intent, { ...gate, approvalId: retryApproval.approvalId, adapterRequestId: 'request-2' }));
    assert.equal(retry.idempotencyKey, ticket.idempotencyKey);
    service.recordResult({ dispatchId: retry.dispatchId, outcome: 'succeeded', evidenceRef: 'proof:success' });
    denied(() => service.requestApproval({ intentId: intent.intentId, expiresAt: 350 }), 'ACTION_DISPATCH_BLOCKED');
  }
});

test('policy drift requires an authorized same-intent refresh and fresh approvals across restart', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'ac-action-policy-'));
  const path = join(directory.path, 'ledger.db');
  let currentEpoch = base.policyEpoch;
  let at = 100;
  let failEvent = true;
  const options = {
    clock: () => at,
    authorize({ operation, actor, intent, proposedIntent, args }) {
      if (operation !== 'refreshIntentPolicy') return intent.policyEpoch === currentEpoch;
      assert.deepEqual(args, base.args);
      assert.deepEqual(proposedIntent, { ...intent, policyEpoch: proposedIntent.policyEpoch });
      assert.ok(Object.isFrozen(proposedIntent));
      return actor === 'current-policy-grantee' && proposedIntent.policyEpoch === currentEpoch;
    },
    verifyEvidence: allow,
  };
  const definition = { ...base, requiredApproval: true };
  const retryDefinition = { ...definition, logicalAction: 'another-report' };
  let ready;
  let retryable;
  let approved;
  let pending;
  let consumed;
  let firstDispatch;
  {
    using db = diskDatabase(path);
    const service = createActionService(db, options);
    ready = service.createIntent(definition);
    retryable = service.createIntent(retryDefinition);
    approved = service.requestApproval({ intentId: ready.intentId, expiresAt: 900 });
    service.approve({ approvalId: approved.approvalId });
    consumed = service.requestApproval({ intentId: retryable.intentId, expiresAt: 900 });
    service.approve({ approvalId: consumed.approvalId });
    firstDispatch = service.dispatch(dispatchInput(retryable, { approvalId: consumed.approvalId }));
    service.recordResult({ dispatchId: firstDispatch.dispatchId, outcome: 'preexecution_failed', evidenceRef: 'proof:preexecution' });
    pending = service.requestApproval({ intentId: retryable.intentId, expiresAt: 900 });
    // Exercise migration of an existing ledger without the policy history table.
    db.exec('DROP TABLE ac_action_intent_policy_epochs');
  }
  currentEpoch += 2;
  at += 10;
  const refreshInput = intent => ({ intentId: intent.intentId, args: { report: 'r1', labels: ['review', { a: 1, b: 2 }] },
    policyEpoch: currentEpoch, actor: 'current-policy-grantee' });
  const events = [];
  {
    using db = diskDatabase(path);
    const service = createActionService(db, { ...options, onEvent(event) {
      assert.equal(db.isTransaction, true);
      if (event.type === 'action.intent_policy_refreshed') {
        for (const approvalId of event.invalidatedApprovalIds) assert.equal(service.getApproval(approvalId).state, 'revoked');
        if (failEvent) throw new Error('policy event failure');
        events.push(event);
      }
    } });
    assert.deepEqual(service.findIntent({ ...definition, args: refreshInput(ready).args }), ready);
    assert.equal(service.findIntent({ ...definition, args: { report: 'not-the-stored-report' } }), null);
    denied(() => service.createIntent({ ...definition, policyEpoch: currentEpoch }), 'ACTION_NOT_AUTHORIZED');
    denied(() => service.dispatch(dispatchInput(ready, { approvalId: approved.approvalId })), 'ACTION_NOT_AUTHORIZED');
    denied(() => service.refreshIntentPolicy({ ...refreshInput(ready), actor: 'other-actor' }), 'ACTION_NOT_AUTHORIZED');
    denied(() => service.refreshIntentPolicy({ ...refreshInput(ready), policyEpoch: currentEpoch - 1 }), 'ACTION_NOT_AUTHORIZED');
    denied(() => service.refreshIntentPolicy({ ...refreshInput(ready), args: { report: 'changed' } }), 'ACTION_ARGUMENTS_CHANGED');
    assert.throws(() => service.refreshIntentPolicy(refreshInput(ready)), /policy event failure/);
    assert.deepEqual(service.getIntent(ready.intentId), ready);
    assert.equal(service.getApproval(approved.approvalId).state, 'approved');
    assert.equal(db.prepare('SELECT count(*) AS count FROM ac_action_intent_policy_epochs').get().count, 0);

    failEvent = false;
    assert.deepEqual(service.refreshIntentPolicy(refreshInput(ready)), { ...ready, policyEpoch: currentEpoch });
    assert.deepEqual(service.refreshIntentPolicy(refreshInput(ready)), { ...ready, policyEpoch: currentEpoch });
    denied(() => service.refreshIntentPolicy({ ...refreshInput(ready), actor: 'other-actor' }), 'ACTION_NOT_AUTHORIZED');
    denied(() => service.refreshIntentPolicy({ ...refreshInput(ready), policyEpoch: currentEpoch - 1 }), 'ACTION_POLICY_EPOCH_STALE');
    assert.equal(service.refreshIntentPolicy(refreshInput(retryable)).state, 'preexecution_failed');
    assert.deepEqual(events.map(event => [event.type, event.intentId, event.previousPolicyEpoch, event.policyEpoch, event.invalidatedApprovalIds]), [
      ['action.intent_policy_refreshed', ready.intentId, base.policyEpoch, currentEpoch, [approved.approvalId]],
      ['action.intent_policy_refreshed', retryable.intentId, base.policyEpoch, currentEpoch, [pending.approvalId]],
    ]);
    const auditSql = `SELECT previous_policy_epoch, policy_epoch, invalidated_approval_ids_json FROM ac_action_intent_policy_epochs WHERE intent_id = ?`;
    const audit = db.prepare(auditSql).get(ready.intentId);
    assert.equal(audit.previous_policy_epoch, base.policyEpoch);
    assert.equal(audit.policy_epoch, currentEpoch);
    assert.deepEqual(JSON.parse(audit.invalidated_approval_ids_json), [approved.approvalId]);
    assert.throws(() => db.exec('UPDATE ac_action_intent_policy_epochs SET refreshed_at = 1'), /history is immutable/);
    assert.throws(() => db.exec('DELETE FROM ac_action_intent_policy_epochs'), /history is immutable/);
    assert.throws(() => db.exec('INSERT OR REPLACE INTO ac_action_intent_policy_epochs SELECT * FROM ac_action_intent_policy_epochs'), /history is immutable/);
    assert.equal(db.prepare('SELECT policy_epoch FROM ac_action_intents WHERE intent_id = ?').get(ready.intentId).policy_epoch, base.policyEpoch);
  }
  {
    using db = diskDatabase(path);
    const service = createActionService(db, options);
    assert.deepEqual(service.createIntent({ ...definition, policyEpoch: currentEpoch }), { ...ready, policyEpoch: currentEpoch });
    assert.equal(service.findIntent(retryDefinition).policyEpoch, currentEpoch);
    assert.equal(service.getApproval(consumed.approvalId).state, 'consumed');
    for (const [intent, old] of [[ready, approved], [retryable, pending]]) {
      assert.equal(service.getApproval(old.approvalId).state, 'revoked');
      denied(() => service.approve({ approvalId: old.approvalId }), 'APPROVAL_MISMATCH');
      denied(() => service.dispatch(dispatchInput(intent, { approvalId: old.approvalId })), 'APPROVAL_MISMATCH');
      const fresh = service.requestApproval({ intentId: intent.intentId, expiresAt: 900 });
      assert.equal(fresh.policyEpoch, currentEpoch);
      assert.notEqual(fresh.approvalId, old.approvalId);
      service.approve({ approvalId: fresh.approvalId });
      const ticket = service.dispatch(dispatchInput(intent, { approvalId: fresh.approvalId, adapterRequestId: 'request-2' }));
      assert.equal(ticket.idempotencyKey, intent.idempotencyKey);
      assert.notEqual(ticket.dispatchId, firstDispatch.dispatchId);
    }
  }
});

test('policy refresh cannot reopen dispatched, incomplete, or completed actions', () => {
  using db = new DatabaseSync(':memory:');
  const service = createActionService(db, trusted);
  for (const target of ['unknown', 'pending', 'partial', 'postexecution_failed', 'resolved', 'succeeded']) {
    const intent = service.createIntent({ ...base, logicalAction: `action-${target}` });
    const { dispatchId } = service.dispatch(dispatchInput(intent));
    const evidence = { dispatchId, providerOperationId: 'provider-op', evidenceRef: 'proof:reconciliation' };
    if (target === 'pending') service.recordReceipt(evidence);
    else if (target !== 'unknown') {
      service.recordResult({ ...evidence, outcome: target === 'resolved' ? 'partial' : target });
      if (target === 'resolved') service.resolvePostExecution(evidence);
    }
    assert.equal(service.getIntent(intent.intentId).state, target);
    denied(() => service.refreshIntentPolicy({ intentId: intent.intentId, args: base.args, policyEpoch: base.policyEpoch + 1 }),
      'ACTION_DISPATCH_BLOCKED');
    assert.equal(service.getIntent(intent.intentId).policyEpoch, base.policyEpoch);
  }
});

test('trusted hooks deny by default and reject asynchronous or nonliteral decisions', () => {
  using db = new DatabaseSync(':memory:');
  denied(() => createActionService(db).createIntent(base), 'ACTION_NOT_AUTHORIZED');
  denied(() => createActionService(db, { authorize: async () => true }), 'INVALID_ACTION_CONFIG');
  for (const authorize of [() => 1, () => ({ allowed: true }), () => Promise.resolve(true), () => { throw Error('auth failure'); }]) {
    denied(() => createActionService(db, { authorize }).createIntent(base), 'ACTION_NOT_AUTHORIZED');
  }
  const service = createActionService(db, { authorize: allow });
  const intent = service.createIntent(base);
  const ticket = service.dispatch(dispatchInput(intent));
  const result = { dispatchId: ticket.dispatchId, outcome: 'preexecution_failed', evidenceRef: 'evidence' };
  for (const verifyEvidence of [undefined, () => 1, () => Promise.resolve(true), () => { throw Error('adapter failure'); }]) {
    const reopened = createActionService(db, { authorize: allow, verifyEvidence });
    denied(() => reopened.recordResult(result), 'ACTION_EVIDENCE_UNVERIFIED');
    assert.equal(reopened.recoveryBlockers(intent.taskId)[0].state, 'unknown');
  }
});

test('dispatch and observation roll back with task-event failure and blocker reads join caller transactions', () => {
  using db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE test_task_events (type TEXT NOT NULL)');
  let failEvent = 'action.dispatched';
  const inside = [];
  const service = createActionService(db, { ...trusted, onEvent(event) {
    assert.equal(db.isTransaction, true);
    db.prepare('INSERT INTO test_task_events VALUES (?)').run(event.type);
    inside.push([event.type, service.recoveryBlockers(event.taskId).map(blocker => blocker.state)]);
    if (event.type === failEvent) throw new Error('Outbox failure');
  } });
  const intent = service.createIntent({ ...base, requiredApproval: true });
  const { approvalId } = service.requestApproval({ intentId: intent.intentId, expiresAt: Date.now() + 60_000 });
  service.approve({ approvalId });
  assert.throws(() => service.dispatch(dispatchInput(intent, { approvalId })), /Outbox failure/);
  assert.equal(service.getIntent(intent.intentId).state, 'ready');
  assert.equal(service.getApproval(approvalId).state, 'approved');
  assert.deepEqual(service.recoveryBlockers(intent.taskId), []);
  db.exec('BEGIN IMMEDIATE');
  assert.deepEqual(service.recoveryBlockers(intent.taskId), []);
  denied(() => service.dispatch(dispatchInput(intent, { approvalId })), 'ACTION_TRANSACTION_ACTIVE');
  assert.equal(db.isTransaction, true);
  db.exec('COMMIT');
  failEvent = 'action.result_recorded';
  const ticket = service.dispatch(dispatchInput(intent, { approvalId }));
  assert.equal(db.isTransaction, false);
  assert.equal(service.getApproval(approvalId).state, 'consumed');
  const result = { dispatchId: ticket.dispatchId, outcome: 'succeeded', evidenceRef: 'evidence' };
  assert.throws(() => service.recordResult(result), /Outbox failure/);
  assert.equal(service.recoveryBlockers(intent.taskId)[0].state, 'unknown');
  failEvent = null;
  service.recordResult(result);
  service.recordResult(result);
  assert.deepEqual(db.prepare('SELECT type FROM test_task_events').all().map(row => row.type),
    ['action.intent_created', 'action.approval_requested', 'action.approval_granted', 'action.dispatched', 'action.result_recorded']);
  assert.deepEqual(inside.slice(-4), [
    ['action.dispatched', ['unknown']], ['action.dispatched', ['unknown']], ['action.result_recorded', []], ['action.result_recorded', []],
  ]);
  db.exec('DROP TABLE ac_action_observations');
  assert.throws(() => service.recoveryBlockers(intent.taskId), /no such table/);
});
