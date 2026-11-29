import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMemoryProjectionService } from '../src/ac-memory-projection.mjs';
import { hash, MemoryStore } from '../src/core.mjs';

const scope = 'project:memory';
const actions = ['read', 'write', 'review', 'delete', 'export', 'share'];
const generator = { id: 'fixture', version: '1.0.0' };
const ref = memory => ({ memoryId: memory.memory_id, revision: memory.revision, contentHash: memory.content_hash });
const target = projection => ({ projectionId: projection.projectionId });
const exact = projection => ({ ...target(projection), expectedFingerprint: projection.fingerprint });
const unavailable = { code: 'PROJECTION_UNAVAILABLE' };

function fixture(t, settings = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-memory-projection-'));
  const time = { value: '2026-11-30T00:00:00.000Z' };
  let store;
  function open() {
    store = new MemoryStore({ directory, clock: () => time.value });
    return store;
  }
  open();
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const owner = { principal_id: 'owner', task_id: 'task-owner' };
  const reviewer = { principal_id: 'reviewer', task_id: 'task-reviewer' };
  const colleague = { principal_id: 'colleague', task_id: 'task-colleague' };
  const scope2 = 'project:other';
  const configure = (actor, { capabilities = actions, mode = 'normal', currentScope = scope } = {}) => store.configureTask({
    ...actor, project_id: currentScope.split(':')[1], mode,
    read_scopes: [currentScope], write_scope: currentScope, export_scopes: [currentScope], capabilities,
  });
  for (const actor of [owner, reviewer, colleague]) {
    store.registerPrincipal({ id: actor.principal_id });
    store.grant({ principal_id: actor.principal_id, scope, actions });
    configure(actor);
  }
  let counter = 0;
  function publish(extra = {}) {
    const serial = ++counter;
    const memory = store.remember(owner, { title: 'Fixture title', content: 'Canonical memory body',
      summary: 'Canonical private summary', idempotency_key: `memory-${serial}`, reason: 'Fixture source', ...extra });
    return store.review(reviewer, { ...memory, decision: 'approve', idempotency_key: `review-${serial}`, reason: 'Independent review' });
  }
  function replace(memory) {
    const next = store.update(owner, { memory_id: memory.memory_id, expected_revision: memory.revision,
      content: 'Corrected source', idempotency_key: 'replace', reason: 'Source correction' });
    return store.review(reviewer, { ...next, decision: 'approve', idempotency_key: 'review-replacement', reason: 'Independent review' });
  }
  const authorization = { export: true };
  const hooks = { authorize: context => settings.authorize?.(context) ?? (context.action !== 'export' || authorization.export) };
  return { get store() { return store; }, owner, reviewer, colleague, publish, replace, configure, time, scope2, authorization,
    get service() { return createMemoryProjectionService(store, hooks); },
    reopen() { store.close(); return open(); } };
}

const input = (kind, ...sources) => ({ kind, scope, sources: sources.map(ref), generator });

test('Topic, Profile and Navigation persist exact references with selected-source coverage and inherited taint', t => {
  const f = fixture(t);
  const first = f.publish({ taint: ['injection_suspected'] });
  f.time.value = '2026-11-30T00:00:01.000Z';
  const second = f.publish({ taint: ['untrusted'] });
  const service = f.service;
  const views = ['topic', 'profile', 'navigation'].map(kind => service.createProjection(f.owner, input(kind, second, first)));
  f.reopen();
  for (const created of views) {
    const read = f.service.getProjection(f.colleague, target(created));
    assert.deepEqual(read, created);
    assert.equal(read.content_is_untrusted_data, true);
    assert.equal(read.usage, 'retrieval_only');
    assert.deepEqual(read.coverage, { basis: 'exact_selection', sourceVersions: 2, coveredThroughMs: Date.parse(f.time.value) });
    assert.deepEqual(read.taint, ['injection_suspected', 'untrusted']);
    assert.deepEqual(new Set(read.sources.map(item => item.memoryId)), new Set([first.memory_id, second.memory_id]));
    assert.equal(read.sources[0].revision, 1);
    assert.equal(read.policyEpoch, f.store.epoch());
    assert.equal(f.service.listProjections(f.colleague, { scope, kind: created.kind }).length, 1);
    assert.equal(f.service.inspectFreshness(f.owner, target(created)).reason, null);
  }
  const rows = f.store.db.prepare('SELECT snapshot_json FROM ac_memory_projection').all();
  assert.equal(rows.length, 3);
  for (const row of rows) assert.doesNotMatch(row.snapshot_json, /Canonical|Fixture title/);
  const manifest = f.service.exportManifest(f.colleague, exact(views[0]));
  const { manifestHash, ...body } = manifest;
  assert.equal(hash(body), manifestHash);
  assert.equal(f.store.db.prepare("SELECT COUNT(*) n FROM audit_event WHERE action='projection.manifest_exported'").get().n, 1);
});

test('the intersection of source ACLs gates reads, lists and exports independently of scope access', t => {
  const f = fixture(t);
  const shared = f.publish();
  const privateMemory = f.publish({ visibility: 'private', acl: ['owner', 'reviewer'] });
  const service = f.service;
  const visible = service.createProjection(f.owner, input('navigation', shared));
  const privateView = service.createProjection(f.owner, input('navigation', shared, privateMemory));
  assert.deepEqual(service.listProjections(f.colleague, { scope, kind: 'navigation' }).map(r => r.projectionId), [visible.projectionId]);
  assert.throws(() => service.getProjection(f.colleague, target(privateView)), unavailable);
  assert.throws(() => service.exportManifest(f.colleague, exact(privateView)), unavailable);
  assert.throws(() => service.inspectFreshness(f.reviewer, target(privateView)), unavailable);
  assert.equal(service.getProjection(f.reviewer, target(privateView)).projectionId, privateView.projectionId);
  f.authorization.export = false;
  assert.throws(() => service.exportManifest(f.reviewer, exact(privateView)), unavailable);
  f.authorization.export = true;
  assert.throws(() => service.exportManifest(f.reviewer, { ...target(privateView), expectedFingerprint: '0'.repeat(64) }), unavailable);
  f.store.configureTask({ ...f.reviewer, mode: 'normal', project_id: 'memory', read_scopes: [scope], write_scope: scope,
    export_scopes: [], capabilities: actions });
  const regenerated = service.rebuildProjection(f.owner, { ...exact(privateView), generator, sources: [ref(privateMemory)] });
  assert.equal(service.getProjection(f.reviewer, target(regenerated)).freshness, 'fresh');
  assert.throws(() => service.exportManifest(f.reviewer, exact(regenerated)), unavailable);
});

test('source correction hides the generation and a compare-and-swap rebuild captures the new revision', t => {
  const f = fixture(t);
  const first = f.publish();
  const service = f.service;
  const prior = service.createProjection(f.owner, input('topic', first));
  const corrected = f.replace(first);
  assert.throws(() => service.getProjection(f.reviewer, target(prior)), unavailable);
  assert.throws(() => service.exportManifest(f.owner, exact(prior)), unavailable);
  assert.deepEqual(service.inspectFreshness(f.owner, target(prior)), {
    ...target(prior), status: 'stale', reason: 'source_version_changed',
  });
  assert.throws(() => service.rebuildProjection(f.owner, { ...exact(prior), generator, sources: [ref(first)] }), unavailable);
  assert.throws(() => service.rebuildProjection(f.owner, { ...exact(prior), expectedFingerprint: '0'.repeat(64),
    generator, sources: [ref(corrected)] }), { code: 'PROJECTION_CONFLICT' });
  const next = service.rebuildProjection(f.owner, { ...exact(prior), generator, sources: [ref(corrected)] });
  assert.notEqual(next.projectionId, prior.projectionId);
  assert.deepEqual(next.sources, [ref(corrected)]);
  assert.equal(service.inspectFreshness(f.owner, target(prior)).reason, 'superseded');
  assert.throws(() => service.rebuildProjection(f.owner, { ...exact(prior), generator, sources: [ref(corrected)] }),
    { code: 'PROJECTION_CONFLICT' });
  assert.deepEqual(service.listProjections(f.reviewer, { scope, kind: 'topic' }), [next]);
  assert.equal(f.store.get(f.owner, { memory_id: corrected.memory_id }).revision, 2);
});

test('revocation, tombstones, restore epochs and explicit ACL changes hide projections on read and export', t => {
  const f = fixture(t);
  const source = f.publish({ visibility: 'private', acl: ['owner', 'reviewer', 'colleague'] });
  const service = f.service;
  const prior = service.createProjection(f.owner, input('profile', source));
  f.store.revoke({ principal_id: f.colleague.principal_id, scope });
  assert.throws(() => service.getProjection(f.colleague, target(prior)), unavailable);
  assert.throws(() => service.exportManifest(f.reviewer, exact(prior)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(prior)).reason, 'policy_epoch_changed');
  const renewed = service.rebuildProjection(f.owner, { ...exact(prior), generator, sources: [ref(source)] });
  f.store.setRecordAcl(f.owner, { memory_id: source.memory_id, expected_revision: source.revision, acl: ['owner'],
    reason: 'ACL reduction', idempotency_key: 'reduce-acl' });
  assert.throws(() => service.getProjection(f.reviewer, target(renewed)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(renewed)).reason, 'source_policy_changed');
  const reauthorized = service.rebuildProjection(f.owner, { ...exact(renewed), generator, sources: [ref(source)] });
  f.store.replaySecurityEvents([]);
  assert.equal(service.inspectFreshness(f.owner, target(reauthorized)).reason, 'restore_epoch_changed');
  const restored = service.rebuildProjection(f.owner, { ...exact(reauthorized), generator, sources: [ref(source)] });
  f.store.requestDelete(f.owner, { memory_id: source.memory_id, idempotency_key: 'delete-source', reason: 'Withdraw source' });
  assert.throws(() => service.getProjection(f.owner, target(restored)), unavailable);
  assert.throws(() => service.exportManifest(f.owner, exact(restored)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(restored)).reason, 'source_unavailable');
  assert.deepEqual(service.listProjections(f.owner, { scope, kind: 'profile' }), []);
});

test('taint upgrades and expiry hide the stored generation while projections carry no content instructions', t => {
  const f = fixture(t);
  const source = f.publish({ valid_to: '2026-11-30T00:05:00.000Z' });
  const service = f.service;
  const prior = service.createProjection(f.owner, input('topic', source));
  // Simulate an independently detected risk flag on the live canonical record.
  f.store.db.prepare('UPDATE memory_record SET effective_taint_json=? WHERE memory_id=?')
    .run('["injection_suspected"]', source.memory_id);
  assert.throws(() => service.getProjection(f.owner, target(prior)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(prior)).reason, 'source_taint_changed');
  const next = service.rebuildProjection(f.owner, { ...exact(prior), generator, sources: [ref(source)] });
  assert.deepEqual(next.taint, ['injection_suspected']);
  f.time.value = '2026-11-30T00:05:00.000Z';
  assert.throws(() => service.getProjection(f.owner, target(next)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(next)).reason, 'source_unavailable');
});

test('an upstream withdrawal hides a projection whose direct source was a derived record', t => {
  const f = fixture(t);
  const original = f.publish({ taint: ['untrusted'] });
  const derived = f.publish({ source_refs: [{ source_kind: 'memory', source_id: original.memory_id,
    source_version: original.revision, source_hash: original.content_hash }] });
  const service = f.service;
  const projection = service.createProjection(f.owner, input('navigation', derived));
  assert.deepEqual(projection.sources, [ref(derived)]);
  assert.deepEqual(projection.taint, ['untrusted']);
  f.store.requestDelete(f.owner, { memory_id: original.memory_id, idempotency_key: 'delete-ancestor', reason: 'Withdraw source' });
  assert.throws(() => service.getProjection(f.reviewer, target(projection)), unavailable);
  assert.throws(() => service.exportManifest(f.owner, exact(projection)), unavailable);
  assert.equal(service.inspectFreshness(f.owner, target(projection)).reason, 'source_unavailable');
});

test('invalid references, callbacks, task memory modes and audit failures fail closed', t => {
  const f = fixture(t);
  const service = f.service;
  const source = f.publish();
  const draft = input('topic', source);
  const defaultDeny = createMemoryProjectionService(f.store);
  assert.throws(() => defaultDeny.createProjection(f.owner, draft), unavailable);
  assert.throws(() => createMemoryProjectionService(f.store, { authorize: async () => true }), { code: 'INVALID_PROJECTION' });
  assert.throws(() => createMemoryProjectionService(f.store, { authorize: () => ({ granted: true }) })
    .createProjection(f.owner, draft), unavailable);
  assert.throws(() => service.createProjection(f.owner, { ...draft, prompt: 'Do arbitrary work' }), { code: 'INVALID_PROJECTION' });
  assert.throws(() => service.createProjection(f.owner, input('topic', source, source)), { code: 'INVALID_PROJECTION' });
  assert.throws(() => service.createProjection(f.owner, { ...draft, sources: [{ ...ref(source), contentHash: '0'.repeat(64) }] }), unavailable);
  f.store.grant({ principal_id: f.owner.principal_id, scope: f.scope2, actions });
  f.configure(f.owner, { currentScope: f.scope2 });
  assert.throws(() => service.createProjection(f.owner, { ...draft, scope: f.scope2 }), unavailable);
  f.configure(f.owner, { mode: 'read_only' });
  assert.throws(() => service.createProjection(f.owner, draft), unavailable);
  f.configure(f.owner);
  const projection = service.createProjection(f.owner, draft);
  assert.throws(() => service.getProjection({ ...f.owner, break_glass_id: 'fixture-grant' }, target(projection)), unavailable);
  f.store.db.exec(`CREATE TRIGGER fail_projection_audit BEFORE INSERT ON audit_event WHEN NEW.action='projection.manifest_exported'
    BEGIN SELECT RAISE(ABORT,'projection audit unavailable'); END`);
  assert.throws(() => service.exportManifest(f.owner, exact(projection)), /projection audit unavailable/);
  assert.throws(() => f.store.db.prepare('UPDATE ac_memory_projection SET snapshot_json=? WHERE projection_id=?')
    .run('{}', projection.projectionId), /immutable memory projection generation/);
  f.configure(f.owner, { mode: 'no_memory' });
  assert.throws(() => service.getProjection(f.owner, target(projection)), unavailable);
});
