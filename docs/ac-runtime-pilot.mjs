import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createRuntimeInvocationService } from '../src/ac-runtime-invocation.mjs';
import { sha256ActionObservation } from '../src/ac-evidence.mjs';

const routes = new Set(['agentrouter/gpt-6.2-astra', 'agentrouter/gpt-6.2-sol', 'xingchi/gpt-6.1-sol']);
const model = process.argv[2];
const configured = process.env.AC_PROJECT_OPENCODE_BIN;
if (!routes.has(model) || !isAbsolute(configured ?? '')) {
  throw new Error('Supply one of the project-approved route IDs and an absolute AC_PROJECT_OPENCODE_BIN');
}
const binary = realpathSync(configured);
const directory = mkdtempSync(join(tmpdir(), 'ac-runtime-pilot-'));
const version = execFileSync(binary, ['--version'], { cwd: directory, encoding: 'utf8', timeout: 5_000 }).trim();
assert.equal(version, 'opencode v2.3.2');
const db = new DatabaseSync(join(directory, 'ac.db'));
const projectId = 'agent-company';
const taskId = 'runtime-review';
const workerId = 'local-runtime';
const reason = 'Project text-only runtime pilot';
const prompt = 'For the AC Agent Company project, write one short acceptance criterion for a SQLite scheduler that uses persisted leases and monotonic fencing. Answer in one sentence. Do not call tools.';
const runtimeId = 'opencode-cli';
let eventReport;

try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const { policy, control } = createManagedCompany(db, { verifyCapabilityCeiling({ request }) {
    return request.intent.targetScope === `runtime:opencode:${model}` && request.args.model === model &&
      request.intent.logicalAction === 'runtime.text:review-scheduler' && request.intent.taskId === taskId;
  } });
  policy.bootstrapAdmin({ principalId: 'pilot-controller', reason });
  const admin = policy.bindActor('pilot-controller');
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: workerId, kind: 'agent', reason });
  policy.setMembership(admin, { projectId, principalId: workerId, active: true, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant(admin.principal_id, 'tasks', ['create', 'read', 'schedule', 'lease', 'attempt_config']);
  grant(admin.principal_id, 'evidence', ['record']);
  grant(workerId, 'tasks', ['read', 'start']);
  grant(workerId, 'actions', ['createIntent', 'dispatch', 'recordResult']);
  grant(workerId, 'evidence', ['reattest']);
  const task = control.tasks.createTask(admin, { taskId, projectId, assigneeAgentId: workerId, objective: reason,
    acceptanceRef: 'runtime-review-fixture', configVersion: 1, capabilityCeilingRef: 'fixed-text-only', memoryMode: 'no_memory' });
  const ready = control.tasks.refreshReadiness(admin, { taskId, expectedRevision: task.revision });
  const leased = control.tasks.lease(admin, { taskId, expectedRevision: ready.revision, runtimeId, adapterVersion: '2.3.2', leaseMs: 120_000 });
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const worker = policy.bindActor(workerId, binding);
  control.tasks.start(worker, { ...binding, expectedRevision: leased.task.revision });
  const service = createRuntimeInvocationService(control, {
    getPolicyEpoch: policy.getEpoch,
    resolveAdapter: () => ({ route: { runtimeId, adapterVersion: '2.3.2', provider: 'opencode', model }, adapter: {
      sendTask({ model: selectedModel, prompt: text }) {
        const config = JSON.stringify({ permissions: [{ action: '*', resource: '*', effect: 'deny' }],
          policies: [{ action: 'tool.use', resource: '*', effect: 'deny' }] });
        const run = spawnSync(binary, ['run', '--standalone', '--archived', '--format', 'json', '--agent', 'title',
          '--model', selectedModel, '--', text], { cwd: directory, encoding: 'utf8', timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
          env: { ...process.env, OPENCODE_CONFIG_CONTENT: config, OPENCODE_DISABLE_AUTOUPDATE: 'true' } });
        const events = (run.stdout ?? '').trim().split('\n').filter(Boolean).map(JSON.parse);
        if (run.status !== 0 || events.some(item => !['step_start', 'step_finish', 'text', 'reasoning'].includes(item.type))) {
          const type = events.find(item => item.type === 'error')?.error?.type ?? 'unavailable';
          throw Object.assign(new Error('OpenCode did not yield a verified text response'), { code: type });
        }
        const value = events.filter(item => item.type === 'text').map(item => item.part?.text ?? '').join('\n');
        assert.ok(value.trim());
        const finish = events.findLast(item => item.type === 'step_finish')?.part;
        eventReport = { model, events: events.map(item => item.type), exitCode: run.status, usage: finish?.tokens ?? null, cost: finish?.cost ?? null };
        return { model: selectedModel, text: value, usage: eventReport.usage, cost: eventReport.cost };
      },
    } }),
    attestReceipt({ ticket, intent, observation }) {
      return control.evidence.record(admin, { binding: { kind: 'action', projectId, taskId, attemptId: binding.attemptId, fence: binding.fence,
        intentId: intent.intentId, dispatchId: ticket.dispatchId, observationHash: sha256ActionObservation({ state: 'succeeded',
          observedResult: observation, verificationMethod: 'trusted_runtime_adapter' }) },
        files: [{ name: 'runtime-report.json', content: JSON.stringify(eventReport) }] }).evidenceRef;
    },
  });
  const result = await service.invoke(worker, { ...binding, step: 'review-scheduler', invocationId: 'live-review', adapterRequestId: 'single-send', prompt });
  assert.equal(result.state, 'observed');
  assert.equal(control.actions.recoveryBlockers(taskId).length, 0);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  console.log(JSON.stringify({ directory, taskId, model, dispatchId: result.dispatchId, state: result.state,
    cost: result.result.cost, usage: result.result.usage, review: result.result.text }));
} finally {
  db.close();
}
