import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AGENT_EVALUATION_DIMENSIONS, createAgentProfileService, migrateAgentProfiles } from '../src/ac-agent-profiles.mjs';

const projectId = 'project-a';
const agentId = 'agent-1';
const key = { projectId, agentId };
const admin = { principal_id: 'administrator', projectId };
const evaluator = { principal_id: 'evaluation-service', projectId };
const reviewer = { principal_id: 'review-board', projectId };
const subject = { principal_id: agentId, projectId };
const outsider = { principal_id: 'administrator', projectId: 'project-b' };
const config = { runtimeProfileId: 'opencode', runtimeProfileVersion: 1, roleProfileId: 'software-worker',
  workspaceScope: 'workspace:project-a', evaluationPlanId: 'bench', evaluationPlanVersion: 1 };
const cases = AGENT_EVALUATION_DIMENSIONS.map(dimension => ({ caseId: dimension, dimension, minimumScore: 80 }));
const plan = { projectId, planId: 'bench', expectedVersion: 0, datasetRef: 'benchmark:v1', rubricRef: 'rubric:v1',
  cases, reason: 'Use a fixed evaluation suite' };
const registration = { ...key, config, displayName: '研发助手', reason: 'Register project candidate', selfAssessment: {
  strengths: 'Planning', limitations: 'Latency unknown', contextAndTools: 'Read-only tools preferred',
} };
const request = profile => ({ ...key, expectedVersion: profile.version, reason: 'Review with published rubric' });
const passes = (runId, configVersion = 1) => ({ ...key, runId, configVersion,
  cases: cases.map(testCase => ({ caseId: testCase.caseId, score: 88, evidenceRef: `evidence:${runId}:${testCase.caseId}` })),
  evidenceRef: `evidence:run:${runId}`, metrics: { latencyMs: 61, outputTokens: 24, billedCostMicros: 0 } });
const review = (service, profile, runId, tier, extra = {}) => service.reviewRole(reviewer, {
  ...request(profile), runId, tier, decision: 'approve', ...extra,
});

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const state = { now: 100, runtime: true, evidence: true, drift: true, access: true };
  const service = createAgentProfileService(db, {
    authorize: ({ actor, projectId }) => state.access && actor?.projectId === projectId,
    verifyRuntimeProfile: ({ config }) => state.runtime && config.runtimeProfileId === 'opencode',
    verifyEvaluationEvidence: ({ observation }) => state.evidence && observation.evidenceRef.startsWith('evidence:run:'),
    verifyDriftEvidence: ({ evidenceRef }) => state.drift && evidenceRef === 'evidence:canary',
    clock: () => state.now,
    ...options,
  });
  return { db, service, state };
}

function start(service) {
  const published = service.publishEvaluationPlan(admin, plan);
  const candidate = service.registerAgent(admin, registration);
  return { published, candidate };
}
function onboard(service) {
  const { candidate } = start(service);
  service.recordEvaluation(evaluator, passes('probation-run'));
  const { profile: probation } = review(service, candidate, 'probation-run', 'probationary');
  service.recordEvaluation(evaluator, passes('formal-run'));
  const { profile: formal } = review(service, probation, 'formal-run', 'formal', { trustActions: ['code_review'] });
  return formal;
}

test('candidate to formal promotion requires independent reviewers and fixed passing evidence', t => {
  const { service } = setup(t);
  const { published, candidate } = start(service);
  assert.equal(candidate.state, 'candidate');
  assert.equal(service.isEligible(key), false);
  assert.equal(service.getSelfAssessment(admin, key).evidenceLevel, 'self_reported');
  assert.throws(() => service.recordEvaluation(subject, passes('self-graded')), { code: 'INDEPENDENCE' });
  const result = service.recordEvaluation(evaluator, passes('run-1'));
  assert.equal(result.passed, true);
  assert.equal(result.planHash, published.planHash);
  assert.equal(result.metrics.billedCostMicros, 0);
  assert.equal(result.metrics.inputTokens, null);
  assert.throws(() => service.reviewRole(evaluator, { ...request(candidate), runId: 'run-1', tier: 'probationary', decision: 'approve' }),
    { code: 'INDEPENDENCE' });
  assert.throws(() => review(service, candidate, 'run-1', 'formal'), { code: 'STATE' });
  const { profile: probation } = review(service, candidate, 'run-1', 'probationary');
  assert.equal(probation.state, 'probationary');
  assert.equal(service.isEligible(key), true);
  assert.equal(service.isEligible({ ...key, role: 'trusted', action: 'code_review' }), false);
  assert.throws(() => review(service, probation, 'run-1', 'formal'), { code: 'GATE' });
  service.recordEvaluation(evaluator, passes('run-2'));
  const { profile: formal } = review(service, probation, 'run-2', 'formal', { trustActions: ['code_review', 'fact_review'] });
  assert.equal(formal.state, 'formal');
  assert.equal(service.isEligible({ ...key, configVersion: 1 }), true);
  assert.equal(service.isEligible({ ...key, configVersion: 2 }), false);
  assert.equal(service.isEligible({ ...key, role: 'trusted', action: 'code_review' }), true);
  assert.equal(service.isEligible({ ...key, role: 'trusted', action: 'release_precheck' }), false);
  assert.equal(service.isEligible({ ...key, role: 'trusted' }), false);
  assert.equal(service.isEligible({ ...key, role: 'admin' }), false);
  const events = service.listEvents(admin, key);
  assert.deepEqual(events.map(event => event.operation), ['agent_registered', 'evaluation_recorded', 'role_reviewed', 'evaluation_recorded', 'role_reviewed']);
  assert.equal(events.at(-1).actor_id, reviewer.principal_id);
});

test('plan revisions and evidence observations stay immutable and cannot substitute missing or different cases', t => {
  const { service, db, state } = setup(t);
  const { published } = start(service);
  assert.throws(() => service.publishEvaluationPlan(admin, plan), { code: 'CONFLICT' });
  assert.throws(() => service.publishEvaluationPlan(admin, { ...plan, expectedVersion: 1, cases: cases.slice(1) }), { code: 'INVALID' });
  const next = service.publishEvaluationPlan(admin, { ...plan, expectedVersion: 1, datasetRef: 'benchmark:v2',
    cases: cases.map(testCase => ({ ...testCase, minimumScore: 90 })) });
  assert.equal(next.version, 2);
  assert.notEqual(published.planHash, next.planHash);
  const caseResults = passes('valid').cases;
  assert.throws(() => service.recordEvaluation(evaluator, { ...passes('missing'), cases: caseResults.slice(1) }), { code: 'INVALID' });
  assert.throws(() => service.recordEvaluation(evaluator, { ...passes('duplicate'), cases: [...caseResults.slice(1), caseResults[1]] }), { code: 'INVALID' });
  const valid = service.recordEvaluation(evaluator, passes('valid'));
  state.now = 101;
  assert.deepEqual(service.recordEvaluation(evaluator, { ...passes('valid'), cases: [...caseResults].reverse() }), valid);
  assert.throws(() => service.recordEvaluation(evaluator, { ...passes('valid'), metrics: { inputTokens: 999 } }), { code: 'CONFLICT' });
  assert.equal(service.getConfig(admin, key).planHash, published.planHash);
  assert.throws(() => db.exec('UPDATE ac_agent_evaluation_plan SET version=100'), /immutable/);
  assert.throws(() => db.exec('DELETE FROM ac_agent_profile_config'), /immutable/);
  assert.throws(() => db.exec('UPDATE ac_agent_evaluation SET evaluator_id=\'changed\''), /immutable/);
  assert.throws(() => db.exec('DELETE FROM ac_agent_profile_event'), /immutable/);
  assert.throws(() => { valid.cases[0].score = 100; }, TypeError);
  assert.equal(service.getEvaluation(admin, { ...key, runId: 'valid' }).passed, true);
});

test('failed evidence and role rejection leave scheduling disabled and retain a review event', t => {
  const { service, state } = setup(t);
  const { candidate } = start(service);
  state.evidence = false;
  assert.throws(() => service.recordEvaluation(evaluator, passes('unverified')), { code: 'EVIDENCE' });
  state.evidence = true;
  const measured = passes('failed');
  measured.cases[0].score = 60;
  assert.equal(service.recordEvaluation(evaluator, measured).passed, false);
  assert.throws(() => review(service, candidate, 'failed', 'probationary'), { code: 'GATE' });
  const rejection = review(service, candidate, 'failed', 'probationary', { decision: 'reject' });
  assert.equal(rejection.profile.state, 'candidate');
  assert.equal(service.isEligible(key), false);
  assert.equal(service.listEvents(admin, key).at(-1).detail.decision, 'reject');
  assert.throws(() => review(service, candidate, 'failed', 'probationary'), { code: 'CONFLICT' });
});

test('live runtime and evidence checks, suspension, and observed drift revoke the old qualification', t => {
  const { service, state } = setup(t);
  const formal = onboard(service);
  state.runtime = false;
  assert.equal(service.isEligible(key), false);
  state.runtime = true;
  assert.equal(service.isEligible(key), true);
  state.evidence = false;
  assert.equal(service.isEligible(key), false);
  state.evidence = true;
  const suspended = service.suspend(admin, request(formal));
  assert.equal(suspended.state, 'suspended');
  assert.equal(service.isEligible(key), false);
  state.evidence = false;
  assert.throws(() => service.resume(admin, request(suspended)), { code: 'GATE' });
  state.evidence = true;
  const restored = service.resume(admin, request(suspended));
  assert.equal(restored.state, 'formal');
  assert.equal(service.isEligible(key), true);
  const again = service.suspend(admin, request(restored));
  const firstConfig = service.getConfig(admin, key);
  assert.throws(() => service.recordDrift(admin, { ...request(again), kind: 'suspected_change', evidenceRef: 'fake' }), { code: 'EVIDENCE' });
  const drifted = service.recordDrift(admin, { ...request(again), kind: 'suspected_change', evidenceRef: 'evidence:canary' });
  assert.equal(drifted.state, 'suspended');
  assert.equal(drifted.configVersion, 2);
  assert.deepEqual(service.getConfig(admin, { ...key, version: 1 }), firstConfig);
  assert.notEqual(service.getConfig(admin, key).configHash, firstConfig.configHash);
  const reassigned = service.resume(admin, request(drifted));
  assert.equal(reassigned.state, 'reassignment');
  assert.equal(service.isEligible(key), false);
  assert.throws(() => review(service, reassigned, 'formal-run', 'probationary'), { code: 'CONFLICT' });
  assert.throws(() => service.recordEvaluation(evaluator, passes('stale-but-new')), { code: 'STATE' });
  service.recordEvaluation(evaluator, passes('new-configuration', 2));
  const probation = review(service, reassigned, 'new-configuration', 'probationary').profile;
  assert.equal(probation.state, 'probationary');
  assert.equal(service.isEligible({ ...key, configVersion: 2 }), true);
  assert.equal(service.isEligible({ ...key, role: 'trusted', action: 'code_review' }), false);
});

test('reassignment and offboarding keep historical config and enforce project-scoped identity', t => {
  const { service, db } = setup(t);
  const formal = onboard(service);
  assert.throws(() => service.getAgent(outsider, key), { code: 'DENIED' });
  assert.throws(() => service.getEvaluation(outsider, { ...key, runId: 'formal-run' }), { code: 'DENIED' });
  assert.throws(() => service.listEvents(outsider, { projectId }), { code: 'DENIED' });
  assert.throws(() => service.reassign(admin, { ...request(formal), config }), { code: 'CONFLICT' });
  const reassigned = service.reassign(admin, { ...request(formal), config: { ...config, roleProfileId: 'review-worker' } });
  assert.equal(reassigned.state, 'reassignment');
  assert.equal(service.getConfig(admin, key).config.roleProfileId, 'review-worker');
  assert.equal(service.getConfig(admin, { ...key, version: 1 }).config.roleProfileId, 'software-worker');
  const offboarded = service.offboard(admin, request(reassigned));
  assert.equal(offboarded.state, 'offboarded');
  assert.throws(() => service.registerAgent(admin, registration), { code: 'CONFLICT' });
  assert.throws(() => service.renameAgent(admin, { ...request(offboarded), displayName: 'Replacement' }), { code: 'STATE' });
  assert.throws(() => db.exec('DELETE FROM ac_agent_profile'), /retained/);
  const localPlan = { ...plan, projectId: outsider.projectId };
  service.publishEvaluationPlan(outsider, localPlan);
  assert.equal(service.registerAgent(outsider, { ...registration, projectId: outsider.projectId }).state, 'candidate');
  assert.deepEqual(service.listAgents(admin, { projectId }).map(agent => agent.state), ['offboarded']);
  assert.deepEqual(service.listAgents(outsider, { projectId: outsider.projectId }).map(agent => agent.state), ['candidate']);
});

test('default-deny hooks, Unicode name collisions, and invalid inputs fail closed', async t => {
  const { service, db } = setup(t);
  const deny = createAgentProfileService(db);
  assert.throws(() => deny.publishEvaluationPlan(admin, plan), { code: 'DENIED' });
  assert.equal(deny.isEligible(key), false);
  service.publishEvaluationPlan(admin, plan);
  const denyRuntime = createAgentProfileService(db, { authorize: () => true, verifyRuntimeProfile: async () => { throw new Error('runtime denied'); } });
  assert.throws(() => denyRuntime.registerAgent(admin, registration), { code: 'RUNTIME_PROFILE' });
  assert.equal(service.listAgents(admin, { projectId }).length, 0);
  service.registerAgent(admin, { ...registration, displayName: 'Agent 1' });
  assert.throws(() => service.registerAgent(admin, { ...registration, agentId: 'agent-2', displayName: 'ＡＧＥＮＴ １' }), { code: 'CONFLICT' });
  assert.throws(() => service.registerAgent(admin, { ...registration, agentId: 'agent-2', displayName: 'worker\u202e' }), { code: 'INVALID' });
  assert.throws(() => service.registerAgent(admin, { ...registration, agentId: 'agent-2', config: { ...config, secret: 'unused' } }), { code: 'INVALID' });
  const objectPolicy = createAgentProfileService(db, { authorize: () => ({ allowed: true }) });
  assert.throws(() => objectPolicy.getAgent(admin, key), { code: 'DENIED' });
  await new Promise(resolve => setImmediate(resolve));
});

test('migrations and lifecycle writes compose with the caller transaction', t => {
  const { service, db } = setup(t);
  db.exec('BEGIN IMMEDIATE');
  migrateAgentProfiles(db);
  start(service);
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  assert.equal(service.listAgents(admin, { projectId }).length, 0);
  assert.deepEqual(service.listEvents(admin, { projectId }), []);
  assert.throws(() => service.getEvaluationPlan(admin, { projectId, planId: 'bench', version: 1 }), { code: 'NOT_FOUND' });
});

test('approved qualifications and historical evidence survive closing and reopening SQLite', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ac-agent-profiles-'));
  const path = join(directory, 'ac.db');
  let db;
  t.after(() => {
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const options = { authorize: () => true, verifyRuntimeProfile: () => true, verifyEvaluationEvidence: () => true };
  db = new DatabaseSync(path);
  let service = createAgentProfileService(db, options);
  const formal = onboard(service);
  const history = service.listEvents(admin, key);
  db.close();
  db = undefined;
  db = new DatabaseSync(path);
  service = createAgentProfileService(db, options);
  assert.deepEqual(service.getAgent(admin, key), formal);
  assert.deepEqual(service.listEvents(admin, key), history);
  assert.equal(service.isEligible({ ...key, role: 'trusted', action: 'code_review' }), true);
  assert.equal(service.getEvaluation(admin, { ...key, runId: 'formal-run' }).passed, true);
});
