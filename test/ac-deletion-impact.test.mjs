import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { OperationalStore } from '../src/operations.mjs';
import { createDeletionImpactService } from '../src/ac-deletion-impact.mjs';

const reason = 'Withdraw the retired design note';
const scope = 'project:demo';
const actor = principal_id => ({ principal_id, task_id: `task-${principal_id}` });

test('deletion impact hides unauthorized scope and requires a fresh, durable matching preview', t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-deletion-impact-'));
  let now = Date.parse('2026-11-29T00:00:00Z');
  const store = new OperationalStore({ directory: join(directory, 'memory'), clock: () => now });
  t.after(() => {
    store.close();
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true, force: true });
  });
  const author = actor('author');
  const reviewer = actor('reviewer');
  const outsider = actor('outsider');
  for (const member of [author, reviewer, outsider]) {
    const project = member === outsider ? 'unrelated' : 'demo';
    const memberScope = `project:${project}`;
    const capabilities = ['read', 'write', 'review', 'delete'];
    store.registerPrincipal({ id: member.principal_id, kind: 'agent' });
    store.grant({ principal_id: member.principal_id, scope: memberScope, actions: capabilities });
    store.configureTask({ ...member, project_id: project, mode: 'normal', read_scopes: [memberScope], write_scope: memberScope, capabilities });
  }
  const candidate = store.remember(author, { title: 'Retired note', content: 'Temporary local choice',
    visibility: 'project', idempotency_key: 'candidate', reason });
  const memoryId = candidate.memory_id;
  store.review(reviewer, { memory_id: memoryId, revision: 1, decision: 'approve', idempotency_key: 'approve', reason });
  let related = false;
  let providerTargets = 1;
  const service = createDeletionImpactService(store, {
    authorize: request => request.actor === author && (request.action !== 'inspect_related_counts' || related),
    verifyExternalInventory: () => ({ providerTargets }),
  });
  assert.throws(() => service.preview(outsider, { memoryId }), { code: 'DENIED' });
  const summary = service.preview(author, { memoryId });
  assert.equal(summary.scope, scope);
  assert.deepEqual(summary.affected.provider, { status: 'unknown', count: null });
  assert.deepEqual(summary.affected.versions, { status: 'observed', count: 1 });
  assert.doesNotMatch(JSON.stringify(summary), /Temporary local choice/);
  related = true;
  const previous = service.preview(author, { memoryId });
  assert.deepEqual(previous.affected.provider, { status: 'observed', count: 1 });
  const request = plan => ({ memoryId, expiresAt: plan.expiresAt, planHash: plan.planHash, reason, idempotencyKey: 'delete-plan' });
  assert.throws(() => service.request(author, { ...request(previous), planHash: '0'.repeat(64) }), { code: 'DELETION_PREVIEW_STALE' });
  providerTargets++;
  assert.throws(() => service.request(author, request(previous)), { code: 'DELETION_PREVIEW_STALE' });
  const current = service.preview(author, { memoryId });
  const result = service.request(author, request(current));
  assert.equal(result.hidden, true);
  assert.equal(result.state, 'delete_pending_review');
  assert.deepEqual(service.request(author, request(current)), result);
  assert.throws(() => store.get(author, { memory_id: memoryId }), { code: 'NOT_FOUND' });
  assert.deepEqual(store.recall(author, { query: 'Retired note' }).results, []);
  now += 300_001;
  assert.throws(() => service.request(author, request(current)), { code: 'DELETION_PREVIEW_STALE' });
});
