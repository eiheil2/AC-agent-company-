import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorkspaceService, migrateWorkspaces, normalizeWorkspacePath } from '../src/ac-workspaces.mjs';

const projectId = 'project';
const maintainer = { agentId: 'maintainer' };
const reviewer = { agentId: 'reviewer' };
const verifier = { agentId: 'verifier' };
const workerActions = new Set(['readFile', 'writeFiles', 'submitPatch']);

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const leases = new Map();
  const denied = new Set();
  const authorize = ({ action, actor, projectId: target, paths = [] }) => {
    if (target !== projectId || paths.some(path => denied.has(path))) return false;
    if (workerActions.has(action)) return actor.agentId.startsWith('worker-');
    if (['readMergeFile', 'recordVerification'].includes(action)) return actor.agentId === verifier.agentId;
    if (['getVerification', 'acceptVerification'].includes(action)) return actor.agentId === reviewer.agentId;
    return actor.agentId === maintainer.agentId;
  };
  const isFenceCurrent = ({ projectId: target, taskId, attemptId, agentId, fence }) => {
    const live = leases.get(taskId);
    return target === projectId && live?.agentId === agentId && live.attemptId === attemptId && live.fence === fence;
  };
  const service = createWorkspaceService(db, { authorize, isFenceCurrent });
  const head = service.initializeProject(maintainer, {
    projectId,
    files: [
      { path: 'src/shared.txt', content: 'base' },
      { path: 'src/remove.txt', content: 'remove me' },
      { path: 'secrets/notes.txt', content: 'read-only' },
      { path: 'src-extra/outside.txt', content: 'outside' },
    ],
  });
  const assign = (name, extras = {}) => {
    const { assignmentId = `assignment-${name}`, taskId = `task-${name}`, attemptId = `attempt-${name}`, fence = 1,
      readPaths = ['src/'], writePaths = ['src/'], baseCommitId = head.commitId } = extras;
    const actor = { agentId: `worker-${name}`, taskId, attemptId, fence };
    leases.set(taskId, actor);
    const assignment = service.assignWork(maintainer, { ...actor, projectId, assignmentId, readPaths, writePaths, baseCommitId });
    assert.equal(assignment.revision, 0);
    return { actor, assignmentId };
  };
  const write = ({ actor, assignmentId }, content, expectedRevision = 0, path = 'src/shared.txt') =>
    service.writeFiles(actor, { assignmentId, expectedRevision, changes: [{ path, content }] });
  const read = ({ actor, assignmentId }, path = 'src/shared.txt') => service.readFile(actor, { assignmentId, path });
  const submit = ({ actor, assignmentId }, expectedRevision = 1) => service.submitPatch(actor, { assignmentId, expectedRevision });
  const verify = ({ patchId, snapshotId }, extra = {}) => service.recordVerification(verifier, {
    projectId, patchId, snapshotId, outcome: 'passed', evidenceRef: 'test-run/initial', ...extra,
  });
  const merge = ({ patchId }, { verificationId }) => service.mergePatch(maintainer, { projectId, patchId, verificationId });
  return { db, leases, denied, authorize, isFenceCurrent, service, head, assign, write, read, submit, verify, merge };
}

test('E04: overlapping workers have isolated snapshots, ordered CAS merges, and patch-linked verification', t => {
  const { db, service, head, assign, write, read, submit, verify, merge, authorize, isFenceCurrent } = fixture(t);
  const otherService = createWorkspaceService(db, { authorize, isFenceCurrent });
  const left = assign('left');
  const right = assign('right');
  assert.deepEqual(write(left, 'left'), { revision: 1 });
  assert.equal(read(left).file.content.toString(), 'left');
  assert.equal(read(right).file.content.toString(), 'base');
  assert.deepEqual(write(right, 'right'), { revision: 1 });
  const first = submit(left);
  const second = submit(right);
  assert.deepEqual(submit(left), first);
  assert.equal(first.baseCommitId, head.commitId);
  assert.equal(first.assignment.taskId, left.actor.taskId);
  assert.equal(first.assignment.attemptId, left.actor.attemptId);
  assert.equal(first.assignment.agentId, left.actor.agentId);
  assert.equal(first.assignment.fence, left.actor.fence);
  assert.equal(first.changes[0].beforeBlobId, second.changes[0].beforeBlobId);
  assert.notEqual(first.changes[0].afterBlobId, second.changes[0].afterBlobId);
  assert.ok(first.sequence < second.sequence);
  assert.deepEqual(otherService.prepareMerge(maintainer, { projectId }), {
    status: 'ready', patchId: first.patchId, baseCommitId: head.commitId, snapshotId: first.snapshotId,
  });
  assert.throws(() => verify(second), { code: 'QUEUE_ORDER' });
  assert.throws(() => verify(first, { snapshotId: second.snapshotId }), { code: 'VERIFICATION_MISMATCH' });
  assert.equal(service.readMergeFile(verifier, { projectId, patchId: first.patchId, path: 'src/shared.txt' }).file.content.toString(), 'left');
  const firstVerification = verify(first);
  const firstCommit = merge(first, firstVerification);
  assert.equal(firstCommit.status, 'merged');
  assert.equal(firstCommit.patchId, first.patchId);
  assert.equal(firstCommit.verificationId, firstVerification.verificationId);
  assert.equal(firstCommit.parentCommitId, head.commitId);
  assert.equal(otherService.getHead(maintainer, { projectId }).commitId, firstCommit.commitId);
  assert.equal(service.getCommit(maintainer, { projectId, commitId: head.commitId }).snapshotId, first.baseSnapshotId);
  assert.deepEqual(merge(second, firstVerification), {
    status: 'conflict', patchId: second.patchId, baseCommitId: head.commitId, resolutionCommitId: firstCommit.commitId,
  });
  assert.equal(service.getPatch(maintainer, { projectId, patchId: second.patchId }).status, 'conflict');
  assert.equal(read(right).file.content.toString(), 'right');
  assert.deepEqual(service.prepareMerge(maintainer, { projectId }), { status: 'empty' });

  const retry = assign('right', { assignmentId: 'assignment-right-rebase', baseCommitId: firstCommit.commitId });
  assert.equal(read(retry).file.content.toString(), 'left');
  write(retry, 'left + right');
  const rebased = submit(retry);
  assert.notEqual(rebased.patchId, second.patchId);
  assert.equal(rebased.changes[0].beforeBlobId, first.changes[0].afterBlobId);
  assert.throws(() => merge(rebased, firstVerification), { code: 'VERIFICATION_REQUIRED' });
  const rebasedVerification = verify(rebased, { evidenceRef: 'test-run/rebased' });
  const secondCommit = merge(rebased, rebasedVerification);
  assert.equal(secondCommit.parentCommitId, firstCommit.commitId);
  assert.equal(secondCommit.verificationId, rebasedVerification.verificationId);
  assert.equal(secondCommit.patchId, rebased.patchId);
  const firstPostMerge = verify(first, { commitId: firstCommit.commitId, evidenceRef: 'test-run/left-commit' });
  const secondPostMerge = verify(rebased, { commitId: secondCommit.commitId, evidenceRef: 'test-run/rebased-commit' });
  assert.equal(firstPostMerge.patchId, first.patchId);
  assert.equal(firstPostMerge.commitId, firstCommit.commitId);
  assert.equal(secondPostMerge.patchId, rebased.patchId);
  assert.equal(secondPostMerge.commitId, secondCommit.commitId);
  assert.deepEqual(verify(first), firstVerification);
  assert.deepEqual(merge(first, firstVerification), firstCommit);
  assert.equal(service.getHead(maintainer, { projectId }).commitId, secondCommit.commitId);
  assert.equal(service.readMergeFile(verifier, { projectId, patchId: rebased.patchId, path: 'src/shared.txt' }).file.content.toString(), 'left + right');
  assert.equal(service.readMergeFile(verifier, { projectId, patchId: first.patchId, path: 'src/shared.txt' }).file.content.toString(), 'left');
});

test('a newer live fence blocks a worker before submission and prevents merging previously verified work', t => {
  const { db, service, head, leases, authorize, assign, read, write, submit, verify, merge } = fixture(t);
  const stale = assign('old');
  write(stale, 'late');
  leases.set(stale.actor.taskId, { ...stale.actor, fence: 2 });
  assert.throws(() => submit(stale), { code: 'STALE_FENCE' });
  assert.throws(() => read(stale), { code: 'STALE_FENCE' });
  assert.throws(() => write(stale, 'late again', 1), { code: 'STALE_FENCE' });
  assert.throws(() => submit({ ...stale, actor: { ...stale.actor, fence: 2 } }), { code: 'DENIED' });
  assert.deepEqual(service.prepareMerge(maintainer, { projectId }), { status: 'empty' });

  const queued = assign('queued');
  write(queued, 'queued');
  const patch = submit(queued);
  const evidence = verify(patch);
  const lostAuthority = createWorkspaceService(db, { authorize, isFenceCurrent: async () => true });
  assert.throws(() => lostAuthority.prepareMerge(maintainer, { projectId }), { code: 'FENCE_UNAVAILABLE' });
  assert.equal(service.getPatch(maintainer, { projectId, patchId: patch.patchId }).status, 'queued');
  const noAuthority = createWorkspaceService(db, { authorize });
  assert.throws(() => noAuthority.prepareMerge(maintainer, { projectId }), { code: 'DENIED' });
  assert.equal(service.getPatch(maintainer, { projectId, patchId: patch.patchId }).status, 'queued');
  leases.delete(queued.actor.taskId);
  assert.deepEqual(merge(patch, evidence), {
    status: 'stale_fence', patchId: patch.patchId, baseCommitId: head.commitId, resolutionCommitId: head.commitId,
  });
  assert.equal(service.getHead(maintainer, { projectId }).commitId, head.commitId);
});

test('enforces separate read/write scopes, live authorization, and canonical logical paths', t => {
  const { service, head, assign, write, read, submit, denied } = fixture(t);
  const worker = assign('scope', { readPaths: ['src/', 'secrets/'], writePaths: ['src/'] });
  const other = assign('other');
  assert.throws(() => service.assignWork(maintainer, {
    ...worker.actor, projectId, assignmentId: 'outside', baseCommitId: head.commitId,
    readPaths: ['src/'], writePaths: ['secrets/'],
  }), { code: 'INVALID' });
  assert.equal(read(worker, 'secrets/notes.txt').file.content.toString(), 'read-only');
  assert.throws(() => write(worker, 'overwrite', 0, 'secrets/notes.txt'), { code: 'DENIED' });
  assert.throws(() => read(worker, 'src-extra/outside.txt'), { code: 'DENIED' });
  assert.throws(() => read({ ...worker, actor: other.actor }), { code: 'DENIED' });
  for (const path of ['../escape', 'src/../secret', '/abs', 'src//x', 'src/./x', 'src/', 'C:/src/file', 'C:\\tmp\\x',
    '\\\\host\\share\\file', '//host/share', 'src/name:stream', 'src/%2e%2e/file', 'src/%252f', 'src/NUL.txt',
    'src/x.', 'src/ name', 'src/a\u0000', 'src/x\n', 'src/ｅ.txt']) {
    assert.throws(() => normalizeWorkspacePath(path), { code: 'INVALID' }, path);
    assert.throws(() => read(worker, path), { code: 'INVALID' }, path);
  }
  assert.equal(normalizeWorkspacePath('src/.hidden/read-me_2.ts'), 'src/.hidden/read-me_2.ts');
  assert.throws(() => write(worker, 'collision', 0, 'src/SHARED.txt'), { code: 'PATH_CONFLICT' });
  assert.throws(() => write(worker, 'collision', 0, 'src/shared.txt/child'), { code: 'PATH_CONFLICT' });
  assert.equal(read(worker).revision, 0);
  assert.deepEqual(write(worker, 'base'), { revision: 0 });
  assert.throws(() => submit(worker, 0), { code: 'EMPTY_PATCH' });
  const bytes = Uint8Array.from([0, 0xff]);
  assert.deepEqual(write(worker, bytes), { revision: 1 });
  bytes.fill(0);
  const result = read(worker).file.content;
  assert.deepEqual(result, Buffer.from([0, 0xff]));
  result.fill(1);
  assert.deepEqual(read(worker).file.content, Buffer.from([0, 0xff]));
  assert.throws(() => write(worker, 'stale revision'), { code: 'CONFLICT' });
  assert.deepEqual(write(worker, null, 1, 'src/remove.txt'), { revision: 2 });
  assert.deepEqual(read(worker, 'src/remove.txt'), { revision: 2, file: null });
  assert.equal(read(other, 'src/remove.txt').file.content.toString(), 'remove me');
  denied.add('src/shared.txt');
  assert.throws(() => read(worker), { code: 'DENIED' });
  assert.throws(() => submit(worker, 2), { code: 'DENIED' });
  denied.clear();
  const patch = submit(worker, 2);
  assert.equal(patch.changes.find(({ path }) => path === 'src/remove.txt').afterBlobId, null);
  assert.throws(() => write(worker, 'submitted', 2), { code: 'SUBMITTED' });
});

test('acceptance records a separate decision about passing post-merge evidence for the exact commit', t => {
  const { service, assign, write, submit, verify, merge, head } = fixture(t);
  const worker = assign('evidence');
  write(worker, 'new content');
  const patch = submit(worker);
  const failed = verify(patch, { outcome: 'failed' });
  assert.throws(() => merge(patch, failed), { code: 'VERIFICATION_REQUIRED' });
  const preMerge = verify(patch);
  const select = verificationId => ({ projectId, patchId: patch.patchId, verificationId });
  assert.equal(preMerge.phase, 'pre_merge');
  assert.deepEqual(service.getVerification(reviewer, select(preMerge.verificationId)), { verification: preMerge, acceptance: null });
  assert.throws(() => service.acceptVerification(reviewer, select(preMerge.verificationId)), { code: 'VERIFICATION_REQUIRED' });
  assert.throws(() => service.recordVerification(worker.actor, {
    projectId, patchId: patch.patchId, snapshotId: patch.snapshotId, outcome: 'passed', evidenceRef: 'assertion',
  }), { code: 'DENIED' });
  const commit = merge(patch, preMerge);
  assert.throws(() => verify(patch, { commitId: head.commitId }), { code: 'VERIFICATION_MISMATCH' });
  const postFailed = verify(patch, { commitId: commit.commitId, outcome: 'failed', evidenceRef: 'test-run/post-fail' });
  assert.throws(() => service.acceptVerification(reviewer, select(postFailed.verificationId)), { code: 'VERIFICATION_REQUIRED' });
  const postMerge = verify(patch, { commitId: commit.commitId, evidenceRef: 'test-run/post-merge' });
  assert.equal(postMerge.phase, 'post_merge');
  assert.equal(postMerge.commitId, commit.commitId);
  assert.equal(postMerge.snapshotId, commit.snapshotId);
  assert.equal(postMerge.verifiedBy, verifier.agentId);
  assert.throws(() => service.acceptVerification(verifier, select(postMerge.verificationId)), { code: 'DENIED' });
  assert.equal(service.getVerification(reviewer, select(postMerge.verificationId)).acceptance, null);
  const accepted = service.acceptVerification(reviewer, select(postMerge.verificationId));
  assert.equal(accepted.acceptedBy, reviewer.agentId);
  assert.ok(accepted.acceptanceId);
  assert.deepEqual(service.acceptVerification(reviewer, select(postMerge.verificationId)), accepted);
  assert.deepEqual(service.getVerification(reviewer, select(postMerge.verificationId)), {
    verification: postMerge, acceptance: { acceptanceId: accepted.acceptanceId, acceptedBy: reviewer.agentId },
  });
  assert.equal(service.getVerification(reviewer, select(preMerge.verificationId)).acceptance, null);
});

test('default denial and SQL immutability preserve project history', t => {
  const { db, head, service, assign, write, submit, verify, merge } = fixture(t);
  migrateWorkspaces(db);
  const defaultDeny = createWorkspaceService(db);
  assert.throws(() => defaultDeny.getHead(maintainer, { projectId }), { code: 'DENIED' });
  const asyncPolicy = createWorkspaceService(db, { authorize: async () => true });
  assert.throws(() => asyncPolicy.getHead(maintainer, { projectId }), { code: 'DENIED' });
  const worker = assign('immutable');
  write(worker, 'immutable patch');
  const patch = submit(worker);
  const evidence = verify(patch);
  assert.throws(() => db.prepare('UPDATE ac_ws_snapshot SET manifest_json=? WHERE snapshot_id=?').run('[]', head.snapshotId), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM ac_ws_patch WHERE patch_id=?').run(patch.patchId), /immutable/);
  assert.throws(() => db.prepare('UPDATE ac_ws_verification SET evidence_ref=? WHERE verification_id=?').run('replacement', evidence.verificationId), /immutable/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO ac_ws_patch VALUES (?,?,?,?,?)')
    .run('replacement', worker.assignmentId, head.snapshotId, '[]', 1), /immutable/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO ac_ws_blob VALUES (?,?)')
    .run(patch.changes[0].afterBlobId, Buffer.from('forged')), /immutable/);

  db.exec(`CREATE TRIGGER test_fail_resolution BEFORE UPDATE ON ac_ws_queue
    BEGIN SELECT RAISE(ABORT, 'simulate failed queue resolution'); END;`);
  assert.throws(() => merge(patch, evidence), /simulate failed queue resolution/);
  assert.equal(service.getHead(maintainer, { projectId }).commitId, head.commitId);
  assert.equal(service.getPatch(maintainer, { projectId, patchId: patch.patchId }).status, 'queued');
  assert.equal(db.prepare('SELECT COUNT(*) AS total FROM ac_ws_project_commit').get().total, 1);
  db.exec('DROP TRIGGER test_fail_resolution');
  assert.equal(merge(patch, evidence).status, 'merged');
});
