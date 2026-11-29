import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { apply } from '../plugin/index.mjs';
import { OperationalStore } from '../src/operations.mjs';

const scratch = realpathSync(tmpdir());

function child(id, principalId, project, bound = true) {
  return {
    agent: { id, session: { id, parentSession: 'fixture-parent' } },
    principalId,
    taskId: `trial-${principalId}`,
    project,
    bound,
  };
}

function configure() {
  const writer = child('fixture-child-writer', 'writer', 'trial');
  const reviewer = child('fixture-child-reviewer', 'reviewer', 'trial');
  const outsider = child('fixture-child-outsider', 'outsider', 'other');
  const unbound = child('fixture-child-unbound', 'unbound', 'trial', false);
  const actors = [writer, reviewer, outsider, unbound];
  const agents = new Map(actors.map(({ agent }) => [agent.id, agent]));
  const parent = { id: 'fixture-parent', session: { id: 'fixture-parent' } };
  agents.set(parent.id, parent);
  const bindings = actors.filter(person => person.bound).map(person => ({
    sessionId: person.agent.id,
    principalId: person.principalId,
    taskId: person.taskId,
    writeVisibility: person === writer ? 'project' : 'private',
  }));
  const capabilities = ['read', 'write', 'review', 'context'];
  function seed(directory) {
    const store = new OperationalStore({ directory });
    try {
      for (const { principalId, taskId, project, bound } of actors) {
        if (!bound) continue;
        const scope = `project:${project}`;
        store.registerPrincipal({ id: principalId, kind: 'agent', organization_id: 'trial-local' });
        store.grant({ principal_id: principalId, scope, actions: capabilities });
        store.configureTask({ task_id: taskId, principal_id: principalId, project_id: project,
          mode: 'normal', read_scopes: [scope], write_scope: scope, capabilities });
      }
    } finally {
      store.close();
    }
  }
  return { writer, reviewer, outsider, unbound, agents, bindings, seed };
}

function mount(config, agents) {
  const registrations = new Map();
  const pendingDisposers = [];
  apply({
    agents,
    effect(factory) { pendingDisposers.push(factory()); },
    tools: { register(definition, options) { registrations.set(definition.name, { definition, when: options.when }); } },
  }, config);
  const pipeline = new ToolExecutionPipeline({
    tools: { checkGuards() {} },
    waterfall: (_carrier, _event, ...values) => values.at(-1)(),
    events: { dispatch: () => [] },
    logger: { warn: message => { throw new Error(message); } },
  }, { get: name => registrations.get(name)?.definition });
  let calls = 0;
  return {
    available(name, agent) { return registrations.get(name).when({ agent }); },
    async call(name, agent, action, payload = {}) {
      const invocation = await pipeline.prepare({ name, callId: `trial-call-${++calls}`,
        arguments: { action, payload }, agent, signal: new AbortController().signal });
      const outcome = invocation.kind === 'dispatch' ? await pipeline.dispatch(invocation.exec) : invocation;
      return pipeline.complete(invocation.exec, outcome);
    },
    close() { for (const dispose of pendingDisposers.splice(0)) dispose(); },
  };
}

function value(result) {
  assert.equal(result.isError, false, result.error?.info?.code ?? 'unexpected tool error');
  assert.deepEqual(JSON.parse(result.content[0].text), result.value);
  return result.value;
}

function refused(result, expected) {
  assert.equal(result.isError, true, `expected refusal ${expected}`);
  assert.equal(result.error.info.code, expected);
}

test('isolated child sessions write, independently publish, and recall durable AC memory through the installed DSH pipeline', async () => {
  const fixture = mkdtempSync(join(scratch, 'ac-child-memory-fixture-'));
  let runtime;
  try {
    const f = configure();
    const directory = join(fixture, 'memory');
    f.seed(directory);
    runtime = mount({ directory, bindings: f.bindings }, f.agents);
    assert.equal(runtime.available('ac_memory', f.writer.agent), true);
    assert.equal(runtime.available('ac_memory', f.unbound.agent), false);
    const remember = { title: '隔离试跑', content: '隔离试跑的候选必须由另一子会话审核。',
      reason: 'Deterministic plugin trial', idempotency_key: 'trial-remember-1' };
    const candidate = value(await runtime.call('ac_memory', f.writer.agent, 'remember', remember)).result;
    assert.equal(candidate.state, 'candidate');
    const replay = value(await runtime.call('ac_memory', f.writer.agent, 'remember', remember)).result;
    assert.equal(replay.memory_id, candidate.memory_id);
    const ref = { memory_id: candidate.memory_id, revision: candidate.revision };
    const review = { ...ref, decision: 'approve', reason: 'Independent fixture review', idempotency_key: 'trial-review-1' };
    refused(await runtime.call('ac_memory', f.writer.agent, 'review', review), 'SELF_REVIEW');
    refused(await runtime.call('ac_memory', f.unbound.agent, 'get', ref), 'UNBOUND_SESSION');
    assert.equal((await runtime.call('ac_memory', f.outsider.agent, 'get', { ...ref, include_candidate: true })).isError, true);
    assert.equal(value(await runtime.call('ac_memory', f.reviewer.agent, 'recall', { query: '隔离试跑' })).result.results.length, 0);
    const readCandidate = value(await runtime.call('ac_memory', f.reviewer.agent, 'get', { ...ref, include_candidate: true }));
    assert.equal(readCandidate.content_is_untrusted_data, true);
    assert.ok(readCandidate.result.taint.includes('untrusted:agent-submitted'));
    const published = value(await runtime.call('ac_memory', f.reviewer.agent, 'review', review)).result;
    assert.equal(published.state, 'published');
    assert.equal((await runtime.call('ac_memory', f.outsider.agent, 'get', ref)).isError, true);
    assert.equal(value(await runtime.call('ac_memory', f.outsider.agent, 'recall', { query: '隔离试跑' })).result.results.length, 0);
    runtime.close();

    runtime = mount({ directory, bindings: f.bindings }, f.agents);
    const remembered = value(await runtime.call('ac_memory', f.reviewer.agent, 'recall', { query: '隔离试跑' })).result.results;
    assert.equal(remembered.length, 1);
    assert.equal(remembered[0].memory_id, candidate.memory_id);
    const capabilities = value(await runtime.call('ac_context', f.reviewer.agent, 'capabilities')).capabilities;
    assert.equal(capabilities.execution_checkpoint_restore, false);
    assert.equal(capabilities.checkpoint_send_eligible, false);
    const saved = value(await runtime.call('ac_context', f.reviewer.agent, 'save', { tool_groups: [], memory_revision_refs: [],
      reason: 'Save an isolated input view', idempotency_key: 'trial-context-1' }));
    assert.equal(saved.historical_view_only, true);
    assert.equal(saved.send_eligible, false);

  } finally {
    runtime?.close();
    const target = realpathSync(fixture);
    assert.equal(target, resolve(fixture));
    assert.equal(dirname(target), realpathSync(scratch));
    assert.ok(target.slice(scratch.length + 1).startsWith('ac-child-memory-fixture-'));
    rmSync(target, { recursive: true });
  }
});
