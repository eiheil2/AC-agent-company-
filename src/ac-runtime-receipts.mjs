import { hash, stable } from './core.mjs';
import { sha256ActionObservation, sha256EvidenceValue } from './ac-evidence.mjs';

const method = 'trusted_runtime_adapter';
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

/** Preserve a trusted adapter's response before applying it to the action ledger. */
export function createRuntimeReceiptService(db, { actions, evidence, authorize }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_runtime_receipt (
      dispatch_id TEXT PRIMARY KEY REFERENCES ac_action_dispatches(dispatch_id),
      evidence_ref TEXT NOT NULL,
      response_hash TEXT NOT NULL,
      report_hash TEXT NOT NULL,
      provider_operation_id TEXT
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_runtime_receipt_no_update BEFORE UPDATE ON ac_runtime_receipt
      BEGIN SELECT RAISE(ABORT,'runtime receipt is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_runtime_receipt_no_delete BEFORE DELETE ON ac_runtime_receipt
      BEGIN SELECT RAISE(ABORT,'runtime receipt is immutable'); END;
  `);
  const find = db.prepare('SELECT * FROM ac_runtime_receipt WHERE dispatch_id=?');
  const insert = db.prepare('INSERT INTO ac_runtime_receipt VALUES(?,?,?,?,?)');

  function resolve(action, actor, { projectId, taskId, dispatchId } = {}) {
    if (![projectId, taskId, dispatchId].every(value => typeof value === 'string' && idPattern.test(value)) ||
        authorize({ action, actor, projectId, taskId, dispatchId }) !== true) {
      fail('DENIED', 'Runtime receipt operation is unavailable');
    }
    const dispatch = actions.getDispatch(dispatchId);
    const intent = dispatch && actions.getIntent(dispatch.intentId);
    if (!intent || intent.projectId !== projectId || intent.taskId !== taskId || intent.dispatchId !== dispatchId ||
        !intent.logicalAction.startsWith('runtime.text:')) {
      fail('RUNTIME_RECEIPT_UNAVAILABLE', 'No current text invocation matches the receipt');
    }
    return { dispatch, intent };
  }

  function binding({ dispatch, intent }, responseHash, providerOperationId) {
    return {
      kind: 'action', projectId: intent.projectId, taskId: intent.taskId, attemptId: dispatch.attemptId,
      fence: dispatch.fence, intentId: intent.intentId, dispatchId: dispatch.dispatchId,
      observationHash: sha256ActionObservation({ state: 'succeeded', providerOperationId,
        observedResult: { responseHash }, verificationMethod: method }),
    };
  }

  function stored(subject) {
    const row = find.get(subject.dispatch.dispatchId);
    if (!row || row.provider_operation_id !== subject.dispatch.providerOperationId) {
      fail('RUNTIME_RECEIPT_UNAVAILABLE', 'The local receipt is missing or the provider operation changed');
    }
    return row;
  }

  const view = row => ({ evidenceRef: row.evidence_ref, responseHash: row.response_hash });
  const evidenceSelector = (subject, row) => ({ evidenceRef: row.evidence_ref,
    binding: binding(subject, row.response_hash, row.provider_operation_id),
  });

  function requireCurrentEvidence(actor, subject, row) {
    if (!evidence.reattest(actor, evidenceSelector(subject, row))) {
      fail('RUNTIME_RECEIPT_UNAVAILABLE', 'The staged response evidence is unavailable');
    }
  }

  return Object.freeze({
    stage(actor, input) {
      const { text, report } = input ?? {};
      if (typeof text !== 'string' || !text.isWellFormed() || !text.trim() || Buffer.byteLength(text) > 128 * 1024 ||
          !report || typeof report !== 'object' || Array.isArray(report)) {
        fail('INVALID_RUNTIME_RECEIPT', 'The receipt requires a bounded response and a report object');
      }
      const responseHash = hash(text);
      const reportHash = sha256EvidenceValue(report);
      const reportText = stable(report);
      if (Buffer.byteLength(reportText) > 16 * 1024) fail('INVALID_RUNTIME_RECEIPT', 'Runtime report exceeds the byte limit');
      if (db.isTransaction) fail('STATE', 'Runtime receipt staging requires an independent transaction');
      db.exec('BEGIN IMMEDIATE');
      try {
        const subject = resolve('stage', actor, input);
        const { dispatch } = subject;
        const previous = find.get(dispatch.dispatchId);
        if (previous) {
          if (previous.response_hash !== responseHash || previous.report_hash !== reportHash ||
              previous.provider_operation_id !== dispatch.providerOperationId) {
            fail('CONFLICT', 'A different receipt was already staged for this dispatch');
          }
          requireCurrentEvidence(actor, subject, previous);
          db.exec('COMMIT');
          return view(previous);
        }
        if (!['unknown', 'pending'].includes(dispatch.state)) {
          fail('ACTION_STATE_CONFLICT', 'Only an unresolved dispatch can stage a receipt');
        }
        const { evidenceRef } = evidence.record(actor, {
          binding: binding(subject, responseHash, dispatch.providerOperationId),
          files: [{ name: 'response.txt', content: text }, { name: 'runtime-report.json', content: reportText }],
        });
        insert.run(dispatch.dispatchId, evidenceRef, responseHash, reportHash, dispatch.providerOperationId);
        db.exec('COMMIT');
        return { evidenceRef, responseHash };
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    reconcile(actor, input) {
      return actions.recordRecoveredSuccess(() => {
        const subject = resolve('reconcile', actor, input);
        const row = stored(subject);
        requireCurrentEvidence(actor, subject, row);
        return { actor, dispatchId: subject.dispatch.dispatchId, evidenceRef: row.evidence_ref,
          verificationMethod: method, providerOperationId: row.provider_operation_id,
          observedResult: { responseHash: row.response_hash } };
      });
    },
    read(actor, input) {
      const subject = resolve('read', actor, input);
      const row = stored(subject);
      const { evidenceRef, binding: proof } = evidenceSelector(subject, row);
      const { files } = evidence.read(actor, { evidenceRef, binding: proof, includeContent: true });
      const text = files.find(file => file.name === 'response.txt')?.content;
      const report = JSON.parse(files.find(file => file.name === 'runtime-report.json')?.content ?? 'null');
      if (typeof text !== 'string' || hash(text) !== row.response_hash || sha256EvidenceValue(report) !== row.report_hash) {
        fail('INTEGRITY', 'The runtime receipt does not match its evidence');
      }
      return { ...view(row), text, report, content_is_untrusted_data: true };
    },
  });
}
