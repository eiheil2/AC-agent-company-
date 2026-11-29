import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSkillService, migrateSkills } from '../src/ac-skills.mjs';

const owner = { principal_id: 'author', task_id: 'task-a' };
const reviewer = { principal_id: 'reviewer', task_id: 'technical-review' };
const admin = { principal_id: 'admin', task_id: 'admin-review' };
const stranger = { principal_id: 'stranger', task_id: 'task-a' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ref = ({ package_id, version, manifest_hash }) => ({ package_id, version, manifest_hash });
const bindingRef = ({ binding_id, binding_hash, ...pkg }) => ({ ...ref(pkg), binding_id, binding_hash });
const deny = (fn, code) => assert.throws(fn, { code });

function bundle(files = [{ path: 'SKILL.md', content: '待审核的技能内容' }]) {
  return {
    files,
    manifest: { files: files.map(({ path, content }) => {
      const data = Buffer.from(content);
      return { path, size: data.length, sha256: hash(data), encoding: typeof content === 'string' ? 'utf8' : 'bytes' };
    }) },
  };
}

function request(package_id = 'example', extra = {}) {
  return { package_id, version: '1.0.0', source: { kind: 'local', ref: 'worktree:commit-a' }, ...bundle(), ...extra };
}

function evidenceFor(pkg) {
  return {
    evidence_ref: `local-test-run:${pkg.manifest_hash}`, report_hash: hash('sandbox code/config passing report'),
    evaluation_hash: hash('approved evaluation set'),
  };
}

function setup(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const revokedReviews = new Set();
  const revokedDependencies = new Set();
  const results = new Map();
  const service = createSkillService(db, {
    clock: () => '2026-02-10T12:00:00.000Z',
    authorize({ actor, action, owner_id, scope, package: target }) {
      if (action === 'review') return actor.principal_id === reviewer.principal_id && actor.task_id === reviewer.task_id &&
        scope === 'agent:author' && !revokedReviews.has(target.manifest_hash);
      if (action === 'approve') return actor.principal_id === admin.principal_id && actor.task_id === admin.task_id && scope === 'agent:author';
      return actor.principal_id === owner_id && (scope === `agent:${owner_id}` || scope === `task:${actor.task_id}`) &&
        !(action === 'resolve' && revokedDependencies.has(target.manifest_hash));
    },
    verifyTestEvidence({ package: target, evidence }) {
      return JSON.stringify(results.get(target.manifest_hash)) === JSON.stringify(evidence);
    },
    ...options,
  });
  function attest(pkg, actor = owner) {
    const evidence = evidenceFor(pkg);
    results.set(pkg.manifest_hash, evidence);
    return service.recordTestEvidence(actor, { ...ref(pkg), evidence });
  }
  function review(pkg, decision = 'approve') {
    const { evidence_hash } = attest(pkg);
    return service.reviewPackage(reviewer, { ...ref(pkg), evidence_hash, decision });
  }
  function release(pkg, approval = false) {
    const { review_hash } = review(pkg);
    if (approval) service.approvePackage(admin, { ...ref(pkg), review_hash });
    return service.publishPackage(owner, ref(pkg));
  }
  return { db, service, revokedReviews, revokedDependencies, results, attest, review, release };
}

test('migrates idempotently in caller transactions and rolls back package writes with the caller', t => {
  const { db, service } = setup(t);
  db.exec('BEGIN');
  migrateSkills(db);
  migrateSkills(db);
  const pkg = service.createPackage(owner, request());
  assert.equal(service.getPackage(owner, ref(pkg)).state, 'candidate');
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  deny(() => service.getPackage(owner, ref(pkg)), 'UNAVAILABLE');
  assert.equal(service.createPackage(owner, request()).manifest_hash, pkg.manifest_hash);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
  assert.ok(tables.every(({ name }) => name.startsWith('ac_')));
});

test('seals a canonical exact manifest and keeps uploaded text and bytes inert', t => {
  const { db, service } = setup(t);
  const data = Uint8Array.from([0, 255, 128]);
  const inert = 'throw new Error("This string is inert");';
  const files = bundle([{ path: 'b.mjs', content: inert }, { path: 'assets/a.bin', content: data }]);
  const pkg = service.createPackage(owner, request('bundle', files));
  assert.equal(pkg.manifest_hash, hash(JSON.stringify(pkg.manifest)));
  assert.deepEqual(pkg.manifest.files.map(file => file.path), ['assets/a.bin', 'b.mjs']);
  data[0] = 42;
  const read = service.getPackage(owner, { ...ref(pkg), include_files: true });
  assert.equal(read.content_is_untrusted_data, true);
  assert.deepEqual(read.files.map(file => file.content), [Buffer.from([0, 255, 128]), inert]);
  read.files[0].content[0] = 91;
  assert.equal(service.getPackage(owner, { ...ref(pkg), include_files: true }).files[0].content[0], 0);
  const before = JSON.stringify(pkg.manifest);
  pkg.manifest.files.length = 0;
  assert.equal(JSON.stringify(service.getPackage(owner, ref(pkg)).manifest), before);
  assert.throws(() => db.prepare('UPDATE ac_skill_file SET content=? WHERE manifest_hash=?').run(Buffer.alloc(0), pkg.manifest_hash), /immutable/);
  deny(() => service.createPackage(owner, request('bundle', bundle())), 'IMMUTABLE');
});

test('rejects unsafe paths, ambiguous path spellings, manifest mismatches, and oversized inputs', t => {
  const { service } = setup(t);
  const create = files => service.createPackage(owner, request('unsafe', files));
  for (const path of ['../x', '/abs', 'c:/x', 'a\\b', 'a//b', 'a/./b', 'a/../b', 'a.', 'a/CON.txt', 'a/汉字']) {
    deny(() => create(bundle([{ path, content: 'x' }])), 'INVALID_PATH');
  }
  for (const paths of [['a', 'A'], ['d', 'd/file'], ['d/file', 'D/other'], ['d/file', 'd']]) {
    deny(() => create(bundle(paths.map(path => ({ path, content: 'x' })))), 'INVALID_PATH');
  }
  for (const replacement of [{ sha256: hash('different') }, { size: 0 }, { encoding: 'bytes' }]) {
    const input = bundle();
    Object.assign(input.manifest.files[0], replacement);
    deny(() => create(input), 'MANIFEST_MISMATCH');
  }
  const extraFile = bundle();
  extraFile.files.push({ path: 'extra', content: 'unlisted' });
  deny(() => create(extraFile), 'MANIFEST_MISMATCH');
  const absentFile = bundle();
  absentFile.files.length = 0;
  deny(() => create(absentFile), 'MANIFEST_MISMATCH');
  deny(() => create(bundle([{ path: 'bad-utf8', content: '\ud800' }])), 'INVALID');
  deny(() => create(bundle(Array.from({ length: 65 }, (_, i) => ({ path: `f${i}`, content: '' })))), 'INVALID');
  deny(() => create(bundle([{ path: 'large', content: '界'.repeat(100_000) }])), 'MANIFEST_MISMATCH');
  deny(() => create(bundle(Array.from({ length: 5 }, (_, i) => ({ path: `f${i}`, content: Buffer.alloc(256 * 1024) })))), 'BUNDLE_TOO_LARGE');
  assert.equal(create(bundle()).state, 'candidate');
});

test('private namespaces allow only the owner or a separately scoped reviewer', t => {
  const { service } = setup(t);
  const pkg = service.createPackage(owner, request());
  const other = service.createPackage(stranger, request());
  assert.notEqual(pkg.manifest_hash, other.manifest_hash);
  assert.equal(service.getPackage(reviewer, { ...ref(pkg), include_files: true }).files[0].content, '待审核的技能内容');
  deny(() => service.getPackage(stranger, ref(pkg)), 'UNAVAILABLE');
  deny(() => service.getPackage({ ...owner, break_glass_id: 'emergency' }, ref(pkg)), 'DENIED');
  deny(() => service.createPackage(stranger, request('forged', { scope: 'agent:author' })), 'DENIED');
  const task = service.createPackage(owner, request('task-only', { scope: 'task:task-a' }));
  deny(() => service.getPackage({ ...owner, task_id: 'task-b' }, ref(task)), 'UNAVAILABLE');
  deny(() => service.getPackage(reviewer, ref(task)), 'UNAVAILABLE');
});

test('the release Gate denies absent, forged, async, stale, and self-reviewed evidence', t => {
  const { db, service, attest, results, revokedReviews } = setup(t);
  const pkg = service.createPackage(owner, request());
  deny(() => service.publishPackage(owner, ref(pkg)), 'TEST_EVIDENCE_REQUIRED');
  deny(() => service.createBinding(owner, ref(pkg)), 'UNAVAILABLE');
  const submission = { ...ref(pkg), evidence: evidenceFor(pkg) };
  deny(() => service.recordTestEvidence(owner, submission), 'TEST_EVIDENCE_REQUIRED');
  deny(() => createSkillService(db).recordTestEvidence(owner, submission), 'TEST_EVIDENCE_REQUIRED');
  deny(() => createSkillService(db, { verifyTestEvidence: async () => true }).recordTestEvidence(owner, submission), 'TEST_EVIDENCE_REQUIRED');
  const permissivePolicy = createSkillService(db, { authorize: () => true, verifyTestEvidence: () => true });
  const { evidence_hash } = attest(pkg);
  deny(() => permissivePolicy.reviewPackage(owner, { ...ref(pkg), evidence_hash, decision: 'approve' }), 'SELF_REVIEW');
  deny(() => service.reviewPackage(stranger, { ...ref(pkg), evidence_hash, decision: 'approve' }), 'UNAVAILABLE');
  deny(() => service.reviewPackage(reviewer, { ...ref(pkg), evidence_hash: hash('old evidence'), decision: 'approve' }), 'TEST_EVIDENCE_REQUIRED');
  assert.deepEqual(service.evaluateReleaseGate(owner, ref(pkg)), { allowed: false, code: 'INDEPENDENT_REVIEW_REQUIRED' });
  service.reviewPackage(reviewer, { ...ref(pkg), evidence_hash, decision: 'reject' });
  deny(() => service.publishPackage(owner, ref(pkg)), 'INDEPENDENT_REVIEW_REQUIRED');
  service.reviewPackage(reviewer, { ...ref(pkg), evidence_hash, decision: 'approve' });
  const gate = service.evaluateReleaseGate(owner, ref(pkg));
  assert.equal(gate.allowed, true);
  assert.deepEqual(service.evaluateReleaseGate(owner, ref(pkg)), gate);
  revokedReviews.add(pkg.manifest_hash);
  deny(() => service.publishPackage(owner, ref(pkg)), 'INDEPENDENT_REVIEW_REQUIRED');
  revokedReviews.clear();
  const replacement = { ...evidenceFor(pkg), report_hash: hash('another passing report') };
  results.set(pkg.manifest_hash, replacement);
  deny(() => service.publishPackage(owner, ref(pkg)), 'TEST_EVIDENCE_REQUIRED');
  const current = service.recordTestEvidence(owner, { ...ref(pkg), evidence: replacement });
  deny(() => service.publishPackage(owner, ref(pkg)), 'INDEPENDENT_REVIEW_REQUIRED');
  service.reviewPackage(reviewer, { ...current, decision: 'approve' });
  const published = service.publishPackage(owner, ref(pkg));
  assert.notEqual(published.release_hash, gate.release_hash);
  assert.equal(service.publishPackage(owner, ref(pkg)).release_hash, published.release_hash);
  deny(() => service.recordTestEvidence(owner, { ...ref(pkg), evidence: replacement }), 'IMMUTABLE');
});

test('imports use authenticated scope and provenance, retain taint, and require risk approval', t => {
  const { service, review, release } = setup(t);
  const pkg = service.importPackage(owner, { package_id: 'import', version: '1.0.0', source_ref: 'opaque:vendor-snapshot', bundle: {
    ...bundle(), package_id: 'misleading', scope: 'organization:everywhere', owner_id: 'admin', acl: ['*'],
    source: { kind: 'local' }, evidence: { passed: true }, approved: true, executable: true,
  } });
  assert.equal(pkg.state, 'quarantined');
  assert.equal(pkg.scope, 'agent:author');
  assert.equal(pkg.manifest.source.kind, 'third_party');
  assert.deepEqual(pkg.manifest.taint, ['untrusted:third-party']);
  deny(() => service.publishPackage(owner, ref(pkg)), 'TEST_EVIDENCE_REQUIRED');
  const rejected = review(pkg, 'reject');
  assert.equal(rejected.state, 'quarantined');
  deny(() => service.approvePackage(admin, { ...ref(pkg), review_hash: rejected.review_hash }), 'INDEPENDENT_REVIEW_REQUIRED');
  const technical = review(pkg);
  assert.equal(technical.state, 'candidate');
  deny(() => service.approvePackage(reviewer, { ...ref(pkg), review_hash: technical.review_hash }), 'UNAVAILABLE');
  deny(() => service.approvePackage(admin, { ...ref(pkg), review_hash: hash('another review') }), 'INDEPENDENT_REVIEW_REQUIRED');
  deny(() => service.publishPackage(owner, ref(pkg)), 'ADMIN_APPROVAL_REQUIRED');
  service.approvePackage(admin, { ...ref(pkg), review_hash: technical.review_hash });
  service.publishPackage(owner, ref(pkg));
  const child = service.createPackage(owner, request('derived', { dependencies: [ref(pkg)] }));
  assert.equal(child.state, 'quarantined');
  assert.deepEqual(child.manifest.taint, pkg.manifest.taint);
  review(child);
  deny(() => service.publishPackage(owner, ref(child)), 'ADMIN_APPROVAL_REQUIRED');
  assert.deepEqual(release(child, true).manifest.taint, pkg.manifest.taint);
  const elevated = service.createPackage(owner, request('sensitive', { risk: 'elevated' }));
  review(elevated);
  deny(() => service.publishPackage(owner, ref(elevated)), 'ADMIN_APPROVAL_REQUIRED');
});

test('runtime requires the exact published package, binding digest, principal, task, and transitive pins', t => {
  const { service, release, results, revokedDependencies } = setup(t);
  const base = service.createPackage(owner, request('base'));
  deny(() => service.createPackage(owner, request('app', { dependencies: [ref(base)] })), 'DEPENDENCY_UNAVAILABLE');
  release(base);
  deny(() => service.createPackage(owner, request('app', { dependencies: [{ ...ref(base), version: '2.0.0' }] })), 'DEPENDENCY_UNAVAILABLE');
  deny(() => service.createPackage(stranger, request('app', { dependencies: [ref(base)] })), 'DEPENDENCY_UNAVAILABLE');
  deny(() => service.createPackage(owner, request('app', { scope: 'task:task-a', dependencies: [ref(base)] })), 'DEPENDENCY_UNAVAILABLE');
  deny(() => service.createPackage(owner, request('app', { dependencies: [{ package_id: 'base', version: '1.0.0' }] })), 'INVALID');
  const mid = release(service.createPackage(owner, request('mid', { dependencies: [ref(base)] })));
  const app = release(service.createPackage(owner, request('app', { dependencies: [ref(mid), ref(base)] })));
  const newer = release(service.createPackage(owner, request('app', { version: '2.0.0' })));
  deny(() => service.createBinding(owner, { ...ref(app), task_id: 'another-task' }), 'DENIED');
  const binding = bindingRef(service.createBinding(owner, ref(app)));
  const runtime = service.resolveBinding(owner, binding);
  assert.equal(runtime.package.version, '1.0.0');
  assert.deepEqual(runtime.dependencies.map(ref), [ref(base), ref(mid)]);
  assert.equal(runtime.content_is_untrusted_data, true);
  deny(() => service.resolveBinding(owner, { ...binding, ...ref(newer) }), 'UNAVAILABLE');
  deny(() => service.resolveBinding(owner, { ...binding, binding_hash: hash('substituted') }), 'UNAVAILABLE');
  deny(() => service.resolveBinding(owner, { ...binding, version: 'latest' }), 'UNAVAILABLE');
  deny(() => service.resolveBinding({ ...owner, task_id: 'task-b' }, binding), 'UNAVAILABLE');
  deny(() => service.resolveBinding(stranger, binding), 'UNAVAILABLE');
  revokedDependencies.add(base.manifest_hash);
  deny(() => service.resolveBinding(owner, binding), 'DEPENDENCY_UNAVAILABLE');
  revokedDependencies.clear();
  results.delete(base.manifest_hash);
  deny(() => service.resolveBinding(owner, binding), 'DEPENDENCY_UNAVAILABLE');
  assert.equal(service.evaluateReleaseGate(owner, ref(app)).code, 'DEPENDENCY_UNAVAILABLE');
  results.set(base.manifest_hash, evidenceFor(base));
  assert.equal(service.resolveBinding(owner, binding).package.manifest_hash, app.manifest_hash);
});

test('revocation disables affected bindings and protects referenced package versions from deletion', t => {
  const { db, service, release } = setup(t);
  const base = release(service.createPackage(owner, request('base')));
  const mid = release(service.createPackage(owner, request('mid', { dependencies: [ref(base)] })));
  const app = release(service.createPackage(owner, request('app', { dependencies: [ref(mid)] })));
  const otherTask = { ...owner, task_id: 'task-b' };
  const binding = bindingRef(service.createBinding(owner, ref(app)));
  const former = bindingRef(service.createBinding(otherTask, ref(mid)));
  service.revokeBinding(otherTask, former);
  deny(() => service.resolveBinding(otherTask, former), 'UNAVAILABLE');
  deny(() => service.deletePackage(owner, ref(base)), 'IN_USE');
  deny(() => service.deletePackage(owner, ref(app)), 'IN_USE');
  const revoked = service.revokePackage(owner, { ...ref(base), reason: 'Source compromise under investigation' });
  assert.deepEqual(revoked.affected_tasks, ['task-a', 'task-b']);
  assert.equal(service.getPackage(owner, ref(app)).state, 'revoked');
  deny(() => service.resolveBinding(owner, binding), 'UNAVAILABLE');
  deny(() => service.publishPackage(owner, ref(app)), 'PACKAGE_UNAVAILABLE');
  deny(() => service.deletePackage(owner, ref(base)), 'IN_USE');
  assert.equal(service.deletePackage(owner, ref(app)).state, 'deleted');
  assert.equal(service.deletePackage(owner, ref(mid)).state, 'deleted');
  assert.equal(service.deletePackage(owner, ref(base)).state, 'deleted');
  assert.equal(db.prepare('SELECT count(*) AS n FROM ac_skill_file').get().n, 0);
  deny(() => service.createPackage(owner, request('base')), 'IMMUTABLE');
  assert.deepEqual(db.prepare('SELECT task_id FROM ac_skill_binding ORDER BY task_id').all().map(row => row.task_id), revoked.affected_tasks);
});

test('runtime and release fail closed when a file is outside the sealed manifest', t => {
  const { db, service, release } = setup(t);
  const pkg = release(service.createPackage(owner, request()));
  const binding = bindingRef(service.createBinding(owner, ref(pkg)));
  db.prepare('INSERT INTO ac_skill_file VALUES (?,?,?)').run(pkg.manifest_hash, 'injected.txt', Buffer.from('not in manifest'));
  deny(() => service.resolveBinding(owner, binding), 'INTEGRITY');
  assert.deepEqual(service.evaluateReleaseGate(owner, ref(pkg)), { allowed: false, code: 'INTEGRITY' });
});
