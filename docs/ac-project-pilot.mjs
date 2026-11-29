import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createManagedCompany } from '../src/ac-company.mjs';
import { sha256EvidenceValue } from '../src/ac-evidence.mjs';
import { createCompanyHost } from '../src/ac-host.mjs';
import { OperationalStore } from '../src/operations.mjs';

// This project-specific pilot runs a fixed local test suite and stores evidence in a new directory.
// Roles below identify steps inside the pilot process. They are not authenticated DSH identities.
const directory = mkdtempSync(join(tmpdir(), 'ac-project-pilot-'));
const db = new DatabaseSync(join(directory, 'ac.db'));
const memoryStore = new OperationalStore({ directory: join(directory, 'memory') });
const evidencePath = join(directory, 'memory-plugin.tap');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const projectId = 'agent-company';
const taskId = 'ac-memory-regression';
const controllerId = 'project-controller';
const workerId = 'local-test-runner';
const reviewerId = 'test-report-verifier';
const reason = 'Fixed local AC project pilot';

try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const { policy, control } = createManagedCompany(db, { memoryStore });
  policy.bootstrapAdmin({ principalId: controllerId, reason });
  const controller = policy.bindActor(controllerId);
  policy.createProject(controller, { projectId, reason });
  policy.registerPrincipal(controller, { principalId: workerId, kind: 'agent', reason });
  policy.registerPrincipal(controller, { principalId: reviewerId, kind: 'human', accountRole: 'user', reason });
  for (const principalId of [workerId, reviewerId]) policy.setMembership(controller, { projectId, principalId, active: true, reason });
  function grant(principalId, domain, actions) {
    for (const action of actions) policy.setGrant(controller, { projectId, principalId, domain, action, allow: true, reason });
  }
  grant(controllerId, 'tasks', ['create', 'schedule', 'read', 'lease', 'attempt_config', 'events', 'scan_due', 'set_schedule']);
  grant(controllerId, 'evidence', ['record']);
  grant(controllerId, 'console', ['listTasks', 'readTask', 'readActions']);
  grant(workerId, 'tasks', ['start', 'submit']);
  grant(workerId, 'memory', ['memory:remember', 'memory:get']);
  const memoryScope = `task:${taskId}`;
  const capabilities = ['read', 'write'];
  memoryStore.registerPrincipal({ id: workerId, kind: 'agent' });
  memoryStore.grant({ principal_id: workerId, scope: memoryScope, actions: capabilities });
  memoryStore.configureTask({ task_id: taskId, project_id: projectId, principal_id: workerId, mode: 'isolated',
    read_scopes: [memoryScope], write_scope: memoryScope, capabilities });
  grant(workerId, 'presets', ['modelContext']);
  grant(workerId, 'evidence', ['reattest']);
  grant(reviewerId, 'tasks', ['gate:acceptance']);
  grant(reviewerId, 'evidence', ['record', 'reattest']);
  const reviewer = policy.bindActor(reviewerId);
  const presetId = 'ac-project-tests';
  const roleId = 'test-runner';
  control.presets.createPreset(controller, { presetId, captainRoleId: roleId,
    roles: [{ roleId, prompt: 'Run the fixed local memory plugin test suite.' }],
    ui: { label: 'AC project validation', notes: 'Kept outside model input' } });
  control.presets.bindLocalRoute(controller, { presetId, roleId, version: 1,
    route: { runtimeId: 'local-node', provider: 'local', model: 'none', adapterVersion: '1' } });
  const readTask = () => control.tasks.getTask(controller, { taskId });
  const latest = () => ({ taskId, expectedRevision: readTask().revision });
  control.tasks.createTask(controller, { taskId, projectId, assigneeAgentId: workerId,
    objective: 'Run the memory plugin regression suite for AC', acceptanceRef: 'tap-all-pass-v1', configVersion: 1,
    capabilityCeilingRef: 'fixed-local-test-command', memoryMode: 'isolated' });
  let report;
  const host = createCompanyHost({
    tasks: control.tasks,
    resolveRoute: () => ({ presetId, roleId, runtimeId: 'local-node', adapterVersion: '1', leaseMs: 180_000 }),
    bindWorker: ({ agentId, ...binding }) => policy.bindActor(agentId, binding),
    maxExecutionMs: 125_000,
    async executeTask({ worker, binding, signal }) {
      const context = control.modelContext(worker, binding);
      assert.deepEqual(Object.keys(context), ['prompts', 'defaultSkills', 'taintLabels']);
      const { stdout } = await promisify(execFile)(process.execPath,
        ['--test', '--test-reporter=tap', 'test/plugin.test.mjs', 'test/ac-child-memory.test.mjs'],
        { encoding: 'utf8', timeout: 120_000, maxBuffer: 2 * 1024 * 1024, signal });
      writeFileSync(evidencePath, stdout, { mode: 0o600, flag: 'wx' });
      const count = Number(stdout.match(/^# tests (\d+)$/m)?.[1]);
      const passed = Number(stdout.match(/^# pass (\d+)$/m)?.[1]);
      assert.ok(Number.isInteger(count) && count > 0 && passed === count && /^# fail 0$/m.test(stdout));
      const reportBytes = readFileSync(evidencePath);
      const artifactRefs = [`sha256:${sha256(reportBytes)}`];
      const resultMemory = control.memory.call(worker, { ...binding, family: 'memory', action: 'remember', payload: {
        title: 'AC 记忆插件回归结果', content: `${passed}/${count} tests passed. Report ${artifactRefs[0]}.`,
        idempotency_key: 'memory-regression-report-v1', reason: 'Keep a task-scoped observation for independent review',
      } }).result;
      assert.equal(resultMemory.state, 'candidate');
      const candidate = control.memory.call(worker, { ...binding, family: 'memory', action: 'get', payload: {
        memory_id: resultMemory.memory_id, revision: resultMemory.revision, include_candidate: true,
      } }).result;
      assert.equal(candidate.memory_id, resultMemory.memory_id);
      const files = [{ name: 'memory-plugin.tap', content: reportBytes }];
      control.evidence.record(controller, { files, binding: { kind: 'artifact_manifest', projectId, taskId, attemptId: binding.attemptId,
        fence: binding.fence, taskRevision: readTask().revision, manifestHash: sha256EvidenceValue(artifactRefs) } });
      report = { files, worker, count, passed, memoryCandidateState: resultMemory.state };
      return { artifactRefs };
    },
  });
  const supervised = await host.runOnce(controller, { projectId });
  assert.equal(supervised.status, 'waiting_review');
  const { files, worker, count, passed, memoryCandidateState } = report;
  const attemptId = supervised.attemptId;
  const { evidenceRef } = control.evidence.record(reviewer, { files, binding: { kind: 'gate', projectId, taskId, attemptId,
    taskRevision: readTask().revision, gate: 'acceptance', decision: 'approved' } });
  assert.throws(() => control.tasks.decideGate(worker, { ...latest(), gate: 'acceptance', decision: 'approved', evidenceRef }), { code: 'DENIED' });
  const result = control.tasks.decideGate(reviewer, { ...latest(), gate: 'acceptance', decision: 'approved', evidenceRef });
  assert.equal(result.state, 'completed');
  const taskEvents = control.tasks.listEvents(controller, { taskId }).map(event => event.type);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  console.log(JSON.stringify({ directory, evidencePath, evidenceRef, taskId, state: result.state, count, passed,
    memoryCandidateState, taskEvents }));
} finally {
  memoryStore.close();
  db.close();
}
