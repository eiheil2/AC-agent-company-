import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalStepUpTarget } from '../src/ac-actions.mjs';
import { createManagedCompany } from '../src/ac-company.mjs';
import { initializeLocalCompany } from '../src/ac-local-setup.mjs';

const cli = fileURLToPath(new URL('../company-cli.mjs', import.meta.url));
const projectId = 'agent-company';
const taskId = 'review-operation';
const reason = 'Check the exact reviewed operation';

test('local approval review survives process exit and binds the decision to the displayed request', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ac-approval-cli-'));
  t.after(() => {
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true, force: true });
  });
  const directory = join(root, 'control');
  initializeLocalCompany({ directory, projectId, adminId: 'operator', workerId: 'worker', reason });
  const db = new DatabaseSync(join(directory, 'ac.db'));
  const { policy, control } = createManagedCompany(db, { verifyCapabilityCeiling: () => true });
  const operator = policy.bindActor('operator');
  control.tasks.createTask(operator, { taskId, projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'approval-fixture', configVersion: 1, capabilityCeilingRef: 'local-fixture' });
  for (const action of ['createIntent', 'requestApproval']) {
    policy.setGrant(operator, { projectId, principalId: 'operator', domain: 'actions', action, allow: true, reason });
  }
  const request = risk => {
    const intent = control.actions.createIntent({ actor: operator, projectId, taskId, risk, logicalAction: `local-${risk}`,
      targetScope: 'fixed-fixture', args: { value: 1 }, requiredApproval: true, policyEpoch: policy.getEpoch() });
    return control.actions.requestApproval({ actor: operator, intentId: intent.intentId, expiresAt: Date.now() + 120_000 });
  };
  const normal = request('normal');
  const elevated = request('elevated');
  db.close();
  const call = (command, flags = [], task = taskId, principal = 'operator') => spawnSync(process.execPath,
    [cli, command, '--directory', directory, '--project', projectId, '--task', task, '--as', principal, ...flags],
    { encoding: 'utf8', timeout: 15_000 });
  const listed = call('pending-approvals');
  assert.equal(listed.status, 0, listed.stderr);
  const entries = JSON.parse(listed.stdout).entries;
  assert.equal(entries.length, 2);
  assert.ok(entries.some(item => item.approvalId === normal.approvalId && item.state === 'pending'));
  assert.equal(call('pending-approvals', [], taskId, 'worker').status, 1);
  const review = (action, approval, argsHash = approval.normalizedArgsHash, task = taskId) => call(action, [
    '--approval', approval.approvalId, '--args-hash', argsHash, '--policy-epoch', String(approval.policyEpoch),
    '--expires-at', String(approval.expiresAt), '--reason', reason,
  ], task);
  assert.match(review('approve-action', normal, '0'.repeat(64)).stderr, /APPROVAL_MISMATCH/);
  assert.match(review('approve-action', normal, normal.normalizedArgsHash, 'different-task').stderr, /APPROVAL_MISMATCH/);
  assert.match(review('approve-action', elevated).stderr, /ACTION_NOT_AUTHORIZED/);
  const approved = review('approve-action', normal);
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(JSON.parse(approved.stdout).state, 'approved');
  const revoked = review('revoke-action', normal);
  assert.equal(revoked.status, 0, revoked.stderr);
  assert.equal(JSON.parse(revoked.stdout).state, 'revoked');
  const pending = JSON.parse(call('pending-approvals').stdout).entries;
  assert.deepEqual(pending.map(item => item.approvalId), [elevated.approvalId]);
  const reopened = new DatabaseSync(join(directory, 'ac.db'), { readOnly: true });
  try {
    const events = reopened.prepare("SELECT type, actor_id, details FROM ac_task_event WHERE type IN ('action.approval_granted','action.approval_revoked') ORDER BY seq").all();
    assert.equal(events.length, 2);
    assert.ok(events.every(event => event.actor_id === 'operator' && /^[a-f0-9]{64}$/.test(JSON.parse(event.details).reasonHash)));
  } finally { reopened.close(); }
});

test('elevated approval consumes an independent account proof for the exact request', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const factorMessage = challenge => Buffer.from(JSON.stringify(challenge));
  const { policy, control, accounts } = createManagedCompany(db, {
    verifyCapabilityCeiling: () => true,
    accountAuth: {
      authorize: () => true,
      verifyFactor: ({ challenge, evidence }) => verify(null, factorMessage(challenge), publicKey, evidence),
    },
  });
  policy.bootstrapAdmin({ principalId: 'reviewer', reason });
  const actor = policy.bindActor('reviewer');
  policy.createProject(actor, { projectId, reason });
  policy.setGrant(actor, { projectId, principalId: 'reviewer', domain: 'tasks', action: 'create', allow: true, reason });
  for (const action of ['createIntent', 'requestApproval', 'approve']) {
    policy.setGrant(actor, { projectId, principalId: 'reviewer', domain: 'actions', action, allow: true, reason });
  }
  control.tasks.createTask(actor, { taskId, projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'approval-fixture', configVersion: 1, capabilityCeilingRef: 'local-fixture' });
  const password = 'Test password for elevated approval';
  await accounts.setPassword({ actor, accountId: 'reviewer', password, reason });
  const { sessionToken } = await accounts.login({ accountId: 'reviewer', password, source: 'local-test' });
  const request = logicalAction => {
    const intent = control.actions.createIntent({ actor, projectId, taskId, risk: 'elevated', logicalAction,
      targetScope: 'fixed-fixture', args: { value: 1 }, requiredApproval: true, policyEpoch: policy.getEpoch() });
    return control.actions.requestApproval({ actor, intentId: intent.intentId, expiresAt: Date.now() + 120_000 });
  };
  const selected = request('selected');
  const other = request('other');
  const targetHash = approvalStepUpTarget({ ...selected, projectId, taskId });
  const challenge = accounts.requestStepUp({ sessionToken, action: 'approve-action', targetHash });
  const { proofToken } = accounts.completeStepUp({ sessionToken, challengeId: challenge.challengeId,
    evidence: sign(null, factorMessage(challenge), privateKey) });
  const stepUpProof = { sessionToken, proofToken };
  const review = (entry, reviewReason = reason) => control.actions.approve({ actor, approvalId: entry.approvalId,
    expected: { ...entry, projectId, taskId }, reason: reviewReason, stepUpProof });
  assert.throws(() => review(other), { code: 'ACTION_NOT_AUTHORIZED' });
  assert.throws(() => review(selected, ''), { code: 'INVALID_ACTION_INPUT' });
  assert.equal(review(selected).state, 'approved');
  assert.throws(() => accounts.consumeStepUp({ sessionToken, proofToken, action: 'approve-action', targetHash }), { code: 'DENIED' });
});
