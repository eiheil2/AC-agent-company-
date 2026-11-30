import { createTaskService } from './ac-tasks.mjs';
import { approvalStepUpTarget, createActionService } from './ac-actions.mjs';
import { createPresetService } from './ac-presets.mjs';
import { createSkillService } from './ac-skills.mjs';
import { createWorkspaceService } from './ac-workspaces.mjs';
import { createCollaborationService } from './ac-collaboration.mjs';
import { createConsoleService } from './ac-console.mjs';
import { createUsageService } from './ac-usage.mjs';
import { createEvidenceService, sha256ActionObservation, sha256EvidenceValue } from './ac-evidence.mjs';
import { createPolicyService } from './ac-policy.mjs';
import { assertWritableControlDatabase } from './ac-control-backup.mjs';
import { createRuntimeProfileService } from './ac-runtime-profile.mjs';
import { createContextUsageService, makeRuntimeMemoryMessage, prepareContextObservation } from './ac-context-usage.mjs';
import { hash } from './core.mjs';
import { createProviderDeletionService } from './ac-provider-deletion.mjs';
import { createMeetingService } from './ac-meetings.mjs';
import { createContextSelectionService } from './ac-context-selection.mjs';
import { createRuntimeInvocationService } from './ac-runtime-invocation.mjs';
import { createRuntimeReceiptService } from './ac-runtime-receipts.mjs';
import { createDeviceAuth } from './ac-device-auth.mjs';
import { createReleaseService } from './ac-releases.mjs';
import { createTaskMemoryBridge } from './ac-task-memory.mjs';
import { createAgentProfileService } from './ac-agent-profiles.mjs';
import { createBackupReplicaService } from './ac-backup-replicas.mjs';
import { createOperatingModeService } from './ac-operating-mode.mjs';
import { createDecommissionService } from './ac-decommission.mjs';
import { createDeletionImpactService } from './ac-deletion-impact.mjs';
import { createConsolidationBridge } from './ac-consolidation.mjs';
import { createMemoryProjectionService } from './ac-memory-projection.mjs';
import { createActionReconciler } from './ac-action-reconciliation.mjs';
import { createTaskQuarantine } from './ac-task-quarantine.mjs';
import { createAccountAuth } from './ac-account-auth.mjs';
import { createArtifactLinkService } from './ac-artifact-links.mjs';
import { createProviderQuotaService } from './ac-provider-quota.mjs';
import { createBackupSetService } from './ac-backup-set.mjs';

/** Compose the AC services on one database owned by the trusted local host. */
export function createCompanyControl(db, {
  authorize = () => false,
  verifyTaskEvidence,
  verifyActionEvidence,
  verifyActionApprovalStepUp = () => false,
  actionReconciliation,
  providerQuota,
  verifySecurityIncident = () => false,
  verifySkillEvidence = () => false,
  verifyUsage = () => false,
  estimateActionBudget,
  verifyRuntimeEvidence = () => false,
  verifyRuntimePause = () => false,
  inspectReference = () => false,
  verifyContextReference = () => false,
  verifyContextObservation = () => false,
  verifyContextCheckpoint = () => false,
  verifyMeetingReference = () => false,
  verifyRelease = () => false,
  providerDeletion,
  decommission,
  deviceAuth,
  runtimeInvocation,
  agentProfiles,
  backupReplicas,
  memoryStore,
  artifactLinks,
  deletionImpact,
  verifyDelegation = () => false,
  verifyResult = () => false,
  authenticateActor = () => true,
  authorizeNormalized = authorize,
  clock = Date.now,
} = {}) {
  assertWritableControlDatabase(db);
  const operating = createOperatingModeService(db, {
    clock,
    authorize: request => authorize({ ...request, domain: 'operating_mode' }),
    onChange: request => tasks.applyOperatingMode(request),
  });
  let quarantine;
  const taskScopedDomains = new Set(['memory', 'memory_consolidation', 'memory_projection', 'artifact_links', 'context_usage', 'context_selection',
    'skills', 'presets', 'collaboration', 'releases', 'workspaces']);
  function securityAllows(domain, request) {
    if (!quarantine || !taskScopedDomains.has(domain)) return true;
    const { actor, taskId, target, assignment } = request;
    const taskIds = [actor?.task_id, taskId, assignment?.taskId, target?.task_id,
      target?.sender?.task_id, target?.recipient?.task_id, target?.parent?.task_id, target?.child?.task_id];
    return taskIds.filter(Boolean).every(id => !quarantine.isQuarantined(id));
  }
  const allow = (domain, request) => operating.allows(domain, request) && securityAllows(domain, request) &&
    authorize({ ...request, domain }) === true;
  const allowNormalized = (domain, request) => operating.allows(domain, request) && securityAllows(domain, request) &&
    authorizeNormalized({ ...request, domain }) === true;
  const findProject = taskId => db.prepare('SELECT project_id FROM ac_task WHERE task_id=?').get(taskId)?.project_id;
  function requireActor(actor) {
    if (!actor?.principal_id || authenticateActor(actor) !== true) {
      const error = new Error('An authenticated actor is required');
      error.code = 'DENIED';
      throw error;
    }
  }
  const checked = (service, normalize = actor => actor) => Object.freeze(Object.fromEntries(Object.entries(service).map(([name, operation]) => [name, (actor, ...args) => {
    requireActor(actor);
    return operation(normalize(actor), ...args);
  }])));
  const gateActors = new WeakSet();
  const evidence = createEvidenceService(db, { clock, authorize: request => {
    const { projectId, taskId } = request.binding;
    const evidenceAccess = { ...request, action: request.operation, projectId, taskId };
    if (findProject(taskId) !== projectId) return false;
    if (request.operation === 'reattest' && gateActors.has(request.actor)) return allowNormalized('evidence', evidenceAccess);
    return allow('evidence', evidenceAccess);
  } });
  function verifyMergedOutput(task) {
    const artifacts = task.result_artifacts;
    if (!artifacts.length) return false;
    const candidates = db.prepare(`SELECT p.patch_id, q.status, q.resolution_commit_id, a.agent_id
      FROM ac_ws_patch p JOIN ac_ws_assignment a USING(assignment_id) JOIN ac_ws_queue q USING(patch_id)
      WHERE a.project_id=? AND a.task_id=? AND a.attempt_id=? AND p.patch_id IN (${artifacts.map(() => '?').join(',')})`)
      .all(task.project_id, task.task_id, task.current_attempt_id, ...artifacts);
    if (!candidates.length) return false;
    const inspected = db.prepare(`SELECT 1 FROM ac_ws_verification v JOIN ac_ws_acceptance a USING(verification_id)
      WHERE v.patch_id=? AND v.commit_id=? AND v.outcome='passed' AND v.verified_by<>? AND a.accepted_by<>?`);
    return candidates.every(patch => patch.status === 'merged' &&
      inspected.get(patch.patch_id, patch.resolution_commit_id, patch.agent_id, patch.agent_id));
  }
  function recheckGate({ task, gate }) {
    if (gate.gate === 'merge' && !verifyMergedOutput(task)) return false;
    if (!gate.decided_by || !gate.evidence_ref || !Number.isSafeInteger(gate.attested_revision)) return false;
    const actor = { principal_id: gate.decided_by };
    if (!allowNormalized('tasks', { action: `gate:${gate.gate}`, actor, task })) return false;
    gateActors.add(actor);
    return evidence.reattest(actor, { evidenceRef: gate.evidence_ref, binding: { kind: 'gate',
      projectId: task.project_id, taskId: task.task_id, taskRevision: gate.attested_revision,
      attemptId: gate.attested_attempt_id, gate: gate.gate, decision: 'approved' } });
  }
  const attestAction = verifyActionEvidence ?? (({ actor, intent, dispatch, observation }) => evidence.reattest(actor, {
    evidenceRef: observation.evidenceRef,
    binding: { kind: 'action', projectId: intent.projectId, taskId: intent.taskId, attemptId: dispatch.attemptId, fence: dispatch.fence,
      intentId: intent.intentId, dispatchId: dispatch.dispatchId, observationHash: sha256ActionObservation(observation) },
  }));
  function reconciledTail({ actor, operation, task, checkpoint, subsequentEvents }) {
    if (!subsequentEvents) return false;
    const local = new Set(['execution_checkpoint_saved', 'lease_renewed', 'pause_requested', 'task_paused', 'emergency_stopped',
      'attempt_state_unknown', 'attempt_fenced_by_mode', 'security_incident_reported', 'security_incident_cleared', 'quarantine_restriction_cleared']);
    const controls = new Set(['action.intent_created', 'action.intent_policy_refreshed', 'action.approval_requested', 'action.approval_granted', 'action.approval_revoked']);
    const receipts = new Set(['action.dispatched', 'action.receipt_recorded', 'action.result_recorded', 'action.resolved']);
    const settled = new Set(['succeeded', 'preexecution_failed', 'resolved']);
    const dispatches = new Map();
    for (const item of subsequentEvents) {
      if (local.has(item.type)) continue;
      if (!checkpoint.execution || !['recover_execution', 'context_execution'].includes(operation)) return false;
      const { intentId, dispatchId, approvalId } = item.details;
      if (typeof intentId !== 'string') return false;
      const intent = actions.getIntent(intentId);
      if (intent?.taskId !== task.task_id || intent.projectId !== task.project_id) return false;
      if (controls.has(item.type)) {
        if (item.type.startsWith('action.approval_') && (typeof approvalId !== 'string' || actions.getApproval(approvalId)?.intentId !== intentId)) return false;
      } else if (operation === 'recover_execution' && receipts.has(item.type) && typeof dispatchId === 'string') dispatches.set(dispatchId, intent);
      else return false;
    }
    for (const pending of checkpoint.execution?.ledger.pendingCalls ?? []) {
      if (operation !== 'recover_execution') break;
      const intent = actions.getIntent(pending.intentId);
      if (intent?.taskId !== task.task_id || intent.projectId !== task.project_id || intent.idempotencyKey !== pending.idempotencyKey) return false;
      dispatches.set(pending.dispatchId, intent);
    }
    for (const [dispatchId, intent] of dispatches) {
      const dispatch = actions.getDispatch(dispatchId);
      if (dispatch?.intentId !== intent.intentId || !settled.has(dispatch.state) ||
          attestAction({ actor, intent, dispatch, observation: dispatch.observation }) !== true) return false;
    }
    return true;
  }
  function verifyTaskRecord(request) {
    const { actor, task, operation, gate, decision, evidenceRef, checkpoint, attempt, artifactRefs } = request;
    const scope = { projectId: task.project_id, taskId: task.task_id };
    if (operation === 'gate') return evidence.reattest(actor, { evidenceRef, binding: { ...scope,
      kind: 'gate', taskRevision: task.revision, attemptId: task.current_attempt_id, gate, decision } });
    if (operation === 'submit') return evidence.hasAttestation(actor, { binding: { ...scope, kind: 'artifact_manifest',
      attemptId: attempt.attempt_id, fence: attempt.fence, taskRevision: task.revision, manifestHash: sha256EvidenceValue(artifactRefs) } });
    if (!checkpoint) return false;
    if (operation !== 'save_execution' && !reconciledTail(request)) return false;
    return evidence.hasAttestation(actor, { binding: { ...scope, kind: 'execution_checkpoint', attemptId: checkpoint.attemptId,
      eventWatermark: checkpoint.eventWatermark, checkpointHash: sha256EvidenceValue(checkpoint) } });
  }
  const presets = createPresetService(db, {
    verifyAttempt(binding) {
      const attempt = tasks.liveAttempt(binding);
      return attempt !== null && attempt.preset_id === binding.presetId &&
        attempt.config_version === binding.version && attempt.role_id === binding.roleId;
    },
  });
  const agents = agentProfiles ? createAgentProfileService(db, { ...agentProfiles, clock,
    authorize: request => allow('agent_profiles', request),
  }) : null;
  function eligibleForTask(request) {
    if (request.action !== 'assignee_eligible') return true;
    const projectId = request.task.project_id;
    if (agents) return agents.isEligible({ projectId, agentId: request.agentId, configVersion: request.task.config_version });
    const lifecycleExists = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='ac_agent_profile'").get();
    if (!lifecycleExists) return true;
    // A second process without the lifecycle attestors must not reopen an enrolled project's work.
    return !db.prepare('SELECT 1 FROM ac_agent_profile WHERE project_id=? LIMIT 1').get(projectId);
  }
  const tasks = createTaskService(db, {
    clock,
    authorize: request => allow('tasks', request) && eligibleForTask(request),
    verifyEvidence: request => (request.operation !== 'gate' || request.gate !== 'merge' || request.decision !== 'approved' ||
      verifyMergedOutput(request.task)) && (verifyTaskEvidence ?? verifyTaskRecord)(request) === true,
    isGateCurrent: verifyTaskEvidence ? undefined : recheckGate,
    verifyRuntimePause,
    canDispatch: () => operating.allows('tasks', { action: 'lease' }),
    isQuarantined: taskId => quarantine?.isQuarantined(taskId) === true,
    recoveryBlockers: taskId => actions.recoveryBlockers(taskId),
    captureExecutionLedger: taskId => actions.checkpointReferences(taskId),
    onLease({ attempt }) {
      if (attempt.preset_id === null) return true;
      const record = presets.createAgentInstance({ attemptId: attempt.attempt_id, taskId: attempt.task_id,
        agentId: attempt.agent_id, presetId: attempt.preset_id, roleId: attempt.role_id, version: attempt.config_version });
      return record.route.runtimeId === attempt.runtime_id &&
        (record.route.adapterVersion === undefined || record.route.adapterVersion === attempt.adapter_version);
    },
  });
  quarantine = createTaskQuarantine(db, {
    clock,
    authorize: request => allow('task_security', request),
    verify: verifySecurityIncident,
    onChange: request => tasks.applyTaskQuarantine(request),
  });
  const quota = createProviderQuotaService(db, {
    ...providerQuota,
    clock,
    authorize: request => allow('provider_quota', request),
  });
  const actions = createActionService(db, {
    clock,
    authorize(request) {
      const { intent, operation, actor, dispatch } = request;
      const task = db.prepare('SELECT project_id,risk_level,revision FROM ac_task WHERE task_id=?').get(intent.taskId);
      if (!task || task.project_id !== intent.projectId) return false;
      if (request.expected?.taskRevision !== undefined && request.expected.taskRevision !== task.revision) return false;
      if (operation === 'dispatch' && ((task.risk_level === 'elevated' || intent.risk === 'elevated') && !request.approval ||
        !actor?.agentId || !tasks.verifyLiveAttempt({ taskId: intent.taskId, attemptId: dispatch.attemptId,
          agentId: actor.agentId, fence: dispatch.fence, requireRunning: true }))) return false;
      if (!allow('actions', request)) return false;
      if (operation === 'dispatch' && request.args?.quotaRouteId !== undefined) {
        quota.assertAvailable(actor, { projectId: intent.projectId, routeId: request.args.quotaRouteId });
      }
      if (operation === 'approve' && request.approval.state === 'pending' &&
          (task.risk_level === 'elevated' || intent.risk === 'elevated') && verifyActionApprovalStepUp(request) !== true) return false;
      if (operation === 'dispatch' && estimateActionBudget) {
        const estimate = estimateActionBudget(request);
        if (estimate !== null) {
          if (!estimate || typeof estimate.then === 'function') return false;
          usage.reserveBudget(actor, { rootTaskId: estimate.rootTaskId, category: estimate.category, currency: estimate.currency,
            estimatedMicros: estimate.estimatedMicros, reservationId: dispatch.dispatchId, projectId: intent.projectId,
            taskId: intent.taskId, attemptId: dispatch.attemptId, invocationId: dispatch.invocationId });
        }
      }
      return true;
    },
    verifyEvidence: attestAction,
    onEvent: event => { tasks.appendExternalEvent(event); },
  });
  const runtimeReceipts = createRuntimeReceiptService(db, { actions, evidence,
    authorize: request => findProject(request.taskId) === request.projectId && allow('runtime_receipts', request),
  });
  const reconciliation = createActionReconciler(actions, {
    ...actionReconciliation,
    authorize: request => findProject(request.taskId) === request.projectId && allow('action_reconciliation', request),
  });
  const workspaces = createWorkspaceService(db, {
    authorize(request) {
      const { action, patch, assignment } = request;
      if (!allow('workspaces', request)) return false;
      if (action !== 'mergePatch' || !patch || patch.status === 'merged' || !tasks.hasMergeGate(assignment.taskId)) return true;
      return tasks.isSubmittedPatchCurrent({ ...assignment, patchId: patch.patchId }, { requireAccepted: true });
    },
    isFenceCurrent: binding => findProject(binding.taskId) === binding.projectId && (tasks.verifyLiveAttempt(binding) ||
      (binding.patchId !== undefined && tasks.isSubmittedPatchCurrent(binding))),
  });
  const skills = createSkillService(db, { authorize: request => allowNormalized('skills', request), verifyTestEvidence: verifySkillEvidence, clock });
  const collaboration = createCollaborationService(db, {
    clock,
    authorize: request => allowNormalized('collaboration', request),
    inspectReference,
    verifyDelegation(request) {
      const { delegation, operation } = request;
      const child = db.prepare('SELECT * FROM ac_task WHERE task_id=?').get(delegation.child.task_id);
      if (!child || child.project_id !== delegation.project_id || child.parent_task_id !== delegation.parent.task_id ||
          child.assignee_agent_id !== delegation.child.principal_id || child.memory_mode !== delegation.memory_mode ||
          operation === 'create' && child.revision !== delegation.dependency_revision) return false;
      return verifyDelegation(request) === true;
    },
    verifyResult(request) {
      const { delegation, result, operation } = request;
      const childTaskId = delegation.child.task_id;
      const child = db.prepare('SELECT revision FROM ac_task WHERE task_id=? AND project_id=?').get(childTaskId, delegation.project_id);
      if (!child || !tasks.hasAttempt({ taskId: childTaskId, attemptId: result.attempt_id, agentId: delegation.child.principal_id })) return false;
      const attempt = db.prepare('SELECT task_revision FROM ac_task_attempt WHERE attempt_id=?').get(result.attempt_id);
      if (result.child_task_revision < attempt.task_revision || result.child_task_revision > child.revision) return false;
      if (operation === 'submit' && (result.child_task_revision !== child.revision || !tasks.liveAttempt({ taskId: childTaskId,
        attemptId: result.attempt_id, agentId: delegation.child.principal_id, requireRunning: true }))) return false;
      return verifyResult(request) === true;
    },
  });
  const releases = createReleaseService(db, { clock, authorize: request => allow('releases', request), verify: verifyRelease });
  const meetings = createMeetingService(db, {
    clock,
    authorize: request => allow('meetings', request),
    verifyReference: verifyMeetingReference,
  });
  const runtimeProfiles = createRuntimeProfileService(db, {
    clock,
    authorize: request => allow('runtime_profiles', request),
    verifyEvidence: verifyRuntimeEvidence,
    verifyAttempt(binding) {
      const attempt = tasks.liveAttempt(binding);
      return !!attempt && findProject(binding.taskId) === binding.projectId &&
        attempt.config_version === binding.version && attempt.runtime_id === binding.route.runtimeId &&
        attempt.adapter_version === binding.route.adapterVersion;
    },
  });
  const console = createConsoleService(db, { clock, authorize: request => allow('console', request),
    inspectScheduling: ({ actor, taskId }) => tasks.getTask(actor, { taskId }).scheduling_blockers,
    inspectContextUsage: ({ actor, projectId, taskId }) => contextUsage.summary(actor, { projectId, taskId }),
    inspectContextReferences: ({ actor, ...scope }) => contextUsage.list(actor, scope),
    inspectUsage: ({ actor, ...scope }) => usage.getReport(actor, scope),
  });
  function usageBelongsToRoot({ taskId, projectId, rootTaskId, attemptId }) {
    return !!db.prepare(`WITH RECURSIVE lineage(id, parent) AS (
      SELECT task_id,parent_task_id FROM ac_task WHERE task_id=? AND project_id=?
      UNION SELECT t.task_id,t.parent_task_id FROM ac_task t JOIN lineage l ON l.parent=t.task_id WHERE t.project_id=?
    ) SELECT 1 FROM lineage JOIN ac_task_attempt a ON a.task_id=? AND a.attempt_id=? WHERE lineage.id=?`)
      .get(taskId, projectId, projectId, taskId, attemptId, rootTaskId);
  }
  const usage = createUsageService(db, {
    clock,
    authorize: request => allow('usage', { ...request, action: request.operation, taskId: request.usage?.taskId ?? request.reservation?.taskId ?? request.rootTaskId }),
    verifyUsage: request => usageBelongsToRoot(request.usage) && verifyUsage(request) === true,
    verifyReservation: ({ actor, reservation }) => !!actor?.agentId && usageBelongsToRoot(reservation) &&
      tasks.verifyLiveAttempt({ taskId: reservation.taskId, attemptId: reservation.attemptId,
        agentId: actor.agentId, fence: actor.fence, requireRunning: true }),
  });
  const contextUsage = createContextUsageService(db, {
    clock,
    authorize: request => findProject(request.taskId) === request.projectId && allow('context_usage', request),
    verifyReference: verifyContextReference,
    verifyObservation(request) {
      const { actor, phase, scope } = request;
      if (phase === 'retrieved' || phase === 'prepared') {
        if (!actor?.agentId || !tasks.verifyLiveAttempt({ ...scope, agentId: actor.agentId,
          fence: actor.fence, requireRunning: true })) return false;
      } else if (!db.prepare('SELECT 1 FROM ac_task_attempt WHERE attempt_id=? AND task_id=?').get(scope.attemptId, scope.taskId)) {
        return false;
      }
      return verifyContextObservation(request) === true;
    },
  });
  const contextSelection = createContextSelectionService(db, {
    clock,
    authorize(request) {
      const { actor, projectId, taskId, attemptId } = request;
      return findProject(taskId) === projectId && !!actor?.agentId && tasks.verifyLiveAttempt({
        taskId, attemptId, agentId: actor.agentId, fence: actor.fence, requireRunning: true,
      }) && allow('context_selection', request);
    },
    verifyCheckpoint: verifyContextCheckpoint,
  });
  const replicas = backupReplicas ? createBackupReplicaService(db, {
    ...backupReplicas, clock,
    authorize: request => allow('backup_replicas', request) &&
      (backupReplicas.authorize === undefined || backupReplicas.authorize(request) === true),
  }) : null;
  const teardown = decommission ? createDecommissionService(db, {
    ...decommission, clock,
    authorize: request => authenticateActor(request.actor) === true && decommission.authorize?.(request) === true,
    verifyPrerequisites(request) {
      const stopped = db.prepare('SELECT stopped FROM ac_task_control WHERE singleton=1').get()?.stopped === 1;
      const fenced = !operating.allows('tasks', { action: 'lease' });
      return (stopped || fenced) && decommission.verifyPrerequisites?.(request) === true;
    },
  }) : null;
  const providerDeletes = providerDeletion ? createProviderDeletionService(db, {
    ...providerDeletion,
    clock,
    authorize: request => operating.allows('provider_deletes', request) && authenticateActor(request.actor) === true &&
      providerDeletion.authorize?.(request) === true,
  }) : null;
  const memory = memoryStore ? createTaskMemoryBridge(db, { tasks, store: memoryStore,
    authorize: request => allow('memory', request),
  }) : null;
  function memoryAuthority(domain, request) {
    const { actor } = request;
    const taskId = actor?.task_id;
    if (!taskId) return false;
    const task = db.prepare('SELECT project_id,memory_mode FROM ac_task WHERE task_id=?').get(taskId);
    const memoryTask = memoryStore.db.prepare('SELECT project_id,mode FROM task_policies WHERE task_id=?').get(taskId);
    if (!task || !memoryTask || task.project_id !== memoryTask.project_id || task.memory_mode !== memoryTask.mode ||
        task.memory_mode === 'no_memory' || (request.projectId && request.projectId !== task.project_id)) return false;
    if (actor.attemptId && !tasks.verifyLiveAttempt({ taskId, attemptId: actor.attemptId,
      fence: actor.fence, agentId: actor.principal_id, requireRunning: true })) return false;
    return allow(domain, { ...request, projectId: task.project_id, taskId });
  }
  const consolidation = memoryStore ? createConsolidationBridge(db, { tasks, store: memoryStore,
    authorize: request => memoryAuthority('memory_consolidation', request),
  }) : null;
  const projections = memoryStore ? createMemoryProjectionService(memoryStore, {
    authorize: request => memoryAuthority('memory_projection', request),
  }) : null;
  const downloads = artifactLinks && memoryStore ? createArtifactLinkService(memoryStore, {
    ...artifactLinks,
    authorize: request => memoryAuthority('artifact_links', request),
  }) : null;
  const impact = deletionImpact && memoryStore ? createDeletionImpactService(memoryStore, {
    verifyExternalInventory: deletionImpact.verifyExternalInventory,
    authorize: request => memoryAuthority('deletion_impact', request) &&
      (request.action !== 'inspect_related_counts' || deletionImpact.authorizeRelated?.(request) === true),
  }) : null;
  const withMemoryAuthority = service => service ? Object.freeze(Object.fromEntries(Object.entries(service).map(([name, operation]) => [name, (actor, args) => {
    requireActor(actor);
    if (db.isTransaction) throw Object.assign(new Error('Memory operation requires a committed control policy baseline'), { code: 'STATE' });
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation(actor, args);
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }]))) : null;
  const devices = deviceAuth ? createDeviceAuth(db, {
    ...deviceAuth,
    clock,
    authorize: request => operating.allows('devices', request) && (!request.actor || authenticateActor(request.actor) === true) &&
      deviceAuth.authorize?.(request) === true,
  }) : null;
  const runtime = runtimeInvocation ? createRuntimeInvocationService({ tasks, actions }, {
    ...runtimeInvocation,
    dispatchContext: memoryStore && typeof runtimeInvocation.measureContext === 'function' ? ({ actor, scope, context, signal, fence, recordDispatch, send }) => {
      const { projectId, taskId, attemptId } = scope;
      const request = { actor, projectId, taskId, attemptId, fence, action: 'memory:get' };
      const requireMemory = () => {
        if (actor?.task_id !== taskId || !tasks.verifyLiveAttempt({ taskId, attemptId, fence, agentId: actor?.agentId, requireRunning: true }) ||
            !memoryAuthority('memory', request)) {
          throw Object.assign(new Error('Current attempt cannot use model context'), { code: 'DENIED' });
        }
      };
      requireMemory();
      const contextActor = { principal_id: actor.principal_id, task_id: taskId };
      return memoryStore.dispatchCanonicalContext(contextActor, {
        context_checkpoint_id: context.contextCheckpointId, request: context.request, measure: runtimeInvocation.measureContext, signal,
        dispatch(outbound, dispatchSignal, { revalidate, memoryReferences }) {
          let observation;
          recordDispatch(outbound, () => memoryStore.transaction(() => {
            requireMemory();
            dispatchSignal?.throwIfAborted();
            if (!revalidate()) return false;
            const references = context.references;
            if (!Array.isArray(references) || references.length > 64) {
              throw Object.assign(new Error('Context references must be a bounded array'), { code: 'CONTEXT_USAGE_UNVERIFIED' });
            }
            const byId = new Map(outbound.messages.map(message => [message.id, message]));
            const covered = new Set();
            for (const ref of references) {
              const message = byId.get(ref.messageId);
              if (!message || covered.has(ref.messageId) || !memoryReferences.some(source => source.memory_id === ref.memoryId &&
                  source.revision === ref.revision && source.content_hash === ref.contentHash)) {
                throw Object.assign(new Error('Memory injection must match a unique checkpoint reference'), { code: 'CONTEXT_USAGE_UNVERIFIED' });
              }
              const stored = memoryStore.get(contextActor, { memory_id: ref.memoryId, revision: ref.revision });
              if (hash(makeRuntimeMemoryMessage(stored, message.id)) !== hash(message)) {
                throw Object.assign(new Error('Outbound memory differs from the authorized revision'), { code: 'CONTEXT_USAGE_UNVERIFIED' });
              }
              covered.add(message.id);
            }
            if (outbound.messages.some(message => message.source?.kind === 'memory' && !covered.has(message.id))) {
              throw Object.assign(new Error('Outbound memory message has no verified reference'), { code: 'CONTEXT_USAGE_UNVERIFIED' });
            }
            observation = prepareContextObservation({ outbound, references, usage: contextUsage, actor, scope,
              preparedEvidence: context.preparedEvidence });
            return true;
          }));
          const response = send(outbound);
          try {
            contextUsage.record(actor, { ...observation, phase: 'handed_to_transport', evidenceRef: context.handoffEvidence });
          } catch (error) {
            Promise.resolve(response).catch(() => {});
            throw error;
          }
          return response;
        },
      });
    } : undefined,
    admitQuota(request) {
      return quota.assertAvailable(request.actor, request).allowed;
    },
    async resolveAdapter(binding) {
      const configured = await runtimeInvocation.resolveAdapter(binding);
      const attempt = tasks.liveAttempt(binding);
      if (!attempt || !configured?.route) return null;
      if (attempt.preset_id !== null) {
        const snapshot = presets.getAgentInstance({ attemptId: attempt.attempt_id });
        if (snapshot.route.runtimeId !== configured.route.runtimeId || snapshot.route.provider !== configured.route.provider ||
            snapshot.route.model !== configured.route.model || snapshot.route.channel !== configured.route.channel) return null;
        presets.getModelContext({ attemptId: attempt.attempt_id, taskId: attempt.task_id, agentId: attempt.agent_id });
      }
      return configured;
    },
  }) : null;
  function presetAdmin(actor, action, args) {
    if (!actor?.principal_id || !allow('presets', { action, actor, args })) {
      const error = new Error('Preset operation is not authorized');
      error.code = 'DENIED';
      throw error;
    }
  }
  const presetOperations = {};
  for (const action of ['createPreset', 'revisePreset', 'getPreset', 'listPresets', 'exportPreset', 'getImport', 'adoptImport', 'bindLocalRoute', 'getAgentInstance']) {
    presetOperations[action] = (actor, args) => {
      presetAdmin(actor, action, args);
      return presets[action](args);
    };
  }
  for (const [action, principalField] of [['stageImport', 'importerId'], ['reviewImport', 'reviewerId'], ['revokeImport', 'actorId']]) {
    presetOperations[action] = (actor, args) => {
      presetAdmin(actor, action, args);
      return presets[action]({ ...args, [principalField]: actor.principal_id });
    };
  }
  return Object.freeze({
    tasks, actions, reconciliation, runtimeReceipts, quota, security: quarantine, workspaces, usage, console, evidence, meetings, releases, runtimeProfiles, contextUsage, contextSelection,
    providerDeletes, devices, runtime, memory, memoryConsolidation: consolidation,
    memoryProjections: withMemoryAuthority(projections), memoryDeletion: withMemoryAuthority(impact),
    artifactLinks: withMemoryAuthority(downloads),
    agents, replicas, operating, decommission: teardown,
    skills: checked(skills), collaboration: checked(collaboration, ({ principal_id, task_id }) => ({ principal_id, task_id })),
    presets: Object.freeze(presetOperations),
    bindContextVerifier(actor, { taskId, attemptId, fence }) {
      const identity = actor?.principal_id;
      if (!identity || identity !== actor.agentId || !tasks.verifyLiveAttempt({ taskId, attemptId, fence, agentId: identity, requireRunning: true })) {
        const error = new Error('Context verifier requires a current worker lease');
        error.code = 'DENIED';
        throw error;
      }
      return ref => {
        if (ref?.task_id !== taskId || ref.principal_id !== identity) return false;
        try {
          return tasks.verifyContextExecution(actor, { taskId, attemptId, fence,
            checkpointId: ref.execution_checkpoint_id, checkpointHash: ref.execution_checkpoint_hash });
        } catch (error) {
          if (['DENIED', 'STALE_ATTEMPT', 'CHECKPOINT_STALE', 'CHECKPOINT_REQUIRED', 'RECONCILIATION_REQUIRED', 'EVIDENCE', 'INTEGRITY'].includes(error.code)) return false;
          throw error;
        }
      };
    },
    modelContext(actor, { taskId, attemptId, fence }) {
      const binding = { taskId, attemptId, fence, agentId: actor?.agentId, requireRunning: true };
      if (!binding.agentId || !tasks.verifyLiveAttempt(binding) || !allow('presets', { action: 'modelContext', actor, ...binding })) {
        const error = new Error('Current running attempt is not authorized');
        error.code = 'DENIED';
        throw error;
      }
      return presets.getModelContext({ taskId, attemptId, agentId: binding.agentId });
    },
  });
}

/** Trusted local host API. The host must authenticate a principal before issuing a policy handle. */
export function createManagedCompany(db, {
  clock = Date.now,
  verifyCapabilityCeiling,
  runtimeInvocation,
  deviceAuth,
  accountAuth,
  artifactLinks,
  decommission,
  backupSet,
  ...services
} = {}) {
  assertWritableControlDatabase(db);
  const policy = createPolicyService(db, { clock, verifyCapabilityCeiling });
  const accounts = accountAuth ? createAccountAuth(db, {
    ...accountAuth,
    clock,
    isAccountActive: ({ accountId }) => policy.isActiveHuman(accountId) &&
      (accountAuth.isAccountActive === undefined || accountAuth.isAccountActive({ accountId }) === true),
    authorize: request => policy.isHumanAdmin(request.actor) && accountAuth.authorize?.(request) === true,
  }) : null;
  const control = createCompanyControl(db, {
    ...services,
    clock,
    authorize: policy.authorize,
    authorizeNormalized: policy.authorizeTrustedIdentity,
    authenticateActor: policy.isAuthenticated,
    verifyActionApprovalStepUp: services.verifyActionApprovalStepUp ?? (request => {
      const { actor, intent, approval, stepUpProof } = request;
      if (!accounts || !stepUpProof || typeof stepUpProof !== 'object') return false;
      const targetHash = approvalStepUpTarget({ ...approval, projectId: intent.projectId, taskId: intent.taskId });
      const verified = accounts.consumeStepUp({ sessionToken: stepUpProof.sessionToken, proofToken: stepUpProof.proofToken,
        action: 'approve-action', targetHash });
      return verified.accountId === actor.principal_id;
    }),
    runtimeInvocation: runtimeInvocation && { ...runtimeInvocation, getPolicyEpoch: policy.getEpoch },
    artifactLinks: artifactLinks && { ...artifactLinks, policyEpoch: policy.getEpoch },
    decommission: decommission && { ...decommission,
      authorize: request => policy.isHumanAdmin(request.actor) && decommission.authorize?.(request) === true,
    },
    deviceAuth: deviceAuth && { ...deviceAuth,
      authorize: request => (!request.actor || policy.isHumanAdmin(request.actor)) && deviceAuth.authorize?.(request) === true,
    },
  });
  const backupSets = backupSet ? createBackupSetService({
    ...backupSet,
    memoryStore: services.memoryStore,
    clock,
    authorize: request => policy.isHumanAdmin(request.actor) &&
      (backupSet.authorize === undefined || backupSet.authorize(request) === true),
    withMaintenance: typeof backupSet.withMaintenance === 'function' ? (request, capture) =>
      backupSet.withMaintenance(request, () => {
        if (control.operating.current(request.actor).mode !== 'maintenance') {
          throw Object.assign(new Error('Joint backup requires maintenance mode'), { code: 'BACKUP_SET_MAINTENANCE' });
        }
        capture();
      }) : undefined,
  }) : null;
  return Object.freeze({ policy, control, accounts, backupSets });
}
