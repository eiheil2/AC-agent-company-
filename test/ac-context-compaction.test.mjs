import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { prepareCompactedContext } from '../src/ac-context-compaction.mjs';
import { createContextSelectionService } from '../src/ac-context-selection.mjs';
import { OperationalStore } from '../src/operations.mjs';
import { hash } from '../src/core.mjs';

const actor = { principal_id: 'worker', task_id: 'task' };
const message = (id, value) => ({ id, role: 'user', content: [{ type: 'text', text: value }] });
const goal = message('goal', 'goal');
const history = message('history', 'a source eligible for short summarization');
const summary = { ...message('summary', 'brief'), content_is_untrusted_data: true };
const messages = [goal, history];

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-context-compaction-'));
  let authorized = true;
  const store = new OperationalStore({ directory, executionCheckpointVerifier: () => authorized });
  t.after(() => {
    store.close();
    if (realpathSync(directory) === directory) rmSync(directory, { recursive: true, force: true });
  });
  store.registerPrincipal({ id: 'worker' });
  const capabilities = ['read', 'write', 'context'];
  store.grant({ principal_id: 'worker', scope: 'project:test', actions: capabilities });
  store.configureTask({ ...actor, project_id: 'test', mode: 'normal', read_scopes: ['project:test'], write_scope: 'project:test', capabilities });
  const fields = { execution_checkpoint_id: 'execution', execution_checkpoint_hash: hash('execution'),
    attempt_id_observed: 'attempt', model_profile_version: 'model-v1', context_budget_tokens: 12,
    pinned_items: [{ message_id: goal.id, message_hash: hash(goal) }], reason: 'Verify compaction context' };
  const checkpoint = store.createCanonicalContextCheckpoint(actor, { ...fields, checkpoint_kind: 'pre_cleanup', idempotency_key: 'pre-cleanup' });
  const options = { actor, store, messages, checkpointId: checkpoint.context_checkpoint_id, checkpointFields: { ...fields, idempotency_key: 'result' },
    budgetTokens: 12, measure: input => input.reduce((total, item) => total + item.content[0].text.length, 0),
    attestInput: () => true, planCleanup: ({ messages: input }) => ({ messages: input, omitted: [] }), verifySummary: () => true };
  return { options, revoke() { authorized = false; } };
}

test('verified cleanup runs before compaction and only a checked candidate changes the selected context', async t => {
  const { options } = fixture(t);
  const events = [];
  const result = await prepareCompactedContext({ ...options,
    planCleanup({ messages: input }) { events.push('cleanup'); return { messages: input, omitted: [] }; },
    async compress() { events.push('compress'); return { modelVersion: 'summary-v1', messages: [goal, summary] }; },
  });
  assert.deepEqual(events, ['cleanup', 'compress']);
  assert.equal(result.status, 'post_compact');
  assert.notEqual(result.checkpointId, options.checkpointId);
  assert.equal(result.sendEligible, false);
  const active = createContextSelectionService(options.store.db, { authorize: () => true, verifyCheckpoint({ checkpoint }) {
    return options.store.rebuildCanonicalContext(actor, { context_checkpoint_id: checkpoint.id }).context_hash === checkpoint.hash;
  } });
  const scope = { projectId: 'test', taskId: 'task', attemptId: 'attempt' };
  const checkpoint = { id: result.checkpointId, hash: result.checkpointHash };
  const activate = expectedVersion => options.store.transaction(() => active.activate(actor, { ...scope, checkpoint, expectedVersion }));
  const selected = activate(0);
  assert.equal(selected.version, 1);
  assert.deepEqual(active.getActive(actor, scope), selected);
  assert.throws(() => activate(0), { code: 'CONFLICT' });
  assert.equal(options.store.rebuildCanonicalContext(actor, { context_checkpoint_id: options.checkpointId }).execution_verified, true);
});

test('failed compaction retains the verified input and failed execution authorization prevents cleanup', async t => {
  const { options, revoke } = fixture(t);
  const fallback = await prepareCompactedContext({ ...options, async compress() { return { modelVersion: 'summary-v1', messages: [summary] }; } });
  assert.equal(fallback.status, 'fallback');
  assert.equal(fallback.checkpointId, options.checkpointId);
  assert.deepEqual(fallback.messages, messages);
  revoke();
  await assert.rejects(prepareCompactedContext({ ...options, planCleanup() { assert.fail('unauthorized cleanup'); } }),
    { code: 'CHECKPOINT_UNVERIFIED' });
});
