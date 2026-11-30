const actions = Object.freeze({ approve: 'approve', revoke: 'revokeApproval' });
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** Local administrator review. A decision never dispatches the approved action. */
export function createConsoleApprovalService({ policy, control }) {
  const { tasks, actions: ledger, operating } = control;
  function taskFor(actor, { projectId, taskId }) {
    if (!id(projectId) || !id(taskId)) fail('INVALID', 'Invalid approval scope');
    const task = tasks.getTask(actor, { taskId });
    if (task.project_id !== projectId || !policy.isHumanAdmin(actor) ||
        !policy.authorize({ actor, domain: 'console', action: 'readApprovals', task }) ||
        !policy.authorize({ actor, domain: 'actions', operation: 'listPendingApprovals', intent: { projectId, taskId } }) ||
        !operating.allows('actions', { operation: 'listPendingApprovals' })) {
      fail('DENIED', 'Approval review is unavailable');
    }
    return task;
  }
  const needsStepUp = (task, intent) => task.risk_level === 'elevated' || !['normal', 'standard'].includes(intent.risk);
  function canDecide(actor, task, intent, approval, action) {
    const operation = actions[action];
    return operating.allows('actions', { operation }) &&
      policy.authorize({ actor, domain: 'actions', operation, intent, approval, task });
  }
  return Object.freeze({
    list(actor, scope) {
      const task = taskFor(actor, scope);
      const page = ledger.pendingApprovals({ actor, ...scope });
      return { more: page.more, nextAfterApprovalId: page.nextAfterApprovalId, entries: page.entries.map(entry => {
        const intent = ledger.getIntent(entry.intentId);
        const stepUpRequired = needsStepUp(task, intent);
        const current = intent.policyEpoch === entry.policyEpoch && entry.policyEpoch === policy.getEpoch();
        return { approvalId: entry.approvalId, intentId: intent.intentId, normalizedArgsHash: entry.normalizedArgsHash,
          policyEpoch: entry.policyEpoch, expiresAt: entry.expiresAt, state: entry.state,
          logicalAction: intent.logicalAction, targetScope: intent.targetScope, risk: intent.risk, stepUpRequired,
          allowedActions: [
            ...(entry.state === 'pending' && current && !stepUpRequired && ['ready', 'preexecution_failed'].includes(intent.state) &&
              canDecide(actor, task, intent, entry, 'approve') ? ['approve'] : []),
            ...(canDecide(actor, task, intent, entry, 'revoke') ? ['revoke'] : []),
          ] };
      }) };
    },
    decide(actor, input) {
      const { projectId, taskId, expectedRevision, approvalId, normalizedArgsHash, policyEpoch, expiresAt, action, reason } = input;
      if (!Object.hasOwn(actions, action) || !id(approvalId) || !/^[a-f0-9]{64}$/.test(normalizedArgsHash ?? '') ||
          !Number.isSafeInteger(expectedRevision) || expectedRevision < 1 ||
          !Number.isSafeInteger(policyEpoch) || policyEpoch < 0 || !Number.isSafeInteger(expiresAt) || expiresAt < 1 ||
          typeof reason !== 'string' || !reason.trim() || !reason.isWellFormed() || Buffer.byteLength(reason) > 480 || /[\x00-\x1f\x7f]/.test(reason)) {
        fail('INVALID', 'An exact approval decision and reason are required');
      }
      const task = taskFor(actor, input);
      if (task.revision !== expectedRevision) fail('CONFLICT', 'Task changed before approval review');
      const approval = ledger.getApproval(approvalId);
      const intent = approval && ledger.getIntent(approval.intentId);
      if (!intent || intent.projectId !== projectId || intent.taskId !== taskId ||
           !canDecide(actor, task, intent, approval, action)) fail('DENIED', 'Approval decision is unavailable');
      if (action === 'approve' && needsStepUp(task, intent)) fail('STEP_UP_REQUIRED', 'This approval requires fresh operation-bound authentication');
      if (action === 'revoke' && !['pending', 'approved'].includes(approval.state)) fail('APPROVAL_UNAVAILABLE', 'Approval is no longer revocable');
      return ledger[actions[action]]({ actor, approvalId, reason,
        expected: { projectId, taskId, normalizedArgsHash, policyEpoch, expiresAt, taskRevision: expectedRevision,
          approvalState: action === 'approve' ? 'pending' : approval.state } }, ({ intent: currentIntent, approval: currentApproval }) => {
        const currentTask = taskFor(actor, input);
        return currentTask.revision === expectedRevision && canDecide(actor, currentTask, currentIntent, currentApproval, action) &&
          (action !== 'approve' || !needsStepUp(currentTask, currentIntent));
      });
    },
  });
}
