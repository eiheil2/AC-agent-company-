import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createIsolatedRunner } from '../src/ac-isolated-runner.mjs';
import { createWorkspaceFilesBridge } from '../src/ac-workspace-files.mjs';
import { createWorkspaceService } from '../src/ac-workspaces.mjs';
import { createSkillService } from '../src/ac-skills.mjs';

const bubblewrap = '/usr/bin/bwrap';
const actor = Object.freeze({ principal_id: 'ac-worker', attemptId: 'attempt', fence: 7 });
const capability = process.platform === 'linux' && spawnSync(bubblewrap, [
  '--unshare-all', '--unshare-user', '--unshare-net', '--disable-userns', '--cap-drop', 'ALL',
  '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
  '--', '/usr/bin/true',
], { env: {}, stdio: 'ignore', timeout: 2_000 }).status === 0;
const linux = { skip: process.platform !== 'linux' && 'Requires Linux procfs' };
const live = { skip: !capability && 'Requires Bubblewrap with Linux namespace support' };

function fixture(t, config = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-isolated-runner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  chmodSync(directory, 0o700);
  const workspacePath = join(directory, 'checkout');
  mkdirSync(workspacePath, { mode: 0o700 });
  const fixturePath = join(workspacePath, 'fixture.txt');
  const outsidePath = join(directory, 'outside.txt');
  writeFileSync(fixturePath, 'checked out', { mode: 0o600 });
  writeFileSync(outsidePath, 'unmounted sibling', { mode: 0o600 });
  const runner = createIsolatedRunner({ enabled: true, workspaceRoot: directory,
    commands: [{ id: 'check', executable: '/usr/bin/true', args: [] }], authorize: () => true, ...config });
  return { directory, workspacePath, fixturePath, outsidePath, runner,
    request: { actor, commandId: 'check', workspacePath } };
}

const nodeCommand = code => ({ id: 'check', executable: process.execPath, args: ['-e', code] });

test('disabled and missing, rejected, throwing or async authority never spawn', linux, async t => {
  const disabled = createIsolatedRunner();
  await assert.rejects(disabled.run({}), { code: 'DISABLED' });
  for (const authorize of [undefined, () => false, () => ({ allowed: true }), () => { throw new Error('policy down'); },
    () => Promise.resolve(true), () => Promise.reject(new Error('policy down'))]) {
    const { request, runner } = fixture(t, { authorize, bubblewrapPath: '/nonexistent/bwrap' });
    await assert.rejects(runner.run(request), { code: 'DENIED' });
  }
  const { request, runner } = fixture(t, { bubblewrapPath: '/nonexistent/bwrap' });
  await assert.rejects(runner.run({ ...request, commandId: 'unapproved' }), { code: 'DENIED' });
  await assert.rejects(runner.run({ ...request, args: ['unapproved'] }), { code: 'INVALID' });
  await assert.rejects(runner.run(request), { code: 'ISOLATION_UNAVAILABLE' });
});

test('a missing Bubblewrap binary cannot run the approved executable on the host', linux, async t => {
  const { directory, request } = fixture(t);
  const marker = join(directory, 'host-exec-marker');
  const runner = createIsolatedRunner({ enabled: true, workspaceRoot: directory, authorize: () => true,
    bubblewrapPath: '/nonexistent/bwrap',
    commands: [nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`)] });
  await assert.rejects(runner.run(request), { code: 'ISOLATION_UNAVAILABLE' });
  assert.throws(() => statSync(marker), { code: 'ENOENT' });
});

test('rejects workspace paths, links, other permissions and changed scratch root', linux, async t => {
  const { directory, workspacePath, outsidePath, runner, request } = fixture(t);
  const rootAlias = `${directory}/../${directory.split('/').at(-1)}/checkout`;
  const sibling = `${directory}-elsewhere`;
  const symlinkDirectory = join(directory, 'alias');
  symlinkSync(workspacePath, symlinkDirectory);
  const insecure = join(directory, 'insecure');
  mkdirSync(insecure, { mode: 0o755 });
  await assert.rejects(runner.run({ ...request, workspacePath: rootAlias }), { code: 'INVALID' });
  for (const candidate of [directory, sibling, symlinkDirectory, insecure]) {
    await assert.rejects(runner.run({ ...request, workspacePath: candidate }), { code: 'UNSAFE_WORKSPACE' });
  }
  symlinkSync(outsidePath, join(workspacePath, 'linked.txt'));
  await assert.rejects(runner.run(request), { code: 'UNSAFE_WORKSPACE' });
  const second = fixture(t);
  linkSync(second.outsidePath, join(second.workspacePath, 'hardlink.txt'));
  await assert.rejects(second.runner.run(second.request), { code: 'UNSAFE_WORKSPACE' });
  chmodSync(directory, 0o755);
  await assert.rejects(runner.run(request), { code: 'UNSAFE_WORKSPACE' });
});

test('rechecks authorization directly before spawning the frozen command and args', linux, async t => {
  const seen = [];
  const commands = [{ id: 'check', executable: '/usr/bin/true', args: ['plain argument'] }];
  const { workspacePath, request, runner } = fixture(t, { commands, authorize(subject) {
    seen.push(subject);
    return seen.length === 1;
  } });
  commands[0].args[0] = 'changed after configuring';
  await assert.rejects(runner.run(request), { code: 'DENIED' });
  assert.equal(seen.length, 2);
  for (const subject of seen) {
    assert.deepEqual(subject, { actor, workspacePath, command: { id: 'check', executable: '/usr/bin/true', args: ['plain argument'] } });
    assert.ok(Object.isFrozen(subject.command) && Object.isFrozen(subject.command.args));
  }
});

test('real checkout and Node command run with read-only files, private tmp, namespaces and a cleared environment', live, async t => {
  const secretKey = 'AC_ISOLATED_RUNNER_FIXTURE_SECRET';
  const oldEnv = process.env[secretKey];
  process.env[secretKey] = 'host-only test value';
  t.after(() => {
    if (oldEnv === undefined) delete process.env[secretKey];
    else process.env[secretKey] = oldEnv;
  });
  const script = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    assert.equal(process.cwd(), '/work');
    assert.equal(process.env.${secretKey}, undefined);
    assert.equal(process.env.HOME, '/tmp');
    assert.equal(fs.readFileSync('/work/fixture.txt', 'utf8'), 'checked out');
    assert.throws(() => fs.readFileSync('/work/../outside.txt'), { code: 'ENOENT' });
    assert.throws(() => fs.readFileSync('/etc/passwd'), { code: 'ENOENT' });
    assert.throws(() => fs.writeFileSync('/work/fixture.txt', 'modified'), { code: 'EROFS' });
    assert.throws(() => fs.writeFileSync('/usr/bin/ac-isolated-write-fixture', 'modified'), { code: 'EROFS' });
    fs.writeFileSync('/tmp/cache', 'scratch');
    assert.equal(fs.readFileSync('/tmp/cache', 'utf8'), 'scratch');
    console.log(fs.statSync('/proc/self/ns/net').ino);
    console.error('benign stderr');
    process.exitCode = 9;
  `;
  const { fixturePath, request, runner } = fixture(t, { commands: [nodeCommand(script)] });
  const result = await runner.run(request);
  assert.equal(result.exitCode, 9);
  assert.equal(result.stderr, 'benign stderr\n');
  assert.match(result.stdout, /^\d+\n$/u);
  assert.notEqual(Number(result.stdout), statSync('/proc/self/ns/net').ino);
  assert.equal(readFileSync(fixturePath, 'utf8'), 'checked out');
});

test('runs a materialized SQLite checkout only while its exact attempt is current', live, async t => {
  const { directory: scratchRoot } = fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const maintainer = { agentId: 'maintainer' };
  const worker = { agentId: 'worker', taskId: 'task', attemptId: 'attempt', fence: 1 };
  const projectId = 'isolated-runner-test';
  let currentFence = 1;
  const isFenceCurrent = binding => binding.taskId === worker.taskId && binding.attemptId === worker.attemptId && binding.fence === currentFence;
  const workspaces = createWorkspaceService(db, {
    authorize: ({ actor, projectId: target }) => target === projectId && [maintainer.agentId, worker.agentId].includes(actor.agentId),
    isFenceCurrent,
  });
  const bridge = createWorkspaceFilesBridge(workspaces, { scratchRoot });
  const head = workspaces.initializeProject(maintainer, { projectId, files: [
    { path: 'test/fixture.txt', content: 'from SQLite checkout' },
    { path: 'private/fixture.txt', content: 'outside the assignment' },
  ] });
  workspaces.assignWork(maintainer, { ...worker, projectId, assignmentId: 'assignment', baseCommitId: head.commitId,
    readPaths: ['test/'], writePaths: ['test/'] });
  const checkout = bridge.materialize(worker, { assignmentId: 'assignment', expectedRevision: 0,
    files: [{ path: 'test/fixture.txt' }] });
  const runner = createIsolatedRunner({ enabled: true, workspaceRoot: scratchRoot,
    commands: [nodeCommand(`
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      assert.equal(fs.readFileSync('test/fixture.txt', 'utf8'), 'from SQLite checkout');
      assert.equal(fs.existsSync('private/fixture.txt'), false);
      console.log('verified SQLite checkout');
    `)],
    authorize: ({ actor, workspacePath, command }) => actor === worker && workspacePath === checkout.directory &&
      command.id === 'check' && isFenceCurrent(actor),
  });
  const request = { actor: worker, workspacePath: checkout.directory, commandId: 'check' };
  assert.deepEqual(await runner.run(request), { commandId: 'check', exitCode: 0, stdout: 'verified SQLite checkout\n', stderr: '' });
  currentFence++;
  await assert.rejects(runner.run(request), { code: 'DENIED' });
});

test('a third-party skill advances from quarantine only after an isolated test and independent review', live, async t => {
  const { directory, workspacePath } = fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const owner = Object.freeze({ principal_id: 'skill-author', task_id: 'skill-test' });
  const reviewer = Object.freeze({ principal_id: 'skill-reviewer', task_id: 'review' });
  const administrator = Object.freeze({ principal_id: 'skill-admin', task_id: 'release' });
  const hash = data => createHash('sha256').update(data).digest('hex');
  const source = 'export const projectLabel = "Agent Company";\n';
  let verified;
  const skills = createSkillService(db, {
    authorize: request => request.scope === 'agent:skill-author' && (
      request.action === 'review' ? request.actor.principal_id === reviewer.principal_id :
        request.action === 'approve' ? request.actor.principal_id === administrator.principal_id :
          request.actor.principal_id === owner.principal_id),
    verifyTestEvidence: ({ package: candidate, evidence }) => verified !== undefined &&
      candidate.manifest_hash === verified.manifestHash && evidence.evidence_ref === 'sandbox:skill-test' &&
      evidence.report_hash === verified.reportHash && evidence.evaluation_hash === verified.evaluationHash,
  });
  const pkg = skills.importPackage(owner, { package_id: 'project-label', version: '1.0.0', source_ref: 'fixture:skill-import', bundle: {
    files: [{ path: 'label.mjs', content: source }],
    manifest: { files: [{ path: 'label.mjs', size: Buffer.byteLength(source), sha256: hash(source), encoding: 'utf8' }] },
  } });
  assert.equal(pkg.state, 'quarantined');
  const reference = { package_id: pkg.package_id, version: pkg.version, manifest_hash: pkg.manifest_hash };
  assert.throws(() => skills.publishPackage(owner, reference), { code: 'TEST_EVIDENCE_REQUIRED' });
  const approvedTest = `import('./label.mjs').then(({ projectLabel }) => {
    require('node:assert/strict').equal(projectLabel, 'Agent Company');
    console.log('project label verified');
  });`;
  const isolated = createIsolatedRunner({ enabled: true, workspaceRoot: directory,
    commands: [nodeCommand(approvedTest)], authorize: subject => subject.actor === owner && subject.workspacePath === workspacePath });
  const candidate = skills.getPackage(owner, { ...reference, include_files: true });
  assert.equal(candidate.files.length, 1);
  const [file] = candidate.files;
  assert.equal(file.path, 'label.mjs');
  assert.equal(hash(file.content), file.sha256);
  writeFileSync(join(workspacePath, file.path), file.content, { mode: 0o600, flag: 'wx' });
  const report = await isolated.run({ actor: owner, commandId: 'check', workspacePath });
  assert.equal(report.exitCode, 0);
  assert.equal(report.stdout.trim(), 'project label verified');
  verified = { manifestHash: pkg.manifest_hash, reportHash: hash(JSON.stringify(report)), evaluationHash: hash(approvedTest) };
  const { evidence_hash } = skills.recordTestEvidence(owner, { ...reference, evidence: {
    evidence_ref: 'sandbox:skill-test', report_hash: verified.reportHash, evaluation_hash: verified.evaluationHash,
  } });
  const { review_hash } = skills.reviewPackage(reviewer, { ...reference, evidence_hash, decision: 'approve' });
  skills.approvePackage(administrator, { ...reference, review_hash });
  assert.equal(skills.publishPackage(owner, reference).state, 'published');
});

test('real network namespace prevents access to a loopback listener in the host namespace', live, async t => {
  let accepted = 0;
  const server = createServer(socket => { accepted++; socket.end(); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => server.close());
  const script = `
    const socket = require('node:net').connect({host: '127.0.0.1', port: ${server.address().port}});
    socket.on('connect', () => { socket.destroy(); process.exitCode = 12; });
    socket.on('error', () => console.log('isolated from host loopback'));
  `;
  const { runner, request } = fixture(t, { commands: [nodeCommand(script)], timeoutMs: 3_000 });
  assert.deepEqual(await runner.run(request), { commandId: 'check', exitCode: 0, stdout: 'isolated from host loopback\n', stderr: '' });
  assert.equal(accepted, 0);
});

test('bounds combined output, cancellation, and deadline, including a command that forks a child', { ...live, timeout: 15_000 }, async t => {
  const output = fixture(t, { commands: [nodeCommand("process.stdout.write('x'.repeat(768)); process.stderr.write('y'.repeat(768))")], maxOutputBytes: 1_024 });
  await assert.rejects(output.runner.run(output.request), { code: 'OUTPUT_LIMIT' });
  const stalled = fixture(t, { commands: [nodeCommand(`
    require('node:child_process').spawn('/usr/bin/sleep', ['10'], { detached: true, stdio: 'inherit' }).unref();
    setInterval(() => {}, 1000);
  `)], timeoutMs: 300 });
  const started = performance.now();
  await assert.rejects(stalled.runner.run(stalled.request), { code: 'TIMEOUT' });
  assert.ok(performance.now() - started < 3_000, 'deadline closes descendants holding output pipes');
  const signal = new AbortController();
  const cancelled = stalled.runner.run({ ...stalled.request, signal: signal.signal });
  signal.abort();
  await assert.rejects(cancelled, { code: 'CANCELLED' });
  await assert.rejects(stalled.runner.run({ ...stalled.request, signal: signal.signal }), { code: 'CANCELLED' });
});
