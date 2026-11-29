import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';

const projectId = 'project-alpha';
const taskId = 'release-check';
const scope = { projectId, taskId, kind: 'model_route', channel: 'review' };
const baselineHash = 'a'.repeat(64);
const candidateHash = 'b'.repeat(64);
const evaluationSetHash = 'c'.repeat(64);
const reason = 'Reproducible release fixture';

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let valid = true;
  const { policy, control } = createManagedCompany(db, { verifyRelease({ evidence }) {
    return valid && evidence.evidenceRef?.startsWith('approved:');
  } });
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId, reason });
  for (const principalId of ['author', 'reviewer', 'reader']) {
    policy.registerPrincipal(admin, { principalId, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId, active: true, reason });
  }
  const author = policy.bindActor('author');
  const reviewer = policy.bindActor('reviewer');
  const reader = policy.bindActor('reader');
  function grant(principalId, domain, actions) {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  }
  grant('admin', 'tasks', ['create']);
  grant('admin', 'releases', ['registerBaseline', 'startCanary', 'publish', 'rollback', 'current']);
  grant('author', 'releases', ['propose', 'submitEvaluation', 'review']);
  grant('reviewer', 'releases', ['review']);
  grant('reader', 'releases', ['forCanary']);
  control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: 'author', objective: reason,
    acceptanceRef: 'release', configVersion: 1, capabilityCeilingRef: 'release-review' });
  const { releases } = control;
  releases.registerBaseline(admin, { ...scope, configHash: baselineHash, evidenceRef: 'approved:baseline' });
  const propose = (proposalConfigHash = candidateHash) => releases.propose(author, { ...scope, baselineHash, proposalConfigHash,
    evaluationSetHash, changeRef: 'tested diff', migrationRef: 'reversible migration', hypothesis: 'Measured quality increases' });
  return { releases, admin, author, reviewer, reader, propose, revokeEvidence() { valid = false; } };
}

const update = (proposal, evidenceRef = 'approved:proof') => ({ proposalId: proposal.proposalId,
  expectedRevision: proposal.revision, evidenceRef });

test('project release pins the evaluation, requires independent review, exposes a small canary, and rolls back by generation', t => {
  const { releases, propose, admin, author, reviewer, reader } = fixture(t);
  const candidate = propose();
  assert.throws(() => releases.publish(admin, update(candidate)), { code: 'STATE' });
  assert.throws(() => releases.submitEvaluation(author, { ...update(candidate), evaluationSetHash: 'd'.repeat(64), outcome: 'pass' }), { code: 'CONFLICT' });
  const evaluated = releases.submitEvaluation(author, { ...update(candidate), evaluationSetHash, outcome: 'pass' });
  assert.throws(() => releases.review(author, update(evaluated)), { code: 'INDEPENDENCE' });
  const reviewed = releases.review(reviewer, update(evaluated));
  assert.throws(() => releases.startCanary(reviewer, { ...update(reviewed), exposurePercent: 10 }), { code: 'UNAVAILABLE' });
  const canary = releases.startCanary(admin, { ...update(reviewed), exposurePercent: 10 });
  assert.equal(releases.current(admin, scope).configHash, baselineHash);
  const targets = Array.from({ length: 100 }, (_, index) => releases.forCanary(reader, { proposalId: canary.proposalId, unit: `test-${index}` }));
  assert.ok(targets.some(target => target.canary) && targets.some(target => !target.canary));
  const published = releases.publish(admin, update(canary));
  assert.deepEqual(releases.current(admin, scope), { configHash: candidateHash, generation: 2 });
  const restored = releases.rollback(admin, { ...update(published), reason: 'Canary regression' });
  assert.equal(restored.state, 'rolled_back');
  assert.deepEqual(releases.current(admin, scope), { configHash: baselineHash, generation: 3 });
});

test('live evidence revocation prevents publication even after canary starts', t => {
  const { releases, propose, admin, author, reviewer, revokeEvidence } = fixture(t);
  const candidate = propose();
  const evaluated = releases.submitEvaluation(author, { ...update(candidate), evaluationSetHash, outcome: 'pass' });
  const reviewed = releases.review(reviewer, update(evaluated));
  const canary = releases.startCanary(admin, { ...update(reviewed), exposurePercent: 10 });
  revokeEvidence();
  assert.throws(() => releases.publish(admin, update(canary)), { code: 'UNVERIFIED' });
  assert.deepEqual(releases.current(admin, scope), { configHash: baselineHash, generation: 1 });
});
