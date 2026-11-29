import test from 'node:test';
import assert from 'node:assert/strict';
import { Tier2WriteCoordinator, Tier2WriteCoordinatorError } from '../src/write-coordinator.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const code = expected => error => error instanceof Tier2WriteCoordinatorError && error.code === expected;

function make(options = {}) {
  const commits = [];
  const coordinator = new Tier2WriteCoordinator({ intervalMs: 60_000, flushBatch(entries, reason) {
    commits.push({ entries: entries.map(entry => structuredClone(entry)), reason });
    options.flushBatch?.(entries, reason);
  }, ...options });
  return { coordinator, commits };
}

test('configuration validation and bounded lossless JSON admission', () => {
  assert.throws(() => new Tier2WriteCoordinator(), code('INVALID_CONFIG'));
  assert.throws(() => new Tier2WriteCoordinator({ flushBatch: async () => {} }), code('INVALID_CONFIG'));
  for (const field of ['maxBatch', 'intervalMs', 'maxPending']) assert.throws(
    () => new Tier2WriteCoordinator({ flushBatch() {}, [field]: 0 }), code('INVALID_CONFIG'),
  );
  const { coordinator } = make({ maxPending: 2 });
  try {
    assert.throws(() => coordinator.enqueue({ number: NaN }), code('INVALID_ENTRY'));
    assert.throws(() => coordinator.enqueue({ number: -0 }), code('INVALID_ENTRY'));
    const cycle = {}; cycle.self = cycle;
    assert.throws(() => coordinator.enqueue(cycle), code('INVALID_ENTRY'));
    assert.throws(() => coordinator.enqueue(new Date()), code('INVALID_ENTRY'));
    const sparse = []; sparse.length = 2; sparse[1] = 'x';
    assert.throws(() => coordinator.enqueue(sparse), code('INVALID_ENTRY'));
    const input = { nested: [{ value: 1 }] };
    assert.equal(coordinator.enqueue(input), 1);
    input.nested[0].value = 10;
    assert.equal(coordinator.enqueue({ id: 'second' }), 2);
    assert.throws(() => coordinator.enqueue({ overflow: true }), code('QUEUE_FULL'));
    const result = coordinator.flushSync('validate snapshot');
    assert.equal(result.committedSeq, 2);
    assert.equal(coordinator.pendingCount, 0);
  } finally { coordinator.closeSync(); }
});

test('maxBatch auto-flushes in ordered bounded batches; barrier commits the remainder synchronously', () => {
  const { coordinator, commits } = make({ maxBatch: 2, maxPending: 5 });
  try {
    coordinator.enqueue({ id: 1 });
    assert.equal(commits.length, 0);
    coordinator.enqueue({ id: 2 });
    assert.deepEqual(commits.map(batch => batch.entries.map(entry => entry.id)), [[1, 2]]);
    coordinator.enqueue({ id: 3 });
    const barrier = coordinator.barrier('state_transition:ready');
    assert.equal(barrier.committedSeq, 3);
    assert.deepEqual(commits.map(batch => batch.entries.map(entry => entry.id)), [[1, 2], [3]]);
    assert.ok(commits.every(batch => batch.entries.length <= 2));
    assert.equal(coordinator.pendingCount, 0);
  } finally { coordinator.closeSync(); }
});

test('timer flushes partial batches without keeping the process alive', async () => {
  const commits = [];
  const coordinator = new Tier2WriteCoordinator({ intervalMs: 10, flushBatch(entries, reason) { commits.push({ entries, reason }); } });
  try {
    coordinator.enqueue({ id: 'timer' });
    for (let index = 0; index < 20 && coordinator.pendingCount; index++) await delay(3);
    assert.equal(coordinator.pendingCount, 0);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].reason, 'interval');
    assert.equal(commits[0].entries[0].id, 'timer');
  } finally { coordinator.closeSync(); }
});

test('concurrent async barrier callers observe the same ordered durable state', async () => {
  const { coordinator, commits } = make({ maxBatch: 2 });
  try {
    coordinator.enqueue({ id: 1 }); coordinator.enqueue({ id: 2 }); coordinator.enqueue({ id: 3 });
    const [first, second, third] = await Promise.all([
      coordinator.flush('transition A'), coordinator.flush('transition B'), coordinator.close('shutdown'),
    ]);
    assert.equal(first.committedSeq, 3);
    assert.equal(second.committedSeq, 3);
    assert.equal(third.committedSeq, 3);
    assert.deepEqual(commits.flatMap(batch => batch.entries.map(entry => entry.id)), [1, 2, 3]);
    assert.equal(coordinator.disposed, true);
    assert.equal(coordinator.pendingCount, 0);
  } finally { if (!coordinator.disposed) coordinator.closeSync(); }
});

test('synchronous batches cannot overlap through reentrant barriers', () => {
  let coordinator, nestedError;
  const commits = [];
  coordinator = new Tier2WriteCoordinator({ intervalMs: 60_000, flushBatch(entries) {
    commits.push(entries.map(entry => entry.id));
    try { coordinator.flushSync('nested callback'); } catch (error) { nestedError = error; }
  } });
  try {
    coordinator.enqueue({ id: 1 });
    assert.equal(coordinator.flushSync('outer').committedSeq, 1);
    assert.equal(nestedError.code, 'REENTRANT_FLUSH');
    assert.deepEqual(commits, [[1]]);
  } finally { coordinator.closeSync(); }
});

test('batch failure preserves exact FIFO entries, reports once and retries only on explicit flush', () => {
  const attempts = [], failures = [];
  let failOnce = true;
  const { coordinator } = make({ maxBatch: 2, maxPending: 2, onFailure(detail) { failures.push(detail); throw new Error('observer error'); }, flushBatch(entries) {
    attempts.push(entries.map(entry => entry.id));
    if (failOnce) { failOnce = false; throw new Error('disk unavailable'); }
  } });
  try {
    coordinator.enqueue({ id: 'a' });
    coordinator.enqueue({ id: 'b' });
    assert.equal(coordinator.pendingCount, 2);
    assert.equal(coordinator.committedSeq, 0);
    assert.equal(failures.length, 1);
    assert.deepEqual([failures[0].firstSeq, failures[0].lastSeq], [1, 2]);
    assert.throws(() => coordinator.enqueue({ id: 'c' }), code('QUEUE_FULL'));
    const retry = coordinator.flushSync('reconciled retry');
    assert.equal(retry.committedSeq, 2);
    assert.equal(coordinator.pendingCount, 0);
    assert.deepEqual(attempts, [['a', 'b'], ['a', 'b']]);
  } finally { coordinator.closeSync(); }
});

test('failed timer write pauses automatic retries and stays available to a barrier', async () => {
  let attempts = 0;
  let fail = true;
  const coordinator = new Tier2WriteCoordinator({ intervalMs: 5, flushBatch() { attempts++; if (fail) throw new Error('offline'); } });
  try {
    coordinator.enqueue({ id: 1 });
    await delay(25);
    assert.equal(attempts, 1);
    assert.equal(coordinator.pendingCount, 1);
    fail = false;
    const result = coordinator.barrier('recover before transition');
    assert.equal(result.committedSeq, 1);
    assert.equal(attempts, 2);
  } finally { coordinator.closeSync(); }
});

test('closeSync seals admission, drains, and retains/retries after an atomic failure', () => {
  let fail = true;
  const committed = [];
  const coordinator = new Tier2WriteCoordinator({ flushBatch(entries) {
    if (fail) { fail = false; throw new Error('close write failure'); }
    committed.push(...entries);
  } });
  coordinator.enqueue({ id: 1 });
  assert.throws(() => coordinator.closeSync('shutdown'), /close write failure/);
  assert.equal(coordinator.accepting, false);
  assert.equal(coordinator.disposed, false);
  assert.equal(coordinator.pendingCount, 1);
  assert.throws(() => coordinator.enqueue({ id: 2 }), code('CLOSED'));
  assert.equal(coordinator.closeSync('retry shutdown').committedSeq, 1);
  assert.equal(coordinator.disposed, true);
  assert.deepEqual(committed.map(entry => entry.id), [1]);
  assert.deepEqual(coordinator.closeSync(), { committedSeq: 1, flushed: 0, reason: 'close' });
});

test('promise-returning transaction is rejected and never marked durable', () => {
  const coordinator = new Tier2WriteCoordinator({ intervalMs: 60_000, flushBatch: () => Promise.resolve() });
  try {
    coordinator.enqueue({ id: 1 });
    assert.throws(() => coordinator.flushSync(), code('ASYNC_FLUSH_BATCH'));
    assert.equal(coordinator.pendingCount, 1);
    assert.equal(coordinator.committedSeq, 0);
  } finally { assert.throws(() => coordinator.closeSync(), code('ASYNC_FLUSH_BATCH')); }
});

test('dispose clears timer and does not accept further entries', async () => {
  const { coordinator } = make({ intervalMs: 60_000 });
  coordinator.enqueue({ id: 'last' });
  const result = await coordinator.dispose();
  assert.equal(result.committedSeq, 1);
  assert.equal(coordinator.disposed, true);
  assert.throws(() => coordinator.enqueue({ id: 'late' }), code('CLOSED'));
});
