import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { hash } from './core.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:@+-]{0,127}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const KINDS = new Set(['control', 'memory', 'recovery-journal', 'complete']);
const MAX_BYTES = 256 * 1024 * 1024;

export class BackupReplicaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackupReplicaError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new BackupReplicaError(code, message); };

function identifier(value, label) {
  if (typeof value !== 'string' || !ID.test(value)) fail('INVALID_BACKUP_REPLICA', `Invalid ${label}`);
  return value;
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_BACKUP_REPLICA', `Invalid ${label}`);
  return value;
}

function evidenceReference(value) {
  if (typeof value !== 'string' || !value.trim() || !value.isWellFormed() ||
      Buffer.byteLength(value) > 512 || /[\u0000-\u001f\u007f]/u.test(value)) {
    fail('INVALID_BACKUP_REPLICA', 'Invalid attestation reference');
  }
  return value;
}

function trustedDecision(hook, context) {
  try {
    const result = hook(Object.freeze(context));
    if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
    return result === true;
  } catch {
    return false;
  }
}

function transaction(db, operation) {
  if (db.isTransaction) fail('BACKUP_REPLICA_TRANSACTION', 'Replica operations require a committed standalone transaction');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function migrateBackupReplicas(db) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS main.ac_backup_replica_catalogue (
        project_id TEXT NOT NULL, backup_id TEXT NOT NULL, kind TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size>0), sha256 TEXT NOT NULL, attestation_ref TEXT NOT NULL,
        recover_only INTEGER NOT NULL CHECK(recover_only IN (0,1)),
        registered_by TEXT NOT NULL, registered_at INTEGER NOT NULL,
        PRIMARY KEY(project_id,backup_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_backup_replica_endpoint (
        project_id TEXT NOT NULL, endpoint_id TEXT NOT NULL, policy_version INTEGER NOT NULL CHECK(policy_version>0),
        policy_hash TEXT NOT NULL, PRIMARY KEY(project_id,endpoint_id,policy_version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_backup_replica_transfer (
        transfer_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, backup_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL, policy_version INTEGER NOT NULL, policy_hash TEXT NOT NULL,
        object_key TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
        prepared_by TEXT NOT NULL, prepared_at INTEGER NOT NULL,
        UNIQUE(project_id,backup_id,endpoint_id,policy_version),
        FOREIGN KEY(project_id,backup_id) REFERENCES ac_backup_replica_catalogue(project_id,backup_id),
        FOREIGN KEY(project_id,endpoint_id,policy_version) REFERENCES ac_backup_replica_endpoint(project_id,endpoint_id,policy_version)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS main.ac_backup_replica_event (
        seq INTEGER PRIMARY KEY, transfer_id TEXT NOT NULL REFERENCES ac_backup_replica_transfer(transfer_id),
        kind TEXT NOT NULL CHECK(kind IN ('dispatch','upload_response','readback')),
        state TEXT NOT NULL CHECK(state IN ('ready','recover_only','unknown','accepted_unverified','verified','corrupt','missing','retryable')),
        attempt_id TEXT, evidence_hash TEXT, observed_by TEXT NOT NULL, observed_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS main.ac_backup_replica_event_lookup ON ac_backup_replica_event(transfer_id,seq);
    `);
    for (const table of ['catalogue', 'endpoint', 'transfer', 'event']) {
      for (const action of ['UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS main.ac_backup_replica_${table}_no_${action}
          BEFORE ${action} ON ac_backup_replica_${table}
          BEGIN SELECT RAISE(ABORT,'BACKUP_REPLICA_IMMUTABLE'); END`);
      }
    }
  });
}

function policies(input) {
  if (!Array.isArray(input) || input.length < 2 || input.length > 512) {
    fail('BACKUP_REPLICA_CONFIG', 'Configure at least two private endpoint policies');
  }
  const byProject = new Map();
  for (const item of input) {
    if (!item || item.visibility !== 'private') fail('BACKUP_REPLICA_CONFIG', 'Backup replicas require private endpoint policies');
    const projectId = identifier(item.projectId, 'project ID');
    const endpointId = identifier(item.endpointId, 'endpoint ID');
    const endpoint = Object.freeze({ projectId, endpointId, visibility: 'private',
      policyVersion: integer(item.policyVersion, 1, Number.MAX_SAFE_INTEGER, 'endpoint policy version'),
      transportRef: identifier(item.transportRef, 'transport binding'),
      failureDomain: identifier(item.failureDomain, 'failure domain') });
    if (!byProject.has(projectId)) byProject.set(projectId, new Map());
    const project = byProject.get(projectId);
    if (project.has(endpointId) || project.size >= 16) fail('BACKUP_REPLICA_CONFIG', 'Duplicate or excessive endpoint policies for project');
    project.set(endpointId, Object.freeze({ ...endpoint, policyHash: hash(endpoint) }));
  }
  for (const project of byProject.values()) {
    const values = [...project.values()];
    if (values.length < 2 || new Set(values.map(value => value.failureDomain)).size !== values.length ||
        new Set(values.map(value => value.transportRef)).size !== values.length) {
      fail('BACKUP_REPLICA_CONFIG', 'Each project requires independently configured private endpoints');
    }
  }
  return byProject;
}

const BACKUP = `project_id AS projectId, backup_id AS backupId, kind, size, sha256, attestation_ref AS attestationRef,
  recover_only AS recoverOnly, registered_by AS registeredBy, registered_at AS registeredAt`;
const TRANSFER = `transfer_id AS transferId, project_id AS projectId, backup_id AS backupId,
  endpoint_id AS endpointId, policy_version AS policyVersion, policy_hash AS policyHash,
  object_key AS objectKey, idempotency_key AS idempotencyKey, prepared_by AS preparedBy, prepared_at AS preparedAt`;
const EVENT = `seq, kind, state, attempt_id AS attemptId, evidence_hash AS evidenceHash,
  observed_by AS observedBy, observed_at AS observedAt`;

/**
 * Trusted host only. Pass `authorize` a synchronous project check for requests without object
 * context, and apply object and endpoint policy when the relevant context is present.
 * Transport put implements atomic create-if-absent, including in a restored environment.
 * Read returns actual opaque ciphertext bytes, absence, or authoritative terminal proof that
 * the exact attempt can never execute. The host owns endpoint authentication, independent
 * failure domains, and encrypted envelope attestation.
 */
export function createBackupReplicaService(db, {
  endpointPolicies, transport, authorize = () => false, verifyEnvelope = () => false,
  verifyNoExecution = () => false, clock = Date.now, timeoutMs = 30_000, maxBytes = MAX_BYTES,
} = {}) {
  const configured = policies(endpointPolicies);
  if (typeof transport?.put !== 'function' || typeof transport?.read !== 'function' ||
      [authorize, verifyEnvelope, verifyNoExecution, clock].some(hook => typeof hook !== 'function')) {
    fail('BACKUP_REPLICA_CONFIG', 'Replica service requires a trusted transport and synchronous policy hooks');
  }
  integer(timeoutMs, 1, 600_000, 'transport timeout');
  integer(maxBytes, 1, MAX_BYTES, 'byte limit');
  const put = transport.put.bind(transport);
  const read = transport.read.bind(transport);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const now = () => integer(clock(), 0, Number.MAX_SAFE_INTEGER, 'replica clock');
  const latestPolicy = (projectId, endpointId) => get(`SELECT policy_version AS policyVersion, policy_hash AS policyHash
    FROM main.ac_backup_replica_endpoint WHERE project_id=? AND endpoint_id=? ORDER BY policy_version DESC LIMIT 1`, projectId, endpointId);

  migrateBackupReplicas(db);
  transaction(db, () => {
    for (const project of configured.values()) {
      for (const endpoint of project.values()) {
        const { projectId, endpointId, policyHash, policyVersion } = endpoint;
        const latest = latestPolicy(projectId, endpointId);
        if (latest?.policyVersion > policyVersion || (latest?.policyVersion === policyVersion && latest.policyHash !== policyHash)) {
          fail('BACKUP_REPLICA_POLICY_CHANGED', 'Endpoint policy version is outdated or has different settings');
        }
        if (latest?.policyVersion === policyVersion) continue;
        run('INSERT INTO main.ac_backup_replica_endpoint VALUES(?,?,?,?)', projectId, endpointId, policyVersion, policyHash);
      }
    }
  });

  function gate(action, actor, projectId, context = {}) {
    if (typeof actor?.principal_id !== 'string' || !ID.test(actor.principal_id) || !configured.has(projectId) ||
        !trustedDecision(authorize, { action, actor, projectId, ...context })) {
      fail('BACKUP_REPLICA_DENIED', 'Backup replica operation is unavailable in this project');
    }
    return actor.principal_id;
  }

  function endpointFor(projectId, endpointId, transfer) {
    const endpoint = configured.get(projectId)?.get(endpointId);
    const latest = latestPolicy(projectId, endpointId);
    if (!endpoint || endpoint.policyHash !== latest?.policyHash ||
        (transfer && (transfer.policyVersion !== endpoint.policyVersion || transfer.policyHash !== endpoint.policyHash))) {
      fail('BACKUP_REPLICA_POLICY_CHANGED', 'The pinned endpoint policy is unavailable');
    }
    return endpoint;
  }

  function lookupBackup(projectId, backupId) {
    const backup = get(`SELECT ${BACKUP} FROM main.ac_backup_replica_catalogue WHERE project_id=? AND backup_id=?`, projectId, backupId);
    if (!backup) fail('BACKUP_REPLICA_UNAVAILABLE', 'Backup object unavailable');
    return Object.freeze({ ...backup, recoverOnly: !!backup.recoverOnly });
  }

  function fitBytes(value, size) {
    return types.isUint8Array(value) && value.byteLength === size && size <= maxBytes;
  }

  function exactBytes(value, { size, sha256 }) {
    if (!fitBytes(value, size)) return null;
    const bytes = Buffer.from(value);
    return hash(bytes) === sha256 ? bytes : null;
  }

  function verifyBackup(backup, ciphertext) {
    // The attestor receives the exact candidate bytes, never a mutable copy later used for sending.
    const details = { projectId: backup.projectId, backupId: backup.backupId, kind: backup.kind,
      size: backup.size, sha256: backup.sha256, attestationRef: backup.attestationRef };
    if (!trustedDecision(verifyEnvelope, { backup: Object.freeze(details), ciphertext: ciphertext == null ? null : Buffer.from(ciphertext) })) {
      fail('BACKUP_REPLICA_ATTESTATION', 'Encrypted backup attestation is unavailable');
    }
  }

  function lastEvent(transferId) {
    return get(`SELECT ${EVENT} FROM main.ac_backup_replica_event WHERE transfer_id=? ORDER BY seq DESC LIMIT 1`, transferId);
  }

  function lookupTransfer(actor, { projectId, transferId }, action, requirePolicy = true) {
    identifier(projectId, 'project ID');
    identifier(transferId, 'transfer ID');
    gate(action, actor, projectId);
    const transfer = get(`SELECT ${TRANSFER} FROM main.ac_backup_replica_transfer WHERE project_id=? AND transfer_id=?`, projectId, transferId);
    if (!transfer) fail('BACKUP_REPLICA_UNAVAILABLE', 'Replica transfer unavailable');
    const backup = lookupBackup(projectId, transfer.backupId);
    const endpoint = requirePolicy ? endpointFor(projectId, transfer.endpointId, transfer) : null;
    const principal = gate(action, actor, projectId, { backup, transfer: Object.freeze(transfer), endpoint });
    const event = lastEvent(transferId);
    return { transfer, backup, endpoint, principal, event, state: event?.state ?? (backup.recoverOnly ? 'recover_only' : 'ready') };
  }

  function transferView(transfer, event, backup) {
    return { ...transfer, state: event?.state ?? (backup.recoverOnly ? 'recover_only' : 'ready'),
      attemptId: event?.attemptId ?? null, lastObservedAt: event?.observedAt ?? null };
  }

  function append(transferId, kind, state, attemptId, principal, evidenceHash = null) {
    run('INSERT INTO main.ac_backup_replica_event(transfer_id,kind,state,attempt_id,evidence_hash,observed_by,observed_at) VALUES(?,?,?,?,?,?,?)',
      transferId, kind, state, attemptId, evidenceHash, principal, now());
    return lastEvent(transferId);
  }

  async function callTransport(operation, request) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([
        new Promise(resolve => {
          timer = setTimeout(() => { controller.abort(); resolve(null); }, timeoutMs);
        }),
        Promise.resolve().then(() => operation(Object.freeze({ ...request, signal: controller.signal }))),
      ]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function transportRequest({ endpoint, transfer, backup }, attemptId) {
    return { endpoint, objectKey: transfer.objectKey, idempotencyKey: transfer.idempotencyKey, attemptId,
      size: backup.size, sha256: backup.sha256 };
  }

  async function observe(actor, args, action, returnBytes) {
    const capture = transaction(db, () => {
      const current = lookupTransfer(actor, args, action);
      verifyBackup(current.backup, null);
      return current;
    });
    const { transfer, backup, endpoint, event } = capture;
    const response = await callTransport(read, transportRequest(capture, event?.attemptId ?? null));
    const ciphertext = response?.kind === 'found' ? exactBytes(response.bytes, backup) : null;
    const result = transaction(db, () => {
      const current = lookupTransfer(actor, args, action);
      if (current.event?.seq !== event?.seq) fail('BACKUP_REPLICA_STALE', 'Replica changed during readback');
      let state;
      let evidenceHash = null;
      if (response?.kind === 'found') {
        if (ciphertext) verifyBackup(backup, ciphertext);
        state = ciphertext ? 'verified' : 'corrupt';
        if (ciphertext) evidenceHash = backup.sha256;
      } else if (response?.kind === 'absent' || response?.kind === 'not_executed') {
        const attemptId = event?.attemptId;
        const unresolved = ['unknown', 'accepted_unverified', 'missing'].includes(current.state);
        const proof = response.kind === 'not_executed' ? response.proofRef : null;
        const seen = get("SELECT 1 FROM main.ac_backup_replica_event WHERE transfer_id=? AND state IN ('verified','corrupt') LIMIT 1",
          transfer.transferId);
        if (unresolved && attemptId && !seen && typeof proof === 'string' && proof.length > 0 && Buffer.byteLength(proof) <= 512 &&
            trustedDecision(verifyNoExecution, { backup, endpoint, transfer, attemptId, proofRef: proof })) {
          state = 'retryable';
          evidenceHash = hash(proof);
        } else if (current.state === 'retryable' || (!attemptId && !backup.recoverOnly && current.state === 'ready')) {
          state = current.state;
        } else {
          state = unresolved && attemptId && !seen ? 'unknown' : 'missing';
        }
      } else {
        // A failed poll must not erase prior proof of no execution or imply a first send occurred.
        state = ['ready', 'recover_only', 'retryable'].includes(current.state) ? current.state : 'unknown';
      }
      const observed = append(transfer.transferId, 'readback', state, event?.attemptId ?? null, current.principal, evidenceHash);
      return transferView(transfer, observed, backup);
    });
    if (!returnBytes) return result;
    if (result.state !== 'verified') fail('BACKUP_REPLICA_UNVERIFIED', 'Exact encrypted replica bytes were not verified');
    return { ...result, ciphertext };
  }

  return Object.freeze({
    registerBackup(actor, { projectId, backupId, kind, size, sha256, ciphertext, attestationRef } = {}) {
      identifier(projectId, 'project ID');
      identifier(backupId, 'backup ID');
      if (!KINDS.has(kind) || typeof sha256 !== 'string' || !DIGEST.test(sha256)) fail('INVALID_BACKUP_REPLICA', 'Invalid backup kind or digest');
      const descriptor = Object.freeze({ projectId, backupId, kind, size: integer(size ?? ciphertext?.byteLength, 1, maxBytes, 'backup size'),
        sha256, attestationRef: evidenceReference(attestationRef) });
      return transaction(db, () => {
        const principal = gate('registerBackup', actor, projectId, { backup: descriptor });
        const bytes = ciphertext === undefined ? null : exactBytes(ciphertext, descriptor);
        if (ciphertext !== undefined && !bytes) fail('BACKUP_REPLICA_INTEGRITY', 'Ciphertext size or digest differs from the backup descriptor');
        verifyBackup(descriptor, bytes);
        const stored = get(`SELECT ${BACKUP} FROM main.ac_backup_replica_catalogue WHERE project_id=? AND backup_id=?`, projectId, backupId);
        if (stored) {
          if (Object.keys(descriptor).some(key => stored[key] !== descriptor[key])) {
            fail('BACKUP_REPLICA_CONFLICT', 'Backup ID already identifies a different sealed object');
          }
          return lookupBackup(projectId, backupId);
        }
        run('INSERT INTO main.ac_backup_replica_catalogue VALUES(?,?,?,?,?,?,?,?,?)', projectId, backupId, kind,
          descriptor.size, sha256, descriptor.attestationRef, bytes ? 0 : 1, principal, now());
        return lookupBackup(projectId, backupId);
      });
    },
    getBackup(actor, { projectId, backupId }) {
      return transaction(db, () => {
        gate('getBackup', actor, projectId);
        const backup = lookupBackup(projectId, identifier(backupId, 'backup ID'));
        gate('getBackup', actor, projectId, { backup });
        return backup;
      });
    },
    prepareTransfer(actor, { projectId, backupId, endpointId }) {
      return transaction(db, () => {
        gate('prepareTransfer', actor, projectId);
        const endpoint = endpointFor(projectId, identifier(endpointId, 'endpoint ID'));
        const backup = lookupBackup(projectId, identifier(backupId, 'backup ID'));
        const principal = gate('prepareTransfer', actor, projectId, { backup, endpoint });
        verifyBackup(backup, null);
        let transfer = get(`SELECT ${TRANSFER} FROM main.ac_backup_replica_transfer
          WHERE project_id=? AND backup_id=? AND endpoint_id=? AND policy_version=?`, projectId, backupId, endpointId, endpoint.policyVersion);
        if (!transfer) {
          const objectKey = `ac-backup/v1/${hash([projectId, backupId, backup.kind, backup.sha256])}`;
          const idempotencyKey = hash(['ac-backup-replica-v1', objectKey, endpoint.policyHash]);
          const transferId = randomUUID();
          run('INSERT INTO main.ac_backup_replica_transfer VALUES(?,?,?,?,?,?,?,?,?,?)', transferId, projectId, backupId,
            endpointId, endpoint.policyVersion, endpoint.policyHash, objectKey, idempotencyKey, principal, now());
          transfer = get(`SELECT ${TRANSFER} FROM main.ac_backup_replica_transfer WHERE transfer_id=?`, transferId);
        }
        return transferView(transfer, lastEvent(transfer.transferId), backup);
      });
    },
    async upload(actor, { projectId, transferId, ciphertext }) {
      const args = { projectId, transferId };
      const claim = transaction(db, () => {
        const current = lookupTransfer(actor, args, 'upload');
        if (current.backup.recoverOnly || !['ready', 'retryable'].includes(current.state)) {
          fail('BACKUP_REPLICA_UPLOAD_BLOCKED', 'Transfer is not ready for an upload');
        }
        const retiredDispatch = get(`SELECT 1 FROM main.ac_backup_replica_transfer t JOIN main.ac_backup_replica_event e
          ON e.transfer_id=t.transfer_id AND e.kind='dispatch' WHERE t.project_id=? AND t.backup_id=? AND t.endpoint_id=?
          AND t.policy_version<>? LIMIT 1`, projectId, current.backup.backupId, current.endpoint.endpointId,
          current.endpoint.policyVersion);
        if (retiredDispatch) fail('BACKUP_REPLICA_UPLOAD_BLOCKED', 'An earlier policy version already recorded a send to this endpoint');
        const bytes = exactBytes(ciphertext, current.backup);
        if (!bytes) fail('BACKUP_REPLICA_INTEGRITY', 'Ciphertext size or digest differs from the backup descriptor');
        verifyBackup(current.backup, bytes);
        const event = append(transferId, 'dispatch', 'unknown', randomUUID(), current.principal);
        return { ...current, event, bytes };
      });
      const response = await callTransport(put, { ...transportRequest(claim, claim.event.attemptId), ciphertext: claim.bytes,
        writeMode: 'create-if-absent' });
      return transaction(db, () => {
        const current = lookupTransfer(actor, args, 'upload');
        // A concurrent readback may already have observed the object.
        if (current.event?.seq !== claim.event.seq) return transferView(current.transfer, current.event, current.backup);
        const state = response?.kind === 'accepted' ? 'accepted_unverified' : 'unknown';
        const event = append(transferId, 'upload_response', state, claim.event.attemptId, current.principal);
        return transferView(current.transfer, event, current.backup);
      });
    },
    reconcile(actor, args) { return observe(actor, args, 'reconcile', false); },
    readVerified(actor, args) { return observe(actor, args, 'readVerified', true); },
    listReplicas(actor, { projectId, backupId }) {
      return transaction(db, () => {
        gate('listReplicas', actor, projectId);
        const backup = lookupBackup(projectId, identifier(backupId, 'backup ID'));
        gate('listReplicas', actor, projectId, { backup });
        return all(`SELECT ${TRANSFER} FROM main.ac_backup_replica_transfer WHERE project_id=? AND backup_id=?
          ORDER BY endpoint_id,policy_version`, projectId, backupId).map(transfer => {
          const endpoint = configured.get(projectId)?.get(transfer.endpointId);
          const scope = { backup, transfer: Object.freeze(transfer), endpoint };
          if (!trustedDecision(authorize, { action: 'listReplicas', actor, projectId, ...scope })) return null;
          const policyCurrent = endpoint?.policyHash === transfer.policyHash &&
            latestPolicy(projectId, transfer.endpointId)?.policyHash === transfer.policyHash;
          return { ...transferView(transfer, lastEvent(transfer.transferId), backup), policyCurrent };
        }).filter(Boolean);
      });
    },
    listEvents(actor, { projectId, transferId, after = 0, limit = 100 }) {
      integer(after, 0, Number.MAX_SAFE_INTEGER, 'event cursor');
      integer(limit, 1, 200, 'event page size');
      return transaction(db, () => {
        lookupTransfer(actor, { projectId, transferId }, 'listEvents', false);
        return all(`SELECT ${EVENT} FROM main.ac_backup_replica_event WHERE transfer_id=? AND seq>? ORDER BY seq LIMIT ?`,
          transferId, after, limit).map(event => ({ ...event }));
      });
    },
  });
}
