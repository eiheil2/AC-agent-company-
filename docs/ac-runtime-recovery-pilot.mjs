import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createManagedCompany } from '../src/ac-company.mjs';
import { sha256EvidenceValue } from '../src/ac-evidence.mjs';
import { createCompanyHost } from '../src/ac-host.mjs';
import { createRuntimeInvocationService } from '../src/ac-runtime-invocation.mjs';
import { hash } from '../src/core.mjs';

const model = process.argv[2];
const configured = process.env.AC_PROJECT_OPENCODE_BIN;
const routes = new Set(['opencode/deepseek-v4.1-flash-free', 'agentrouter/gpt-6.2-astra', 'agentrouter/gpt-6.2-sol', 'xingchi/gpt-6.1-sol']);
if (!routes.has(model) || !isAbsolute(configured ?? '') || ![3, 5].includes(process.argv.length)) {
  throw new Error('Supply an approved OpenCode model and an absolute AC_PROJECT_OPENCODE_BIN');
}
const binary = realpathSync(configured);
const workerPhase = process.argv[3] === '--worker';
if (!workerPhase && process.argv.length !== 3) throw new Error('Unexpected arguments');
const directory = workerPhase ? realpathSync(process.argv[4]) : mkdtempSync(join(realpathSync(tmpdir()), 'ac-runtime-recovery-'));
const projectId = 'agent-company';
const taskId = 'runtime-recovery-review';
const scope = { projectId, taskId };
const adminId = 'drill-controller';
const firstWorker = 'review-worker';
const nextWorker = 'recovery-worker';
const reason = 'Exercise AC recovery for a read-only scheduling review';
const prompt = 'For the AC Agent Company project, summarize in one short sentence what a SQLite task scheduler must check before accepting a late result from an expired worker lease.';
const route = { runtimeId: 'opencode-cli', adapterVersion: '2.3.2', provider: 'opencode', model, leaseMs: 120_000 };

function requestReview() {
  const configuration = JSON.stringify({ permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    policies: [{ action: 'tool.use', resource: '*', effect: 'deny' }] });
  const result = spawnSync(binary, ['run', '--standalone', '--archived', '--format', 'json', '--agent', 'title',
    '--model', model, '--', prompt], { cwd: directory, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, OPENCODE_CONFIG_CONTENT: configuration, OPENCODE_DISABLE_AUTOUPDATE: 'true' } });
  const events = (result.stdout ?? '').trim().split('\n').filter(Boolean).map(JSON.parse);
  const eventTypes = events.map(event => event.type);
  if (result.status !== 0 || eventTypes.some(type => !['step_start', 'step_finish', 'text', 'reasoning'].includes(type))) {
    const code = events.find(event => event.type === 'error')?.error?.type;
    const safeCode = typeof code === 'string' && /^[a-z0-9_.-]{1,80}$/.test(code) ? code : 'OPEN_CODE_UNAVAILABLE';
    throw Object.assign(new Error('OpenCode did not return a verified text response'), { code: safeCode });
  }
  const terminal = events.at(-1);
  assert.equal(terminal?.type, 'step_finish');
  assert.equal(typeof terminal.part?.reason, 'string');
  const text = events.filter(event => event.type === 'text').map(event => event.part?.text ?? '').join('\n');
  assert.ok(text.trim());
  const cost = typeof terminal.part.cost === 'number' ? terminal.part.cost : null;
  return { text, report: { model, transport: 'opencode-cli', eventTypes, exitCode: result.status,
    usage: terminal.part.tokens ?? null, cost } };
}

function open() {
  const db = new DatabaseSync(join(directory, 'ac.db'));
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const { policy, control } = createManagedCompany(db, {
    // Advance the lease clock between independent processes. The provider call and SIGKILL are real.
    clock: () => workerPhase ? 1_000 : 122_000,
    verifyCapabilityCeiling({ request }) {
      return request.intent.taskId === taskId && request.intent.logicalAction === 'runtime.text:review-scheduler' &&
        request.intent.targetScope === `runtime:opencode:${model}` && request.args.requestHash === hash(prompt);
    },
  });
  return { db, policy, control };
}

async function runWorker() {
  const { policy, control } = open();
  policy.bootstrapAdmin({ principalId: adminId, reason });
  const admin = policy.bindActor(adminId);
  policy.createProject(admin, { projectId, reason });
  for (const principalId of [firstWorker, nextWorker]) {
    policy.registerPrincipal(admin, { principalId, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId, active: true, reason });
  }
  function grant(principalId, domain, actions) {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  }
  grant(adminId, 'tasks', ['create', 'read', 'events', 'schedule', 'lease', 'attempt_config', 'handoff', 'gate:acceptance']);
  grant(adminId, 'evidence', ['record', 'reattest']);
  grant(adminId, 'runtime_receipts', ['stage', 'reconcile']);
  grant(adminId, 'actions', ['recordResult']);
  grant(firstWorker, 'tasks', ['start', 'read', 'execution_checkpoint']);
  grant(firstWorker, 'actions', ['createIntent', 'dispatch', 'recordResult']);
  grant(firstWorker, 'evidence', ['reattest']);
  grant(nextWorker, 'tasks', ['start', 'recovery_checkpoint', 'submit']);
  grant(nextWorker, 'runtime_receipts', ['read']);
  grant(nextWorker, 'evidence', ['read', 'reattest']);

  const { tasks, evidence, runtimeReceipts } = control;
  const created = tasks.createTask(admin, { ...scope, assigneeAgentId: firstWorker, objective: reason,
    acceptanceRef: 'recover-with-one-provider-dispatch', configVersion: 1, capabilityCeilingRef: 'fixed-text-only', memoryMode: 'no_memory' });
  const ready = tasks.refreshReadiness(admin, { taskId, expectedRevision: created.revision });
  const leased = tasks.lease(admin, { taskId, expectedRevision: ready.revision, ...route });
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const worker = policy.bindActor(firstWorker, binding);
  const running = tasks.start(worker, { ...binding, expectedRevision: leased.task.revision });
  const execution = { ...binding, expectedRevision: running.revision,
    eventWatermark: tasks.getTask(admin, { taskId }).event_watermark, recoveryRef: 'review:before-provider-call' };
  const prepared = tasks.prepareExecutionCheckpoint(worker, execution);
  evidence.record(admin, { binding: { kind: 'execution_checkpoint', ...scope, attemptId: binding.attemptId,
    eventWatermark: execution.eventWatermark, checkpointHash: prepared.checkpointHash },
    files: [{ name: 'checkpoint.json', content: JSON.stringify(prepared.snapshot) }] });
  tasks.saveExecutionCheckpoint(worker, { ...execution, checkpointHash: prepared.checkpointHash });

  let review;
  const runtime = createRuntimeInvocationService(control, {
    getPolicyEpoch: policy.getEpoch,
    resolveAdapter: () => ({ route, adapter: { sendTask({ model: selected, prompt: taskPrompt }) {
      assert.equal(selected, model);
      assert.equal(taskPrompt, prompt);
      review = requestReview();
      return { model, text: review.text };
    } } }),
    attestReceipt({ ticket, observation }) {
      const staged = runtimeReceipts.stage(admin, { ...scope, dispatchId: ticket.dispatchId, ...review });
      assert.equal(staged.responseHash, observation.responseHash);
      process.kill(process.pid, 'SIGKILL');
    },
  });
  await runtime.invoke(worker, { ...binding, step: 'review-scheduler', invocationId: 'provider-review', adapterRequestId: 'single-dispatch', prompt });
  assert.fail('The worker should have been terminated before committing the action result');
}

async function recover() {
  const { db, policy, control } = open();
  try {
    const admin = policy.bindActor(adminId);
    const { tasks, actions, evidence, runtimeReceipts } = control;
    const crashed = tasks.getTask(admin, { taskId });
    const [pending, extra] = actions.recoveryBlockers(taskId);
    assert.equal(extra, undefined);
    assert.equal(pending?.state, 'unknown');
    const host = createCompanyHost({ tasks, resolveRoute: () => route,
      bindWorker: ({ agentId, ...binding }) => policy.bindActor(agentId, binding),
      executeTask() { assert.fail('Recovery should invoke the resume callback'); },
      resumeTask({ worker, task, binding, recovery }) {
        assert.equal(recovery.snapshot.recoveryRef, 'review:before-provider-call');
        assert.equal(recovery.currentLedger.pendingCalls.length, 0);
        assert.ok(binding.fence > pending.fence);
        const recovered = runtimeReceipts.read(worker, { ...scope, dispatchId: pending.dispatchId });
        assert.equal(hash(recovered.text), recovered.responseHash);
        assert.equal(recovered.responseHash, result.observation.observedResult.responseHash);
        assert.equal(recovered.report.model, model);
        const artifactRefs = [`sha256:${recovered.responseHash}`];
        evidence.record(admin, { binding: { kind: 'artifact_manifest', ...scope, attemptId: binding.attemptId,
          fence: binding.fence, taskRevision: task.revision, manifestHash: sha256EvidenceValue(artifactRefs) },
          files: [{ name: 'response.txt', content: recovered.text }] });
        return { artifactRefs };
      },
    });
    const input = { ...scope, expectedRevision: crashed.revision, nextAgentId: nextWorker };
    await assert.rejects(host.resumeOnce(admin, input), { code: 'RECONCILIATION_REQUIRED' });
    const result = runtimeReceipts.reconcile(admin, { ...scope, dispatchId: pending.dispatchId });
    assert.equal(result.state, 'succeeded');
    const resumed = await host.resumeOnce(admin, input);
    assert.equal(resumed.status, 'waiting_review');
    const waiting = tasks.getTask(admin, { taskId });
    const acceptance = evidence.record(admin, { binding: { kind: 'gate', ...scope, taskRevision: waiting.revision,
      attemptId: waiting.current_attempt_id, gate: 'acceptance', decision: 'approved' },
      files: [{ name: 'drill.txt', content: 'Recovered and verified the staged response without resending the provider request.' }] });
    const done = tasks.decideGate(admin, { taskId, expectedRevision: waiting.revision, gate: 'acceptance',
      decision: 'approved', evidenceRef: acceptance.evidenceRef });
    assert.equal(done.state, 'completed');
    const dispatchCount = tasks.listEvents(admin, { taskId }).filter(event => event.type === 'action.dispatched').length;
    assert.equal(dispatchCount, 1);
    console.log(JSON.stringify({ directory, taskId, model, state: done.state, dispatchCount,
      dispatchId: pending.dispatchId, firstFence: pending.fence, recoveredAttempt: resumed.attemptId,
      responseHash: result.observation.observedResult.responseHash }));
  } finally { db.close(); }
}

if (workerPhase) {
  await runWorker();
} else {
  assert.equal(execFileSync(binary, ['--version'], { cwd: directory, encoding: 'utf8', timeout: 5_000 }).trim(), 'opencode v2.3.2');
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), model, '--worker', directory], {
    cwd: directory, encoding: 'utf8', timeout: 90_000, maxBuffer: 256 * 1024,
  });
  if (child.signal !== 'SIGKILL') {
    const code = child.stderr?.match(/code: '([a-zA-Z0-9_.-]{1,80})'/g)?.at(-1) ?? child.error?.code ?? 'unknown';
    throw new Error(`Worker did not reach the interruption point (${code}). Evidence directory ${directory}`);
  }
  await recover();
}
