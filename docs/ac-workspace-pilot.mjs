import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createWorkspaceFilesBridge } from '../src/ac-workspace-files.mjs';
import { sha256EvidenceValue } from '../src/ac-evidence.mjs';
import { createIsolatedRunner } from '../src/ac-isolated-runner.mjs';

if (process.platform !== 'linux') throw new Error('The real-file pilot requires Linux');
const isolated = process.argv[2] === '--isolated';
if (process.argv.length > (isolated ? 3 : 2)) throw new Error('Usage: node docs/ac-workspace-pilot.mjs [--isolated]');
const projectId = 'agent-company';
const taskId = 'refresh-ac-acceptance';
const assignmentId = 'acceptance-workspace';
const adminId = 'project-controller';
const workerId = 'docs-worker';
const reviewerId = 'docs-verifier';
const path = 'docs/ac-acceptance.md';
const reason = 'Project documentation workspace pilot';
const projectDocument = new URL('./ac-acceptance.md', import.meta.url);
const directory = mkdtempSync(join(tmpdir(), 'ac-workspace-pilot-'));
const scratchRoot = join(directory, 'scratch');
mkdirSync(scratchRoot, { mode: 0o700 });
const db = new DatabaseSync(join(directory, 'ac.db'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

try {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  const { policy, control } = createManagedCompany(db, {
    verifyCapabilityCeiling: ({ request }) => request.domain === 'workspaces' &&
      request.projectId === projectId && (request.paths ?? []).every(entry => entry === path),
  });
  const { workspaces, tasks } = control;
  const bridge = createWorkspaceFilesBridge(workspaces, { scratchRoot });
  policy.bootstrapAdmin({ principalId: adminId, reason });
  const admin = policy.bindActor(adminId);
  policy.createProject(admin, { projectId, reason });
  policy.registerPrincipal(admin, { principalId: workerId, kind: 'agent', reason });
  policy.registerPrincipal(admin, { principalId: reviewerId, kind: 'human', accountRole: 'user', reason });
  for (const principalId of [workerId, reviewerId]) policy.setMembership(admin, { projectId, principalId, active: true, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(admin, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant(adminId, 'tasks', ['create', 'read', 'schedule', 'lease', 'attempt_config', 'gate:merge']);
  grant(workerId, 'tasks', ['start', 'submit']);
  grant(reviewerId, 'tasks', ['gate:review', 'gate:acceptance']);
  grant(adminId, 'evidence', ['record', 'reattest']);
  grant(workerId, 'evidence', ['reattest']);
  grant(reviewerId, 'evidence', ['record', 'reattest']);
  grant(adminId, 'workspaces', ['initializeProject', 'assignWork', 'mergePatch', 'acceptVerification']);
  grant(workerId, 'workspaces', ['readFile', 'writeFiles', 'submitPatch']);
  grant(reviewerId, 'workspaces', ['readMergeFile', 'recordVerification']);
  const reviewer = policy.bindActor(reviewerId);
  const original = readFileSync(projectDocument);
  const baseline = workspaces.initializeProject(admin, { projectId, files: [{ path, content: original }] });
  const current = () => tasks.getTask(admin, { taskId });
  const revision = () => ({ taskId, expectedRevision: current().revision });
  tasks.createTask(admin, { taskId, projectId, assigneeAgentId: workerId, objective: reason,
    acceptanceRef: 'documentation-proof', configVersion: 1, capabilityCeilingRef: 'acceptance-doc-only', finishGates: ['review', 'merge'] });
  tasks.refreshReadiness(admin, revision());
  const { attempt } = tasks.lease(admin, { ...revision(), runtimeId: 'local-node', adapterVersion: '1', leaseMs: 60_000 });
  const binding = { taskId, attemptId: attempt.attempt_id, fence: attempt.fence };
  const worker = policy.bindActor(workerId, binding);
  tasks.start(worker, { ...revision(), ...binding });
  workspaces.assignWork(admin, { ...binding, assignmentId, projectId, agentId: workerId, baseCommitId: baseline.commitId,
    readPaths: [path], writePaths: [path] });
  const checkout = bridge.materialize(worker, { assignmentId, expectedRevision: 0, files: [{ path, writable: true }] });
  const local = join(checkout.directory, path);
  assert.deepEqual(readFileSync(local), original);
  const contribution = '\n项目内进行了真实目录的文档更新演练，包括补丁采集、独立核对、合并和合并后验收。\n';
  writeFileSync(local, contribution, { flag: 'a' });
  const expectedBytes = Buffer.concat([original, Buffer.from(contribution)]);
  let sandboxDigest;
  if (isolated) {
    const commandId = 'verify-acceptance-document';
    const runner = createIsolatedRunner({
      enabled: true,
      workspaceRoot: scratchRoot,
      commands: [{ id: commandId, executable: process.execPath, args: ['--input-type=module', '-e',
        'import { createHash } from "node:crypto"; import { readFileSync } from "node:fs"; console.log(createHash("sha256").update(readFileSync("docs/ac-acceptance.md")).digest("hex"));'] }],
      authorize: ({ actor, workspacePath, command }) => actor === worker && policy.isAuthenticated(actor) &&
        workspacePath === checkout.directory && command.id === commandId && tasks.verifyLiveAttempt({
          ...binding, agentId: workerId, requireRunning: true,
        }),
      timeoutMs: 10_000,
      maxOutputBytes: 1024,
    });
    const verification = await runner.run({ commandId, workspacePath: checkout.directory, actor: worker });
    assert.equal(verification.exitCode, 0);
    sandboxDigest = verification.stdout.trim();
    assert.equal(sandboxDigest, digest(expectedBytes));
  }
  const { revision: workspaceRevision, changes } = bridge.collect(worker, checkout);
  assert.deepEqual(changes, [{ path, kind: 'modified' }]);
  const patch = workspaces.submitPatch(worker, { assignmentId, expectedRevision: workspaceRevision });
  const verifyBytes = () => {
    const bytes = workspaces.readMergeFile(reviewer, { projectId, patchId: patch.patchId, path }).file.content;
    assert.deepEqual(bytes, expectedBytes);
    assert.deepEqual(readFileSync(projectDocument), original);
    return `sha256:${digest(bytes)}`;
  };
  const evidenceRef = verifyBytes();
  const verification = { projectId, patchId: patch.patchId, snapshotId: patch.snapshotId, outcome: 'passed', evidenceRef };
  const checked = workspaces.recordVerification(reviewer, verification);
  const mergeArgs = { projectId, patchId: patch.patchId, verificationId: checked.verificationId };
  assert.throws(() => workspaces.mergePatch(admin, mergeArgs), { code: 'DENIED' });
  const artifacts = [patch.patchId];
  const evidenceScope = { projectId, taskId, attemptId: binding.attemptId };
  const files = [{ name: 'workspace-review.txt', content: isolated ? `${evidenceRef}\nBubblewrap SHA-256 ${sandboxDigest}` : evidenceRef }];
  control.evidence.record(reviewer, { files, binding: { ...evidenceScope, kind: 'artifact_manifest',
    taskRevision: current().revision, fence: binding.fence, manifestHash: sha256EvidenceValue(artifacts) } });
  tasks.submitForReview(worker, { ...revision(), ...binding, artifactRefs: artifacts });
  const approve = (operator, gate) => {
    const latest = revision();
    const attestation = control.evidence.record(operator, { files, binding: { ...evidenceScope, kind: 'gate',
      taskRevision: latest.expectedRevision, gate, decision: 'approved' } });
    return tasks.decideGate(operator, { ...latest, gate, decision: 'approved', evidenceRef: attestation.evidenceRef });
  };
  assert.equal(approve(reviewer, 'review').state, 'waiting_review');
  assert.equal(approve(reviewer, 'acceptance').state, 'waiting_review');
  assert.throws(() => approve(admin, 'merge'), { code: 'EVIDENCE' });
  const merged = workspaces.mergePatch(admin, mergeArgs);
  assert.equal(merged.status, 'merged');
  assert.equal(verifyBytes(), evidenceRef);
  const post = workspaces.recordVerification(reviewer, { ...verification, commitId: merged.commitId });
  const accepted = workspaces.acceptVerification(admin, { projectId, patchId: patch.patchId, verificationId: post.verificationId });
  const completed = approve(admin, 'merge');
  assert.equal(completed.state, 'completed');
  console.log(JSON.stringify({ directory, taskId, state: completed.state, patchId: patch.patchId, commitId: merged.commitId,
    acceptanceId: accepted.acceptanceId, evidenceRef, path, isolatedVerification: isolated }));
} finally {
  db.close();
}
