import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createRuntimeProfileService, migrateRuntimeProfiles, RUNTIME_CAPABILITIES } from '../src/ac-runtime-profile.mjs';

const operator = { principal_id: 'operator', projectId: 'project-a' };
const outsider = { principal_id: 'other', projectId: 'project-b' };
const key = { projectId: operator.projectId, profileId: 'code-review' };
const route = {
  runtimeId: 'open-code', adapterVersion: '1.0', provider: 'opencode', model: 'opencode/flash-free',
  modelRevision: '2026-11', channel: 'community', channelVersion: '1', promptProfileId: 'approval-review', promptVersion: 1,
};
const declaration = {
  capabilities: { send_task: 'supported', pause: 'unsupported', workspace_isolation: 'supported', context_compact: 'supported' },
  dimensions: { historyOwner: 'provider', compactionKind: 'summary', compactionMutatesStorage: 'no' },
  contextTokens: 80_000,
};

function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const state = { time: 1_000, verify: true, allowed: true, permitAttempt: true, inspected: [] };
  const policy = ({ action, projectId, actor }) => state.allowed && actor.projectId === projectId &&
    (actor === operator || ['get_active', 'get_version'].includes(action));
  const service = createRuntimeProfileService(db, {
    clock: () => state.time,
    maxCalibrationAgeMs: 100,
    authorize: policy,
    verifyEvidence({ operation, observation, profile }) {
      state.inspected.push([operation, observation.evidenceRef, profile.configHash]);
      assert.equal(observation.configHash, profile.configHash);
      assert.match(observation.observationHash, /^[a-f0-9]{64}$/);
      return state.verify;
    },
    verifyAttempt(input) {
      return state.permitAttempt && input.agentId === 'worker' && input.taskId === 'task' && input.fence === 3;
    },
  });
  const create = (expectedVersion = 0, extra = {}) => service.createVersion(operator, {
    ...key, expectedVersion, route, sourceRef: 'route-policy:1', declared: declaration, ...extra,
  });
  const select = profile => ({ ...key, version: profile.version });
  function observation(profile, extra = {}) {
    return { ...select(profile), configHash: profile.configHash, observedAt: state.time,
      evidenceRef: `canary:${profile.version}:${state.time}`, ...extra };
  }
  const calibrate = (profile, extra = {}) => service.recordCalibration(operator, {
    ...observation(profile), datasetRef: 'benchmark:2', criteriaRef: 'criteria:1', outcome: 'pass', sampleCount: 5,
    capabilities: { send_task: 'supported', pause: 'supported', quota_read: 'supported',
      workspace_isolation: 'unsupported', context_compact: 'supported' },
    dimensions: { historyOwner: 'provider', compactionKind: 'provider_native', compactionMutatesStorage: 'yes' },
    contextTokens: 90_000, successBps: 10_000, latencyP95Ms: 1_500, ...extra,
  });
  const publish = (profile, expectedActiveVersion = 0, extra = {}) => service.publishVersion(operator, {
    ...select(profile), expectedActiveVersion, ...extra,
  });
  const bind = (profile, attemptId = 'attempt', extra = {}) => service.bindAttempt(operator, {
    ...select(profile), configHash: profile.configHash, taskId: 'task', agentId: 'worker', attemptId, fence: 3, ...extra,
  });
  return { db, state, service, create, select, observation, calibrate, publish, bind };
}

test('versions are canonical and immutable while declarations alone cannot grant capabilities', t => {
  const { db, service, create, select } = setup(t);
  migrateRuntimeProfiles(db);
  const first = create();
  assert.equal(service.getActive(operator, key), null);
  assert.equal(first.active, false);
  assert.equal(first.previousVersion, null);
  assert.equal(first.calibrationState, 'unknown');
  assert.equal(first.effective.capabilities.send_task, 'unknown');
  assert.equal(first.effective.capabilities.pause, 'unsupported');
  assert.equal(first.effective.contextTokens, null);
  assert.deepEqual(Object.keys(first.effective.capabilities), RUNTIME_CAPABILITIES);
  assert.throws(() => create(0), { code: 'CONFLICT' });
  const second = create(1, { route: { ...route, channelVersion: '2' } });
  assert.equal(second.previousVersion, 1);
  assert.notEqual(second.configHash, first.configHash);
  assert.equal(service.getVersion(operator, select(first)).route.channelVersion, '1');
  assert.throws(() => db.exec("UPDATE ac_runtime_profile_version SET created_at = 0 WHERE version=1"), /immutable/);
  assert.throws(() => db.exec("DELETE FROM ac_runtime_profile_version WHERE version=2"), /immutable/);
  assert.throws(() => db.exec("INSERT OR REPLACE INTO ac_runtime_profile_version SELECT * FROM ac_runtime_profile_version WHERE version=1"), /immutable/);
});

test('passing evidence publishes exact config and caps capability claims at each measured channel', t => {
  const { create, publish, calibrate, service } = setup(t);
  const version = create();
  assert.throws(() => publish(version), { code: 'CALIBRATION_REQUIRED' });
  calibrate(version);
  const active = publish(version);
  assert.equal(active.active, true);
  assert.equal(active.calibrationState, 'verified');
  assert.deepEqual(active.effective.capabilities, { ...version.effective.capabilities,
    send_task: 'supported', workspace_isolation: 'unsupported', context_compact: 'supported' });
  assert.equal(active.effective.dimensions.historyOwner, 'provider');
  assert.equal(active.effective.dimensions.checkpointDurability, 'unknown');
  assert.equal(active.effective.dimensions.compactionKind, 'unknown');
  assert.equal(active.effective.dimensions.compactionMutatesStorage, 'unknown');
  assert.equal(active.effective.contextTokens, 80_000);
  assert.equal(active.calibration.sampleCount, 5);
  assert.deepEqual(service.getActive(operator, key), active);
  assert.throws(() => publish(version), { code: 'CONFLICT' });
});

test('attestations must be verified, current, exact, and unique across route versions', t => {
  const { state, create, calibrate, publish, service, select } = setup(t);
  const first = create();
  state.verify = Promise.resolve(true);
  assert.throws(() => calibrate(first), { code: 'EVIDENCE' });
  state.verify = true;
  assert.throws(() => calibrate(first, { configHash: 'different-config' }), { code: 'CONFLICT' });
  assert.throws(() => calibrate(first, { observedAt: state.time + 1 }), { code: 'INVALID_TIME' });
  const one = calibrate(first);
  assert.deepEqual(calibrate(first), one);
  assert.throws(() => calibrate(first, { sampleCount: 6 }), { code: 'CONFLICT' });
  publish(first);
  const second = create(1, { route: { ...route, channel: 'other' } });
  assert.throws(() => calibrate(second, { evidenceRef: one.evidenceRef }), { code: 'CONFLICT' });
  assert.throws(() => publish(second, 1), { code: 'CALIBRATION_REQUIRED' });
  state.verify = false;
  assert.equal(service.getActive(operator, key).calibrationState, 'unverified');
  assert.equal(service.getActive(operator, key).effective.contextTokens, null);
  state.verify = true;
  state.time += 100;
  assert.equal(service.getVersion(operator, select(first)).calibrationState, 'stale');
});

test('suspected drift withdraws measured capability and blocks new attempt pins until reverified', t => {
  const { create, calibrate, publish, service, observation, state, bind, select } = setup(t);
  const first = create();
  calibrate(first);
  publish(first);
  const pin = bind(first);
  assert.deepEqual(bind(first), pin);
  state.time += 10;
  service.recordDrift(operator, { ...observation(first, { evidenceRef: 'canary:drift' }), reason: 'suspected_change' });
  const drifted = service.getActive(operator, key);
  assert.equal(drifted.calibrationState, 'drift');
  assert.equal(drifted.effective.capabilities.send_task, 'unknown');
  assert.equal(drifted.effective.capabilities.pause, 'unsupported');
  assert.throws(() => bind(first, 'new-attempt'), { code: 'CALIBRATION_REQUIRED' });
  assert.deepEqual(service.getAttemptPin(operator, { projectId: key.projectId, attemptId: pin.attemptId }), pin);
  assert.throws(() => calibrate(first, { observedAt: state.time - 1 }), { code: 'CONFLICT' });
  state.time += 1;
  calibrate(first, { outcome: 'fail' });
  assert.equal(service.getActive(operator, key).calibrationState, 'failed');
  state.time += 1;
  calibrate(first, { contextTokens: 7_000 });
  assert.equal(service.getActive(operator, key).effective.contextTokens, 7_000);
  assert.ok(bind(first, 'new-attempt'));
  const history = service.listObservations(operator, { ...select(first), before: state.time });
  assert.deepEqual(history.map(item => item.kind), ['calibration', 'drift', 'calibration']);
});

test('publication, rollback and pins are transactional and preserve old task versions', t => {
  const { db, state, service, create, calibrate, publish, bind } = setup(t);
  const first = create();
  calibrate(first);
  publish(first);
  const originalPin = bind(first);
  const second = create(1, { route: { ...route, modelRevision: 'new-build', promptVersion: 2 } });
  calibrate(second);
  assert.throws(() => publish(second), { code: 'CONFLICT' });
  db.exec('BEGIN IMMEDIATE');
  publish(second, 1);
  bind(second, 'second');
  db.exec('ROLLBACK');
  assert.equal(service.getActive(operator, key).version, first.version);
  assert.throws(() => service.getAttemptPin(operator, { projectId: key.projectId, attemptId: 'second' }), { code: 'NOT_FOUND' });
  publish(second, 1);
  const secondPin = bind(second, 'second');
  assert.throws(() => bind(second, originalPin.attemptId), { code: 'CONFLICT' });
  assert.throws(() => bind(first, 'late'), { code: 'STATE' });
  assert.equal(service.getAttemptPin(operator, { projectId: key.projectId, attemptId: 'attempt' }).route.promptVersion, 1);
  assert.equal(secondPin.route.promptVersion, 2);
  state.permitAttempt = false;
  assert.throws(() => bind(second, 'fake'), { code: 'DENIED' });
  state.time += 100;
  assert.throws(() => publish(first, 2, { rollback: true }), { code: 'CALIBRATION_REQUIRED' });
  calibrate(first);
  publish(first, 2, { rollback: true });
  assert.equal(service.getActive(operator, key).version, first.version);
  assert.equal(service.getAttemptPin(operator, { projectId: key.projectId, attemptId: 'second' }).version, second.version);
});

test('credential-like config fields, accessors, and cross-project claims fail closed', t => {
  const { db, state, service, create, bind, calibrate, publish, select } = setup(t);
  const tokenRoute = { ...route, apiKey: 'never-sent' };
  assert.throws(() => create(0, { route: tokenRoute }), { code: 'INVALID' });
  assert.throws(() => create(0, { route: { ...route, model: 'https://user:pass@hostname/model' } }), { code: 'INVALID' });
  const getterRoute = { ...route, get channel() { assert.fail('Getter cannot execute'); } };
  assert.throws(() => create(0, { route: getterRoute }), { code: 'INVALID' });
  assert.throws(() => create(0, { declared: { capabilities: { unrecognized: 'supported' } } }), { code: 'INVALID' });
  const first = create();
  assert.throws(() => service.getVersion(outsider, select(first)), { code: 'DENIED' });
  assert.throws(() => createRuntimeProfileService(db).getVersion(operator, select(first)), { code: 'DENIED' });
  calibrate(first);
  publish(first);
  const pinned = bind(first);
  assert.throws(() => service.getAttemptPin(outsider, { projectId: outsider.projectId, attemptId: pinned.attemptId }), { code: 'DENIED' });
  state.allowed = false;
  assert.throws(() => service.getActive(operator, key), { code: 'DENIED' });
});
