import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCollaborationService, migrateCollaboration } from '../src/ac-collaboration.mjs';

const alice = { principal_id: 'alice', task_id: 'root-task' };
const bob = { principal_id: 'bob', task_id: 'child-task' };
const eve = { principal_id: 'eve', task_id: 'other-task' };
const eveAsBob = { principal_id: 'eve', task_id: 'child-task' };
const bobInParent = { principal_id: 'bob', task_id: 'root-task' };
const reviewChild = { principal_id: 'charlie', task_id: 'child-task' };
const project = 'project-1';
const sha256 = 'a'.repeat(64);
const ref = (kind, id = kind) => ({ kind, id, version: 1, sha256 });
const code = value => ({ code: value });

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const clock = { now: 10_000 };
  const revoked = new Set();
  const closedRefs = new Set();
  const refTaints = new Map();
  let edgeActive = true;
  let attemptCurrent = true;
  const checks = [];
  const hooks = {
    clock: () => clock.now,
    authorize({ action, actor, target }) {
      checks.push([action, actor.principal_id]);
      return target.project_id === project && [alice, bob, bobInParent, reviewChild].some(candidate =>
        candidate.principal_id === actor.principal_id && candidate.task_id === actor.task_id) && !revoked.has(actor.principal_id);
    },
    inspectReference({ action, actor, ref }) {
      const allowed = ref.sha256 === sha256 && !closedRefs.has(`${actor.principal_id}:${ref.id}`);
      checks.push([action, actor.principal_id, ref.kind]);
      return { allowed, taint_labels: refTaints.get(ref.id) ?? [] };
    },
    verifyDelegation({ operation, delegation }) {
      return edgeActive && delegation.parent_task_id === 'root-task' && delegation.child_task_id === 'child-task' &&
        delegation.child.principal_id === 'bob' && delegation.dependency_revision === 5 &&
        delegation.budget.max_tokens <= 900 && delegation.capability_ceiling.every(capability => capability === 'edit') &&
        ['create', 'deliver', 'read'].includes(operation);
    },
    verifyResult({ operation, result }) {
      return result.child_task_revision === 7 && result.attempt_id === 'attempt-1' && (operation === 'read' || attemptCurrent);
    },
    ...options,
  };
  const service = createCollaborationService(db, hooks);
  const count = table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
  return { service, db, clock, checks, revoked, closedRefs, refTaints, count, hooks,
    orphan: () => { edgeActive = false; }, staleAttempt: () => { attemptCurrent = false; } };
}
function msg(overrides = {}) {
  return {
    project_id: project, task_id: alice.task_id, message_type: 'task_help_request', payload: { topic: 'testing' },
    recipient_scope: { kind: 'direct', recipients: [bob] }, expires_at: 11_000, idempotency_key: 'message-once', ...overrides,
  };
}
function contract(overrides = {}) {
  return {
    project_id: project, child: bob, objective: '验证任务处理', acceptance_ref: ref('acceptance'), capability_ceiling: ['edit'],
    memory_mode: 'normal', allowed_tool_scopes: ['task:child-task'], dependency_revision: 5, required_gates: ['review'],
    budget: { max_tokens: 900, max_wall_ms: 1000, max_cost_micros: 0 }, deadline: 11_000, idempotency_key: 'delegate-once', ...overrides,
  };
}
function packet(delegation, overrides = {}) {
  return {
    delegation_id: delegation.delegation_id, child_task_revision: 7, attempt_id: 'attempt-1', outcome: 'completed',
    bounded_summary: '完成了测试并记录了证据。', idempotency_key: 'result-once', ...overrides,
  };
}

test('default-deny hooks and closed schema reject prompts, raw transcripts and accessors', t => {
  const fixture = setup(t);
  const { service, db, count } = fixture;
  const deny = createCollaborationService(db);
  assert.throws(() => deny.sendMessage(alice, msg()), code('UNAVAILABLE'));
  assert.throws(() => deny.createDelegation(alice, contract()), code('UNAVAILABLE'));
  assert.throws(() => service.sendMessage(alice, msg({ payload: { topic: 'testing', transcript: 'private' } })), code('INVALID'));
  assert.throws(() => service.createDelegation(alice, contract({ system_prompt: 'private' })), code('INVALID'));
  let touched = false;
  const payload = { get topic() { touched = true; return 'testing'; } };
  assert.throws(() => service.sendMessage(alice, msg({ payload })), code('INVALID'));
  assert.equal(touched, false);
  assert.equal(count('ac_collab_message'), 0);
  assert.equal(count('ac_collab_delegation'), 0);
  assert.equal(count('ac_collab_audit'), 0);
  migrateCollaboration(db);
});

test('direct messages are exactly addressed, scoped, idempotent and acknowledged once', t => {
  const { service, count, clock } = setup(t);
  const sent = service.sendMessage(alice, msg({ artifact_refs: [ref('artifact')] }));
  assert.deepEqual(service.sendMessage(alice, msg({ artifact_refs: [ref('artifact')] })), sent);
  assert.throws(() => service.sendMessage(alice, msg()), code('CONFLICT'));
  assert.equal(count('ac_collab_message'), 1);
  assert.equal(count('ac_collab_inbox'), 1);
  assert.throws(() => service.getMessage(bobInParent, sent), code('INVALID'));
  const key = { message_id: sent.message_id };
  assert.throws(() => service.getMessage(bobInParent, key), code('UNAVAILABLE'));
  assert.throws(() => service.getMessage(eveAsBob, key), code('UNAVAILABLE'));
  assert.throws(() => service.getMessage(eve, key), code('UNAVAILABLE'));
  assert.throws(() => service.acknowledge(alice, key), code('UNAVAILABLE'));
  const visible = service.getMessage(bob, key);
  assert.equal(visible.content_is_untrusted_data, true);
  assert.equal(visible.recipient_scope, undefined);
  assert.equal(visible.idempotency_key, undefined);
  assert.deepEqual(visible.artifact_refs, [ref('artifact')]);
  assert.deepEqual(visible.taint_labels, ['untrusted_collaboration']);
  assert.equal(visible.inbox.acknowledged_at, null);
  assert.deepEqual(service.acknowledge(bob, key), { ...key, acknowledged_at: 10_000 });
  clock.now += 200;
  assert.deepEqual(service.acknowledge(bob, key), { ...key, acknowledged_at: 10_000 });
  assert.equal(service.listInbox(bob, { project_id: project }).items[0].inbox.acknowledged_at, 10_000);
  clock.now = 11_000;
  assert.throws(() => service.getMessage(bob, key), code('UNAVAILABLE'));
  assert.equal(service.listInbox(bob, { project_id: project }).items.length, 0);
});

test('subscriptions bind to scope and recheck permission and version on both delivery and read', t => {
  const { service, revoked, checks, count } = setup(t);
  const args = { project_id: project, expected_version: 0, message_types: ['task_help_request'] };
  assert.throws(() => service.setSubscription(eve, args), code('UNAVAILABLE'));
  const sub = service.setSubscription(bobInParent, args);
  service.setSubscription(reviewChild, args);
  assert.throws(() => service.setSubscription(bobInParent, args), code('CONFLICT'));
  const subscribers = { recipient_scope: { kind: 'subscribers' } };
  const sent = service.sendMessage(alice, msg(subscribers));
  assert.equal(service.getMessage(bobInParent, { message_id: sent.message_id }).recipient_kind, 'subscribers');
  assert.equal(service.listInbox(reviewChild, { project_id: project }).items.length, 0);
  assert.throws(() => service.disableSubscription(bob, { subscription_id: sub.subscription_id, expected_version: sub.version }), code('UNAVAILABLE'));
  revoked.add('bob');
  assert.throws(() => service.getMessage(bobInParent, { message_id: sent.message_id }), code('UNAVAILABLE'));
  service.sendMessage(alice, msg({ ...subscribers, idempotency_key: 'while-revoked' }));
  assert.equal(count('ac_collab_inbox'), 1);
  revoked.delete('bob');
  service.disableSubscription(bobInParent, { subscription_id: sub.subscription_id, expected_version: sub.version });
  service.setSubscription(bobInParent, { ...args, expected_version: 2 });
  assert.throws(() => service.getMessage(bobInParent, { message_id: sent.message_id }), code('UNAVAILABLE'));
  assert.equal(service.listInbox(bobInParent, { project_id: project }).items.length, 0);
  assert.ok(checks.some(([action, name]) => action === 'subscription_receive' && name === 'bob'));
});

test('versioned references and causal ancestors reauthorize on reads and block expanded audiences', t => {
  const { service, closedRefs, refTaints } = setup(t);
  refTaints.set('upstream', ['third_party']);
  const sent = service.sendMessage(alice, msg({ correlation_id: 'thread', memory_refs: [ref('memory', 'upstream')] }));
  const cause = { causation_id: sent.message_id, correlation_id: 'thread', idempotency_key: 'derived' };
  assert.throws(() => service.sendMessage(bob, msg({ ...cause, recipient_scope: { kind: 'direct', recipients: [reviewChild] } })), code('UNAVAILABLE'));
  assert.throws(() => service.sendMessage(bob, msg({ ...cause, correlation_id: 'different' })), code('UNAVAILABLE'));
  const derived = service.sendMessage(bob, msg({ ...cause, recipient_scope: { kind: 'direct', recipients: [alice] } }));
  assert.deepEqual(service.getMessage(alice, { message_id: derived.message_id }).taint_labels, ['third_party', 'untrusted_collaboration']);
  refTaints.set('upstream', []);
  assert.ok(service.getMessage(alice, { message_id: derived.message_id }).taint_labels.includes('third_party'));
  closedRefs.add('alice:upstream');
  assert.throws(() => service.getMessage(alice, { message_id: derived.message_id }), code('UNAVAILABLE'));
  assert.equal(service.listInbox(alice, { project_id: project }).items.length, 0);
  assert.throws(() => service.acknowledge(alice, { message_id: derived.message_id }), code('UNAVAILABLE'));
});

test('quarantine labels prevent cross-Agent fanout and security notices carry no raw material', t => {
  const { service, count, refTaints } = setup(t);
  refTaints.set('poison', ['prompt_injection']);
  assert.throws(() => service.sendMessage(alice, msg({ artifact_refs: [ref('artifact', 'poison')] })), code('UNAVAILABLE'));
  assert.equal(count('ac_collab_message'), 0);
  assert.equal(count('ac_collab_inbox'), 0);
  const notice = { message_type: 'security_notice', payload: { category: 'taint_isolated', severity: 'warning' } };
  assert.throws(() => service.sendMessage(alice, msg({ ...notice, artifact_refs: [ref('artifact', 'poison')] })), code('INVALID'));
  assert.throws(() => service.sendMessage(alice, msg({ ...notice, payload: { ...notice.payload, maliciousText: 'raw' } })), code('INVALID'));
  const sent = service.sendMessage(alice, msg(notice));
  assert.deepEqual(service.getMessage(bob, { message_id: sent.message_id }).payload, notice.payload);
  const before = service.sendMessage(alice, msg({ idempotency_key: 'before-taint', artifact_refs: [ref('artifact', 'changes')] }));
  refTaints.set('changes', ['quarantined']);
  assert.throws(() => service.getMessage(bob, { message_id: before.message_id }), code('UNAVAILABLE'));
});

test('delegation and return packets are bounded and cannot change dispatch, tasks or acceptance', t => {
  const { service, db, count, checks } = setup(t);
  db.exec("CREATE TABLE fixture_task(state TEXT NOT NULL); INSERT INTO fixture_task VALUES('running');");
  assert.throws(() => service.createDelegation(alice, contract({ dependency_revision: 4 })), code('UNAVAILABLE'));
  assert.throws(() => service.createDelegation(alice, contract({ capability_ceiling: ['edit', 'shell'] })), code('UNAVAILABLE'));
  const delegation = service.createDelegation(alice, contract({ taint_labels: ['third_party'] }));
  assert.deepEqual(service.createDelegation(alice, contract({ taint_labels: ['third_party'] })), delegation);
  assert.deepEqual(service.getDelegation(bob, { delegation_id: delegation.delegation_id }), delegation);
  assert.throws(() => service.getDelegation(eve, { delegation_id: delegation.delegation_id }), code('UNAVAILABLE'));
  const offer = msg({ message_type: 'delegation_offer', payload: { delegation_ref: delegation.reference } });
  assert.throws(() => service.sendMessage(alice, { ...offer, recipient_scope: { kind: 'direct', recipients: [reviewChild] } }), code('UNAVAILABLE'));
  const notice = service.sendMessage(alice, offer);
  assert.deepEqual(service.getMessage(bob, { message_id: notice.message_id }).payload, offer.payload);
  assert.throws(() => service.sendMessage(alice, { ...offer, idempotency_key: 'tampered', payload: { delegation_ref: { ...delegation.reference, sha256 } } }), code('UNAVAILABLE'));
  const resultInput = packet(delegation, { test_evidence_refs: [ref('test_evidence')] });
  assert.throws(() => service.submitResult(bob, { ...resultInput, private_memory: 'private' }), code('INVALID'));
  assert.throws(() => service.submitResult(bob, { ...resultInput, bounded_summary: '验'.repeat(1000) }), code('INVALID'));
  assert.throws(() => service.submitResult(alice, resultInput), code('UNAVAILABLE'));
  assert.throws(() => service.submitResult(bob, { ...resultInput, attempt_id: 'forged' }), code('UNAVAILABLE'));
  const result = service.submitResult(bob, resultInput);
  assert.deepEqual(service.submitResult(bob, resultInput), result);
  assert.throws(() => service.submitResult(bob, { ...resultInput, idempotency_key: 'new' }), code('CONFLICT'));
  assert.deepEqual(service.getResult(alice, { result_id: result.result_id }), result);
  assert.deepEqual(service.listResults(alice, { delegation_id: delegation.delegation_id }), { items: [result], next_after_result_id: null });
  assert.throws(() => service.listResults(eve, { delegation_id: delegation.delegation_id }), code('UNAVAILABLE'));
  assert.deepEqual(result.taint_labels, ['third_party', 'untrusted_collaboration']);
  assert.throws(() => service.getResult(reviewChild, { result_id: result.result_id }), code('UNAVAILABLE'));
  assert.equal(count('ac_collab_delegation'), 1);
  assert.equal(count('ac_collab_result'), 1);
  assert.equal(db.prepare('SELECT state FROM fixture_task').get().state, 'running');
  assert.ok(checks.some(([action, name]) => action === 'result_deliver' && name === 'alice'));
});

test('delegation delivery and result access fail closed on limits, private references and lost authority', t => {
  const { service, clock, closedRefs, orphan, staleAttempt, count } = setup(t);
  closedRefs.add('bob:private-parent');
  assert.throws(() => service.createDelegation(alice, contract({ input_artifact_refs: [ref('artifact', 'private-parent')] })), code('UNAVAILABLE'));
  assert.throws(() => service.createDelegation(alice, contract({ memory_mode: 'no_memory', authorized_memory_view_ref: ref('memory_view') })), code('INVALID'));
  assert.equal(count('ac_collab_delegation'), 0);
  const delegation = service.createDelegation(alice, contract({ memory_mode: 'read_only' }));
  assert.throws(() => service.submitResult(bob, packet(delegation, { memory_candidate_refs: [ref('memory_candidate')] })), code('INVALID'));
  closedRefs.add('alice:private-child');
  assert.throws(() => service.submitResult(bob, packet(delegation, { artifact_refs: [ref('artifact', 'private-child')] })), code('UNAVAILABLE'));
  const result = service.submitResult(bob, packet(delegation, { action_receipt_refs: [ref('action_receipt')] }));
  staleAttempt();
  assert.deepEqual(service.getResult(alice, { result_id: result.result_id }), result);
  closedRefs.add('alice:action_receipt');
  assert.throws(() => service.getResult(alice, { result_id: result.result_id }), code('UNAVAILABLE'));
  clock.now = 11_000;
  assert.throws(() => service.submitResult(bob, packet(delegation, { idempotency_key: 'expired' })), code('EXPIRED'));
  orphan();
  assert.throws(() => service.getDelegation(bob, { delegation_id: delegation.delegation_id }), code('UNAVAILABLE'));
  assert.equal(count('ac_collab_result'), 1);
});

test('inbox pagination uses an authorized item and audit failure rolls back durable delivery', t => {
  const { service, count, db } = setup(t);
  const first = service.sendMessage(alice, msg());
  const second = service.sendMessage(alice, msg({ idempotency_key: 'second' }));
  const page = service.listInbox(bob, { project_id: project, limit: 1 });
  assert.equal(page.items[0].message_id, first.message_id);
  assert.equal(page.next_after_message_id, first.message_id);
  const next = service.listInbox(bob, { project_id: project, after_message_id: page.next_after_message_id });
  assert.deepEqual(next.items.map(item => item.message_id), [second.message_id]);
  const mine = service.sendMessage(alice, msg({ idempotency_key: 'self', recipient_scope: { kind: 'direct', recipients: [alice] } }));
  assert.throws(() => service.listInbox(bob, { project_id: project, after_message_id: mine.message_id }), code('UNAVAILABLE'));
  db.exec("CREATE TRIGGER fail_collab_audit BEFORE INSERT ON ac_collab_audit WHEN new.action='message_sent' BEGIN SELECT RAISE(ABORT,'no durable audit'); END;");
  assert.throws(() => service.sendMessage(alice, msg({ idempotency_key: 'uncommitted' })), /no durable audit/);
  assert.equal(count('ac_collab_message'), 3);
  assert.equal(count('ac_collab_inbox'), 3);
  assert.equal(count('ac_collab_replay'), 3);
});

test('reopening SQLite retains inbox deliveries and current policy still controls the stored objects', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ac-collab-'));
  const filename = join(dir, 'store.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hooks = { authorize: () => true, clock: () => 10_000 };
  let db = new DatabaseSync(filename);
  let service = createCollaborationService(db, hooks);
  const sent = service.sendMessage(alice, msg());
  db.close();
  db = new DatabaseSync(filename);
  t.after(() => db.close());
  service = createCollaborationService(db, hooks);
  assert.deepEqual(service.sendMessage(alice, msg()), sent);
  assert.equal(service.listInbox(bob, { project_id: project }).items[0].message_id, sent.message_id);
  const locked = createCollaborationService(db, { ...hooks, authorize: () => false });
  assert.throws(() => locked.getMessage(bob, { message_id: sent.message_id }), code('UNAVAILABLE'));
});
