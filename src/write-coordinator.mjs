/**
 * Bounded, process-local, ordered write batching.
 *
 * `flushBatch(entries, reason)` is the only persistence boundary. It MUST be a
 * synchronous, all-or-nothing transaction (for example a SQLite transaction):
 * no network, model call, timer wait, or asynchronous work belongs inside it. If
 * it throws, the coordinator retains the exact entries in order. The callback
 * must roll back partial writes before throwing; this class cannot infer whether
 * a commit followed by a throw is safe to replay.
 */

const DEFAULT_MAX_BATCH = 64;
const DEFAULT_INTERVAL_MS = 200;
const DEFAULT_MAX_PENDING = 4096;
const MAX_JSON_DEPTH = 100;

export class Tier2WriteCoordinatorError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'Tier2WriteCoordinatorError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new Tier2WriteCoordinatorError(code, message); };
function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) fail('INVALID_CONFIG', `${name} must be a positive safe integer`);
  return value;
}

function cloneJson(value, depth = 0, seen = new Set()) {
  if (depth > MAX_JSON_DEPTH) fail('INVALID_ENTRY', `Entry exceeds JSON depth ${MAX_JSON_DEPTH}`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Object.is(value, -0)) fail('INVALID_ENTRY', 'Entry numbers must be finite lossless JSON numbers');
    return value;
  }
  if (typeof value !== 'object' || seen.has(value)) fail('INVALID_ENTRY', 'Entry must contain acyclic plain JSON values only');
  const array = Array.isArray(value);
  if (!array && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('INVALID_ENTRY', 'Entry objects must have a plain prototype');
  if (Object.getOwnPropertySymbols(value).length) fail('INVALID_ENTRY', 'Entry cannot contain symbol properties');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some(descriptor => descriptor.get || descriptor.set)) fail('INVALID_ENTRY', 'Entry cannot contain accessors');
  seen.add(value);
  try {
    if (array) {
      const keys = Object.keys(value);
      if (keys.length !== value.length || keys.some((key, index) => key !== String(index))) fail('INVALID_ENTRY', 'Entry arrays must be dense and have no extra properties');
      return value.map(item => cloneJson(item, depth + 1, seen));
    }
    const result = Object.create(null);
    for (const key of Object.keys(value)) {
      if (!descriptors[key].enumerable) fail('INVALID_ENTRY', 'Entry properties must be enumerable');
      result[key] = cloneJson(value[key], depth + 1, seen);
    }
    return result;
  } finally { seen.delete(value); }
}
function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * @param {object} options
 * @param {(entries: readonly unknown[], reason: string) => void} options.flushBatch synchronous atomic transaction
 * @param {number} [options.maxBatch=64]
 * @param {number} [options.intervalMs=200]
 * @param {number} [options.maxPending=4096]
 * @param {(failure: {error: unknown, reason: string, count: number, firstSeq: number, lastSeq: number}) => unknown} [options.onFailure]
 */
export class Tier2WriteCoordinator {
  #flushBatch;
  #maxBatch;
  #intervalMs;
  #maxPending;
  #onFailure;
  #queue = [];
  #nextSeq = 1;
  #committedSeq = 0;
  #timer;
  #flushing = false;
  #accepting = true;
  #disposed = false;
  #retrySuspended = false;

  constructor({ flushBatch, maxBatch = DEFAULT_MAX_BATCH, intervalMs = DEFAULT_INTERVAL_MS, maxPending = DEFAULT_MAX_PENDING, onFailure } = {}) {
    if (typeof flushBatch !== 'function' || flushBatch.constructor?.name === 'AsyncFunction') fail('INVALID_CONFIG', 'flushBatch must be a synchronous function');
    this.#maxBatch = positiveInteger(maxBatch, 'maxBatch');
    this.#intervalMs = positiveInteger(intervalMs, 'intervalMs');
    this.#maxPending = positiveInteger(maxPending, 'maxPending');
    if (onFailure !== undefined && typeof onFailure !== 'function') fail('INVALID_CONFIG', 'onFailure must be a function');
    this.#flushBatch = flushBatch;
    this.#onFailure = onFailure;
  }

  get pendingCount() { return this.#queue.length; }
  get committedSeq() { return this.#committedSeq; }
  get accepting() { return this.#accepting; }
  get disposed() { return this.#disposed; }

  enqueue(entry) {
    if (this.#flushing) fail('REENTRANT_ENQUEUE', 'flushBatch/onFailure must not enqueue into its active coordinator');
    if (!this.#accepting) fail('CLOSED', 'Coordinator is not accepting new entries');
    if (this.#queue.length >= this.#maxPending) fail('QUEUE_FULL', 'Pending write limit reached; entry was not accepted');
    const value = deepFreeze(cloneJson(entry));
    const seq = this.#nextSeq++;
    this.#queue.push({ seq, value });
    if (this.#queue.length >= this.#maxBatch) {
      this.#clearTimer();
      try { this.flushSync('max_batch'); }
      catch { /* Retain the batch for explicit recovery; never busy-retry. */ }
    } else this.#scheduleTimer();
    return seq;
  }

  /** Synchronous durable barrier, suitable inside a synchronous state transition. */
  flushSync(reason = 'explicit') {
    this.#validateReason(reason);
    if (this.#disposed) return { committedSeq: this.#committedSeq, flushed: 0, reason };
    if (this.#flushing) fail('REENTRANT_FLUSH', 'flushBatch must not call back into its coordinator');
    this.#clearTimer();
    this.#retrySuspended = false;
    const target = this.#queue.at(-1)?.seq ?? this.#committedSeq;
    const start = this.#committedSeq;
    this.#flushing = true;
    try {
      while (this.#committedSeq < target) {
        const batch = this.#queue.slice(0, this.#maxBatch);
        if (!batch.length) fail('INTERNAL', 'Flush target is not present in the pending queue');
        const entries = Object.freeze(batch.map(item => item.value));
        let returned;
        try { returned = this.#flushBatch(entries, reason); }
        catch (error) {
          this.#retrySuspended = true;
          this.#notifyFailure(error, reason, batch);
          throw error;
        }
        if (returned && typeof returned.then === 'function') {
          const error = new Tier2WriteCoordinatorError('ASYNC_FLUSH_BATCH', 'flushBatch must complete synchronously inside its atomic transaction');
          this.#retrySuspended = true;
          this.#notifyFailure(error, reason, batch);
          Promise.resolve(returned).catch(() => {});
          throw error;
        }
        this.#queue.splice(0, batch.length);
        this.#committedSeq = batch.at(-1).seq;
      }
      return { committedSeq: this.#committedSeq, flushed: this.#committedSeq - start, reason };
    } finally { this.#flushing = false; }
  }

  /** Promise-compatible wrapper; commit already completed synchronously. */
  flush(reason = 'explicit') {
    try { return Promise.resolve(this.flushSync(reason)); }
    catch (error) { return Promise.reject(error); }
  }

  barrier(reason = 'state_transition') { return this.flushSync(reason); }

  #validateReason(reason) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 200) fail('INVALID_ARGUMENT', 'flush reason must be a bounded nonempty string');
  }
  #notifyFailure(error, reason, batch) {
    if (!this.#onFailure) return;
    const detail = Object.freeze({ error, reason, count: batch.length, firstSeq: batch[0].seq, lastSeq: batch.at(-1).seq });
    try { Promise.resolve(this.#onFailure(detail)).catch(() => {}); } catch { /* Failure reporting cannot mask transaction failure. */ }
  }
  #scheduleTimer() {
    if (this.#timer || !this.#queue.length || !this.#accepting || this.#disposed || this.#retrySuspended) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      try { this.flushSync('interval'); } catch { /* Retain until explicit retry. */ }
    }, this.#intervalMs);
    this.#timer.unref?.();
  }
  #clearTimer() {
    if (!this.#timer) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  closeSync(reason = 'close') {
    this.#validateReason(reason);
    if (this.#disposed) return { committedSeq: this.#committedSeq, flushed: 0, reason };
    this.#accepting = false;
    this.#clearTimer();
    const result = this.flushSync(reason);
    this.#disposed = true;
    this.#clearTimer();
    return result;
  }
  close(reason = 'close') {
    try { return Promise.resolve(this.closeSync(reason)); }
    catch (error) { return Promise.reject(error); }
  }
  drain(reason = 'drain') { return this.flushSync(reason); }
  dispose(reason = 'dispose') { return this.close(reason); }
}

export default Tier2WriteCoordinator;
