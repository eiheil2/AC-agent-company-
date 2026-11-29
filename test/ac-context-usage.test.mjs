import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createContextUsageService, dispatchTrackedContext } from '../src/ac-context-usage.mjs';
import { hash } from '../src/core.mjs';
import { dispatchCheckedContext } from '../src/context-dispatch.mjs';

const actor = { principal_id: 'agent-one' };
const scope = { projectId: 'project-one', taskId: 'task-one', attemptId: 'attempt-one', invocationId: 'invoke-one' };
const source = { memoryId: 'memory-one', revision: 1, contentHash: 'a'.repeat(64) };
const injected = { ...source, messageId: 'message-one', messageHash: 'b'.repeat(64) };
const requestHash = 'c'.repeat(64);

test('retrieval, prepared context, transport handoff and provider confirmation remain separate facts', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let readable = true;
  const service = createContextUsageService(db, {
    authorize: ({ actor: identity, projectId }) => identity === actor && projectId === scope.projectId,
    verifyReference: ({ ref }) => readable && ref.memoryId === source.memoryId && ref.contentHash === source.contentHash,
    verifyObservation: ({ evidenceRef, phase }) => evidenceRef === `fixture:${phase}`,
  });
  const record = (phase, references = [injected], extra = {}) => service.record(actor, {
    ...scope, phase, evidenceRef: `fixture:${phase}`, references, requestHash, ...extra,
  });
  record('retrieved', [source]);
  assert.deepEqual(service.list(actor, scope).map(item => item.phase), ['retrieved']);
  assert.throws(() => record('handed_to_transport'), { code: 'CONTEXT_USAGE_TRANSITION' });
  const prepared = record('prepared');
  assert.deepEqual(record('prepared'), prepared);
  assert.throws(() => record('prepared', [{ ...injected, revision: 2 }]), { code: 'CONFLICT' });
  assert.throws(() => record('handed_to_transport', [injected], { attemptId: 'attempt-other' }), { code: 'CONTEXT_USAGE_TRANSITION' });
  assert.throws(() => record('handed_to_transport', [injected], { requestHash: 'd'.repeat(64) }), { code: 'CONTEXT_USAGE_TRANSITION' });
  record('handed_to_transport');
  assert.throws(() => record('provider_confirmed', [injected], { evidenceRef: 'fixture:prepared' }), { code: 'CONTEXT_USAGE_UNVERIFIED' });
  record('provider_confirmed');
  const before = service.list(actor, scope);
  assert.deepEqual(before.map(item => item.phase), ['retrieved', 'prepared', 'handed_to_transport', 'provider_confirmed']);
  assert.equal(before.at(-1).references[0].messageId, 'message-one');
  assert.throws(() => service.list(actor, { ...scope, projectId: 'other' }), { code: 'DENIED' });
  readable = false;
  assert.deepEqual(service.list(actor, scope).flatMap(row => row.references), []);
  assert.equal(service.list(actor, scope).length, before.length);
});

test('final request boundary seals exact injected messages and refuses a duplicate handoff', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const usage = createContextUsageService(db, { authorize: () => true, verifyReference: () => true, verifyObservation: () => true });
  const message = { id: 'memory-message', role: 'user', content: [{ type: 'text', text: 'Approved memory excerpt' }] };
  const reference = { ...source, messageId: message.id, messageHash: hash(message) };
  const contextActor = { principal_id: actor.principal_id, task_id: scope.taskId };
  const request = { provider: 'fixture', model: 'model', messages: [message], tools: [], maxTokens: 5 };
  const store = { dispatchCanonicalContext(_actor, options) {
    return dispatchCheckedContext({ ...options, pins: [], groups: [], revalidate: () => true });
  } };
  let sent = 0;
  const options = { store, contextActor, usage, actor, scope, contextCheckpointId: 'context', request,
    references: [reference], preparedEvidence: 'fixture:prepared', handoffEvidence: 'fixture:handoff',
    measure: () => ({ input_tokens: 12, context_window: 32, safety_tokens: 1 }),
    dispatch(outbound) { sent++; assert.ok(Object.isFrozen(outbound)); return 'response'; },
  };
  assert.throws(() => dispatchTrackedContext({ ...options, references: [{ ...reference, messageHash: '0'.repeat(64) }] }),
    { code: 'CONTEXT_USAGE_UNVERIFIED' });
  assert.equal(dispatchTrackedContext(options), 'response');
  assert.throws(() => dispatchTrackedContext(options), { code: 'CONFLICT' });
  assert.equal(sent, 1);
  assert.deepEqual(usage.summary(actor, scope).invocation_counts, {
    retrieved: 0, prepared: 1, handed_to_transport: 1, provider_confirmed: 0,
  });
});
