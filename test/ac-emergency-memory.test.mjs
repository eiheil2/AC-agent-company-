import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createEmergencyMemoryAccess } from '../src/ac-emergency-memory.mjs';
import { OperationalStore } from '../src/operations.mjs';

test('break-glass returns only the approved revision and fields, and an independent admin reviews after revocation', t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-emergency-memory-'));
  let now = Date.parse('2026-01-01T00:00:00Z');
  const store = new OperationalStore({ directory, clock: () => now });
  t.after(() => {
    store.close();
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true, force: true });
    const recoveryKey = `${directory}.recovery-key`;
    assert.equal(realpathSync(recoveryKey), recoveryKey);
    rmSync(recoveryKey);
  });
  const scope = 'project:p';
  const admin = Object.freeze({ principal_id: 'admin', task_id: 'admin-task' });
  const investigator = Object.freeze({ principal_id: 'investigator', task_id: 'investigator-task' });
  const author = Object.freeze({ principal_id: 'author', task_id: 'author-task' });
  const reviewer = Object.freeze({ principal_id: 'reviewer', task_id: 'reviewer-task' });
  const trusted = new Set([admin, investigator]);
  for (const actor of [admin, investigator, author, reviewer]) {
    const human = trusted.has(actor);
    store.registerPrincipal({ id: actor.principal_id, kind: human ? 'human' : 'agent', admin: human });
    const capabilities = human ? ['read'] : ['read', 'write', 'review'];
    store.grant({ principal_id: actor.principal_id, scope, actions: capabilities });
    store.configureTask({ ...actor, project_id: 'p', mode: 'normal', read_scopes: [scope], write_scope: scope, capabilities });
  }
  const memory = store.remember(author, { visibility: 'private', acl: ['author', 'reviewer'], title: 'Approved title',
    content: 'Private content that is out of scope', idempotency_key: 'memory-1', reason: 'Fixture' });
  store.review(reviewer, { memory_id: memory.memory_id, revision: 1, decision: 'approve', idempotency_key: 'review-1', reason: 'Fixture' });
  const emergency = createEmergencyMemoryAccess(store, { authorize: ({ actor }) => trusted.has(actor),
    verifyStepUp: ({ actor, proofRef, requestHash }) => actor === admin && proofRef.startsWith('test-proof-') && /^[0-9a-f]{64}$/.test(requestHash) });
  const request = { ticket: 'incident-1', reason: 'Read title for incident handling', proofRef: 'test-proof-1', ttlMs: 1000,
    objects: [{ memoryId: memory.memory_id, revision: 1, fields: ['title'] }] };
  assert.throws(() => emergency.issue(author, request), { code: 'DENIED' });
  assert.throws(() => emergency.issue(admin, { ...request, proofRef: 'unverified' }), { code: 'DENIED' });
  const grant = emergency.issue(admin, request);
  assert.throws(() => emergency.issue(admin, request), { code: 'DENIED' });
  const args = { grantId: grant.grantId, memoryId: memory.memory_id, revision: 1 };
  assert.throws(() => emergency.read(admin, { ...args, revision: 2 }), { code: 'DENIED' });
  assert.throws(() => emergency.read(investigator, args), { code: 'DENIED' });
  assert.deepEqual(emergency.read(admin, args).record, { title: 'Approved title' });
  assert.throws(() => emergency.review(investigator, { grantId: grant.grantId, disposition: 'confirmed', reason: 'Review' }), { code: 'STATE' });
  emergency.revoke(admin, { grantId: grant.grantId, reason: 'Incident closed' });
  assert.throws(() => emergency.read(admin, args), { code: 'DENIED' });
  assert.throws(() => emergency.review(admin, { grantId: grant.grantId, disposition: 'confirmed', reason: 'Review' }), { code: 'STATE' });
  assert.equal(emergency.review(investigator, { grantId: grant.grantId, disposition: 'confirmed', reason: 'Review' }).reviewed, true);
  const second = emergency.issue(admin, { ...request, proofRef: 'test-proof-2' });
  now += 1000;
  assert.throws(() => emergency.read(admin, { ...args, grantId: second.grantId }), { code: 'DENIED' });
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit_event WHERE action='break_glass_fields_disclosed'").get().n, 1);
});
