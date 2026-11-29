import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createActionService } from '../src/ac-actions.mjs';
import { createEvidenceService, migrateEvidence, sha256ActionObservation, sha256EvidenceValue } from '../src/ac-evidence.mjs';

const issuer = Object.freeze({ principal_id: 'tester', projectId: 'project-1' });
const reviewer = Object.freeze({ principal_id: 'reviewer', projectId: 'project-1' });
const outsider = Object.freeze({ principal_id: 'outsider', projectId: 'project-2' });
const gate = Object.freeze({ kind: 'gate', projectId: 'project-1', taskId: 'task-1', taskRevision: 1,
  attemptId: 'attempt-1', gate: 'acceptance', decision: 'approved' });
const input = (binding = gate) => ({ binding, files: [{ name: 'summary.txt', content: '3 checks passed' }] });
const select = (evidence, binding = evidence.binding) => ({ evidenceRef: evidence.evidenceRef, binding });
const sha256 = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const state = { now: 10, grant: true, issuerActive: true };
  const options = {
    authorize({ operation, actor, binding, record }) {
      if (actor.projectId !== binding.projectId || !state.grant) return false;
      if (operation === 'record') return actor.principal_id === issuer.principal_id;
      if (operation === 'revoke') return actor.principal_id === reviewer.principal_id;
      return state.issuerActive && record.recordedBy === issuer.principal_id;
    },
    clock: () => state.now,
  };
  return { db, service: createEvidenceService(db, options), state, options };
}

test('authorized callers get a sealed canonical manifest and optional report bytes', t => {
  const { service } = fixture(t);
  const original = Buffer.from([0, 1, 255]);
  const evidence = service.record(issuer, { binding: gate, files: [
    { name: 'summary.txt', content: '通过' }, { name: 'result.bin', content: original },
  ] });
  assert.match(evidence.evidenceRef, /^evidence:[a-f0-9-]+:[a-f0-9]{64}$/);
  assert.equal(evidence.evidenceRef.split(':').at(-1), evidence.manifestHash);
  assert.deepEqual(evidence.files.map(file => file.name), ['result.bin', 'summary.txt']);
  assert.equal(evidence.files[1].sha256, sha256('通过'));
  assert.equal(evidence.files[1].size, 6);
  assert.equal(evidence.contentIsUntrustedData, true);
  assert.throws(() => { evidence.binding.taskId = 'changed'; }, TypeError);
  original[0] = 9;
  const contents = service.read(reviewer, { ...select(evidence), includeContent: true });
  assert.deepEqual(contents.files[0].content, Buffer.from([0, 1, 255]));
  assert.equal(contents.files[1].content, '通过');
  contents.files[0].content[0] = 9;
  assert.equal(service.read(reviewer, { ...select(evidence), includeContent: true }).files[0].content[0], 0);
  assert.equal(service.read(reviewer, select(evidence)).files[0].content, undefined);
  assert.equal(service.reattest(reviewer, select(evidence)), true);
  assert.equal(sha256EvidenceValue({ a: [1, true], z: '测试' }), sha256EvidenceValue({ z: '测试', a: [1, true] }));
});

test('the reference pins project, task, attempt, revision, gate decision and exact bytes', t => {
  const { service, state } = fixture(t);
  const evidence = service.record(issuer, input());
  for (const variant of [{ projectId: 'project-2' }, { taskId: 'task-2' }, { attemptId: 'attempt-2' },
    { taskRevision: 2 }, { gate: 'review' }, { decision: 'revoked' }]) {
    const binding = { ...gate, ...variant };
    assert.equal(service.reattest(reviewer, select(evidence, binding)), false);
    assert.equal(service.hasAttestation(reviewer, { binding }), false);
    assert.throws(() => service.read(reviewer, select(evidence, binding)), { code: 'EVIDENCE_UNAVAILABLE' });
  }
  const forgedRef = evidence.evidenceRef.replace(/[a-f0-9]{64}$/, '0'.repeat(64));
  assert.equal(service.reattest(reviewer, { ...select(evidence), evidenceRef: forgedRef }), false);
  assert.equal(service.reattest(outsider, select(evidence)), false);
  assert.throws(() => service.read(outsider, select(evidence)), { code: 'EVIDENCE_UNAVAILABLE' });
  state.issuerActive = false;
  assert.equal(service.reattest(reviewer, select(evidence)), false);
  assert.equal(service.hasAttestation(reviewer, { binding: gate }), false);
});

test('expiry and revocation are rechecked and durable revocation can be repeated safely', t => {
  const { db, service, options, state } = fixture(t);
  const expired = service.record(issuer, { ...input(), expiresAt: 11 });
  state.now = 11;
  assert.equal(service.reattest(reviewer, select(expired)), false);
  const evidence = service.record(issuer, input());
  assert.throws(() => service.revoke(issuer, { ...select(evidence), reason: 'superseded' }), { code: 'EVIDENCE_UNAVAILABLE' });
  const revoked = service.revoke(reviewer, { ...select(evidence), reason: 'superseded' });
  const sameDatabase = createEvidenceService(db, options);
  state.now = 12;
  assert.equal(sameDatabase.revoke(reviewer, { ...select(evidence), reason: 'again' }).revokedAt, revoked.revokedAt);
  assert.equal(sameDatabase.reattest(reviewer, select(evidence)), false);
  assert.equal(sameDatabase.hasAttestation(reviewer, { binding: gate }), false);
  const row = db.prepare('SELECT reason FROM ac_evidence_revocation').get();
  assert.equal(row.reason, 'superseded');
  assert.throws(() => db.exec('DELETE FROM ac_evidence_revocation'), /revocation history/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO ac_evidence_revocation SELECT evidence_id, revoked_by, revoked_at, reason FROM ac_evidence_revocation'), /already exists/);
});

test('unsupported values and nonliteral authorization deny before persistence', t => {
  const { db, service } = fixture(t);
  const normal = createEvidenceService(db);
  assert.throws(() => normal.record(issuer, input()), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => createEvidenceService(db, { authorize: async () => true }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => createEvidenceService(db, { authorize: () => Promise.reject(new Error('bad policy')) }).record(issuer, input()), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => service.record(outsider, input()), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.throws(() => service.record(issuer, input({ ...gate, providerApiKey: 'not permitted' })), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => service.record(issuer, input({ ...gate, taskRevision: -0 })), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => service.record(issuer, { ...input(), files: [{ name: '../outside', content: 'invalid' }] }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => service.record(issuer, { ...input(), files: [{ name: 'large', content: Buffer.alloc(128 * 1024 + 1) }] }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => service.record(issuer, { ...input(), files: new Array(1) }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => service.record(issuer, { ...input(), files: [{ name: 'LOG', content: '1' }, { name: 'log', content: '2' }] }), { code: 'INVALID_EVIDENCE' });
  assert.throws(() => sha256EvidenceValue(JSON.parse('{"a":1e400}')), { code: 'INVALID_EVIDENCE' });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ac_evidence').get().count, 0);
});

test('migrations are idempotent and evidence verification joins the caller transaction', t => {
  const { db, service } = fixture(t);
  db.exec('BEGIN');
  migrateEvidence(db);
  const evidence = service.record(issuer, input());
  assert.equal(service.hasAttestation(reviewer, { binding: gate }), true);
  service.revoke(reviewer, { ...select(evidence), reason: 'inside caller transaction' });
  assert.equal(service.reattest(reviewer, select(evidence)), false);
  db.exec('ROLLBACK');
  assert.equal(service.hasAttestation(reviewer, { binding: gate }), false);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ac_evidence_file').get().count, 0);
  const committed = service.record(issuer, input());
  assert.throws(() => db.exec('UPDATE ac_evidence_file SET content=x\'66616b65\''), /immutable/);
  assert.throws(() => db.exec('INSERT OR REPLACE INTO ac_evidence_file SELECT evidence_id,name,content FROM ac_evidence_file'), /already exists/);
  db.exec('DROP TRIGGER ac_evidence_file_preserve_update');
  db.exec('UPDATE ac_evidence_file SET content=x\'66616b65\'');
  assert.equal(service.reattest(reviewer, select(committed)), false);
  assert.equal(service.hasAttestation(reviewer, { binding: gate }), false);
  assert.throws(() => service.read(reviewer, select(committed)), { code: 'EVIDENCE_INTEGRITY' });
});

test('checkpoint and submission attestations bind the event watermark, artifact manifest, and fence', t => {
  const { service } = fixture(t);
  const checkpoint = { taskId: gate.taskId, attemptId: gate.attemptId, eventWatermark: 5,
    artifactRefs: ['artifact:1'], recoveryRef: 'runtime:checkpoint-1' };
  const scope = { kind: 'execution_checkpoint', projectId: gate.projectId, taskId: gate.taskId,
    attemptId: gate.attemptId, eventWatermark: checkpoint.eventWatermark, checkpointHash: sha256EvidenceValue(checkpoint) };
  service.record(issuer, input(scope));
  assert.equal(service.hasAttestation(reviewer, { binding: scope }), true);
  assert.equal(service.hasAttestation(reviewer, { binding: { ...scope, eventWatermark: 6 } }), false);
  assert.equal(service.hasAttestation(reviewer, { binding: { ...scope,
    checkpointHash: sha256EvidenceValue({ ...checkpoint, recoveryRef: 'runtime:other-checkpoint' }) } }), false);
  const manifest = { kind: 'artifact_manifest', projectId: gate.projectId, taskId: gate.taskId,
    attemptId: gate.attemptId, fence: 2, taskRevision: 7, manifestHash: sha256EvidenceValue(['artifact:1']) };
  service.record(issuer, input(manifest));
  assert.equal(service.hasAttestation(reviewer, { binding: manifest }), true);
  assert.equal(service.hasAttestation(reviewer, { binding: { ...manifest, fence: 3 } }), false);
  assert.equal(service.hasAttestation(reviewer, { binding: { ...manifest, manifestHash: sha256EvidenceValue(['artifact:2']) } }), false);
});

test('skill evidence binds exact package, evaluation and report bytes', t => {
  const { service } = fixture(t);
  const binding = { kind: 'skill_test', projectId: gate.projectId, taskId: gate.taskId, manifestHash: sha256('package'),
    reportHash: sha256('report'), evaluationHash: sha256('evaluation set') };
  assert.throws(() => service.record(issuer, input(binding)), { code: 'INVALID_EVIDENCE' });
  const evidence = service.record(issuer, { binding, files: [{ name: 'report.txt', content: 'report' }] });
  assert.equal(service.reattest(reviewer, select(evidence)), true);
  assert.equal(service.reattest(reviewer, select(evidence, { ...binding, manifestHash: sha256('other package') })), false);
  assert.equal(service.reattest(reviewer, select(evidence, { ...binding, evaluationHash: sha256('other evaluation') })), false);
});

test('action ledger consumes a hash-bound provider observation in its transaction', t => {
  const { db, service } = fixture(t);
  function actionBinding({ intent, dispatch, observation }) {
    return { kind: 'action', projectId: intent.projectId, taskId: intent.taskId,
      attemptId: dispatch.attemptId, fence: dispatch.fence, intentId: intent.intentId, dispatchId: dispatch.dispatchId,
      observationHash: sha256ActionObservation(observation) };
  }
  const action = createActionService(db, {
    authorize: () => true,
    verifyEvidence: input => service.reattest(input.actor, { evidenceRef: input.observation.evidenceRef, binding: actionBinding(input) }),
  });
  const args = { kind: 'local-fixture' };
  const intent = action.createIntent({ projectId: gate.projectId, taskId: gate.taskId, actor: reviewer,
    logicalAction: 'sample', targetScope: 'local', args, requiredApproval: false, risk: 'normal', policyEpoch: 1 });
  const dispatch = action.dispatch({ intentId: intent.intentId, args, attemptId: gate.attemptId, fence: 4,
    invocationId: 'invoke-1', adapterRequestId: 'request-1', actor: reviewer });
  const observation = { state: 'succeeded', providerOperationId: 'provider-1', observedResult: { job: 'complete' } };
  const precise = actionBinding({ intent, dispatch, observation });
  const wrongFence = service.record(issuer, input({ ...precise, fence: 3 }));
  const valid = service.record(issuer, input(precise));
  function recordResult(evidenceRef, override = {}) {
    return action.recordResult({ evidenceRef, ...observation, outcome: observation.state, ...override, dispatchId: dispatch.dispatchId, actor: reviewer });
  }
  assert.throws(() => recordResult(wrongFence.evidenceRef), { code: 'ACTION_EVIDENCE_UNVERIFIED' });
  assert.throws(() => recordResult(valid.evidenceRef, { observedResult: { job: 'unconfirmed' } }), { code: 'ACTION_EVIDENCE_UNVERIFIED' });
  assert.equal(action.recoveryBlockers(gate.taskId)[0].state, 'unknown');
  assert.equal(recordResult(valid.evidenceRef).state, 'succeeded');
  assert.equal(action.recoveryBlockers(gate.taskId).length, 0);
});
