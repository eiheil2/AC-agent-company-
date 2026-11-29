import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createManagedCompany } from '../src/ac-company.mjs';
import { createProviderQuotaService } from '../src/ac-provider-quota.mjs';
import { createTaskScheduler } from '../src/ac-scheduler.mjs';

const projectId = 'agent-company';
const routeId = 'opencode/free-review';
const scope = { projectId, routeId };
const admin = { principal_id: 'operator' };
const reason = 'Verify provider quota admission';
const report = (observedAt, expectedRevision, status, fields = {}) => ({
  ...scope, provider: 'opencode', observedAt, expectedRevision, status, evidenceRef: `receipt:${observedAt}`, ...fields,
});

test('restarted quota state preserves the provider cooldown and requires an attested reset', t => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ac-quota-'));
  const filename = join(root, 'quota.db');
  let db;
  t.after(() => {
    db?.close();
    assert.equal(realpathSync(root), root);
    rmSync(root, { recursive: true, force: true });
  });
  let now = 100;
  const open = () => {
    db = new DatabaseSync(filename);
    return createProviderQuotaService(db, { clock: () => now, staggerMs: 1000,
      authorize: ({ actor, projectId: project }) => actor === admin && project === projectId,
      verifyObservation: ({ report: observed }) => observed.evidenceRef === `receipt:${observed.observedAt}` });
  };
  let quota = open();
  assert.equal(quota.get(admin, scope).status, 'unknown');
  assert.throws(() => quota.record(admin, report(now, 0, 'limited', { evidenceRef: 'fake' })), { code: 'QUOTA_UNVERIFIED' });
  const limited = report(now, 0, 'limited', { retryAt: 500, remaining: 0 });
  assert.equal(quota.record(admin, limited).revision, 1);
  db.close();
  db = undefined;
  quota = open();
  now = 200;
  assert.throws(() => quota.record(admin, report(now, 1, 'available')), { code: 'QUOTA_COOLDOWN' });
  assert.equal(quota.record(admin, report(now, 1, 'unknown')).retryAt, 500);
  now = 500;
  assert.throws(() => quota.assertAvailable(admin, scope), { code: 'QUOTA_PAUSED' });
  const resumed = quota.record(admin, report(now, 2, 'available', { remaining: 2 }));
  assert.ok(resumed.resumeAfter >= now && resumed.resumeAfter < now + 1000);
  now += 1;
  assert.equal(quota.record(admin, report(now, 3, 'available')).resumeAfter, resumed.resumeAfter);
  now = Math.max(now, resumed.resumeAfter);
  assert.equal(quota.assertAvailable(admin, scope).allowed, true);
  assert.throws(() => quota.record(admin, limited), { code: 'CONFLICT' });
});

test('a limited route defers task leases and cannot create a model dispatch', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let now = 100;
  let sends = 0;
  const route = { provider: 'opencode', runtimeId: 'text-review', adapterVersion: '1', model: 'review', quotaRouteId: routeId };
  const { policy, control } = createManagedCompany(db, {
    clock: () => now,
    providerQuota: { verifyObservation: () => true, staggerMs: 0 },
    verifyCapabilityCeiling: () => true,
    verifyActionEvidence: () => true,
    runtimeInvocation: {
      resolveAdapter: () => ({ route, adapter: { sendTask: async ({ model }) => { sends++; return { model, text: 'Review fixture' }; } } }),
      attestReceipt: () => 'verified:result',
    },
  });
  const taskId = 'review';
  policy.bootstrapAdmin({ principalId: 'operator', reason });
  const operator = policy.bindActor('operator');
  policy.createProject(operator, { projectId, reason });
  policy.registerPrincipal(operator, { principalId: 'worker', kind: 'agent', reason });
  policy.setMembership(operator, { projectId, principalId: 'worker', active: true, reason });
  const grant = (principalId, domain, actions) => {
    for (const action of actions) policy.setGrant(operator, { projectId, principalId, domain, action, allow: true, reason });
  };
  grant('operator', 'tasks', ['create', 'read', 'scan_due', 'schedule', 'lease', 'attempt_config']);
  grant('operator', 'provider_quota', ['record', 'admit']);
  grant('worker', 'tasks', ['start', 'read']);
  grant('worker', 'actions', ['createIntent', 'dispatch', 'recordResult']);
  grant('worker', 'provider_quota', ['admit']);
  control.tasks.createTask(operator, { taskId, projectId, assigneeAgentId: 'worker', objective: reason,
    acceptanceRef: 'criteria', configVersion: 1, capabilityCeilingRef: 'fixture' });
  control.quota.record(operator, report(now, 0, 'limited', { retryAt: 200 }));
  const scheduler = createTaskScheduler(control.tasks, { resolveRoute: () => route,
    admitRoute: ({ actor }) => control.quota.assertAvailable(actor, scope).allowed });
  const deferred = scheduler.tick(operator, { projectId });
  assert.equal(deferred.leased.length, 0);
  assert.equal(deferred.deferred[0].reason, 'quota_paused');
  now = 200;
  control.quota.record(operator, report(now, 1, 'available'));
  const [{ task, attempt }] = scheduler.tick(operator, { projectId }).leased;
  const binding = { taskId, attemptId: attempt.attempt_id, fence: attempt.fence };
  const worker = policy.bindActor('worker', binding);
  control.tasks.start(worker, { ...binding, expectedRevision: task.revision });
  const request = { ...binding, step: 'review', prompt: 'Review the fixture', invocationId: 'call-1', adapterRequestId: 'request-1' };
  const prepared = await control.runtime.prepare(worker, request);
  now = 201;
  control.quota.record(operator, report(now, 2, 'limited', { retryAt: 300 }));
  await assert.rejects(control.runtime.invoke(worker, request), { code: 'QUOTA_PAUSED' });
  assert.equal(sends, 0);
  assert.equal(control.actions.getIntent(prepared.intentId).state, 'ready');
  now = 300;
  control.quota.record(operator, report(now, 3, 'available'));
  assert.equal((await control.runtime.invoke(worker, request)).state, 'observed');
  assert.equal(sends, 1);
});
