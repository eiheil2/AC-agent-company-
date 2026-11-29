import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const TRACKED_UNITS = ['tokens', 'requests'];
export const TRACKED_CYCLES = ['daily', 'weekly', 'monthly', 'total'];
const MAX_CALIBRATION_SAMPLES = 20;
const MAX_MODEL_ROWS = 40;
const MIN_DRIFT_FACTOR = 0.25;
const MAX_DRIFT_FACTOR = 4.0;
const DRIFT_DECAY = 0.65;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const nonNegInt = value => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);

export function defaultUsageStateFile() {
  const base = process.env.XDG_DATA_HOME && process.env.XDG_DATA_HOME.trim()
    ? process.env.XDG_DATA_HOME.trim()
    : join(homedir(), '.local', 'share');
  return join(base, 'dsh-opencode-link', 'usage-meter.json');
}

export function cycleKeyFor(cycle, timestamp = Date.now()) {
  if (cycle === 'total') return 'total';
  const date = new Date(timestamp);
  const yyyy = String(date.getFullYear());
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  if (cycle === 'monthly') return `${yyyy}-${mm}`;
  if (cycle === 'weekly') {
    const day = (date.getDay() + 6) % 7; // Monday = 0
    const start = new Date(date.getFullYear(), date.getMonth(), date.getDate() - day);
    const wy = String(start.getFullYear());
    const wm = String(start.getMonth() + 1).padStart(2, '0');
    const wd = String(start.getDate()).padStart(2, '0');
    return `${wy}-W-${wm}-${wd}`;
  }
  return `${yyyy}-${mm}-${dd}`;
}

function emptyCycle(key, now) {
  return {
    key,
    startedAt: now,
    requests: 0,
    successRequests: 0,
    errorRequests: 0,
    quotaHits: 0,
    rateLimitHits: 0,
    lastError: null,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
    },
    models: {},
  };
}

function defaultState(now) {
  return {
    version: 1,
    budget: {
      unit: 'tokens',
      limit: 0,
      cycle: 'daily',
    },
    cycle: emptyCycle(cycleKeyFor('daily', now), now),
    calibration: {
      baselineRaw: 0,
      baselineObserved: 0,
      driftFactor: 1,
      samples: [],
      lastQuotaHit: null,
    },
    cliStats: null,
  };
}

function sanitizeCycle(raw, fallbackKey, now) {
  const base = emptyCycle(typeof raw?.key === 'string' && raw.key ? raw.key : fallbackKey, Number.isFinite(raw?.startedAt) ? raw.startedAt : now);
  base.requests = nonNegInt(raw?.requests);
  base.successRequests = nonNegInt(raw?.successRequests);
  base.errorRequests = nonNegInt(raw?.errorRequests);
  base.quotaHits = nonNegInt(raw?.quotaHits);
  base.rateLimitHits = nonNegInt(raw?.rateLimitHits);
  if (raw?.lastError && typeof raw.lastError.code === 'string') {
    base.lastError = {
      code: raw.lastError.code.slice(0, 40),
      model: typeof raw.lastError.model === 'string' ? raw.lastError.model.slice(0, 256) : '',
      at: nonNegInt(raw.lastError.at),
    };
  }
  const tokens = raw?.tokens || {};
  base.tokens = {
    input: nonNegInt(tokens.input),
    output: nonNegInt(tokens.output),
    reasoning: nonNegInt(tokens.reasoning),
    cacheRead: nonNegInt(tokens.cacheRead),
    cacheWrite: nonNegInt(tokens.cacheWrite),
    total: nonNegInt(tokens.total),
  };
  if (raw?.models && typeof raw.models === 'object') {
    for (const [modelId, row] of Object.entries(raw.models).slice(0, MAX_MODEL_ROWS)) {
      if (!modelId || !row || typeof row !== 'object') continue;
      base.models[modelId] = {
        requests: nonNegInt(row.requests),
        quotaHits: nonNegInt(row.quotaHits),
        input: nonNegInt(row.input),
        output: nonNegInt(row.output),
        reasoning: nonNegInt(row.reasoning),
        cacheRead: nonNegInt(row.cacheRead),
        cacheWrite: nonNegInt(row.cacheWrite),
        total: nonNegInt(row.total),
        lastUsedAt: nonNegInt(row.lastUsedAt),
      };
    }
  }
  return base;
}

function sanitizeState(raw, now) {
  const state = defaultState(now);
  if (!raw || typeof raw !== 'object') return state;
  if (raw.budget && typeof raw.budget === 'object') {
    if (TRACKED_UNITS.includes(raw.budget.unit)) state.budget.unit = raw.budget.unit;
    if (TRACKED_CYCLES.includes(raw.budget.cycle)) state.budget.cycle = raw.budget.cycle;
    state.budget.limit = nonNegInt(raw.budget.limit);
  }
  state.cycle = sanitizeCycle(raw.cycle, cycleKeyFor(state.budget.cycle, now), now);
  if (raw.calibration && typeof raw.calibration === 'object') {
    state.calibration.baselineRaw = nonNegInt(raw.calibration.baselineRaw);
    state.calibration.baselineObserved = nonNegInt(raw.calibration.baselineObserved);
    const factor = Number(raw.calibration.driftFactor);
    state.calibration.driftFactor = Number.isFinite(factor)
      ? clamp(factor, MIN_DRIFT_FACTOR, MAX_DRIFT_FACTOR)
      : 1;
    if (Array.isArray(raw.calibration.samples)) {
      state.calibration.samples = raw.calibration.samples
        .filter(item => item && typeof item === 'object' && Number.isFinite(item.at))
        .slice(-MAX_CALIBRATION_SAMPLES)
        .map(item => ({
          at: nonNegInt(item.at),
          unit: TRACKED_UNITS.includes(item.unit) ? item.unit : state.budget.unit,
          rawAt: nonNegInt(item.rawAt),
          observed: nonNegInt(item.observed),
          deltaRaw: nonNegInt(item.deltaRaw),
          deltaObserved: nonNegInt(item.deltaObserved),
          intervalFactor: Number.isFinite(item.intervalFactor)
            ? Number(clamp(item.intervalFactor, MIN_DRIFT_FACTOR, MAX_DRIFT_FACTOR).toFixed(3))
            : null,
          note: typeof item.note === 'string' ? item.note.trim().slice(0, 80) : '',
        }));
    }
    if (raw.calibration.lastQuotaHit && typeof raw.calibration.lastQuotaHit === 'object') {
      state.calibration.lastQuotaHit = {
        at: nonNegInt(raw.calibration.lastQuotaHit.at),
        model: typeof raw.calibration.lastQuotaHit.model === 'string' ? raw.calibration.lastQuotaHit.model.slice(0, 256) : '',
        meteredAtHit: nonNegInt(raw.calibration.lastQuotaHit.meteredAtHit),
        estimatedAtHit: nonNegInt(raw.calibration.lastQuotaHit.estimatedAtHit),
        unit: TRACKED_UNITS.includes(raw.calibration.lastQuotaHit.unit)
          ? raw.calibration.lastQuotaHit.unit
          : state.budget.unit,
      };
    }
  }
  if (raw.cliStats && typeof raw.cliStats === 'object') {
    state.cliStats = raw.cliStats;
  }
  return state;
}

function rawMetricFor(cycle, unit) {
  return unit === 'requests' ? cycle.requests : cycle.tokens.total;
}

function computeDriftFactor(samples) {
  const intervalSamples = samples.filter(s => s.deltaRaw > 0 && s.intervalFactor !== null).slice(-6);
  if (!intervalSamples.length) return 1;
  let weightedObserved = 0;
  let weightedRaw = 0;
  for (let i = 0; i < intervalSamples.length; i++) {
    const sample = intervalSamples[i];
    const recencyWeight = Math.pow(DRIFT_DECAY, intervalSamples.length - 1 - i);
    weightedObserved += sample.deltaObserved * recencyWeight;
    weightedRaw += sample.deltaRaw * recencyWeight;
  }
  if (weightedRaw <= 0) return 1;
  return Number(clamp(weightedObserved / weightedRaw, MIN_DRIFT_FACTOR, MAX_DRIFT_FACTOR).toFixed(3));
}

function computeEstimate(state) {
  const unit = state.budget.unit;
  const rawUsed = rawMetricFor(state.cycle, unit);
  const deltaRaw = Math.max(0, rawUsed - state.calibration.baselineRaw);
  const estimatedUsed = Math.max(
    0,
    Math.round(state.calibration.baselineObserved + deltaRaw * state.calibration.driftFactor),
  );
  const limit = state.budget.limit;
  const remaining = limit > 0 ? Math.max(0, limit - estimatedUsed) : null;
  const utilization = limit > 0 ? Math.min(1, estimatedUsed / limit) : null;
  const calibrationCount = state.calibration.samples.length;
  const intervalCount = state.calibration.samples.filter(s => s.intervalFactor !== null).length;
  return {
    unit,
    rawUsed,
    estimatedUsed,
    limit,
    remaining,
    utilization,
    driftFactor: state.calibration.driftFactor,
    offsetDelta: state.calibration.baselineObserved - state.calibration.baselineRaw,
    calibrationCount,
    intervalCount,
    calibrated: calibrationCount > 0,
  };
}

function normalizedUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') {
    return { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  }
  const input = nonNegInt(usage.inputTokens);
  const output = nonNegInt(usage.outputTokens);
  const reasoning = nonNegInt(usage.reasoningTokens);
  const cacheRead = nonNegInt(usage.cacheReadTokens);
  const cacheWrite = nonNegInt(usage.cacheWriteTokens);
  const rawTotal = Number.isFinite(usage.totalTokens) && usage.totalTokens >= 0
    ? Math.round(usage.totalTokens)
    : input + output + reasoning;
  return { input, output, reasoning, cacheRead, cacheWrite, total: rawTotal };
}

/** Parse sanitized metrics from `opencode stats --models --cost --json` without retaining paths. */
export function parseOpenCodeStatsJson(rawOutput, days = 7, now = Date.now()) {
  const trimmed = String(rawOutput || '').trim();
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw Object.assign(new Error('OpenCode stats did not return JSON output.'), { code: 'CLI_FAILED' });
  }
  let data;
  try { data = JSON.parse(trimmed.slice(start, end + 1)); }
  catch {
    throw Object.assign(new Error('OpenCode stats returned invalid JSON.'), { code: 'CLI_FAILED' });
  }
  const tokens = data?.tokens || {};
  const cache = tokens?.cache || {};
  const input = nonNegInt(tokens.input);
  const output = nonNegInt(tokens.output);
  const reasoning = nonNegInt(tokens.reasoning);
  const cacheRead = nonNegInt(cache.read);
  const cacheWrite = nonNegInt(cache.write);
  const models = Array.isArray(data?.models)
    ? data.models.slice(0, MAX_MODEL_ROWS).map(entry => {
        const m = entry?.model || {};
        const id = m.providerID && m.id ? `${m.providerID}/${m.id}` : String(m.id || '');
        const mt = entry?.tokens || {};
        const mc = mt.cache || {};
        const mi = nonNegInt(mt.input);
        const mo = nonNegInt(mt.output);
        const mr = nonNegInt(mt.reasoning);
        return {
          modelId: id.slice(0, 256),
          steps: nonNegInt(entry?.steps),
          input: mi,
          output: mo,
          reasoning: mr,
          cacheRead: nonNegInt(mc.read),
          cacheWrite: nonNegInt(mc.write),
          total: mi + mo + mr,
          cost: Number.isFinite(entry?.cost) ? Number(entry.cost.toFixed(6)) : 0,
        };
      }).filter(item => item.modelId)
    : [];
  return {
    syncedAt: now,
    days: nonNegInt(days),
    sessions: nonNegInt(data?.sessions),
    prompts: nonNegInt(data?.prompts),
    steps: nonNegInt(data?.steps),
    cost: Number.isFinite(data?.cost) ? Number(data.cost.toFixed(6)) : 0,
    tokens: {
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      total: input + output + reasoning,
    },
    models,
  };
}

/** Local persistent usage meter with multi-round calibration for OpenCode CLI calls. */
export function createUsageMeter({ stateFile, nowFn = () => Date.now() } = {}) {
  let state = null;
  let loadPromise = null;
  let writeQueue = Promise.resolve();

  const ensureLoaded = async () => {
    if (state) return state;
    if (!loadPromise) {
      loadPromise = (async () => {
        const now = nowFn();
        if (!stateFile) {
          state = defaultState(now);
          return state;
        }
        try {
          const text = await readFile(stateFile, 'utf8');
          state = sanitizeState(JSON.parse(text), now);
        } catch {
          state = defaultState(now);
        }
        return state;
      })();
    }
    return await loadPromise;
  };

  const rolloverIfNeeded = (current, now) => {
    const key = cycleKeyFor(current.budget.cycle, now);
    if (current.cycle.key === key) return false;
    current.cycle = emptyCycle(key, now);
    // Keep learned driftFactor & historical intervals across cycles, re-anchoring baseline at 0.
    current.calibration.baselineRaw = 0;
    current.calibration.baselineObserved = 0;
    current.calibration.lastQuotaHit = null;
    return true;
  };

  const persist = async () => {
    if (!stateFile || !state) return;
    const payload = JSON.stringify(state, null, 2);
    writeQueue = writeQueue.then(async () => {
      await mkdir(dirname(stateFile), { recursive: true });
      const tmp = `${stateFile}.tmp`;
      await writeFile(tmp, payload, 'utf8');
      await rename(tmp, stateFile);
    }).catch(() => {});
    await writeQueue;
  };

  const cleanSnapshot = current => {
    const estimate = computeEstimate(current);
    const models = Object.entries(current.cycle.models)
      .map(([modelId, row]) => ({ modelId, ...row }))
      .sort((a, b) => (b.total - a.total) || (b.requests - a.requests));
    return {
      budget: { ...current.budget },
      cycle: {
        key: current.cycle.key,
        startedAt: current.cycle.startedAt,
        requests: current.cycle.requests,
        successRequests: current.cycle.successRequests,
        errorRequests: current.cycle.errorRequests,
        quotaHits: current.cycle.quotaHits,
        rateLimitHits: current.cycle.rateLimitHits,
        lastError: current.cycle.lastError ? { ...current.cycle.lastError } : null,
        tokens: { ...current.cycle.tokens },
        models,
      },
      estimate,
      calibration: {
        baselineRaw: current.calibration.baselineRaw,
        baselineObserved: current.calibration.baselineObserved,
        driftFactor: current.calibration.driftFactor,
        lastQuotaHit: current.calibration.lastQuotaHit ? { ...current.calibration.lastQuotaHit } : null,
        samples: current.calibration.samples.slice(-8).reverse(),
      },
      cliStats: current.cliStats,
    };
  };

  const recordCall = async ({ model = '', usage = null, errorCode = null } = {}) => {
    const now = nowFn();
    const current = await ensureLoaded();
    rolloverIfNeeded(current, now);
    current.cycle.requests += 1;
    const t = normalizedUsageTokens(usage);
    current.cycle.tokens.input += t.input;
    current.cycle.tokens.output += t.output;
    current.cycle.tokens.reasoning += t.reasoning;
    current.cycle.tokens.cacheRead += t.cacheRead;
    current.cycle.tokens.cacheWrite += t.cacheWrite;
    current.cycle.tokens.total += t.total;

    const cleanModel = typeof model === 'string' && model.trim() ? model.trim().slice(0, 256) : '';
    if (cleanModel) {
      const existing = current.cycle.models[cleanModel] || {
        requests: 0, quotaHits: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, lastUsedAt: 0,
      };
      if (Object.keys(current.cycle.models).length < MAX_MODEL_ROWS || current.cycle.models[cleanModel]) {
        existing.requests += 1;
        existing.input += t.input;
        existing.output += t.output;
        existing.reasoning += t.reasoning;
        existing.cacheRead += t.cacheRead;
        existing.cacheWrite += t.cacheWrite;
        existing.total += t.total;
        existing.lastUsedAt = now;
        if (errorCode === 'QUOTA') existing.quotaHits += 1;
        current.cycle.models[cleanModel] = existing;
      }
    }

    if (errorCode) {
      current.cycle.errorRequests += 1;
      current.cycle.lastError = { code: String(errorCode).slice(0, 40), model: cleanModel, at: now };
      if (errorCode === 'QUOTA') {
        current.cycle.quotaHits += 1;
        const est = computeEstimate(current);
        current.calibration.lastQuotaHit = {
          at: now,
          model: cleanModel,
          meteredAtHit: est.rawUsed,
          estimatedAtHit: est.estimatedUsed,
          unit: est.unit,
        };
      } else if (errorCode === 'RATE_LIMIT') {
        current.cycle.rateLimitHits += 1;
      }
    } else {
      current.cycle.successRequests += 1;
    }

    await persist();
    return cleanSnapshot(current);
  };

  const configure = async ({ unit, cycle, limit } = {}) => {
    const now = nowFn();
    const current = await ensureLoaded();
    const prevUnit = current.budget.unit;
    if (TRACKED_UNITS.includes(unit)) current.budget.unit = unit;
    if (TRACKED_CYCLES.includes(cycle)) current.budget.cycle = cycle;
    if (limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) >= 0) {
      current.budget.limit = Math.round(Number(limit));
    }
    const rolled = rolloverIfNeeded(current, now);
    if (!rolled && prevUnit !== current.budget.unit) {
      current.calibration.baselineRaw = rawMetricFor(current.cycle, current.budget.unit);
      current.calibration.baselineObserved = current.calibration.baselineRaw;
      current.calibration.driftFactor = 1;
      current.calibration.samples = [];
    }
    await persist();
    return cleanSnapshot(current);
  };

  const calibrate = async ({ observedUsed, observedRemaining, limit, unit, cycle, note = '' } = {}) => {
    const now = nowFn();
    const current = await ensureLoaded();
    if (TRACKED_UNITS.includes(unit) && unit !== current.budget.unit) {
      await configure({ unit, cycle, limit });
    } else {
      if (TRACKED_CYCLES.includes(cycle)) current.budget.cycle = cycle;
      if (limit !== undefined && Number.isFinite(Number(limit)) && Number(limit) >= 0) {
        current.budget.limit = Math.round(Number(limit));
      }
      rolloverIfNeeded(current, now);
    }

    const rawNow = rawMetricFor(current.cycle, current.budget.unit);
    let targetObserved = null;
    if (observedUsed !== undefined && observedUsed !== null && Number.isFinite(Number(observedUsed)) && Number(observedUsed) >= 0) {
      targetObserved = Math.round(Number(observedUsed));
    } else if (
      observedRemaining !== undefined && observedRemaining !== null
      && Number.isFinite(Number(observedRemaining)) && Number(observedRemaining) >= 0
      && current.budget.limit > 0
    ) {
      targetObserved = Math.max(0, Math.round(current.budget.limit - Number(observedRemaining)));
    }

    if (targetObserved !== null) {
      const hadAnchor = current.calibration.samples.length > 0;
      const deltaRaw = Math.max(0, rawNow - current.calibration.baselineRaw);
      const monotonicIncrease = targetObserved >= current.calibration.baselineObserved;
      const deltaObserved = monotonicIncrease ? (targetObserved - current.calibration.baselineObserved) : 0;
      const intervalFactor = hadAnchor && deltaRaw > 0 && monotonicIncrease
        ? Number(clamp(deltaObserved / deltaRaw, MIN_DRIFT_FACTOR, MAX_DRIFT_FACTOR).toFixed(3))
        : null;

      current.calibration.samples = [
        ...current.calibration.samples,
        {
          at: now,
          unit: current.budget.unit,
          rawAt: rawNow,
          observed: targetObserved,
          deltaRaw: hadAnchor ? deltaRaw : 0,
          deltaObserved: hadAnchor ? deltaObserved : 0,
          intervalFactor,
          note: typeof note === 'string' ? note.trim().slice(0, 80) : '',
        },
      ].slice(-MAX_CALIBRATION_SAMPLES);

      current.calibration.driftFactor = computeDriftFactor(current.calibration.samples);
      current.calibration.baselineRaw = rawNow;
      current.calibration.baselineObserved = targetObserved;
    }

    await persist();
    return cleanSnapshot(current);
  };

  const resetCycle = async ({ resetDrift = false } = {}) => {
    const now = nowFn();
    const current = await ensureLoaded();
    current.cycle = emptyCycle(cycleKeyFor(current.budget.cycle, now), now);
    current.calibration.baselineRaw = 0;
    current.calibration.baselineObserved = 0;
    current.calibration.lastQuotaHit = null;
    if (resetDrift) {
      current.calibration.driftFactor = 1;
      current.calibration.samples = [];
    }
    await persist();
    return cleanSnapshot(current);
  };

  const setCliStats = async cliStats => {
    const now = nowFn();
    const current = await ensureLoaded();
    rolloverIfNeeded(current, now);
    current.cliStats = cliStats;
    await persist();
    return cleanSnapshot(current);
  };

  const snapshot = async () => {
    const now = nowFn();
    const current = await ensureLoaded();
    if (rolloverIfNeeded(current, now)) await persist();
    return cleanSnapshot(current);
  };

  return {
    recordCall,
    configure,
    calibrate,
    resetCycle,
    setCliStats,
    snapshot,
  };
}
