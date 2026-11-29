import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdtempSync, mkdirSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createWorkspaceFilesBridge } from '../src/ac-workspace-files.mjs';
import { createWorkspaceService } from '../src/ac-workspaces.mjs';

const linux = { skip: process.platform !== 'linux' };
const projectId = 'sample';
const maintainer = { agentId: 'maintainer' };
const reviewer = { agentId: 'reviewer' };
const workerOps = ['readFile', 'writeFiles', 'submitPatch'];

function fixture(t) {
  const container = mkdtempSync(join(tmpdir(), 'ac-workspace-files-test-'));
  const scratchRoot = join(container, 'scratch');
  mkdirSync(scratchRoot, { mode: 0o700 });
  const outside = join(container, 'outside.txt');
  writeFileSync(outside, 'outside scratch');
  const db = new DatabaseSync(':memory:');
  t.after(() => {
    db.close();
    assert.ok(container.startsWith(join(tmpdir(), 'ac-workspace-files-test-')));
    rmSync(container, { recursive: true, force: true });
  });
  const live = new Map();
  const denied = new Set();
  const workspaces = createWorkspaceService(db, {
    authorize: ({ action, actor, projectId: target, paths = [] }) => {
      if (target !== projectId || paths.some(path => denied.has(path))) return false;
      return workerOps.includes(action) ? actor.agentId.startsWith('worker-') :
        actor.agentId === 'maintainer' || actor.agentId === 'reviewer';
    },
    isFenceCurrent: binding => live.get(binding.taskId) === binding.fence,
  });
  const bridge = createWorkspaceFilesBridge(workspaces, { scratchRoot });
  const head = workspaces.initializeProject(maintainer, { projectId, files: [
    { path: 'src/shared.txt', content: 'original' },
    { path: 'src/remove.txt', content: 'remove me' },
    { path: 'guides/readonly.txt', content: 'read-only baseline' },
    { path: 'private/secret.txt', content: 'out of scope' },
  ] });
  function assignment(name) {
    const actor = { agentId: `worker-${name}`, taskId: `task-${name}`, attemptId: `attempt-${name}`, fence: 1 };
    const assignmentId = `assignment-${name}`;
    live.set(actor.taskId, actor.fence);
    workspaces.assignWork(maintainer, { ...actor, projectId, assignmentId, baseCommitId: head.commitId,
      readPaths: ['src/', 'guides/'], writePaths: ['src/'] });
    return { actor, assignmentId };
  }
  return { bridge, workspaces, scratchRoot, outside, live, denied, assignment, head };
}

function makeCheckout(bridge, work, files) {
  return bridge.materialize(work.actor, { assignmentId: work.assignmentId, expectedRevision: 0, files });
}
const writable = path => ({ path, writable: true });
const readonly = path => ({ path });

test('E04 real files produce revision-bound patch, independent verification and merge', linux, t => {
  const { bridge, workspaces, head, assignment } = fixture(t);
  const left = assignment('left');
  const right = assignment('right');
  const files = [writable('src/shared.txt'), writable('src/remove.txt'), writable('src/generated/new.txt'), readonly('guides/readonly.txt')];
  const first = makeCheckout(bridge, left, files);
  const second = makeCheckout(bridge, right, files);
  assert.notEqual(first.directory, second.directory);
  assert.equal(lstatSync(first.directory).mode & 0o777, 0o700);
  assert.equal(lstatSync(join(first.directory, 'guides/readonly.txt')).mode & 0o777, 0o400);
  assert.equal(readFileSync(join(first.directory, 'guides/readonly.txt'), 'utf8'), 'read-only baseline');
  assert.equal(existsSync(join(first.directory, 'private')), false);
  assert.equal(existsSync(join(first.directory, 'src/generated/new.txt')), false);
  writeFileSync(join(first.directory, 'src/shared.txt'), 'left edit');
  writeFileSync(join(first.directory, 'src/generated/new.txt'), Buffer.from([0, 1, 2, 255]));
  unlinkSync(join(first.directory, 'src/remove.txt'));
  assert.equal(readFileSync(join(second.directory, 'src/shared.txt'), 'utf8'), 'original');
  writeFileSync(join(second.directory, 'src/shared.txt'), 'right edit');

  const result = bridge.collect(left.actor, first);
  assert.deepEqual(result, { assignmentId: left.assignmentId, revision: 1, changes: [
    { path: 'src/shared.txt', kind: 'modified' }, { path: 'src/remove.txt', kind: 'deleted' }, { path: 'src/generated/new.txt', kind: 'added' },
  ] });
  assert.equal(bridge.collect(right.actor, second).revision, 1);
  assert.throws(() => bridge.collect(left.actor, first), { code: 'DENIED' });
  const patch = workspaces.submitPatch(left.actor, { assignmentId: left.assignmentId, expectedRevision: result.revision });
  const competing = workspaces.submitPatch(right.actor, { assignmentId: right.assignmentId, expectedRevision: 1 });
  assert.equal(patch.baseCommitId, head.commitId);
  assert.equal(patch.assignment.attemptId, left.actor.attemptId);
  const mergedFile = path => workspaces.readMergeFile(reviewer, { projectId, patchId: patch.patchId, path }).file;
  assert.deepEqual(mergedFile('src/generated/new.txt').content, Buffer.from([0, 1, 2, 255]));
  assert.equal(mergedFile('src/remove.txt'), null);
  assert.equal(mergedFile('src/shared.txt').content.toString(), 'left edit');
  const evidence = workspaces.recordVerification(reviewer, {
    projectId, patchId: patch.patchId, snapshotId: patch.snapshotId, outcome: 'passed', evidenceRef: 'workspace-files-test/verified-bytes',
  });
  assert.equal(workspaces.mergePatch(maintainer, { projectId, patchId: patch.patchId, verificationId: evidence.verificationId }).status, 'merged');
  assert.equal(workspaces.prepareMerge(maintainer, { projectId }).status, 'conflict');
  assert.equal(workspaces.getPatch(maintainer, { projectId, patchId: competing.patchId }).status, 'conflict');
});

test('checkout enforces exact read and write scopes and rejects tampering with read-only files', linux, t => {
  const { bridge, workspaces, assignment, scratchRoot } = fixture(t);
  const work = assignment('readonly');
  assert.throws(() => makeCheckout(bridge, work, [readonly('private/secret.txt')]), { code: 'DENIED' });
  assert.throws(() => makeCheckout(bridge, work, [writable('guides/readonly.txt')]), { code: 'DENIED' });
  assert.throws(() => makeCheckout(bridge, work, [writable('src/../private/secret.txt')]), { code: 'INVALID' });
  assert.throws(() => makeCheckout(bridge, work, [writable('src/A.txt'), writable('src/a.txt')]), { code: 'PATH_CONFLICT' });
  assert.deepEqual(readdirSync(scratchRoot), []);
  const checkout = makeCheckout(bridge, work, [writable('src/shared.txt'), readonly('guides/readonly.txt')]);
  const localReadOnly = join(checkout.directory, 'guides/readonly.txt');
  chmodSync(localReadOnly, 0o600);
  writeFileSync(localReadOnly, 'changed');
  writeFileSync(join(checkout.directory, 'src/shared.txt'), 'should not sync');
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'READ_ONLY_PATH' });
  assert.equal(workspaces.readFile(work.actor, { assignmentId: work.assignmentId, path: 'src/shared.txt' }).revision, 0);
  writeFileSync(localReadOnly, 'read-only baseline');
  const extra = join(checkout.directory, 'src/unlisted.txt');
  writeFileSync(extra, 'outside of the checkout plan');
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'OUT_OF_SCOPE' });
  unlinkSync(extra);
  assert.equal(bridge.collect(work.actor, checkout).revision, 1);
});

test('checkout refuses leaf and ancestor symlinks, hardlinks and replacement directories', linux, t => {
  const { bridge, assignment, outside, scratchRoot } = fixture(t);
  const work = assignment('links');
  const checkout = makeCheckout(bridge, work, [writable('src/shared.txt')]);
  const local = join(checkout.directory, 'src/shared.txt');
  unlinkSync(local);
  symlinkSync(outside, local);
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'UNSAFE_PATH' });
  unlinkSync(local);
  linkSync(outside, local);
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'UNSAFE_PATH' });
  unlinkSync(local);
  const source = join(checkout.directory, 'src');
  const saved = join(scratchRoot, 'saved-src');
  renameSync(source, saved);
  symlinkSync(saved, source, 'dir');
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'UNSAFE_PATH' });
  assert.equal(readFileSync(outside, 'utf8'), 'outside scratch');
  const formerCheckout = join(scratchRoot, 'former-checkout');
  renameSync(checkout.directory, formerCheckout);
  mkdirSync(checkout.directory, { mode: 0o700 });
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'UNSAFE_PATH' });
});

test('stale lease, policy revocation, and logical revision drift block collecting real changes', linux, t => {
  const { bridge, workspaces, assignment, denied, live } = fixture(t);
  const work = assignment('stale');
  const checkout = makeCheckout(bridge, work, [writable('src/shared.txt')]);
  writeFileSync(join(checkout.directory, 'src/shared.txt'), 'changed on disk');
  assert.throws(() => bridge.collect({ ...work.actor, fence: 9 }, checkout), { code: 'DENIED' });
  live.set(work.actor.taskId, 2);
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'STALE_FENCE' });
  live.set(work.actor.taskId, 1);
  denied.add('src/shared.txt');
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'DENIED' });
  denied.clear();
  workspaces.writeFiles(work.actor, { assignmentId: work.assignmentId, expectedRevision: 0, changes: [{ path: 'src/remove.txt', content: 'advanced elsewhere' }] });
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'CONFLICT' });
});

test('private root identity, file limits and clean collection are verified', linux, t => {
  const { bridge, workspaces, assignment, scratchRoot } = fixture(t);
  const work = assignment('bounded');
  const alias = join(scratchRoot, 'alias');
  symlinkSync(scratchRoot, alias, 'dir');
  assert.throws(() => createWorkspaceFilesBridge(workspaces, { scratchRoot: alias }), { code: 'UNSAFE_PATH' });
  chmodSync(scratchRoot, 0o755);
  assert.throws(() => createWorkspaceFilesBridge(workspaces, { scratchRoot }), { code: 'UNSAFE_PATH' });
  chmodSync(scratchRoot, 0o700);
  const checkout = makeCheckout(bridge, work, [writable('src/shared.txt')]);
  const local = join(checkout.directory, 'src/shared.txt');
  truncateSync(local, 4 * 1024 * 1024 + 1);
  assert.throws(() => bridge.collect(work.actor, checkout), { code: 'CHECKOUT_LIMIT' });
  writeFileSync(local, 'original');
  assert.deepEqual(bridge.collect(work.actor, checkout), { assignmentId: work.assignmentId, revision: 0, changes: [] });
  const secondCheckout = makeCheckout(bridge, work, [writable('src/shared.txt')]);
  bridge.forgetCheckout(work.actor, secondCheckout);
  assert.throws(() => bridge.collect(work.actor, secondCheckout), { code: 'DENIED' });
});
