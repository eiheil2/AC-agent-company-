import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createRuntimeInvocationService } from '../src/ac-runtime-invocation.mjs';
import { sha256ActionObservation } from '../src/ac-evidence.mjs';
import { hash } from '../src/core.mjs';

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
const parentTaskId = 'scheduler-review';
const parentId = 'project-review-lead';
const workerId = 'local-runtime';
const reason = 'Project text-only runtime pilot';
const prompt = 'For the AC Agent Company project, write one short acceptance criterion for a SQLite scheduler that uses persisted leases and monotonic fencing. Answer in one sentence. Do not call tools.';
const runtimeId = 'opencode-cli';
let eventReport;
let receiptEvidenceRef;
let reviewedText;
const acceptance = { kind: 'acceptance', id: 'scheduler-criteria', version: 1, sha256: hash(prompt) };

try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const { policy, control } = createManagedCompany(db, {
    verifyCapabilityCeiling({ request }) {
      return request.intent.targetScope === `runtime:opencode:${model}` && request.args.model === model &&
        request.intent.logicalAction === 'runtime.text:review-scheduler' && request.intent.taskId === taskId;
    },
    verifyDelegation: ({ delegation }) => delegation.parent.task_id === parentTaskId && delegation.objective === prompt,
    verifyResult: ({ result }) => result.bounded_summary === reviewedText && result.action_receipt_refs.length === 1,
    inspectReference: ({ ref, actor }) => ({ allowed: [workerId, parentId].includes(actor.principal_id) &&
      ((ref.kind === acceptance.kind && ref.id === acceptance.id && ref.sha256 === acceptance.sha256) ||
      (ref.kind === 'action_receipt' && ref.id === 'runtime-receipt' && receiptEvidenceRef && ref.sha256 === hash(receiptEvidenceRef))), taint_labels: [] }),
    verifyUsage: ({ usage }) => usage.evidenceRef === receiptEvidenceRef && usage.invocationId === 'live-review' && usage.category === 'model',
  });
  policy.bootstrapAdmin({ principalId: 'pilot-controller', reason });
  const admin = policy.bindActor('pilot-controller');
  policy.createProject(admin, { projectId, reason });
  for (const principalId of [workerId, parentId]) {
    policy.registerPrincipal(admin, { principalId, kind: 'agent', reason });
    policy.setMembership(admin, { projectId, principalId, active: true, reason });
  }
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant(admin.principal_id, 'tasks', ['create', 'read', 'schedule', 'lease', 'attempt_config']);
  grant(admin.principal_id, 'evidence', ['record']);
  grant(workerId, 'tasks', ['read', 'start']);
  grant(workerId, 'actions', ['createIntent', 'dispatch', 'recordResult']);
  grant(workerId, 'evidence', ['reattest']);
  grant(parentId, 'collaboration', ['delegation_create', 'delegation_read', 'result_deliver', 'result_read']);
  grant(workerId, 'collaboration', ['delegation_deliver', 'delegation_read', 'result_submit']);
  grant(admin.principal_id, 'usage', ['recordUsage', 'getReport']);
  control.tasks.createTask(admin, { taskId: parentTaskId, projectId, assigneeAgentId: parentId, objective: 'Review persistent scheduling',
    acceptanceRef: 'runtime-review-fixture', configVersion: 1, capabilityCeilingRef: 'fixed-text-only', memoryMode: 'no_memory' });
  const parent = policy.bindActor(parentId, { taskId: parentTaskId });
  const task = control.tasks.createTask(admin, { taskId, projectId, parentTaskId, assigneeAgentId: workerId, objective: reason,
    acceptanceRef: 'runtime-review-fixture', configVersion: 1, capabilityCeilingRef: 'fixed-text-only', memoryMode: 'no_memory' });
  const delegation = control.collaboration.createDelegation(parent, {
    project_id: projectId, child: { principal_id: workerId, task_id: taskId }, objective: prompt, acceptance_ref: acceptance,
    capability_ceiling: ['text-inference'], memory_mode: 'no_memory', allowed_tool_scopes: [], dependency_revision: task.revision,
    required_gates: [], budget: { max_tokens: 32_768, max_wall_ms: 120_000, max_cost_micros: 0 },
    deadline: Date.now() + 120_000, idempotency_key: 'scheduler-review-delegation',
  });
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
      receiptEvidenceRef = control.evidence.record(admin, { binding: { kind: 'action', projectId, taskId, attemptId: binding.attemptId, fence: binding.fence,
        intentId: intent.intentId, dispatchId: ticket.dispatchId, observationHash: sha256ActionObservation({ state: 'succeeded',
          observedResult: observation, verificationMethod: 'trusted_runtime_adapter' }) },
        files: [{ name: 'runtime-report.json', content: JSON.stringify(eventReport) }] }).evidenceRef;
      return receiptEvidenceRef;
    },
  });
  const result = await service.invoke(worker, { ...binding, step: 'review-scheduler', invocationId: 'live-review', adapterRequestId: 'single-send', prompt });
  assert.equal(result.state, 'observed');
  assert.equal(control.actions.recoveryBlockers(taskId).length, 0);
  reviewedText = result.result.text.trim();
  const recent = control.tasks.getTask(worker, { taskId });
  const packet = control.collaboration.submitResult(worker, { delegation_id: delegation.delegation_id,
    child_task_revision: recent.revision, attempt_id: binding.attemptId, outcome: 'completed', bounded_summary: reviewedText,
    action_receipt_refs: [{ kind: 'action_receipt', id: 'runtime-receipt', version: 1, sha256: hash(receiptEvidenceRef) }],
    idempotency_key: 'scheduler-review-return',
  });
  const returned = control.collaboration.getResult(parent, { result_id: packet.result_id });
  assert.equal(returned.bounded_summary, reviewedText);
  assert.equal(returned.content_is_untrusted_data, true);
  assert.equal(Object.hasOwn(returned, 'transcript'), false);
  assert.equal(control.tasks.getTask(worker, { taskId }).revision, recent.revision);
  const usage = result.result.usage;
  const cost = result.result.cost === 0 ? { currency: 'USD', micros: 0 } : null;
  control.usage.recordUsage(admin, { usageId: result.dispatchId, projectId, rootTaskId: parentTaskId,
    taskId, attemptId: binding.attemptId, invocationId: 'live-review', category: 'model', source: 'official_usage',
    cost, evidenceRef: receiptEvidenceRef, metrics: { input_tokens: usage?.input ?? null,
      output_tokens: usage?.output ?? null, reasoning_tokens: usage?.reasoning ?? null,
      cache_read_tokens: usage?.cache?.read ?? null, cache_write_tokens: usage?.cache?.write ?? null },
  });
  const report = control.usage.getReport(admin, { projectId, rootTaskId: parentTaskId });
  assert.equal(report.groups[0].contributor, 'child');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  console.log(JSON.stringify({ directory, taskId, parentTaskId, model, dispatchId: result.dispatchId, state: result.state,
    cost: result.result.cost, usage, resultId: returned.result_id, contributor: report.groups[0].contributor, review: returned.bounded_summary }));
} finally {
  db.close();
}
