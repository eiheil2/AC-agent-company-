import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCompanyControl } from '../src/ac-company.mjs';
import { sha256ActionObservation } from '../src/ac-evidence.mjs';
import { hash } from '../src/core.mjs';

const companyModule = new URL('../src/ac-company.mjs', import.meta.url).href;
const evidenceModule = new URL('../src/ac-evidence.mjs', import.meta.url).href;
const source = `
  import { lstatSync, writeFileSync } from 'node:fs';
  import { DatabaseSync } from 'node:sqlite';
  import { createCompanyControl } from ${JSON.stringify(companyModule)};
  import { sha256EvidenceValue } from ${JSON.stringify(evidenceModule)};
  const [, database, reportFile] = process.argv;
  const db = new DatabaseSync(database);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
  const host = { principal_id: 'local-host' };
  const worker = { principal_id: 'report-worker', agentId: 'report-worker' };
  const control = createCompanyControl(db, { clock: () => 100,
    authorize: ({ actor, action }) => action === 'assignee_eligible' || actor === host || actor === worker });
  const { tasks, evidence, actions } = control;
  const taskId = 'project-report';
  const projectId = 'ac-project';
  const created = tasks.createTask(host, { taskId, projectId, assigneeAgentId: worker.agentId, objective: 'Write the project report',
    acceptanceRef: 'report-format', configVersion: 1, capabilityCeilingRef: 'local-scratch-report' });
  const ready = tasks.refreshReadiness(host, { taskId, expectedRevision: created.revision });
  const leased = tasks.lease(host, { taskId, expectedRevision: ready.revision, runtimeId: 'local-report', adapterVersion: '1', leaseMs: 50 });
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const running = tasks.start(worker, { ...binding, expectedRevision: leased.task.revision });
  const args = { reportName: 'project-recovery.txt' };
  const intent = actions.createIntent({ projectId, taskId, actor: worker, logicalAction: 'write-report', targetScope: 'local-scratch',
    args, risk: 'normal', requiredApproval: false, policyEpoch: 1 });
  const checkpointInput = { ...binding, expectedRevision: running.revision, eventWatermark: tasks.getTask(host, { taskId }).event_watermark,
    recoveryRef: 'report-stage:before-delivery' };
  const prepared = tasks.prepareExecutionCheckpoint(worker, checkpointInput);
  evidence.record(host, { binding: { kind: 'execution_checkpoint', projectId, taskId, attemptId: binding.attemptId,
    eventWatermark: checkpointInput.eventWatermark, checkpointHash: sha256EvidenceValue(prepared.snapshot) },
    files: [{ name: 'state.txt', content: 'The report has not reached the delivery directory.' }] });
  tasks.saveExecutionCheckpoint(worker, { ...checkpointInput, checkpointHash: prepared.checkpointHash });
  actions.dispatch({ ...binding, actor: worker, intentId: intent.intentId, args, invocationId: 'report-invocation', adapterRequestId: 'report-dispatch' });
  writeFileSync(reportFile, 'AC recovery drill\\n', { mode: 0o600, flag: 'wx', flush: true });
  if (!lstatSync(reportFile).isFile()) throw Error('The report is not a regular file');
  process.kill(process.pid, 'SIGKILL');
`;

test('a fresh process cannot resume a crashed report task until it verifies the real output', { timeout: 20_000 }, t => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-report-crash-'));
  const dbPath = join(directory, 'ac.db');
  const reportFile = join(directory, 'project-recovery.txt');
  let db;
  t.after(() => {
    db?.close();
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true, force: true });
  });
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', source, dbPath, reportFile], {
    encoding: 'utf8', timeout: 10_000,
  });
  assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
  const host = { principal_id: 'local-host' };
  const nextWorker = { principal_id: 'replacement-worker', agentId: 'replacement-worker' };
  const taskId = 'project-report';
  const projectId = 'ac-project';
  db = new DatabaseSync(dbPath);
  const { tasks, actions, evidence } = createCompanyControl(db, { clock: () => 150,
    authorize: ({ actor, action }) => action === 'assignee_eligible' || actor === host || actor === nextWorker });
  const initialTask = tasks.getTask(host, { taskId });
  const takeover = () => tasks.lease(host, { taskId, expectedRevision: initialTask.revision,
    runtimeId: 'local-report', adapterVersion: '1', nextAgentId: nextWorker.agentId });
  assert.throws(takeover, { code: 'RECONCILIATION_REQUIRED' });
  const [unresolved] = actions.recoveryBlockers(taskId);
  assert.equal(unresolved.state, 'unknown');
  const report = readFileSync(reportFile);
  assert.deepEqual(report, Buffer.from('AC recovery drill\n'));
  const observedResult = { sha256: hash(report) };
  const verificationMethod = 'local_file_readback';
  const proof = evidence.record(host, { binding: { kind: 'action', projectId, taskId,
    attemptId: unresolved.attemptId, fence: unresolved.fence, intentId: unresolved.intentId, dispatchId: unresolved.dispatchId,
    observationHash: sha256ActionObservation({ state: 'succeeded', observedResult, verificationMethod }) },
    files: [{ name: 'project-recovery.txt', content: report }] });
  actions.recordResult({ actor: host, dispatchId: unresolved.dispatchId, outcome: 'succeeded',
    observedResult, evidenceRef: proof.evidenceRef, verificationMethod });
  const leased = takeover();
  const binding = { taskId, attemptId: leased.attempt.attempt_id, fence: leased.attempt.fence };
  const handoff = tasks.readHandoffCheckpoint(nextWorker, binding);
  assert.equal(handoff.snapshot.recoveryRef, 'report-stage:before-delivery');
  assert.equal(handoff.currentLedger.pendingCalls.length, 0);
  assert.equal(tasks.start(nextWorker, { ...binding, expectedRevision: leased.task.revision }).state, 'running');
  assert.equal(tasks.listEvents(host, { taskId }).filter(event => event.type === 'action.dispatched').length, 1);
  assert.equal(actions.getIntent(unresolved.intentId).state, 'succeeded');
});
