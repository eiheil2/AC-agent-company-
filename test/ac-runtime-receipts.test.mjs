import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCompanyControl } from '../src/ac-company.mjs';
import { sha256ActionObservation } from '../src/ac-evidence.mjs';
import { hash } from '../src/core.mjs';

const operator = { principal_id: 'operator' };
const worker = { principal_id: 'worker', agentId: 'worker' };
const scope = { projectId: 'example', taskId: 'review' };
const text = 'Recovered project review.\n保留原文。';
const report = { provider: 'fixture', model: 'text', usage: { input: 12, output: 5 } };
const verificationMethod = 'trusted_runtime_adapter';

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'ac-runtime-receipts-'));
  let db;
  let control;
  const revoked = new Set();
  function close() {
    db?.close();
    db = undefined;
  }
  function open() {
    close();
    db = new DatabaseSync(join(directory, 'control.db'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    control = createCompanyControl(db, {
      clock: () => 100,
      authorize: ({ domain, action, operation, actor }) => {
        if (domain === 'tasks' && action === 'assignee_eligible') return true;
        if (domain === 'runtime_receipts' || domain === 'evidence') {
          if (domain === 'runtime_receipts' && action === 'reconcile') assert.equal(db.isTransaction, true);
          return actor === operator && !revoked.has(`${domain}/${operation ?? action}`);
        }
        return actor === operator || actor === worker;
      },
    });
  }
  t.after(() => {
    close();
    assert.equal(realpathSync(directory), directory);
    rmSync(directory, { recursive: true });
  });
  open();

  const created = control.tasks.createTask(operator, { ...scope, assigneeAgentId: worker.agentId,
    objective: 'Review the project', acceptanceRef: 'criteria:1', configVersion: 1, capabilityCeilingRef: 'text:1' });
  const ready = control.tasks.refreshReadiness(operator, { taskId: scope.taskId, expectedRevision: created.revision });
  const { attempt, task } = control.tasks.lease(operator, { taskId: scope.taskId, expectedRevision: ready.revision,
    runtimeId: 'fixture', adapterVersion: '1' });
  const binding = { taskId: scope.taskId, attemptId: attempt.attempt_id, fence: attempt.fence };
  control.tasks.start(worker, { ...binding, expectedRevision: task.revision });

  function dispatch(logicalAction = 'runtime.text:review') {
    const args = { model: 'text', requestHash: hash(logicalAction) };
    const { intentId } = control.actions.createIntent({ ...scope, actor: worker, logicalAction, targetScope: 'runtime:fixture:text',
      args, risk: 'normal', requiredApproval: false, policyEpoch: 1 });
    const ticket = control.actions.dispatch({ ...binding, actor: worker, intentId, args,
      invocationId: `call-${logicalAction}`, adapterRequestId: `request-${logicalAction}` });
    return { ...scope, dispatchId: ticket.dispatchId };
  }
  function observationCount(dispatchId) {
    return db.prepare('SELECT COUNT(*) AS count FROM ac_action_observations WHERE dispatch_id=?').get(dispatchId).count;
  }
  return { get db() { return db; }, get control() { return control; }, open, revoked, dispatch, observationCount };
}

function proofBinding(dispatch, responseHash) {
  return { kind: 'action', ...scope, dispatchId: dispatch.dispatchId, intentId: dispatch.intentId,
    attemptId: dispatch.attemptId, fence: dispatch.fence,
    observationHash: sha256ActionObservation({ state: 'succeeded', providerOperationId: dispatch.providerOperationId,
      observedResult: { responseHash }, verificationMethod }) };
}

test('staged response survives reopening and reconciliation records exactly one outcome', t => {
  const f = fixture(t);
  const coordinates = f.dispatch();
  const { dispatchId } = coordinates;
  const staged = f.control.runtimeReceipts.stage(operator, { ...coordinates, text, report });
  assert.equal(staged.responseHash, hash(text));
  assert.equal(f.control.actions.getDispatch(dispatchId).state, 'unknown');
  assert.equal(f.control.actions.recoveryBlockers(scope.taskId)[0].dispatchId, dispatchId);
  assert.equal(f.observationCount(dispatchId), 0);

  f.open();
  const { actions, evidence, runtimeReceipts, tasks } = f.control;
  assert.equal(actions.getDispatch(dispatchId).state, 'unknown');
  const duplicate = runtimeReceipts.stage(operator, { ...coordinates, text,
    report: { usage: { output: 5, input: 12 }, model: 'text', provider: 'fixture' } });
  assert.deepEqual(duplicate, staged);
  const stored = evidence.read(operator, { evidenceRef: staged.evidenceRef,
    binding: proofBinding(actions.getDispatch(dispatchId), staged.responseHash), includeContent: true });
  const files = Object.fromEntries(stored.files.map(file => [file.name, file.content]));
  assert.deepEqual(Object.keys(files).sort(), ['response.txt', 'runtime-report.json']);
  assert.equal(files['response.txt'], text);
  assert.deepEqual(JSON.parse(files['runtime-report.json']), report);

  const reconciled = runtimeReceipts.reconcile(operator, coordinates);
  assert.equal(reconciled.state, 'succeeded');
  assert.equal(reconciled.observation.evidenceRef, staged.evidenceRef);
  assert.deepEqual({ ...reconciled.observation.observedResult }, { responseHash: staged.responseHash });
  assert.deepEqual(runtimeReceipts.reconcile(operator, coordinates), reconciled);
  const recovered = runtimeReceipts.read(operator, coordinates);
  assert.equal(recovered.text, text);
  assert.deepEqual(recovered.report, report);
  assert.equal(recovered.evidenceRef, staged.evidenceRef);
  assert.equal(recovered.responseHash, staged.responseHash);
  assert.deepEqual(actions.recoveryBlockers(scope.taskId), []);
  assert.equal(f.observationCount(dispatchId), 1);
  const results = tasks.listEvents(operator, { taskId: scope.taskId }).filter(event => event.type === 'action.result_recorded');
  assert.equal(results.length, 1);
  assert.equal(results[0].details.dispatchId, dispatchId);
});

test('staging rolls back denied evidence and rejects conflicting content or dispatch scope', t => {
  const f = fixture(t);
  const coordinates = f.dispatch();
  const otherAction = f.dispatch('local.file:review');
  const { evidence, actions, runtimeReceipts } = f.control;
  const input = { ...coordinates, text, report };
  assert.throws(() => runtimeReceipts.stage(worker, input), { code: 'DENIED' });
  assert.throws(() => runtimeReceipts.stage(operator, { ...input, taskId: 'other-task' }));
  assert.throws(() => runtimeReceipts.stage(operator, { ...otherAction, text, report }), { code: 'RUNTIME_RECEIPT_UNAVAILABLE' });
  f.revoked.add('evidence/record');
  assert.throws(() => runtimeReceipts.stage(operator, input), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_evidence').get().count, 0);
  f.revoked.delete('evidence/record');

  f.db.exec(`CREATE TEMP TRIGGER reject_receipt_insert BEFORE INSERT ON main.ac_runtime_receipt
    BEGIN SELECT RAISE(ABORT,'fixture receipt insert failed'); END`);
  assert.throws(() => runtimeReceipts.stage(operator, input), /fixture receipt insert failed/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_evidence').get().count, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM ac_evidence_file').get().count, 0);
  f.db.exec('DROP TRIGGER temp.reject_receipt_insert');

  const staged = runtimeReceipts.stage(operator, input);
  assert.throws(() => runtimeReceipts.stage(operator, { ...input, text: `${text}correction` }), { code: 'CONFLICT' });
  assert.throws(() => runtimeReceipts.stage(operator, { ...input, report: { ...report, model: 'different' } }), { code: 'CONFLICT' });
  f.revoked.add('evidence/read');
  assert.throws(() => runtimeReceipts.read(operator, coordinates), { code: 'EVIDENCE_UNAVAILABLE' });
  f.revoked.delete('evidence/read');
  assert.equal(runtimeReceipts.read(operator, coordinates).text, text);
  assert.equal(evidence.read(operator, { evidenceRef: staged.evidenceRef,
    binding: proofBinding(actions.getDispatch(coordinates.dispatchId), staged.responseHash) }).files.length, 2);
  assert.equal(f.observationCount(coordinates.dispatchId), 0);
});

test('reconciliation rechecks receipt and evidence permissions and refuses substitute proof', t => {
  const f = fixture(t);
  const coordinates = f.dispatch();
  const other = f.dispatch('runtime.text:other');
  const { dispatchId } = coordinates;
  const { actions, evidence, runtimeReceipts } = f.control;
  const staged = runtimeReceipts.stage(operator, { ...coordinates, text, report });
  const otherProof = runtimeReceipts.stage(operator, { ...other, text, report });
  const result = { actor: operator, dispatchId, outcome: 'succeeded', verificationMethod, observedResult: { responseHash: hash(text) } };
  assert.throws(() => actions.recordResult({ ...result, evidenceRef: otherProof.evidenceRef }), { code: 'ACTION_EVIDENCE_UNVERIFIED' });
  assert.throws(() => actions.recordResult({ ...result, evidenceRef: staged.evidenceRef,
    observedResult: { responseHash: hash('replacement') } }), { code: 'ACTION_EVIDENCE_UNVERIFIED' });

  f.revoked.add('runtime_receipts/reconcile');
  assert.throws(() => runtimeReceipts.reconcile(operator, coordinates), { code: 'DENIED' });
  f.revoked.delete('runtime_receipts/reconcile');
  f.revoked.add('evidence/reattest');
  assert.throws(() => runtimeReceipts.reconcile(operator, coordinates), { code: 'RUNTIME_RECEIPT_UNAVAILABLE' });
  f.revoked.delete('evidence/reattest');
  assert.equal(f.observationCount(dispatchId), 0);

  const binding = proofBinding(actions.getDispatch(dispatchId), staged.responseHash);
  const alternate = evidence.record(operator, { binding, files: [{ name: 'alternate.txt', content: 'Separate evidence' }] });
  evidence.revoke(operator, { evidenceRef: staged.evidenceRef, binding, reason: 'Withdraw staged receipt' });
  assert.equal(evidence.reattest(operator, { evidenceRef: alternate.evidenceRef, binding }), true);
  assert.throws(() => runtimeReceipts.stage(operator, { ...coordinates, text, report }), { code: 'RUNTIME_RECEIPT_UNAVAILABLE' });
  assert.throws(() => runtimeReceipts.reconcile(operator, coordinates), { code: 'RUNTIME_RECEIPT_UNAVAILABLE' });
  assert.throws(() => runtimeReceipts.reconcile(operator, { ...coordinates, evidenceRef: alternate.evidenceRef }));
  assert.throws(() => runtimeReceipts.read(operator, coordinates), { code: 'EVIDENCE_UNAVAILABLE' });
  assert.equal(actions.getDispatch(dispatchId).state, 'unknown');
  assert.equal(f.observationCount(dispatchId), 0);
});

test('reconciliation preserves a conflicting outcome already observed in the ledger', t => {
  const f = fixture(t);
  const coordinates = f.dispatch();
  const { dispatchId } = coordinates;
  const { actions, evidence, runtimeReceipts } = f.control;
  runtimeReceipts.stage(operator, { ...coordinates, text, report });
  const recordedHash = hash('A separately verified response');
  const proof = evidence.record(operator, { binding: proofBinding(actions.getDispatch(dispatchId), recordedHash),
    files: [{ name: 'alternate.txt', content: 'A separately verified response' }] });
  actions.recordResult({ actor: operator, dispatchId, outcome: 'succeeded', verificationMethod,
    observedResult: { responseHash: recordedHash }, evidenceRef: proof.evidenceRef });
  assert.throws(() => runtimeReceipts.reconcile(operator, coordinates), { code: 'ACTION_STATE_CONFLICT' });
  assert.equal(actions.getDispatch(dispatchId).observation.observedResult.responseHash, recordedHash);
  assert.equal(f.observationCount(dispatchId), 1);
});
