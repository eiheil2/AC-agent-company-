import { createHash } from 'node:crypto';

export const USAGE_CATEGORIES = Object.freeze([
  'model', 'compression', 'extraction', 'reflection', 'dreaming', 'embedding',
  'retrieval', 'graph', 'cache_read', 'cache_write', 'tool', 'storage',
  'network_egress', 'backup', 'index_rebuild', 'retry', 'repair', 'rollback', 'human_review',
]);
export const USAGE_SOURCES = Object.freeze(['supplier_bill', 'official_usage', 'local_meter', 'estimate', 'unknown']);
export const USAGE_METRICS = Object.freeze([
  'input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'bytes', 'milliseconds', 'operations',
]);

export class UsageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'UsageError';
    this.code = code;
  }
}

function fail(code, message) { throw new UsageError(code, message); }

function fields(value, required, optional, label) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID', `Invalid ${label}`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const allowed = new Set([...required, ...optional]);
  if (Reflect.ownKeys(descriptors).some(key => !allowed.has(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) fail('INVALID', `Invalid ${label} fields`);
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}

function identifier(value, label) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,159}$/.test(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}

function amount(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID', `Invalid ${label}`);
  return value === 0 ? 0 : value;
}

function currency(value) {
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) fail('INVALID', 'Invalid currency code');
  return value;
}

function selection(input, extra = [], optional = []) {
  const result = fields(input, ['projectId', 'rootTaskId', ...extra], optional, 'usage scope');
  identifier(result.projectId, 'projectId');
  identifier(result.rootTaskId, 'rootTaskId');
  return result;
}

function admission(input) {
  const usage = selection(input, [
    'usageId', 'taskId', 'attemptId', 'invocationId', 'category', 'source', 'cost',
  ], ['component', 'metrics', 'evidenceRef', 'supersedesUsageId']);
  if (!USAGE_CATEGORIES.includes(usage.category) || !USAGE_SOURCES.includes(usage.source)) fail('INVALID', 'Invalid category or source');
  const costFields = usage.cost === null ? null : fields(usage.cost, ['currency', 'micros'], [], 'cost');
  if (costFields && usage.source === 'unknown') fail('INVALID', 'Unknown source requires unknown cost');
  const cost = costFields === null ? null : Object.freeze({
    currency: currency(costFields.currency), micros: amount(costFields.micros, 'cost micros'),
  });
  const suppliedMetrics = usage.metrics === undefined ? {} : fields(usage.metrics, [], USAGE_METRICS, 'metrics');
  const metrics = {};
  for (const metric of USAGE_METRICS) {
    if (!Object.hasOwn(suppliedMetrics, metric)) continue;
    metrics[metric] = suppliedMetrics[metric] === null ? null : amount(suppliedMetrics[metric], metric);
  }
  const evidenceRef = usage.evidenceRef ?? null;
  if (evidenceRef !== null && (typeof evidenceRef !== 'string' || !evidenceRef.trim() || Buffer.byteLength(evidenceRef) > 1024)) {
    fail('INVALID', 'Invalid evidence reference');
  }
  return Object.freeze({
    projectId: usage.projectId,
    rootTaskId: usage.rootTaskId,
    usageId: identifier(usage.usageId, 'usageId'),
    taskId: identifier(usage.taskId, 'taskId'),
    attemptId: identifier(usage.attemptId, 'attemptId'),
    invocationId: identifier(usage.invocationId, 'invocationId'),
    category: usage.category,
    component: usage.component === undefined ? 'primary' : identifier(usage.component, 'component'),
    source: usage.source,
    cost,
    metrics: Object.freeze(metrics),
    evidenceRef,
    supersedesUsageId: usage.supersedesUsageId == null ? null : identifier(usage.supersedesUsageId, 'supersedesUsageId'),
  });
}

let savepointCount = 0;
function transact(db, operation, write) {
  const nested = db.isTransaction;
  if (nested && !write) return operation();
  const name = `ac_usage_${++savepointCount}`;
  db.exec(nested ? `SAVEPOINT ${name}` : write ? 'BEGIN IMMEDIATE' : 'BEGIN');
  try {
    const result = operation();
    db.exec(nested ? `RELEASE ${name}` : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? `ROLLBACK TO ${name}; RELEASE ${name}` : 'ROLLBACK');
    throw error;
  }
}

export function migrateUsage(db) {
  transact(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS ac_usage_record (
      usage_id TEXT NOT NULL,
      project_id TEXT NOT NULL, root_task_id TEXT NOT NULL, task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, invocation_id TEXT NOT NULL, category TEXT NOT NULL, component TEXT NOT NULL,
      source TEXT NOT NULL, currency TEXT, cost_micros INTEGER CHECK (cost_micros >= 0),
      metrics TEXT NOT NULL CHECK (json_valid(metrics)), evidence_ref TEXT,
      supersedes_id TEXT, fingerprint TEXT NOT NULL, recorded_by TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      CHECK ((currency IS NULL) = (cost_micros IS NULL)),
      PRIMARY KEY(project_id, usage_id), UNIQUE(project_id, supersedes_id),
      FOREIGN KEY(project_id, supersedes_id) REFERENCES ac_usage_record(project_id, usage_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_usage_root ON ac_usage_record(project_id, root_task_id);
    CREATE UNIQUE INDEX IF NOT EXISTS ac_usage_component ON ac_usage_record(
      project_id, task_id, attempt_id, invocation_id, category, component
    ) WHERE supersedes_id IS NULL;
    CREATE TABLE IF NOT EXISTS ac_usage_budget (
      project_id TEXT NOT NULL, root_task_id TEXT NOT NULL, revision INTEGER NOT NULL,
      currency TEXT NOT NULL, soft_micros INTEGER CHECK (soft_micros >= 0),
      hard_micros INTEGER NOT NULL CHECK (hard_micros >= 0 AND (soft_micros IS NULL OR soft_micros <= hard_micros)),
      recorded_by TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY(project_id, root_task_id, revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_usage_reservation (
      reservation_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, root_task_id TEXT NOT NULL, task_id TEXT NOT NULL,
      attempt_id TEXT NOT NULL, invocation_id TEXT NOT NULL, category TEXT NOT NULL,
      currency TEXT NOT NULL, estimated_micros INTEGER NOT NULL CHECK(estimated_micros>=0), recorded_at INTEGER NOT NULL,
      UNIQUE(project_id,task_id,attempt_id,invocation_id,category)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_usage_reservation_root ON ac_usage_reservation(project_id,root_task_id);
    CREATE TRIGGER IF NOT EXISTS ac_usage_reservation_immutable_update BEFORE UPDATE ON ac_usage_reservation
      BEGIN SELECT RAISE(ABORT, 'budget reservation is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_usage_reservation_immutable_delete BEFORE DELETE ON ac_usage_reservation
      BEGIN SELECT RAISE(ABORT, 'budget reservation is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_usage_record_immutable_update BEFORE UPDATE ON ac_usage_record
      BEGIN SELECT RAISE(ABORT, 'usage record is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_usage_record_immutable_delete BEFORE DELETE ON ac_usage_record
      BEGIN SELECT RAISE(ABORT, 'usage record is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_usage_budget_immutable_update BEFORE UPDATE ON ac_usage_budget
      BEGIN SELECT RAISE(ABORT, 'budget revision is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_usage_budget_immutable_delete BEFORE DELETE ON ac_usage_budget
      BEGIN SELECT RAISE(ABORT, 'budget revision is immutable'); END;
  `), true);
}

function view(row) {
  return {
    usageId: row.usage_id, projectId: row.project_id, rootTaskId: row.root_task_id, taskId: row.task_id,
    attemptId: row.attempt_id, invocationId: row.invocation_id, category: row.category, component: row.component,
    source: row.source, cost: row.currency === null ? null : { currency: row.currency, micros: row.cost_micros },
    metrics: JSON.parse(row.metrics), evidenceRef: row.evidence_ref, supersedesUsageId: row.supersedes_id,
    recordedBy: row.recorded_by, recordedAt: row.recorded_at,
  };
}

function budgetView(row) {
  return row ? {
    revision: row.revision, currency: row.currency, softMicros: row.soft_micros,
    hardMicros: row.hard_micros, recordedBy: row.recorded_by, recordedAt: row.recorded_at,
  } : null;
}

function currentRows(db, projectId, rootTaskId) {
  return db.prepare(`SELECT u.* FROM ac_usage_record AS u
    WHERE u.project_id=? AND u.root_task_id=?
      AND NOT EXISTS (SELECT 1 FROM ac_usage_record AS newer WHERE newer.project_id=u.project_id AND newer.supersedes_id=u.usage_id)
    ORDER BY u.usage_id`).iterate(projectId, rootTaskId);
}

function emptyTotals() { return { records: 0, unknownCostRecords: 0, money: new Map(), metrics: new Map() }; }
function addTotals(target, row, metrics) {
  target.records++;
  if (row.currency === null) target.unknownCostRecords++;
  else target.money.set(row.currency, (target.money.get(row.currency) ?? 0n) + BigInt(row.cost_micros));
  for (const [metric, count] of Object.entries(metrics)) {
    if (!target.metrics.has(metric)) target.metrics.set(metric, { known: null, unknownRecords: 0 });
    const result = target.metrics.get(metric);
    if (count === null) result.unknownRecords++;
    else result.known = (result.known ?? 0n) + BigInt(count);
  }
}

function showTotals(totals) {
  return {
    records: totals.records,
    costStatus: totals.records === 0 ? 'not_recorded' : totals.unknownCostRecords > 0 ? 'unknown' : 'recorded',
    unknownCostRecords: totals.unknownCostRecords,
    knownMicrosByCurrency: Object.fromEntries([...totals.money].sort().map(([unit, micros]) => [unit, micros.toString()])),
    metrics: Object.fromEntries([...totals.metrics].sort().map(([metric, value]) => [metric, {
      known: value.known?.toString() ?? null, unknownRecords: value.unknownRecords,
    }])),
  };
}

function allow(hook, detail, code, message) {
  const decision = hook(detail);
  if (decision instanceof Promise) void decision.catch(() => {});
  if (decision !== true) fail(code, message);
}

/** Actor, project, task ancestry, attempt and invocation are resolved by the trusted host. */
export function createUsageService(db, { authorize = () => false, verifyUsage = () => false, verifyReservation = () => false,
  clock = Date.now, migrate = true } = {}) {
  if ([authorize, verifyUsage, verifyReservation, clock].some(hook => typeof hook !== 'function')) fail('INVALID', 'Usage service hooks must be functions');
  if (migrate) migrateUsage(db);
  const permit = (operation, actor, scope) => allow(authorize, { operation, actor, ...scope }, 'DENIED', 'Usage operation is not authorized');
  const latestBudget = db.prepare('SELECT * FROM ac_usage_budget WHERE project_id=? AND root_task_id=? ORDER BY revision DESC LIMIT 1');
  const usageById = db.prepare('SELECT * FROM ac_usage_record WHERE project_id=? AND usage_id=?');
  const successor = db.prepare('SELECT usage_id FROM ac_usage_record WHERE project_id=? AND supersedes_id=?');
  const original = db.prepare(`SELECT usage_id FROM ac_usage_record
    WHERE project_id=? AND task_id=? AND attempt_id=? AND invocation_id=? AND category=? AND component=? AND supersedes_id IS NULL`);
  const insertUsage = db.prepare(`INSERT INTO ac_usage_record (usage_id, project_id, root_task_id, task_id,
    attempt_id, invocation_id, category, component, source, currency, cost_micros, metrics, evidence_ref,
    supersedes_id, fingerprint, recorded_by, recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const timestamp = () => amount(clock(), 'clock');
  const reservationById = db.prepare('SELECT * FROM ac_usage_reservation WHERE reservation_id=?');
  const openReservations = db.prepare(`SELECT r.currency,r.estimated_micros FROM ac_usage_reservation r
    WHERE r.project_id=? AND r.root_task_id=? AND NOT EXISTS (
      SELECT 1 FROM ac_usage_record u WHERE u.project_id=r.project_id AND u.root_task_id=r.root_task_id
      AND u.task_id=r.task_id AND u.attempt_id=r.attempt_id AND u.invocation_id=r.invocation_id
      AND u.category=r.category AND u.component='primary' AND u.source IN ('official_usage','supplier_bill','local_meter')
      AND NOT EXISTS (SELECT 1 FROM ac_usage_record newer WHERE newer.project_id=u.project_id AND newer.supersedes_id=u.usage_id))`);
  function assess(projectId, rootTaskId, planned) {
    const budget = budgetView(latestBudget.get(projectId, rootTaskId));
    if (!budget) return { status: 'not_configured', allowed: false, budget: null };
    let known = 0n;
    let reserved = 0n;
    let unknownCostRecords = 0;
    const otherCurrencies = new Set();
    for (const row of currentRows(db, projectId, rootTaskId)) {
      if (row.currency === null) unknownCostRecords++;
      else if (row.currency === budget.currency) known += BigInt(row.cost_micros);
      else if (row.cost_micros > 0) otherCurrencies.add(row.currency);
    }
    for (const row of openReservations.iterate(projectId, rootTaskId)) {
      if (row.currency === budget.currency) reserved += BigInt(row.estimated_micros);
      else if (row.estimated_micros > 0) otherCurrencies.add(row.currency);
    }
    const projected = planned === null ? null : known + reserved + BigInt(planned);
    let status = 'within_budget';
    if (known + reserved >= BigInt(budget.hardMicros) || (projected !== null && projected >= BigInt(budget.hardMicros))) status = 'hard_stop';
    else if (planned === null || unknownCostRecords > 0 || otherCurrencies.size > 0) status = 'cost_unknown';
    else if (budget.softMicros !== null && projected >= BigInt(budget.softMicros)) status = 'soft_warning';
    return { status, allowed: status === 'within_budget' || status === 'soft_warning', budget,
      knownMicros: known.toString(), reservedMicros: reserved.toString(), projectedKnownMicros: projected?.toString() ?? null,
      unknownCostRecords, unconvertedCurrencies: [...otherCurrencies].sort() };
  }

  return Object.freeze({
    recordUsage(actor, input) {
      const usage = admission(input);
      const { projectId, rootTaskId, taskId, attemptId, invocationId, category, component } = usage;
      const scope = { projectId, rootTaskId, usage };
      const fingerprint = createHash('sha256').update(JSON.stringify(usage)).digest('hex');
      return transact(db, () => {
        permit('recordUsage', actor, scope);
        const saved = usageById.get(projectId, usage.usageId);
        if (saved && saved.fingerprint !== fingerprint) fail('CONFLICT', 'Usage identifier already names another observation');
        let previous = null;
        if (usage.supersedesUsageId !== null) {
          const row = usageById.get(projectId, usage.supersedesUsageId);
          const next = successor.get(projectId, usage.supersedesUsageId);
          if (!row || row.root_task_id !== rootTaskId || row.task_id !== taskId ||
              row.attempt_id !== attemptId || row.invocation_id !== invocationId || row.category !== category ||
              row.component !== component || (next && next.usage_id !== usage.usageId)) {
            fail('CONFLICT', 'Replacement requires the current observation for the same usage component');
          }
          previous = Object.freeze({ ...view(row), cost: row.currency === null ? null : Object.freeze({ currency: row.currency, micros: row.cost_micros }),
            metrics: Object.freeze(JSON.parse(row.metrics)) });
        } else if (!saved && original.get(projectId, taskId, attemptId, invocationId, category, component)) {
          fail('CONFLICT', 'Usage component already has an observation');
        }
        allow(verifyUsage, { actor, usage, previous }, 'USAGE_UNVERIFIED', 'Usage attribution or evidence could not be verified');
        if (saved) return view(saved);
        const recordedBy = identifier(actor?.principal_id, 'actor principal_id');
        insertUsage.run(usage.usageId, projectId, rootTaskId, taskId, attemptId, invocationId, category, component,
          usage.source, usage.cost?.currency ?? null, usage.cost?.micros ?? null, JSON.stringify(usage.metrics),
          usage.evidenceRef, usage.supersedesUsageId, fingerprint, recordedBy, timestamp());
        return view(usageById.get(projectId, usage.usageId));
      }, true);
    },

    getReport(actor, input) {
      const scope = selection(input);
      return transact(db, () => {
        permit('getReport', actor, scope);
        const total = emptyTotals();
        const groups = new Map();
        for (const row of currentRows(db, scope.projectId, scope.rootTaskId)) {
          const contributor = row.task_id === scope.rootTaskId ? 'root' : 'child';
          const groupKey = `${contributor}:${row.category}:${row.source}`;
          if (!groups.has(groupKey)) groups.set(groupKey, { contributor, category: row.category, source: row.source, totals: emptyTotals() });
          const metrics = JSON.parse(row.metrics);
          addTotals(total, row, metrics);
          addTotals(groups.get(groupKey).totals, row, metrics);
        }
        return {
          ...scope, ...showTotals(total),
          groups: [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([, { contributor, category, source, totals }]) => ({
            contributor, category, source, ...showTotals(totals),
          })),
        };
      }, false);
    },

    setBudget(actor, input) {
      const spec = selection(input, ['currency', 'hardMicros', 'expectedRevision'], ['softMicros']);
      const { projectId, rootTaskId } = spec;
      const hardMicros = amount(spec.hardMicros, 'hard budget');
      const softMicros = spec.softMicros == null ? null : amount(spec.softMicros, 'soft budget');
      const budgetCurrency = currency(spec.currency);
      const expected = amount(spec.expectedRevision, 'expected budget revision');
      if (softMicros !== null && softMicros > hardMicros) fail('INVALID', 'Soft budget exceeds hard budget');
      const revision = amount(expected + 1, 'next budget revision');
      return transact(db, () => {
        permit('setBudget', actor, { projectId, rootTaskId, budget: Object.freeze({ currency: budgetCurrency, hardMicros, softMicros, expectedRevision: expected }) });
        const prior = latestBudget.get(projectId, rootTaskId);
        if ((prior?.revision ?? 0) !== expected) fail('CONFLICT', 'Budget revision changed');
        db.prepare('INSERT INTO ac_usage_budget VALUES(?,?,?,?,?,?,?,?)').run(projectId, rootTaskId, revision,
          budgetCurrency, softMicros, hardMicros, identifier(actor?.principal_id, 'actor principal_id'), timestamp());
        return budgetView(latestBudget.get(projectId, rootTaskId));
      }, true);
    },

    /** A synchronous admission check for accounted costs, in the current SQLite transaction if present. */
    checkBudget(actor, input) {
      const scope = selection(input, [], ['plannedMicros']);
      const { projectId, rootTaskId } = scope;
      const planned = scope.plannedMicros === null ? null : amount(scope.plannedMicros ?? 0, 'planned cost');
      return transact(db, () => {
        permit('checkBudget', actor, { projectId, rootTaskId, plannedMicros: planned });
        return assess(projectId, rootTaskId, planned);
      }, false);
    },

    reserveBudget(actor, input) {
      const spec = selection(input, ['reservationId', 'taskId', 'attemptId', 'invocationId', 'category', 'currency', 'estimatedMicros']);
      for (const field of ['reservationId', 'taskId', 'attemptId', 'invocationId']) identifier(spec[field], field);
      currency(spec.currency);
      amount(spec.estimatedMicros, 'estimated cost');
      if (!USAGE_CATEGORIES.includes(spec.category)) fail('INVALID', 'Invalid reservation category');
      const { projectId, rootTaskId, reservationId, taskId, attemptId, invocationId, category, currency: unit, estimatedMicros } = spec;
      return transact(db, () => {
        permit('reserveBudget', actor, { projectId, rootTaskId, reservation: spec });
        allow(verifyReservation, { actor, reservation: spec }, 'USAGE_UNVERIFIED', 'Reservation attribution is unverified');
        if (reservationById.get(reservationId)) fail('CONFLICT', 'Reservation identity is already used');
        const decision = assess(projectId, rootTaskId, estimatedMicros);
        if (!decision.allowed || decision.budget.currency !== unit) fail('BUDGET_BLOCKED', 'Outstanding or expected costs exceed available budget');
        db.prepare('INSERT INTO ac_usage_reservation VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(reservationId, projectId, rootTaskId, taskId, attemptId, invocationId, category, unit, estimatedMicros, timestamp());
        return { ...decision, reservationId };
      }, true);
    },
  });
}
