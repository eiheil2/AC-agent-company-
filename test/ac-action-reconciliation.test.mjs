import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createActionService } from '../src/ac-actions.mjs';
import { createActionReconciler } from '../src/ac-action-reconciliation.mjs';

const operator = { principal_id: 'operator' };
const scope = { projectId: 'ac-project', taskId: 'test-lookup' };

function fixture(t, hook) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let allowed = true;
  const actions = createActionService(db, { authorize: ({ actor }) => actor === operator,
    verifyEvidence: ({ observation }) => observation.evidenceRef === 'verified:receipt' });
  const args = {};
  const intent = actions.createIntent({ ...scope, actor: operator, logicalAction: 'verify-published-report',
    targetScope: 'test-provider', args, risk: 'normal', requiredApproval: false, policyEpoch: 1 });
  const ticket = actions.dispatch({ intentId: intent.intentId, args, attemptId: 'original-attempt', fence: 1,
    invocationId: 'original-call', adapterRequestId: 'request-1', providerRequestId: 'provider-request', actor: operator });
  const reconciler = createActionReconciler(actions, { timeoutMs: 30,
    authorize: ({ actor, projectId, taskId }) => allowed && actor === operator && projectId === scope.projectId && taskId === scope.taskId,
    resolveLookup: hook ? () => ({ lookup: hook }) : undefined,
  });
  return { actions, intent, ticket, reconciler, input: { ...scope, dispatchId: ticket.dispatchId }, revoke: () => { allowed = false; } };
}

test('lookups preserve the original operation binding and only verified receipts clear ambiguity', async t => {
  let lookups = 0;
  let evidenceRef = 'unverified';
  const f = fixture(t, input => {
    lookups += 1;
    assert.equal(input.providerRequestId, 'provider-request');
    assert.equal(input.idempotencyKey, f.intent.idempotencyKey);
    return { dispatchId: input.dispatchId, providerOperationId: 'existing-provider-operation', outcome: 'succeeded', evidenceRef };
  });
  assert.equal(f.reconciler.list(operator, scope).entries[0].state, 'unknown');
  await assert.rejects(f.reconciler.reconcile(operator, f.input), { code: 'ACTION_EVIDENCE_UNVERIFIED' });
  assert.equal(f.actions.getIntent(f.intent.intentId).state, 'unknown');
  evidenceRef = 'verified:receipt';
  const observed = await f.reconciler.reconcile(operator, f.input);
  assert.equal(observed.state, 'succeeded');
  assert.equal(f.reconciler.list(operator, scope).entries.length, 0);
  assert.equal((await f.reconciler.reconcile(operator, f.input)).disposition, 'already_observed');
  assert.equal(lookups, 2);
});

test('uncertain, expired, or freshly denied lookups leave the existing action blocked', async t => {
  const unsupported = fixture(t);
  assert.equal((await unsupported.reconciler.reconcile(operator, unsupported.input)).disposition, 'manual_review');
  const timeout = fixture(t, () => new Promise(() => {}));
  assert.equal((await timeout.reconciler.reconcile(operator, timeout.input)).disposition, 'lookup_unavailable');
  assert.equal((await timeout.reconciler.reconcile(operator, timeout.input)).disposition, 'lookup_in_progress');
  const revoked = fixture(t, ({ dispatchId }) => {
    revoked.revoke();
    return { dispatchId, outcome: 'succeeded', evidenceRef: 'verified:receipt' };
  });
  await assert.rejects(revoked.reconciler.reconcile(operator, revoked.input), { code: 'DENIED' });
  for (const item of [unsupported, timeout, revoked]) {
    assert.equal(item.actions.getDispatch(item.ticket.dispatchId).state, 'unknown');
  }
});
