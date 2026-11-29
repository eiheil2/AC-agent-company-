import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createBackupReplicaService } from '../src/ac-backup-replicas.mjs';

const actor = { principal_id: 'backup-operator', projects: ['alpha'] };
const outsider = { principal_id: 'other-operator', projects: ['other'] };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const binding = (endpointId, policyVersion = 1, projectId = 'alpha') => ({ projectId, endpointId, policyVersion,
  transportRef: `transport-${endpointId}`, failureDomain: `zone-${endpointId}`, visibility: 'private' });
const policies = [binding('first'), binding('second'), binding('first', 1, 'other'), binding('second', 1, 'other')];
const evidenceKey = randomBytes(32);
const signature = ({ projectId, backupId, kind, size, sha256 }) => createHmac('sha256', evidenceKey)
  .update(JSON.stringify([projectId, backupId, kind, size, sha256])).digest('hex');

function sealed(projectId = 'alpha', backupId = 'snapshot-1') {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', randomBytes(32), nonce);
  const ciphertext = Buffer.concat([nonce, cipher.update('synthetic cold storage fixture'), cipher.final(), cipher.getAuthTag()]);
  const descriptor = { projectId, backupId, kind: 'complete', size: ciphertext.length, sha256: sha(ciphertext) };
  return { ciphertext, descriptor: { ...descriptor, attestationRef: signature(descriptor) } };
}

function fakeTransport() {
  const endpoints = new Map();
  const puts = [];
  const reads = [];
  const overrides = new Map();
  function endpointState(endpoint) {
    const name = `${endpoint.projectId}/${endpoint.endpointId}`;
    if (!endpoints.has(name)) endpoints.set(name, new Map());
    return endpoints.get(name);
  }
  return {
    puts, reads, overrides, endpointState,
    async put(request) {
      puts.push(request);
      assert.equal(request.writeMode, 'create-if-absent');
      assert.equal(request.size, request.ciphertext.length);
      assert.equal(request.sha256, sha(request.ciphertext));
      const fixture = overrides.get(request.endpoint.endpointId);
      const storage = endpointState(request.endpoint);
      if (fixture?.put) return fixture.put(request, storage);
      if (!storage.has(request.objectKey)) storage.set(request.objectKey, Buffer.from(request.ciphertext));
      return { kind: 'accepted' };
    },
    async read(request) {
      reads.push(request);
      const fixture = overrides.get(request.endpoint.endpointId);
      const storage = endpointState(request.endpoint);
      if (fixture?.read) return fixture.read(request, storage);
      const bytes = storage.get(request.objectKey);
      return bytes ? { kind: 'found', bytes: Buffer.from(bytes) } : { kind: 'absent' };
    },
  };
}

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-backup-replicas-'));
  const name = join(directory, 'catalogue.db');
  const connections = [];
  t.after(() => {
    for (const db of connections) if (db.isOpen) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const transport = fakeTransport();
  const live = { authorize: true, verifyEnvelope: true };
  const defaults = {
    endpointPolicies: policies, transport,
    authorize: ({ actor, projectId }) => live.authorize && actor.projects.includes(projectId),
    verifyEnvelope: ({ backup, ciphertext }) => live.verifyEnvelope && signature(backup) === backup.attestationRef &&
      (ciphertext === null || sha(ciphertext) === backup.sha256),
    verifyNoExecution: ({ attemptId, proofRef }) => proofRef === `terminal-miss:${attemptId}`,
  };
  function open(overrides = {}, path = name) {
    const db = new DatabaseSync(path);
    connections.push(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return { db, api: createBackupReplicaService(db, { ...defaults, ...options, ...overrides }) };
  }
  return { ...open(), open, transport, live, name, replacementPath: join(directory, 'replacement.db') };
}

function prepare(api, { descriptor, ciphertext }, endpointId = 'first') {
  api.registerBackup(actor, { ...descriptor, ciphertext });
  return api.prepareTransfer(actor, { projectId: descriptor.projectId, backupId: descriptor.backupId, endpointId });
}
const transferArgs = ({ projectId, transferId }) => ({ projectId, transferId });

test('replica verification hashes actual bytes at each independent endpoint', async t => {
  const { api, transport } = fixture(t);
  const backup = sealed();
  const first = prepare(api, backup);
  const second = prepare(api, backup, 'second');
  assert.equal(first.objectKey, second.objectKey);
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  assert.deepEqual(api.prepareTransfer(actor, { ...backup.descriptor, endpointId: 'first' }), first);
  const firstArgs = transferArgs(first);
  const secondArgs = transferArgs(second);
  assert.equal((await api.upload(actor, { ...firstArgs, ciphertext: backup.ciphertext })).state, 'accepted_unverified');
  assert.equal((await api.upload(actor, { ...secondArgs, ciphertext: backup.ciphertext })).state, 'accepted_unverified');
  transport.endpointState(binding('first')).set(first.objectKey, Buffer.alloc(backup.ciphertext.length));
  assert.equal((await api.reconcile(actor, firstArgs)).state, 'corrupt');
  await assert.rejects(api.readVerified(actor, firstArgs), { code: 'BACKUP_REPLICA_UNVERIFIED' });
  const recovered = await api.readVerified(actor, secondArgs);
  assert.equal(recovered.state, 'verified');
  assert.deepEqual(recovered.ciphertext, backup.ciphertext);
  assert.deepEqual(api.listReplicas(actor, backup.descriptor).map(({ state }) => state), ['corrupt', 'verified']);
  assert.equal(api.listEvents(actor, secondArgs).at(-1).evidenceHash, backup.descriptor.sha256);
});

test('dispatch commits before the transport, survives reopen and never retries an ambiguous write', async t => {
  const { api, open, transport } = fixture(t);
  const backup = sealed();
  const args = transferArgs(prepare(api, backup));
  const replica = open().api;
  let seenAtSend;
  transport.overrides.set('first', {
    put(request, storage) {
      seenAtSend = replica.listEvents(actor, args).at(-1);
      storage.set(request.objectKey, Buffer.from(request.ciphertext));
      throw new Error('connection interrupted after committing remote object');
    },
  });
  assert.equal((await api.upload(actor, { ...args, ciphertext: backup.ciphertext })).state, 'unknown');
  assert.equal(seenAtSend.kind, 'dispatch');
  assert.equal(seenAtSend.state, 'unknown');
  await assert.rejects(replica.upload(actor, { ...args, ciphertext: backup.ciphertext }), { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  assert.equal((await replica.reconcile(actor, args)).state, 'verified');
  assert.equal(transport.puts.length, 1);
});

test('SIGKILL before the transport acknowledges leaves a durable unknown dispatch', async t => {
  const { api, open, transport, name } = fixture(t);
  const backup = sealed();
  const transfer = prepare(api, backup);
  const args = transferArgs(transfer);
  const moduleUrl = new URL('../src/ac-backup-replicas.mjs', import.meta.url).href;
  const source = `import { DatabaseSync } from 'node:sqlite';
    import { createBackupReplicaService } from ${JSON.stringify(moduleUrl)};
    const [, filename, request, ciphertext, policies] = process.argv;
    const db = new DatabaseSync(filename);
    db.exec('PRAGMA synchronous=FULL');
    const service = createBackupReplicaService(db, {
      endpointPolicies: JSON.parse(policies), authorize: () => true, verifyEnvelope: () => true,
      transport: { put() { process.kill(process.pid, 'SIGKILL'); }, read() { throw Error('unexpected read'); } },
    });
    await service.upload({ principal_id: 'synthetic-crash-test' }, { ...JSON.parse(request), ciphertext: Buffer.from(ciphertext, 'base64') });`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source, name, JSON.stringify(args),
    backup.ciphertext.toString('base64'), JSON.stringify(policies)], { encoding: 'utf8', timeout: 5_000 });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const recovered = open().api;
  assert.deepEqual(recovered.listEvents(actor, args).map(({ kind, state }) => [kind, state]), [['dispatch', 'unknown']]);
  assert.equal((await recovered.reconcile(actor, args)).state, 'unknown');
  await assert.rejects(recovered.upload(actor, { ...args, ciphertext: backup.ciphertext }), { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  assert.equal(transport.puts.length, 0);
});

test('only a trusted terminal no-execution proof allows a retry with the exact same key', async t => {
  const { api, transport } = fixture(t);
  const backup = sealed();
  const args = transferArgs(prepare(api, backup));
  let proof = '';
  transport.overrides.set('first', {
    put() { throw new Error('uncertain send'); },
    read() { return proof ? { kind: 'not_executed', proofRef: proof } : { kind: 'absent' }; },
  });
  const attempt = await api.upload(actor, { ...args, ciphertext: backup.ciphertext });
  assert.equal(attempt.state, 'unknown');
  assert.equal((await api.reconcile(actor, args)).state, 'unknown');
  proof = 'terminal-miss:previous-attempt';
  assert.equal((await api.reconcile(actor, args)).state, 'unknown');
  await assert.rejects(api.upload(actor, { ...args, ciphertext: backup.ciphertext }), { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  proof = `terminal-miss:${attempt.attemptId}`;
  assert.equal((await api.reconcile(actor, args)).state, 'retryable');
  assert.match(api.listEvents(actor, args).at(-1).evidenceHash, /^[a-f0-9]{64}$/u);
  transport.overrides.delete('first');
  const retry = await api.upload(actor, { ...args, ciphertext: backup.ciphertext });
  assert.equal(retry.state, 'accepted_unverified');
  assert.notEqual(attempt.attemptId, retry.attemptId);
  assert.equal(attempt.idempotencyKey, retry.idempotencyKey);
  assert.equal((await api.reconcile(actor, args)).state, 'verified');
  transport.overrides.set('first', { read: () => ({ kind: 'not_executed', proofRef: `terminal-miss:${retry.attemptId}` }) });
  assert.equal((await api.reconcile(actor, args)).state, 'missing');
  assert.equal((await api.reconcile(actor, args)).state, 'missing');
  await assert.rejects(api.upload(actor, { ...args, ciphertext: backup.ciphertext }), { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
});

test('an independently rebuilt catalogue recovers verified bytes using the signed descriptor', async t => {
  const { api, open, replacementPath, transport } = fixture(t);
  const backup = sealed();
  const original = prepare(api, backup);
  await api.upload(actor, { ...transferArgs(original), ciphertext: backup.ciphertext });
  const { api: replacement } = open({}, replacementPath);
  assert.equal(replacement.registerBackup(actor, backup.descriptor).recoverOnly, true);
  const reconstructed = replacement.prepareTransfer(actor, { ...backup.descriptor, endpointId: 'first' });
  assert.notEqual(reconstructed.transferId, original.transferId);
  assert.equal(reconstructed.objectKey, original.objectKey);
  assert.equal(reconstructed.idempotencyKey, original.idempotencyKey);
  await assert.rejects(replacement.upload(actor, { ...transferArgs(reconstructed), ciphertext: backup.ciphertext }),
    { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  const result = await replacement.readVerified(actor, transferArgs(reconstructed));
  assert.deepEqual(result.ciphertext, backup.ciphertext);
  assert.equal(transport.puts.length, 1);
});

test('policy changes fence old services and a newer version cannot resend an unresolved older transfer', async t => {
  const { api, open, transport } = fixture(t);
  const backup = sealed();
  const oldTransfer = prepare(api, backup);
  await api.upload(actor, { ...transferArgs(oldTransfer), ciphertext: backup.ciphertext });
  assert.throws(() => open({ endpointPolicies: [{ ...policies[0], transportRef: 'different-binding' }, ...policies.slice(1)] }),
    { code: 'BACKUP_REPLICA_POLICY_CHANGED' });
  const newer = open({ endpointPolicies: [binding('first', 2), ...policies.slice(1)] }).api;
  await assert.rejects(api.reconcile(actor, transferArgs(oldTransfer)), { code: 'BACKUP_REPLICA_POLICY_CHANGED' });
  assert.equal(transport.reads.length, 0);
  const current = newer.prepareTransfer(actor, { ...backup.descriptor, endpointId: 'first' });
  await assert.rejects(newer.upload(actor, { ...transferArgs(current), ciphertext: backup.ciphertext }),
    { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  assert.equal((await newer.readVerified(actor, transferArgs(current))).state, 'verified');
  assert.deepEqual(newer.listReplicas(actor, backup.descriptor).map(value => value.policyCurrent), [false, true]);
});

test('per-project authority, attestation, and immutable exact object identity fail closed', async t => {
  const { api, db, transport, live } = fixture(t);
  const backup = sealed();
  const transfer = prepare(api, backup);
  assert.throws(() => api.getBackup(outsider, backup.descriptor), { code: 'BACKUP_REPLICA_DENIED' });
  await assert.rejects(api.reconcile(outsider, { ...transferArgs(transfer), projectId: 'other' }), { code: 'BACKUP_REPLICA_UNAVAILABLE' });
  assert.throws(() => prepare(api, sealed()), { code: 'BACKUP_REPLICA_CONFLICT' });
  assert.throws(() => api.registerBackup(actor, { ...backup.descriptor, attestationRef: 'forged' }),
    { code: 'BACKUP_REPLICA_ATTESTATION' });
  await assert.rejects(api.upload(actor, { ...transferArgs(transfer), ciphertext: Buffer.alloc(backup.ciphertext.length) }),
    { code: 'BACKUP_REPLICA_INTEGRITY' });
  assert.throws(() => db.exec("UPDATE ac_backup_replica_catalogue SET sha256='changed'"), /BACKUP_REPLICA_IMMUTABLE/u);
  assert.equal(transport.puts.length, 0);
  assert.equal(transport.reads.length, 0);
  live.verifyEnvelope = false;
  await assert.rejects(api.reconcile(actor, transferArgs(transfer)), { code: 'BACKUP_REPLICA_ATTESTATION' });
  assert.equal(transport.reads.length, 0);
});

test('overlapping writes and authorization drift remain fenced across async transport', async t => {
  const { api, open, transport, live } = fixture(t);
  const backup = sealed();
  const args = transferArgs(prepare(api, backup));
  const other = open().api;
  let resolvePut;
  let releaseRead;
  let startRead;
  const readStarted = new Promise(resolve => { startRead = resolve; });
  transport.overrides.set('first', {
    put(request, storage) {
      return new Promise(resolve => {
        resolvePut = () => {
          storage.set(request.objectKey, Buffer.from(request.ciphertext));
          resolve({ kind: 'accepted' });
        };
      });
    },
    read(request, storage) {
      return new Promise(resolve => {
        releaseRead = () => resolve({ kind: 'found', bytes: storage.get(request.objectKey) });
        startRead();
      });
    },
  });
  const upload = api.upload(actor, { ...args, ciphertext: backup.ciphertext });
  await assert.rejects(other.upload(actor, { ...args, ciphertext: backup.ciphertext }), { code: 'BACKUP_REPLICA_UPLOAD_BLOCKED' });
  resolvePut();
  await upload;
  const verified = other.readVerified(actor, args);
  await readStarted;
  live.authorize = false;
  releaseRead();
  await assert.rejects(verified, { code: 'BACKUP_REPLICA_DENIED' });
  live.authorize = true;
  assert.deepEqual(api.listEvents(actor, args).map(event => event.state), ['unknown', 'accepted_unverified']);
  assert.equal(transport.puts.length, 1);
});

test('rejects aliases for one endpoint and non-private policy', t => {
  const { open } = fixture(t);
  assert.throws(() => open({ endpointPolicies: [policies[0], { ...policies[1], failureDomain: policies[0].failureDomain }] }),
    { code: 'BACKUP_REPLICA_CONFIG' });
  assert.throws(() => open({ endpointPolicies: [policies[0], { ...policies[1], visibility: 'public' }] }),
    { code: 'BACKUP_REPLICA_CONFIG' });
});
