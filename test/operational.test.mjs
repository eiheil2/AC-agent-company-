import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OperationalStore } from '../src/operations.mjs';
import { hash } from '../src/core.mjs';

const capabilities = ['read','write','archive','history','review','delete','share','export','artifact','context','audit','backup'];
function setup(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-memory-ops-'));
  const store = new OperationalStore({ directory, ...options });
  for (const name of ['alice','bob','outsider']) store.registerPrincipal({ id: name, kind: 'agent', organization_id: name === 'outsider' ? 'other' : 'local' });
  store.registerPrincipal({ id: 'admin', kind: 'human', organization_id: 'local', admin: true });
  for (const name of ['alice','bob']) {
    store.grant({ principal_id: name, scope: 'project:p', actions: capabilities });
    store.grant({ principal_id: name, scope: `agent:${name}`, actions: capabilities });
    store.configureTask({ task_id: `task-${name}`, principal_id: name, project_id: 'p', mode: 'normal', read_scopes: ['project:p',`agent:${name}`], write_scope: 'project:p', archive_read_scopes: [], export_scopes: ['project:p'], capabilities });
  }
  store.configureTask({ task_id: 'task-outsider', principal_id: 'outsider', project_id: 'q', mode: 'normal', read_scopes: ['project:q'], write_scope: 'project:q', archive_read_scopes: [], export_scopes: [], capabilities });
  const alice = { principal_id: 'alice', task_id: 'task-alice' }, bob = { principal_id: 'bob', task_id: 'task-bob' }, admin = { principal_id: 'admin', task_id: 'control' }, outsider = { principal_id: 'outsider', task_id: 'task-outsider' };
  return { store, directory, alice, bob, admin, outsider };
}
function rememberAndPublish(store, alice, bob, content = '项目证据支持当前结论') {
  const candidate = store.remember(alice, { title: '可追溯事实', content, memory_type: 'fact', visibility: 'project', idempotency_key: 'fact-1', reason: 'Test evidence' });
  store.review(bob, { memory_id: candidate.memory_id, revision: candidate.revision ?? candidate.revision_no, decision: 'approve', idempotency_key: 'review-1', reason: 'Independent review' });
  return candidate;
}

test('artifact encrypted bytes, verified line ranges, idempotency and ACL are enforced', () => {
  const { store, alice, bob, outsider, directory } = setup();
  try {
    const a = store.putArtifact(alice, { content: '首行\nsecond line\nsecret payload', idempotency_key: 'log-1', reason: 'Preserve logs' });
    assert.equal(store.getArtifact(bob, { artifact_id: a.artifact_id, offset: 2, limit: 1 }).content, 'second line');
    assert.equal(store.putArtifact(alice, { content: '首行\nsecond line\nsecret payload', idempotency_key: 'log-1', reason: 'Preserve logs' }).artifact_id, a.artifact_id);
    assert.throws(() => store.putArtifact(alice, { content: 'changed', idempotency_key: 'log-1', reason: 'Retry' }), /Idempotency/i);
    assert.throws(() => store.getArtifact(outsider, { artifact_id: a.artifact_id }));
    assert.throws(() => store.getArtifact(alice, { artifact_id: a.artifact_id, expected_hash: '0'.repeat(64) }), /hash mismatch/i);
    const record = store.db.prepare('SELECT object_key FROM artifact WHERE artifact_id=?').get(a.artifact_id);
    assert.equal(readFileSync(join(directory, 'objects', record.object_key)).includes(Buffer.from('secret payload')), false);
  } finally { store.close(); }
});

test('artifact quotas and ciphertext corruption fail closed', () => {
  const { store, alice, directory } = setup({ maxArtifactBytes: 128 });
  try {
    assert.throws(() => store.putArtifact(alice, { content: 'x'.repeat(129), idempotency_key: 'big', reason: 'Over quota' }));
    const a = store.putArtifact(alice, { content: 'small', idempotency_key: 'small', reason: 'Log' });
    const record = store.db.prepare('SELECT object_key FROM artifact WHERE artifact_id=?').get(a.artifact_id);
    const path = join(directory, 'objects', record.object_key), bytes = readFileSync(path); bytes[15] ^= 1; writeFileSync(path, bytes);
    assert.throws(() => store.getArtifact(alice, { artifact_id: a.artifact_id }), /authentication failed/i);
  } finally { store.close(); }
});

test('context cleanup refuses missing execution checkpoint without deleting its durable source', () => {
  const { store, alice } = setup();
  try {
    const cp = store.createContextCheckpoint(alice, { idempotency_key: 'checkpoint', reason: 'Preserve exact context', tool_groups: [{ tool_group_id: 'g1', group_state: 'pending', token_estimate: 1000, pinned: true }] });
    assert.throws(() => store.rebuildContext(alice, { context_checkpoint_id: cp.context_checkpoint_id, budget_tokens: 100 }), /cannot be verified/);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM context_checkpoint_history').get().n, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM context_ledger').get().n, 0);
  } finally { store.close(); }
});

test('context cleanup preserves pending and pinned atomic groups and records estimated costs', () => {
  const { store, alice } = setup({ executionCheckpointVerifier: ref => ref.execution_checkpoint_id === 'runtime-cp' });
  try {
    const artifact = store.putArtifact(alice, { content: 'large log', idempotency_key: 'log', reason: 'Save before masking' });
    const cp = store.createContextCheckpoint(alice, { idempotency_key: 'checkpoint', reason: 'Preserve exact context', execution_checkpoint_id: 'runtime-cp', execution_checkpoint_hash: 'trusted-hash',
      pinned_items: [{ type: 'goal', text: 'Do not lose current goal' }], protected_token_estimate: 50,
      tool_groups: [
        { tool_group_id: 'old', group_state: 'complete', token_estimate: 1000, retrievable: true, artifact_refs: [artifact] },
        { tool_group_id: 'pending', group_state: 'pending', token_estimate: 100, pinned: true },
        { tool_group_id: 'new', group_state: 'complete', token_estimate: 100 },
      ] });
    const view = store.rebuildContext(alice, { context_checkpoint_id: cp.context_checkpoint_id, budget_tokens: 400, keep_recent_groups: 2 });
    assert.equal(view.send_eligible, false);
    assert.deepEqual(view.omitted_or_masked_items.map(x => x.tool_group_id), ['old']);
    assert.deepEqual(view.retained_items.map(x => x.tool_group_id), ['pending','new']);
    assert.equal(view.pinned_items[0].text, 'Do not lose current goal');
    assert.equal(view.ledger.model_call_count, 0); assert.equal(view.ledger.tokens_freed, 936);
    assert.equal(store.getArtifact(alice, { artifact_id: artifact.artifact_id }).content, 'large log');
  } finally { store.close(); }
});

test('canonical context recovery stays unsendable and rechecks artifacts and stored integrity', () => {
  const { store, alice, bob } = setup({ executionCheckpointVerifier: ref => ref.execution_checkpoint_hash === 'trusted-hash' });
  try {
    const artifact = store.putArtifact(bob, { content: 'checkpoint evidence', idempotency_key: 'evidence', reason: 'Preserve evidence' });
    const cp = store.createCanonicalContextCheckpoint(alice, {
      checkpoint_kind: 'post_cleanup', context_budget_tokens: 10, attempt_id_observed: 'attempt', model_profile_version: 'fixture',
      execution_checkpoint_id: 'runtime-cp', execution_checkpoint_hash: 'trusted-hash',
      artifact_refs: [artifact], idempotency_key: 'canonical', reason: 'Retain recovery view',
    });
    const input = { context_checkpoint_id: cp.context_checkpoint_id };
    assert.equal(cp.send_eligible, false);
    assert.equal(store.rebuildCanonicalContext(alice, input).send_eligible, false);
    assert.throws(() => store.rebuildCanonicalContext({ ...alice, principal_id: bob.principal_id }, input), { code: 'DENIED' });
    store.db.prepare("UPDATE context_checkpoint SET pinned_items_json='[1]' WHERE context_checkpoint_id=?").run(cp.context_checkpoint_id);
    assert.throws(() => store.rebuildCanonicalContext(alice, input), { code: 'INTEGRITY' });
    store.db.prepare("UPDATE context_checkpoint SET pinned_items_json='[]' WHERE context_checkpoint_id=?").run(cp.context_checkpoint_id);
    const updateTaint = store.db.prepare('UPDATE artifact SET taint_json=? WHERE artifact_id=?');
    updateTaint.run(JSON.stringify([...artifact.taint, 'new-restriction']), artifact.artifact_id);
    assert.throws(() => store.rebuildCanonicalContext(alice, input), { code: 'STALE' });
    updateTaint.run(JSON.stringify(artifact.taint), artifact.artifact_id);
    store.requestArtifactDelete(bob, { artifact_id: artifact.artifact_id, idempotency_key: 'delete-evidence', reason: 'Withdraw evidence' });
    assert.throws(() => store.rebuildCanonicalContext(alice, input), { code: 'NOT_FOUND' });
  } finally { store.close(); }
});

test('checkpoint dispatch checks the final request and reauthorizes immediately before sending', () => {
  const { store, alice } = setup({ executionCheckpointVerifier: () => true });
  try {
    const evidence = store.putArtifact(alice, { content: 'authoritative context', idempotency_key: 'context-src', reason: 'Preserve context evidence' });
    const pin = { id: 'goal', role: 'user', content: [{ type: 'text', text: 'Preserve the pinned goal' }] };
    const fields = {
      context_budget_tokens: 10, attempt_id_observed: 'attempt', model_profile_version: 'fixture',
      execution_checkpoint_id: 'runtime-cp', execution_checkpoint_hash: 'trusted-hash',
      artifact_refs: [evidence], reason: 'Preserve checkpoint for recovery',
    };
    const pre = store.createCanonicalContextCheckpoint(alice, {
      ...fields, checkpoint_kind: 'pre_cleanup', idempotency_key: 'parent',
      pinned_items: [{ message_id: pin.id, message_hash: hash(pin) }],
    });
    const cp = store.createCanonicalContextCheckpoint(alice, {
      ...fields, checkpoint_kind: 'post_cleanup', parent_context_checkpoint_id: pre.context_checkpoint_id, idempotency_key: 'fallback',
    });
    assert.equal(cp.send_eligible, false);
    const options = {
      context_checkpoint_id: cp.context_checkpoint_id,
      request: { provider: 'fixture', model: 'model', messages: [pin], maxTokens: 5, tools: [{ name: 'ac_context' }] },
      measure(request) {
        assert.equal(request.tools[0].name, 'ac_context');
        assert.ok(Object.isFrozen(request.messages[0].content));
        return { input_tokens: 12, context_window: 16, safety_tokens: 1 };
      },
      dispatch() { assert.fail('An unverified context must not reach the model'); },
    };
    assert.throws(() => store.dispatchCanonicalContext(alice, options), { code: 'ERR_CONTEXT_BUDGET_EXCEEDED' });
    assert.throws(() => store.dispatchCanonicalContext(alice, { ...options, request: { ...options.request, messages: [] } }), { code: 'ERR_CONTEXT_PIN_CHANGED' });
    const unpaired = { id: 'unpaired', role: 'tool', source: { kind: 'tool', callId: 'lost' }, content: [] };
    assert.throws(() => store.dispatchCanonicalContext(alice, {
      ...options, request: { ...options.request, messages: [pin, unpaired] },
    }), { code: 'ERR_CONTEXT_TOOL_PAIR_INVALID' });
    const sufficient = { input_tokens: 12, context_window: 32, safety_tokens: 1 };
    const sent = store.dispatchCanonicalContext(alice, {
      ...options, measure: () => sufficient,
      dispatch(finalRequest) { assert.ok(Object.isFrozen(finalRequest)); return finalRequest; },
    });
    assert.deepEqual(sent, options.request);
    assert.throws(() => store.dispatchCanonicalContext(alice, {
      ...options,
      measure() {
        store.requestArtifactDelete(alice, { artifact_id: evidence.artifact_id, idempotency_key: 'revoke-ref', reason: 'Withdraw context evidence' });
        return sufficient;
      },
    }), { code: 'NOT_FOUND' });
  } finally { store.close(); }
});

test('old context policy revisions cannot bypass a new no_memory task policy', () => {
  const { store, alice } = setup();
  try {
    const cp = store.createContextCheckpoint(alice, { idempotency_key: 'checkpoint', reason: 'Preserve exact context', tool_groups: [] });
    store.configureTask({ task_id: alice.task_id, principal_id: alice.principal_id, project_id: 'p', mode: 'no_memory', read_scopes: ['project:p'], write_scope: 'project:p', archive_read_scopes: [], export_scopes: [], capabilities });
    assert.throws(() => store.rebuildContext(alice, { context_checkpoint_id: cp.context_checkpoint_id, budget_tokens: 100 }));
  } finally { store.close(); }
});

test('consistent encrypted backup restores in isolation and replays newer tombstones', () => {
  const { store, alice, bob, admin, directory } = setup();
  try {
    const memory = rememberAndPublish(store, alice, bob);
    const artifact = store.putArtifact(alice, { content: 'retained evidence', idempotency_key: 'backup-log', reason: 'Backup evidence' });
    const backup = store.backup(admin, { reason: 'Recovery drill' });
    assert.equal(existsSync(join(backup.path, 'snapshot.sqlite')), false);
    store.requestDelete(alice, { memory_id: memory.memory_id, expected_revision: memory.revision ?? memory.revision_no, idempotency_key: 'delete-1', reason: 'Delete after backup' });
    const target = `${directory}-restore`;
    const verified = store.verifyRestore(admin, { backup_path: backup.path, target_directory: target });
    assert.equal(verified.verified, true); assert.equal(verified.isolated, true); assert.ok(verified.replayed_security_events > 0);
    const restored = new OperationalStore({ directory: target, recoveryKeyPath: store.recoveryKeyPath, allowIsolated: true });
    try { assert.throws(() => restored.get(alice, { memory_id: memory.memory_id })); assert.equal(restored.getArtifact(alice, { artifact_id: artifact.artifact_id }).content, 'retained evidence'); }
    finally { restored.close(); }
  } finally { store.close(); }
});

test('backup manifest substitution is rejected before restore output is opened', () => {
  const { store, admin, directory } = setup();
  try {
    const backup = store.backup(admin);
    const path = join(backup.path, 'manifest.json'), envelope = JSON.parse(readFileSync(path, 'utf8'));
    envelope.manifest.security_watermark = 0; writeFileSync(path, JSON.stringify(envelope));
    assert.throws(() => store.verifyRestore(admin, { backup_path: backup.path, target_directory: `${directory}-tampered` }), /authentication failed/);
    assert.equal(existsSync(`${directory}-tampered`), false);
  } finally { store.close(); }
});

test('security log gaps block old backup recovery', () => {
  const { store, admin, directory } = setup();
  try {
    const backup = store.backup(admin);
    store.registerPrincipal({ id: 'late-one', kind: 'agent', organization_id: 'local' });
    store.registerPrincipal({ id: 'late-two', kind: 'agent', organization_id: 'local' });
    store.db.prepare('DELETE FROM security_log WHERE seq=?').run(backup.security_watermark + 1);
    assert.throws(() => store.verifyRestore(admin, { backup_path: backup.path, target_directory: `${directory}-gap` }), /continuity/);
  } finally { store.close(); }
});

test('project export is dry-run first and requires exact short-lived approval', () => {
  const { store, alice, bob, admin } = setup();
  try {
    rememberAndPublish(store, alice, bob);
    const plan = store.exportProject(alice, { project_id: 'p' });
    assert.equal(plan.dry_run, true); assert.equal(plan.plan.records.length, 1);
    assert.throws(() => store.exportProject(alice, { project_id: 'p', dry_run: false }), /approval/i);
    const approval = store.approveExport(admin, { actor_id: alice.principal_id, task_id: alice.task_id, plan_hash: plan.plan_hash, reason: 'Review exact manifest' });
    const exported = store.exportProject(alice, { project_id: 'p', dry_run: false, approval_id: approval.approval_id });
    assert.equal(exported.records.length, 1); assert.ok(exported.manifest.warning.includes('cannot be recalled'));
    assert.throws(() => store.exportProject(alice, { project_id: 'p', dry_run: false, approval_id: approval.approval_id }));
  } finally { store.close(); }
});

test('virtual files are authorized read-only projections with no host path traversal', () => {
  const { store, alice, bob, outsider } = setup();
  try {
    const memory = rememberAndPublish(store, alice, bob);
    const view = store.fileView(bob, { path: `/memories/${memory.memory_id}.md` });
    assert.equal(view.projection, true); assert.match(view.content, /可追溯事实/);
    assert.throws(() => store.fileView(outsider, { path: `/memories/${memory.memory_id}.md` }));
    for (const path of ['/memories/../secrets','C:\\memories\\x','/memories/%2e%2e.md','/etc/passwd']) assert.throws(() => store.fileView(bob, { path }));
    assert.throws(() => store.fileView(alice, { command: 'delete', path: `/memories/${memory.memory_id}.md` }), /view only/);
  } finally { store.close(); }
});
