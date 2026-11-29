import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createPresetService, migratePresets } from '../src/ac-presets.mjs';

const taint = ['third_party_import'];
const binding = { attemptId: 'attempt-1', taskId: 'task-1', agentId: 'agent-1' };
const presetVersion = { presetId: 'team', version: 1 };
const captain = { ...presetVersion, roleId: 'captain' };
const route = { runtimeId: 'runtime-local', provider: 'provider-local', model: 'namespace/model-1', channel: 'channel-local', adapterVersion: 'adapter-local-v7' };
const sharedSkill = { skillId: 'review', version: 2 };
const roleSkill = { skillId: 'planning', version: 1 };

function definition() {
  return {
    captainRoleId: 'captain',
    teamPrompt: 'Coordinate using verified evidence.',
    roles: [
      { roleId: 'captain', prompt: 'Plan the work.', defaultSkills: [roleSkill, sharedSkill], ui: { label: 'Captain display only', notes: 'Captain notes only' } },
      { roleId: 'worker', prompt: 'Implement the change.', ui: { label: 'Worker display only' } },
    ],
    defaultSkills: [sharedSkill],
    ui: { label: 'Team display only', purpose: 'Purpose only', quickHints: ['Hint only'], notes: 'Notes only' },
  };
}

function setUp(t, options = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  return { db, service: createPresetService(db, options) };
}

function createTeam(service) {
  return service.createPreset({ presetId: 'team', ...definition() });
}

function count(db, table) {
  return db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n;
}

test('migration is idempotent, transactional, and only creates AC configuration tables', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('BEGIN');
  migratePresets(db);
  migratePresets(db);
  assert.equal(db.isTransaction, true);
  db.exec('ROLLBACK');
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all(), []);
  migratePresets(db);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all().map(row => row.name), [
    'ac_agent_instance_records', 'ac_preset_imports', 'ac_preset_local_routes', 'ac_team_preset_versions',
  ]);
});

test('TeamPreset appends revisions with a single Captain and rejects stale expected versions', t => {
  const { db, service } = setUp(t);
  const first = createTeam(service);
  assert.equal(first.version, 1);
  assert.equal(first.captainRoleId, 'captain');
  const second = service.revisePreset({ presetId: 'team', expectedVersion: 1, ...definition(), captainRoleId: 'worker' });
  assert.equal(second.version, 2);
  assert.equal(second.captainRoleId, 'worker');
  assert.deepEqual(service.getPreset(presetVersion), first);
  assert.deepEqual(service.getPreset({ presetId: 'team' }), second);
  assert.deepEqual(service.listPresets(), [second]);
  assert.throws(() => service.revisePreset({ presetId: 'team', expectedVersion: 1, ...definition() }), { code: 'CONFLICT' });
  assert.throws(() => createTeam(service), { code: 'CONFLICT' });
  assert.equal(count(db, 'ac_team_preset_versions'), 2);
  assert.throws(() => db.prepare("UPDATE ac_team_preset_versions SET definition_json = '{}' WHERE version = 1").run(), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM ac_team_preset_versions WHERE version = 1').run(), /immutable/);
});

test('preset validation rejects unknown fields, invalid references and nondeclarative data before writes', t => {
  const { db, service } = setUp(t);
  const attempt = overrides => service.createPreset({ presetId: 'team', ...definition(), ...overrides });
  let getterReads = 0;
  const accessor = Object.defineProperty({}, 'label', { enumerable: true, get() { getterReads++; return 'never'; } });
  const proxy = new Proxy({}, { ownKeys() { throw new Error('must not invoke proxy trap'); } });
  const contextualFields = ['taskId', 'ownerAgentId', 'credentialRef', 'privateMemory', 'localRoute', 'executionCheckpointId'];
  const invalid = [
    ...contextualFields.map(key => ({ [key]: 'opaque-secret' })),
    { captainRoleId: 'missing' },
    { presetId: 'team\n' },
    { roles: [{ roleId: 'captain', prompt: 'one' }, { roleId: 'captain', prompt: 'two' }] },
    { roles: [{ roleId: 'captain', prompt: 'one', taskId: 'bad' }] },
    { roles: [{ roleId: 'captain', prompt: 'one', ui: null }] },
    { roles: [{ roleId: 'captain', prompt: 'one', defaultSkills: null }] },
    { roles: [{ roleId: 'captain', prompt: 'one', defaultSkills: [{ ...sharedSkill, version: 1 }] }] },
    { roles: [{ roleId: 'captain', prompt: 'one', defaultSkills: [{ ...roleSkill, command: 'bad' }] }] },
    { roles: [{ roleId: 'captain', prompt: '\ud800' }] },
    { roles: Array(1) },
    { defaultSkills: [sharedSkill, sharedSkill] },
    { defaultSkills: null },
    { ui: null },
    { ui: accessor },
    { ui: proxy },
    { ui: { unknown: 'bad' } },
    { ui: { quickHints: 'bad' } },
    { ui: { quickHints: Object.assign(['hint'], { extra: true }) } },
    { teamPrompt: '界'.repeat(6000) },
    { teamPrompt: 'two\0parts' },
    { roles: Array.from({ length: 32 }, (_, i) => ({ roleId: i === 0 ? 'captain' : `role-${i}`, prompt: 'x'.repeat(16384) })) },
  ];
  for (const overrides of invalid) assert.throws(() => attempt(overrides), { code: 'INVALID' });
  assert.equal(getterReads, 0);
  assert.equal(count(db, 'ac_team_preset_versions'), 0);
});

test('portable export retains shareable data and omits local route and Attempt data', t => {
  const { service } = setUp(t, { verifyAttempt: () => true });
  createTeam(service);
  service.bindLocalRoute({ ...captain, route });
  service.createAgentInstance({ ...binding, ...captain });
  const exported = service.exportPreset(presetVersion);
  assert.deepEqual(Object.keys(exported).sort(), ['contentHash', 'format', 'preset']);
  assert.deepEqual(Object.keys(exported.preset).sort(), [
    'captainRoleId', 'defaultSkills', 'presetId', 'roles', 'taintLabels', 'teamPrompt', 'ui', 'version',
  ]);
  assert.equal(exported.preset.captainRoleId, 'captain');
  assert.deepEqual(exported.preset.ui, definition().ui);
  assert.match(exported.contentHash, /^[0-9a-f]{64}$/);
  const json = JSON.stringify(exported);
  for (const value of [...Object.values(route), ...Object.values(binding), 'credential', 'privateMemory', 'importId']) {
    assert.equal(json.includes(value), false, value);
  }
  assert.deepEqual(service.exportPreset(presetVersion), exported);
});

test('attempt snapshot requires an exact version, assigned agent, and explicit role route', t => {
  const issued = [];
  const { db, service } = setUp(t, {
    verifyAttempt(claim) {
      assert.equal(Object.isFrozen(claim), true);
      issued.push(claim);
      return Object.keys(binding).every(key => claim[key] === binding[key]);
    },
  });
  createTeam(service);
  assert.throws(() => service.bindLocalRoute({ ...captain, route: { ...route, endpoint: 'http://example.local' } }), { code: 'INVALID' });
  assert.throws(() => service.bindLocalRoute({ ...captain, route: { ...route, model: 'https://example.local' } }), { code: 'INVALID' });
  assert.throws(() => service.bindLocalRoute({ ...captain, roleId: 'missing', route }), { code: 'NOT_FOUND' });
  assert.throws(() => service.createAgentInstance({ ...binding, presetId: 'team', roleId: 'captain' }), { code: 'INVALID' });
  assert.throws(() => service.createAgentInstance({ ...binding, ...captain, executionCheckpointId: 'fake' }), { code: 'INVALID' });
  assert.deepEqual(issued, []);
  service.bindLocalRoute({ ...captain, roleId: 'worker', route });
  assert.throws(() => service.createAgentInstance({ ...binding, ...captain }), { code: 'DENIED' });
  service.bindLocalRoute({ ...captain, route });
  assert.throws(() => service.createAgentInstance({ ...binding, ...captain, taskId: 'wrong' }), { code: 'DENIED' });
  assert.throws(() => service.createAgentInstance({ ...binding, ...captain, agentId: 'wrong' }), { code: 'DENIED' });
  assert.equal(count(db, 'ac_agent_instance_records'), 0);
  const instance = service.createAgentInstance({ ...binding, ...captain });
  assert.deepEqual(issued.at(-1), { ...binding, ...captain });
  assert.equal(instance.isCaptain, true);
  assert.deepEqual(instance.route, route);
  assert.equal(count(db, 'ac_agent_instance_records'), 1);
  assert.deepEqual(service.getModelContext(binding), {
    prompts: { team: 'Coordinate using verified evidence.', role: 'Plan the work.' },
    defaultSkills: [sharedSkill, roleSkill],
    taintLabels: [],
  });
});

test('attempt attestation denies by default and denies truthy objects, errors, and promises', async t => {
  const { db, service } = setUp(t);
  createTeam(service);
  service.bindLocalRoute({ ...captain, route });
  assert.throws(() => service.createAgentInstance({ ...binding, ...captain }), { code: 'DENIED' });
  assert.throws(() => createPresetService(db, { verifyAttempt: async () => true }), { code: 'INVALID' });
  for (const verifyAttempt of [() => 'true', () => ({ ok: true }), () => { throw new Error('failed'); }, () => Promise.reject(new Error('async failure'))]) {
    const guarded = createPresetService(db, { verifyAttempt });
    assert.throws(() => guarded.createAgentInstance({ ...binding, ...captain }), { code: 'DENIED' });
    assert.throws(() => guarded.getModelContext(binding), { code: 'DENIED' });
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count(db, 'ac_agent_instance_records'), 0);
});

test('Attempt snapshots persist across service creation and remain immutable under revisions and route rebinding', t => {
  let permitted = true;
  const verifyAttempt = ({ taskId, agentId }) => permitted && taskId === binding.taskId && agentId === binding.agentId;
  const { db, service } = setUp(t, { verifyAttempt });
  createTeam(service);
  service.bindLocalRoute({ ...captain, route });
  const first = service.createAgentInstance({ ...binding, ...captain });
  assert.throws(() => { first.route.model = 'tampered'; }, TypeError);
  assert.throws(() => { first.defaultSkills[0].version = 99; }, TypeError);
  service.revisePreset({ presetId: 'team', expectedVersion: 1, ...definition(), teamPrompt: 'Changed team prompt.' });
  const updatedRoute = { ...route, model: 'namespace/model-2' };
  service.bindLocalRoute({ ...captain, route: updatedRoute });
  const restarted = createPresetService(db, { verifyAttempt });
  assert.deepEqual(restarted.getAgentInstance({ attemptId: binding.attemptId }), first);
  assert.deepEqual(restarted.createAgentInstance({ ...binding, ...captain }), first);
  assert.throws(() => restarted.createAgentInstance({ ...binding, ...captain, version: 2 }), { code: 'CONFLICT' });
  assert.throws(() => restarted.createAgentInstance({ ...binding, attemptId: 'attempt-2', ...captain, version: 2 }), { code: 'DENIED' });
  assert.deepEqual(restarted.createAgentInstance({ ...binding, attemptId: 'attempt-2', ...captain }).route, updatedRoute);
  assert.deepEqual(restarted.getModelContext(binding).prompts, first.prompts);
  assert.throws(() => db.prepare("UPDATE ac_agent_instance_records SET snapshot_json = '{}' WHERE attempt_id = ?").run(binding.attemptId), /immutable/);
  assert.throws(() => db.prepare('DELETE FROM ac_agent_instance_records WHERE attempt_id = ?').run(binding.attemptId), /immutable/);
  db.exec('PRAGMA recursive_triggers = OFF');
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO ac_agent_instance_records SELECT * FROM ac_agent_instance_records WHERE attempt_id = ?').run(binding.attemptId), /immutable/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO ac_team_preset_versions SELECT * FROM ac_team_preset_versions WHERE preset_id = ? AND version = 1').run('team'), /immutable/);
  permitted = false;
  assert.throws(() => restarted.getModelContext(binding), { code: 'DENIED' });
  assert.deepEqual(restarted.getAgentInstance({ attemptId: binding.attemptId }), first);
});

test('third-party package stays staged through review and adopts with taint and no inherited routing', t => {
  const { db, service } = setUp(t, { verifyAttempt: () => true });
  createTeam(service);
  service.bindLocalRoute({ ...captain, route });
  const pkg = service.exportPreset(presetVersion);
  const { importId, state, taintLabels } = service.stageImport({ package: pkg, importerId: 'importer' });
  const destination = { presetId: 'imported', version: 1, roleId: 'captain' };
  const proposal = { importId, presetId: destination.presetId };
  const review = { importId, reviewerId: 'reviewer', decision: 'approve', reason: 'Reviewed the package and its provenance.' };
  assert.equal(state, 'staged');
  assert.deepEqual(taintLabels, taint);
  assert.deepEqual(service.getImport({ importId }).package, pkg);
  assert.deepEqual(service.listPresets().map(row => row.presetId), ['team']);
  assert.throws(() => service.adoptImport(proposal), { code: 'DENIED' });
  assert.throws(() => service.reviewImport({ ...review, reviewerId: 'importer' }), { code: 'DENIED' });
  assert.equal(service.reviewImport(review).state, 'approved');
  assert.throws(() => service.reviewImport(review), { code: 'CONFLICT' });
  assert.equal(count(db, 'ac_team_preset_versions'), 1);
  assert.throws(() => service.adoptImport({ importId, presetId: 'team' }), { code: 'CONFLICT' });
  assert.equal(service.getImport({ importId }).state, 'approved');
  const adopted = service.adoptImport(proposal);
  assert.deepEqual(adopted.taintLabels, taint);
  assert.equal(adopted.importId, importId);
  assert.equal(service.getImport({ importId }).state, 'adopted');
  assert.throws(() => service.adoptImport({ importId, presetId: 'import-again' }), { code: 'DENIED' });
  assert.throws(() => service.revisePreset({ presetId: 'imported', expectedVersion: 1, ...definition() }), { code: 'DENIED' });
  assert.throws(() => service.createAgentInstance({ ...binding, ...destination }), { code: 'DENIED' });
  service.bindLocalRoute({ ...destination, route });
  const historical = service.createAgentInstance({ ...binding, ...destination });
  assert.deepEqual(historical.taintLabels, taint);
  assert.equal(historical.prompts.role, 'Plan the work.');
  assert.deepEqual(service.getModelContext(binding), { prompts: {}, defaultSkills: [], taintLabels: taint });
  assert.deepEqual(service.exportPreset({ presetId: 'imported' }).preset.taintLabels, taint);
  assert.equal(service.revokeImport({ importId, actorId: 'security', reason: 'Package withdrawn.' }).state, 'revoked');
  assert.throws(() => service.getModelContext(binding), { code: 'DENIED' });
  assert.throws(() => service.exportPreset({ presetId: 'imported' }), { code: 'DENIED' });
  assert.throws(() => service.bindLocalRoute({ ...destination, route }), { code: 'DENIED' });
  assert.throws(() => service.createAgentInstance({ ...binding, ...destination }), { code: 'DENIED' });
  assert.deepEqual(service.getAgentInstance({ attemptId: binding.attemptId }), historical);
  assert.deepEqual(service.listPresets().map(row => row.presetId), ['team']);
});

test('import rejects forged extra fields or modified content and records rejected review', t => {
  const { db, service } = setUp(t);
  createTeam(service);
  const exported = service.exportPreset(presetVersion);
  const submit = pkg => service.stageImport({ package: pkg, importerId: 'importer' });
  for (const packageClaim of ['ownerAgentId', 'acl', 'trusted', 'localRoute', 'credentialRef', 'privateMemory', 'tools']) {
    assert.throws(() => submit({ ...exported, preset: { ...exported.preset, [packageClaim]: 'claim' } }), { code: 'INVALID' });
  }
  assert.throws(() => submit({ ...exported, preset: { ...exported.preset, teamPrompt: 'Changed.' } }), { code: 'INTEGRITY' });
  assert.throws(() => submit({ ...exported, format: 'unrecognized' }), { code: 'UNSUPPORTED' });
  assert.equal(count(db, 'ac_preset_imports'), 0);
  const { importId } = submit(exported);
  assert.equal(service.reviewImport({ importId, reviewerId: 'reviewer', reason: 'Cannot verify provenance.', decision: 'reject' }).state, 'rejected');
  assert.throws(() => service.adoptImport({ importId, presetId: 'imported' }), { code: 'DENIED' });
  assert.equal(count(db, 'ac_team_preset_versions'), 1);
});
