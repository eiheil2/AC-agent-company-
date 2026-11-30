import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createManagedCompany } from './ac-company.mjs';
import { CONTROL_RESTORE_MARKER } from './ac-control-backup.mjs';

const formatId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

export function checkControlDirectory(value, { requireDatabase = true } = {}) {
  if (!isAbsolute(value ?? '')) throw new Error('A private absolute control directory is required');
  const directory = resolve(value);
  const stat = lstatSync(directory);
  if (realpathSync(directory) !== directory || !stat.isDirectory() || (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())) throw new Error('Control directory must be private, owned and non-symlinked');
  if (lstatSync(join(directory, CONTROL_RESTORE_MARKER), { throwIfNoEntry: false })) {
    throw new Error('Use the restore inspection interface for an isolated backup');
  }
  for (const filename of ['ac.db', 'ac.db-shm', 'ac.db-wal']) {
    const entry = lstatSync(join(directory, filename), { throwIfNoEntry: false });
    if (!entry && filename === 'ac.db' && requireDatabase) throw new Error('An existing control database is required');
    if (entry && (!entry.isFile() || entry.nlink !== 1 || (process.getuid && entry.uid !== process.getuid()))) {
      throw new Error('Invalid control database path');
    }
  }
  return directory;
}

/** Bootstrap a fresh directory using the local OS account as the control authority. */
export function initializeLocalCompany({ directory: target, projectId, adminId, workerId, reason }) {
  if (!isAbsolute(target ?? '') || [projectId, adminId, workerId].some(value => typeof value !== 'string' || !formatId.test(value)) ||
    adminId === workerId || typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 1000 || /[\x00-\x1f\x7f]/.test(reason)) {
    throw new TypeError('An absolute directory, distinct administrator and worker, project and reason are required');
  }
  const directory = resolve(target);
  if (realpathSync(dirname(directory)) !== dirname(directory)) throw new Error('A real parent directory is required');
  mkdirSync(directory, { mode: 0o700 });
  const dbPath = join(checkControlDirectory(directory, { requireDatabase: false }), 'ac.db');
  closeSync(openSync(dbPath, 'wx', 0o600));
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON');
    const { policy } = createManagedCompany(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      policy.bootstrapAdmin({ principalId: adminId, reason });
      const admin = policy.bindActor(adminId);
      policy.createProject(admin, { projectId, reason });
      policy.registerPrincipal(admin, { principalId: workerId, kind: 'agent', reason });
      policy.setMembership(admin, { principalId: workerId, projectId, active: true, reason });
      const grant = (principalId, domain, actions) => {
        for (const action of actions) policy.setGrant(admin, { principalId, projectId, domain, action, reason, allow: true });
      };
      grant(adminId, 'tasks', ['create', 'read', 'events', 'schedule', 'set_schedule', 'scan_due', 'lease', 'attempt_config', 'pause', 'cancel']);
      grant(adminId, 'console', ['listTasks', 'readTask', 'readActions', 'readContextUsage', 'readApprovals']);
      grant(adminId, 'context_usage', ['read']);
      grant(adminId, 'usage', ['getReport']);
      grant(adminId, 'action_reconciliation', ['list']);
      grant(adminId, 'actions', ['listPendingApprovals', 'approve', 'revokeApproval']);
      grant(workerId, 'tasks', ['read', 'start']);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { directory, projectId, adminId, workerId, policyEpoch: policy.getEpoch() };
  } finally {
    db.close();
  }
}
