import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { OperationalStore } from '../src/operations.mjs';

const projectId = 'agent-company';
const scope = `project:${projectId}`;
const reason = 'Verify project memory consolidation';

test('managed consolidation writes candidates, independently publishes, and invalidates derived projections on deletion', t => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), 'ac-consolidation-project-'));
  const memoryStore = new OperationalStore({ directory: join(parent, 'memory') });
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    memoryStore.close();
    assert.equal(realpathSync(parent), parent);
    rmSync(parent, { recursive: true, force: true });
  });
  const { policy, control } = createManagedCompany(db, { memoryStore, clock: () => 100 });
  policy.bootstrapAdmin({ principalId: 'admin', reason });
  const admin = policy.bindActor('admin');
  policy.createProject(admin, { projectId, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant('admin', 'tasks', ['create', 'schedule', 'lease', 'attempt_config']);
  function enroll(principal_id) {
    const taskId = `task-${principal_id}`;
    policy.registerPrincipal(admin, { principalId: principal_id, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId: principal_id, active: true, reason });
    grant(principal_id, 'tasks', ['start']);
    grant(principal_id, 'memory_consolidation', ['prepare', 'stage', 'approve', 'publish']);
    grant(principal_id, 'memory_projection', ['create', 'read', 'list', 'inspect_freshness']);
    const capabilities = ['read', 'write', 'review', 'delete'];
    const memoryActor = { principal_id, task_id: taskId };
    memoryStore.registerPrincipal({ id: principal_id });
    memoryStore.grant({ principal_id, scope, actions: capabilities });
    memoryStore.configureTask({ ...memoryActor, project_id: projectId, mode: 'normal', read_scopes: [scope], write_scope: scope, capabilities });
    const task = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: principal_id, objective: reason,
      acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'project-consolidation' });
    const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: task.revision });
    const lease = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, runtimeId: 'local', adapterVersion: '1' });
    const binding = { taskId, attemptId: lease.attempt.attempt_id, fence: lease.attempt.fence };
    const actor = policy.bindActor(principal_id, binding);
    control.tasks.start(actor, { ...binding, expectedRevision: lease.task.revision });
    return { actor, binding, memoryActor };
  }
  const owner = enroll('writer');
  const reviewer = enroll('reviewer');
  const draft = memoryStore.remember(owner.memoryActor, { title: 'Canonical design', content: 'Project notes include leases.',
    reason, idempotency_key: 'source' });
  const source = memoryStore.review(reviewer.memoryActor, { ...draft, decision: 'approve', reason, idempotency_key: 'review-source' });
  const prepare = (planKey, sourceIds) => control.memoryConsolidation.prepare(owner.actor, { ...owner.binding,
    sourceIds, tokenBudget: 1024, reason, planKey });
  const noOp = prepare('empty-run', []);
  const { attemptId, fence } = owner.binding;
  assert.throws(() => control.memoryConsolidation.stage(owner.actor, { attemptId, fence, runId: noOp.runId,
    reason, candidates: [], unexpected: false }), { code: 'INVALID_CONSOLIDATION' });
  assert.equal(control.memoryConsolidation.stage(owner.actor, { attemptId, fence, runId: noOp.runId, reason,
    candidates: [] }).state, 'no_op');
  const run = prepare('normal-run', [source.memory_id]);
  const staged = control.memoryConsolidation.stage(owner.actor, { attemptId: owner.binding.attemptId, fence: owner.binding.fence,
    runId: run.runId, reason, candidates: [{ title: 'Consolidation', content: 'Keep execution leases explicit.' }] });
  assert.equal(staged.state, 'candidate_committed');
  const [candidate] = staged.candidate_ids;
  assert.equal(memoryStore.recall(owner.memoryActor, { query: 'Consolidation' }).results.length, 0);
  assert.throws(() => control.memoryConsolidation.approve(owner.actor, { runId: run.runId, reason }), { code: 'SELF_REVIEW' });
  assert.equal(control.memoryConsolidation.approve(reviewer.actor, { runId: run.runId, reason }).state, 'approved');
  assert.equal(control.memoryConsolidation.publish(reviewer.actor, { runId: run.runId, reason }).state, 'published');
  const published = memoryStore.get(reviewer.memoryActor, candidate);
  assert.equal(published.source_refs[0].source_id, source.memory_id);
  const projection = control.memoryProjections.createProjection(reviewer.actor, { kind: 'navigation', scope,
    generator: { id: 'project-fixture', version: '1' }, sources: [{ memoryId: published.memory_id,
      revision: published.revision, contentHash: published.content_hash }] });
  assert.equal(control.memoryProjections.getProjection(owner.actor, { projectionId: projection.projectionId }).usage, 'retrieval_only');
  memoryStore.requestDelete(owner.memoryActor, { memory_id: source.memory_id, reason, idempotency_key: 'delete-source' });
  assert.throws(() => control.memoryProjections.getProjection(owner.actor, { projectionId: projection.projectionId }), { code: 'PROJECTION_UNAVAILABLE' });
});
