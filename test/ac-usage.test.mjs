import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createUsageService, migrateUsage, USAGE_CATEGORIES } from '../src/ac-usage.mjs';

const operator = { principal_id: 'collector', projectId: 'demo' };
const scope = { projectId: 'demo', rootTaskId: 'acceptance' };
const budget = { ...scope, expectedRevision: 0, currency: 'USD', softMicros: 70, hardMicros: 100 };

test('pending reservations block overcommit until a verified measurement settles the exact invocation', t => {
  const { database, service } = fixture(t, { verifyReservation: ({ reservation }) => reservation.attemptId === 'attempt-1' });
  const reserve = (reservationId, invocationId, estimatedMicros) => service.reserveBudget(operator, {
    ...scope, reservationId, taskId: 'acceptance', attemptId: 'attempt-1', invocationId,
    category: 'model', currency: 'USD', estimatedMicros,
  });
  service.setBudget(operator, budget);
  reserve('reservation-1', 'run-first', 80);
  assert.equal(service.checkBudget(operator, scope).reservedMicros, '80');
  assert.throws(() => reserve('reservation-2', 'run-second', 20), { code: 'BUDGET_BLOCKED' });
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM ac_usage_reservation').get().n, 1);
  service.recordUsage(operator, observation('estimated', { invocationId: 'run-first', source: 'estimate' }));
  assert.equal(service.checkBudget(operator, scope).reservedMicros, '80');
  service.recordUsage(operator, observation('measured', { invocationId: 'run-first', supersedesUsageId: 'estimated' }));
  assert.equal(service.checkBudget(operator, scope).reservedMicros, '0');
  reserve('reservation-2', 'run-second', 20);
});

const observation = (usageId, attributes = {}) => ({
  ...scope, usageId, taskId: 'acceptance', attemptId: 'attempt-1', invocationId: `run-${usageId}`,
  category: 'model', source: 'official_usage', cost: { currency: 'USD', micros: 15 },
  metrics: { input_tokens: 200, output_tokens: 40 }, evidenceRef: 'verified:receipt', ...attributes,
});

function fixture(t, hooks = {}) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  const mutable = { allow: true, attest: true };
  const options = {
    authorize: ({ actor, projectId, rootTaskId }) => mutable.allow && actor.projectId === projectId && rootTaskId === scope.rootTaskId,
    verifyUsage: ({ usage }) => mutable.attest && ['acceptance', 'delegated'].includes(usage.taskId) &&
      usage.attemptId === 'attempt-1' && usage.invocationId.startsWith('run-') && usage.evidenceRef === 'verified:receipt',
    clock: () => 40,
    ...hooks,
  };
  return { database, service: createUsageService(database, options), options, mutable };
}

test('rolls up the accepted task, child usage, and phase categories with source quality and unknowns', t => {
  const { service } = fixture(t);
  assert.equal(service.getReport(operator, scope).costStatus, 'not_recorded');
  for (const [index, category] of USAGE_CATEGORIES.entries()) {
    const child = index % 2 === 1;
    service.recordUsage(operator, observation(String(index), {
      category, taskId: child ? 'delegated' : 'acceptance', source: child ? 'estimate' : 'official_usage',
      cost: index === 0 ? null : { currency: 'USD', micros: 2 },
      metrics: index === 1 ? { input_tokens: null, output_tokens: null } : { input_tokens: 5 },
    }));
  }
  const report = service.getReport(operator, scope);
  assert.equal(report.records, USAGE_CATEGORIES.length);
  assert.equal(report.groups.length, USAGE_CATEGORIES.length);
  assert.equal(report.costStatus, 'unknown');
  assert.equal(report.unknownCostRecords, 1);
  assert.deepEqual(report.knownMicrosByCurrency, { USD: String(2 * (USAGE_CATEGORIES.length - 1)) });
  assert.deepEqual(report.metrics, {
    input_tokens: { known: String(5 * (USAGE_CATEGORIES.length - 1)), unknownRecords: 1 },
    output_tokens: { known: null, unknownRecords: 1 },
  });
  assert.equal(report.groups.find(group => group.category === 'compression').source, 'estimate');
  assert.equal(report.groups.find(group => group.category === 'compression').contributor, 'child');
  assert.equal(report.groups.find(group => group.category === 'model').contributor, 'root');
  assert.ok(!JSON.stringify(report).includes('run-'));
  assert.ok(!JSON.stringify(report).includes('verified:receipt'));
});

test('normalizes stable retries and rejects conflicting identities or duplicated components', t => {
  const { database, service, options } = fixture(t);
  const input = observation('id');
  const recorded = service.recordUsage(operator, input);
  const reopened = createUsageService(database, options);
  assert.deepEqual(reopened.recordUsage(operator, { ...input, cost: { micros: 15, currency: 'USD' },
    metrics: { output_tokens: 40, input_tokens: 200 } }), recorded);
  assert.equal(recorded.recordedBy, operator.principal_id);
  assert.throws(() => reopened.recordUsage(operator, { ...input, cost: { currency: 'USD', micros: 16 } }), { code: 'CONFLICT' });
  assert.throws(() => reopened.recordUsage(operator, { ...input, usageId: 'renamed' }), { code: 'CONFLICT' });
  assert.equal(reopened.getReport(operator, scope).records, 1);
  const otherActor = { ...operator, projectId: 'separate' };
  reopened.recordUsage(otherActor, { ...input, projectId: 'separate' });
  assert.equal(reopened.getReport(operator, scope).records, 1);
  assert.equal(reopened.getReport(otherActor, { ...scope, projectId: 'separate' }).records, 1);
});

test('official late receipt replaces an unknown once while preserving immutable attribution history', t => {
  const { database, service } = fixture(t, {
    verifyUsage: ({ usage, previous }) => usage.supersedesUsageId === null || previous?.cost === null,
  });
  service.setBudget(operator, budget);
  const original = observation('pending', { source: 'unknown', cost: null });
  const predecessor = service.recordUsage(operator, original);
  assert.equal(service.checkBudget(operator, scope).status, 'cost_unknown');
  const settled = { ...original, usageId: 'actual', supersedesUsageId: 'pending', source: 'supplier_bill', cost: { currency: 'USD', micros: 0 } };
  assert.throws(() => service.recordUsage(operator, { ...settled, taskId: 'delegated' }), { code: 'CONFLICT' });
  const replacement = service.recordUsage(operator, settled);
  assert.equal(replacement.supersedesUsageId, 'pending');
  assert.deepEqual(service.recordUsage(operator, settled), replacement);
  assert.deepEqual(service.recordUsage(operator, original), predecessor);
  assert.throws(() => service.recordUsage(operator, { ...settled, usageId: 'competing-bill' }), { code: 'CONFLICT' });
  assert.deepEqual(service.getReport(operator, scope).knownMicrosByCurrency, { USD: '0' });
  assert.equal(service.getReport(operator, scope).records, 1);
  assert.equal(service.checkBudget(operator, scope).status, 'within_budget');
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM ac_usage_record').get().count, 2);
  assert.throws(() => database.exec("UPDATE ac_usage_record SET cost_micros=0 WHERE usage_id='pending'"), /immutable/);
});

test('budget revisions enforce projected soft and hard thresholds and distinguish mixed currencies', t => {
  const { service } = fixture(t);
  assert.deepEqual(service.checkBudget(operator, scope), { status: 'not_configured', allowed: false, budget: null });
  assert.equal(service.setBudget(operator, budget).revision, 1);
  assert.throws(() => service.setBudget(operator, budget), { code: 'CONFLICT' });
  service.recordUsage(operator, observation('spent', { cost: { currency: 'USD', micros: 50 } }));
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: 19 }).status, 'within_budget');
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: 20 }).status, 'soft_warning');
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: 20 }).allowed, true);
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: 50 }).status, 'hard_stop');
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: 50 }).allowed, false);
  assert.equal(service.checkBudget(operator, { ...scope, plannedMicros: null }).status, 'cost_unknown');
  service.recordUsage(operator, observation('foreign-free', { cost: { currency: 'EUR', micros: 0 } }));
  assert.equal(service.checkBudget(operator, scope).status, 'within_budget');
  service.recordUsage(operator, observation('foreign-paid', { cost: { currency: 'EUR', micros: 1 } }));
  const check = service.checkBudget(operator, scope);
  assert.equal(check.status, 'cost_unknown');
  assert.equal(check.allowed, false);
  assert.deepEqual(check.unconvertedCurrencies, ['EUR']);
  assert.equal(service.setBudget(operator, { ...budget, expectedRevision: 1, softMicros: 20, hardMicros: 50 }).revision, 2);
  assert.equal(service.checkBudget(operator, scope).status, 'hard_stop');
});

test('denies unauthorized and unverified operations, including access after revocation', t => {
  const { database, service, mutable } = fixture(t);
  const denied = createUsageService(database);
  assert.throws(() => denied.recordUsage(operator, observation('id')), { code: 'DENIED' });
  assert.throws(() => denied.getReport(operator, scope), { code: 'DENIED' });
  assert.throws(() => service.getReport({ ...operator, projectId: 'other' }, scope), { code: 'DENIED' });
  assert.throws(() => service.recordUsage(operator, observation('forged', { taskId: 'outside' })), { code: 'USAGE_UNVERIFIED' });
  assert.throws(() => service.recordUsage(operator, observation('forged', { invocationId: 'different' })), { code: 'USAGE_UNVERIFIED' });
  const input = observation('old');
  service.recordUsage(operator, input);
  mutable.attest = false;
  assert.throws(() => service.recordUsage(operator, input), { code: 'USAGE_UNVERIFIED' });
  mutable.allow = false;
  assert.throws(() => service.checkBudget(operator, scope), { code: 'DENIED' });
  assert.throws(() => service.getReport(operator, scope), { code: 'DENIED' });
  assert.throws(() => service.setBudget(operator, budget), { code: 'DENIED' });
});

test('keeps sums exact above the JS integer ceiling and rejects invalid, unbounded, and executable fields', t => {
  const { service } = fixture(t);
  const large = Number.MAX_SAFE_INTEGER;
  for (const name of ['one', 'two']) service.recordUsage(operator, observation(name, {
    cost: { currency: 'USD', micros: large }, metrics: { bytes: large },
  }));
  const report = service.getReport(operator, scope);
  const total = (BigInt(large) * 2n).toString();
  assert.equal(report.knownMicrosByCurrency.USD, total);
  assert.equal(report.metrics.bytes.known, total);
  for (const invalid of [large + 1, Infinity, '1', -1, 0.2]) {
    assert.throws(() => service.recordUsage(operator, observation('wrong', { cost: { currency: 'USD', micros: invalid } })), { code: 'INVALID' });
  }
  assert.throws(() => service.recordUsage(operator, observation('wrong', { cost: { currency: 'USD', micros: 0 }, source: 'unknown' })), { code: 'INVALID' });
  assert.throws(() => service.recordUsage(operator, observation('wrong', { metrics: { extra: 1 } })), { code: 'INVALID' });
  assert.throws(() => service.recordUsage(operator, observation('wrong', { metrics: { get bytes() { throw new Error('must remain inert'); } } })), { code: 'INVALID' });
  assert.throws(() => service.recordUsage(operator, observation('wrong', { evidenceRef: 'a'.repeat(1025) })), { code: 'INVALID' });
});

test('participates in caller transactions and rolls back writes with the caller', t => {
  const { database, service } = fixture(t);
  database.exec('BEGIN IMMEDIATE');
  migrateUsage(database);
  service.setBudget(operator, budget);
  service.recordUsage(operator, observation('pending', { cost: null }));
  assert.equal(service.getReport(operator, scope).records, 1);
  assert.equal(service.checkBudget(operator, scope).status, 'cost_unknown');
  assert.equal(database.isTransaction, true);
  database.exec('ROLLBACK');
  assert.equal(service.getReport(operator, scope).records, 0);
  assert.equal(service.checkBudget(operator, scope).status, 'not_configured');
});
