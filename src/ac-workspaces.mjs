import { createHash } from 'node:crypto';
import { types } from 'node:util';

const ID = /^[A-Za-z0-9][A-Za-z0-9._@:+-]{0,127}$/;
const HASH = /^[0-9a-f]{64}$/;
const SEGMENT = /^[A-Za-z0-9._@+-]{1,128}$/;
const DEVICE = /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])$/i;
const MAX_FILES = 4096;
const MAX_CHANGES = 512;
const MAX_SCOPES = 128;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
let savepointCounter = 0;

export class WorkspaceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WorkspaceError';
    this.code = code;
  }
}

function fail(code, message) { throw new WorkspaceError(code, message); }
const unavailable = () => fail('DENIED', 'Workspace operation is unavailable');
const invalid = label => fail('INVALID', `Invalid ${label}`);
const byName = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const json = JSON.stringify;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const objectId = (kind, value) => digest(json([`ac-workspace/${kind}/v1`, value]));

function transaction(db, fn) {
  const nested = db.isTransaction;
  const savepoint = `ac_ws_${++savepointCounter}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

const IMMUTABLE_TABLE_KEYS = {
  blob: ['blob_id'], snapshot: ['snapshot_id'], project_commit: ['commit_id'], assignment: ['assignment_id'],
  work_revision: ['assignment_id', 'revision'], patch: ['patch_id'], verification: ['verification_id'], acceptance: ['acceptance_id'],
};

/** Install the workspace schema on a caller-owned node:sqlite connection. */
export function migrateWorkspaces(db) {
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ac_ws_blob (
        blob_id TEXT PRIMARY KEY NOT NULL, content BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_snapshot (
        snapshot_id TEXT PRIMARY KEY NOT NULL, manifest_json TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_project_commit (
        commit_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL,
        parent_commit_id TEXT REFERENCES ac_ws_project_commit(commit_id),
        snapshot_id TEXT NOT NULL REFERENCES ac_ws_snapshot(snapshot_id),
        patch_id TEXT UNIQUE REFERENCES ac_ws_patch(patch_id),
        verification_id TEXT REFERENCES ac_ws_verification(verification_id), created_by TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_project (
        project_id TEXT PRIMARY KEY NOT NULL, head_commit_id TEXT NOT NULL REFERENCES ac_ws_project_commit(commit_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_assignment (
        assignment_id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL REFERENCES ac_ws_project(project_id),
        base_commit_id TEXT NOT NULL REFERENCES ac_ws_project_commit(commit_id),
        task_id TEXT NOT NULL, attempt_id TEXT NOT NULL, agent_id TEXT NOT NULL, fence INTEGER NOT NULL,
        read_json TEXT NOT NULL, write_json TEXT NOT NULL, assigned_by TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_working (
        assignment_id TEXT PRIMARY KEY NOT NULL REFERENCES ac_ws_assignment(assignment_id),
        revision INTEGER NOT NULL, submitted_patch_id TEXT REFERENCES ac_ws_patch(patch_id),
        FOREIGN KEY (assignment_id, revision) REFERENCES ac_ws_work_revision (assignment_id, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_work_revision (
        assignment_id TEXT NOT NULL REFERENCES ac_ws_assignment(assignment_id), revision INTEGER NOT NULL,
        snapshot_id TEXT NOT NULL REFERENCES ac_ws_snapshot(snapshot_id), PRIMARY KEY (assignment_id, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_patch (
        patch_id TEXT PRIMARY KEY NOT NULL, assignment_id TEXT NOT NULL UNIQUE REFERENCES ac_ws_assignment(assignment_id),
        snapshot_id TEXT NOT NULL REFERENCES ac_ws_snapshot(snapshot_id), changes_json TEXT NOT NULL,
        working_revision INTEGER NOT NULL,
        FOREIGN KEY (assignment_id, working_revision) REFERENCES ac_ws_work_revision (assignment_id, revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_queue (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, patch_id TEXT NOT NULL UNIQUE REFERENCES ac_ws_patch(patch_id),
        project_id TEXT NOT NULL REFERENCES ac_ws_project(project_id),
        status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','merged','conflict','stale_fence','discarded')),
        resolved_by TEXT, resolution_commit_id TEXT REFERENCES ac_ws_project_commit(commit_id), reason TEXT
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ac_ws_queue_next ON ac_ws_queue(project_id, status, sequence);
      CREATE TABLE IF NOT EXISTS ac_ws_verification (
        verification_id TEXT PRIMARY KEY NOT NULL, patch_id TEXT NOT NULL REFERENCES ac_ws_patch(patch_id),
        snapshot_id TEXT NOT NULL REFERENCES ac_ws_snapshot(snapshot_id),
        commit_id TEXT REFERENCES ac_ws_project_commit(commit_id),
        outcome TEXT NOT NULL CHECK (outcome IN ('passed','failed')), evidence_ref TEXT NOT NULL, verified_by TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ac_ws_acceptance (
        acceptance_id TEXT PRIMARY KEY NOT NULL, verification_id TEXT NOT NULL UNIQUE REFERENCES ac_ws_verification(verification_id),
        accepted_by TEXT NOT NULL
      ) STRICT;
    `);
    for (const [name, keys] of Object.entries(IMMUTABLE_TABLE_KEYS)) {
      const table = `ac_ws_${name}`;
      for (const operation of ['UPDATE', 'DELETE']) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_block_${operation} BEFORE ${operation} ON ${table}
          BEGIN SELECT RAISE(ABORT, 'workspace history is immutable'); END;`);
      }
      // REPLACE may remove a row without firing DELETE triggers on some connections.
      const primary = keys.map(key => `${key}=NEW.${key}`).join(' AND ');
      const unique = { patch: 'assignment_id', project_commit: 'patch_id', acceptance: 'verification_id' }[name];
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${table}_block_replace BEFORE INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM ${table} WHERE (${primary})${unique ? ` OR ${unique}=NEW.${unique}` : ''})
        BEGIN SELECT RAISE(ABORT, 'workspace history is immutable'); END;`);
    }
  });
}

function id(value, label, pattern = ID) {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(label);
  return value;
}

function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || !value.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(value)) invalid(label);
  return value;
}

function number(value, label, min = 0) {
  if (!Number.isSafeInteger(value) || value < min) invalid(label);
  return value;
}

/** Canonical, case-sensitive POSIX-style logical key, with a portable ASCII alphabet. */
export function normalizeWorkspacePath(path) {
  if (typeof path !== 'string' || path.length > 512) invalid('workspace path');
  for (const segment of path.split('/')) {
    if (!SEGMENT.test(segment) || segment.endsWith('.') || DEVICE.test(segment.split('.')[0])) invalid('workspace path');
  }
  return path;
}

function pathScope(scope) {
  if (scope === '*') return scope;
  if (typeof scope === 'string' && scope.endsWith('/')) return `${normalizeWorkspacePath(scope.slice(0, -1))}/`;
  return normalizeWorkspacePath(scope);
}

function includesPath(scope, path) {
  return scope === '*' || scope === path || (scope.endsWith('/') && path.startsWith(scope));
}

function scopes(values) {
  if (!Array.isArray(values) || values.length > MAX_SCOPES) invalid('path scopes');
  return [...new Set(Array.from(values, pathScope))].sort(byName);
}

function fileInputs(values, max, allowDelete) {
  if (!Array.isArray(values) || values.length > max) invalid('file list');
  const entries = new Map();
  let total = 0;
  for (const value of values) {
    const path = normalizeWorkspacePath(value?.path);
    const content = value?.content;
    if (entries.has(path)) invalid('duplicate file path');
    if (content === null && allowDelete) {
      entries.set(path, null);
      continue;
    }
    let size;
    if (typeof content === 'string' && content.isWellFormed()) size = Buffer.byteLength(content);
    else if (types.isUint8Array(content)) size = content.byteLength;
    else invalid('file content');
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_BATCH_BYTES) invalid('file content size');
    entries.set(path, Buffer.from(content));
  }
  return [...entries].sort(([a], [b]) => byName(a, b));
}

function validateTree(paths) {
  const seen = new Map();
  if (paths.length > MAX_FILES) invalid('snapshot file count');
  for (const path of paths) {
    const parts = path.split('/');
    let prefix = '';
    for (const [index, part] of parts.entries()) {
      prefix = index === 0 ? part : `${prefix}/${part}`;
      const isFile = index === parts.length - 1;
      const key = prefix.toLowerCase();
      const prior = seen.get(key);
      if (prior && (prior.prefix !== prefix || prior.isFile !== isFile)) {
        fail('PATH_CONFLICT', 'Snapshot has a file/directory or case-folding conflict');
      }
      if (!prior) seen.set(key, { prefix, isFile });
    }
  }
}

function actorIdentity(actor) {
  if (!actor || actor.break_glass_id || actor.breakGlassId) unavailable();
  id(actor.agentId, 'authenticated agent ID');
  return Object.freeze({ ...actor, agentId: actor.agentId });
}

function permits(hook, context) {
  try {
    const result = hook(Object.freeze(context));
    if (types.isPromise(result)) result.catch(() => {});
    return result === true;
  } catch {
    return false;
  }
}

function evidenceFrom(row) {
  return {
    verificationId: row.verification_id, patchId: row.patch_id, snapshotId: row.snapshot_id,
    commitId: row.commit_id, phase: row.commit_id === null ? 'pre_merge' : 'post_merge',
    outcome: row.outcome, evidenceRef: row.evidence_ref, verifiedBy: row.verified_by,
  };
}

function commitFrom(row) {
  return {
    projectId: row.project_id, commitId: row.commit_id, parentCommitId: row.parent_commit_id,
    snapshotId: row.snapshot_id, patchId: row.patch_id, verificationId: row.verification_id,
    createdBy: row.created_by,
  };
}

/**
 * Create the trusted-host logical workspace API. SQLite stores only regular-file content and
 * manifests. This is not an OS process sandbox, Git worktree, test runner, or external receipt.
 * The authenticated actor is supplied by the host, separately from tool/model arguments.
 * `authorize` must authorize the operation and every supplied path or scope. `isFenceCurrent`
 * must verify the full assignment tuple against the live, unexpired lease. Both hooks must
 * be synchronous, read-only and return exactly true. Omitting either hook denies its checks.
 * Keep lease revocation and policy reads in this transaction domain or serialize them at the
 * host. A hook reading an external authority alone cannot make that authority's changes atomic.
 * The first queued patch is processed first. A head advance resolves it as a conflict, even
 * for disjoint paths. Reassign from the new baseline, reapply edits and verify the new patch.
 */
export function createWorkspaceService(db, { authorize = () => false, isFenceCurrent } = {}) {
  if (typeof authorize !== 'function' || (isFenceCurrent !== undefined && typeof isFenceCurrent !== 'function')) invalid('workspace policy hooks');
  migrateWorkspaces(db);

  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const commit = commitId => get('SELECT * FROM ac_ws_project_commit WHERE commit_id=?', commitId);
  const projectHead = projectId => get('SELECT head_commit_id FROM ac_ws_project WHERE project_id=?', projectId)?.head_commit_id;
  const manifest = snapshotId => new Map(JSON.parse(get('SELECT manifest_json FROM ac_ws_snapshot WHERE snapshot_id=?', snapshotId).manifest_json));
  const verification = verificationId => get('SELECT * FROM ac_ws_verification WHERE verification_id=?', verificationId);
  let active = false;

  function operation(fn) {
    return (actor, input = {}) => {
      if (active) fail('REENTRANT', 'Workspace hooks cannot call their active service');
      if (input === null || typeof input !== 'object') invalid('workspace input');
      const identity = actorIdentity(actor);
      active = true;
      try { return transaction(db, () => fn(identity, input)); }
      finally { active = false; }
    };
  }

  function requirePolicy(action, actor, projectId, extra = {}) {
    if (!permits(authorize, { action, actor, projectId, ...extra })) unavailable();
  }

  function putBlob(bytes) {
    const blobId = digest(bytes);
    run('INSERT INTO ac_ws_blob SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM ac_ws_blob WHERE blob_id=?)', blobId, bytes, blobId);
    return blobId;
  }

  function putSnapshot(files) {
    const entries = [...files].sort(([a], [b]) => byName(a, b));
    validateTree(entries.map(([path]) => path));
    const snapshotId = objectId('snapshot', entries);
    run('INSERT INTO ac_ws_snapshot SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM ac_ws_snapshot WHERE snapshot_id=?)', snapshotId, json(entries), snapshotId);
    return snapshotId;
  }

  function readSnapshot(snapshotId, path) {
    const blobId = manifest(snapshotId).get(path);
    if (blobId === undefined) return null;
    const row = get('SELECT content FROM ac_ws_blob WHERE blob_id=?', blobId);
    return { path, blobId, content: Buffer.from(row.content) };
  }

  function assignmentOf(row) {
    return Object.freeze({
      assignmentId: row.assignment_id, projectId: row.project_id, baseCommitId: row.base_commit_id,
      taskId: row.task_id, attemptId: row.attempt_id, agentId: row.agent_id, fence: row.fence,
      assignedBy: row.assigned_by,
      readPaths: Object.freeze(JSON.parse(row.read_json)), writePaths: Object.freeze(JSON.parse(row.write_json)),
    });
  }

  function currentFence(assignment, patchId) {
    const { projectId, assignmentId, taskId, attemptId, agentId, fence } = assignment;
    if (!isFenceCurrent) unavailable();
    let result;
    try { result = isFenceCurrent(Object.freeze({ projectId, assignmentId, taskId, attemptId, agentId, fence, patchId })); }
    catch { fail('FENCE_UNAVAILABLE', 'Workspace lease authority could not be reached'); }
    if (types.isPromise(result)) result.catch(() => {});
    if (typeof result !== 'boolean') fail('FENCE_UNAVAILABLE', 'Workspace lease authority must return a synchronous boolean');
    return result;
  }

  function requireFence(assignment) {
    if (!currentFence(assignment)) fail('STALE_FENCE', 'Workspace assignment lease is no longer current');
  }

  function ownedAssignment(actor, assignmentId) {
    const row = get(`SELECT a.*, w.revision, r.snapshot_id, w.submitted_patch_id
      FROM ac_ws_assignment a JOIN ac_ws_working w USING (assignment_id)
      JOIN ac_ws_work_revision r ON r.assignment_id=w.assignment_id AND r.revision=w.revision
      WHERE a.assignment_id=?`, assignmentId);
    if (!row) unavailable();
    const assignment = assignmentOf(row);
    if (actor.agentId !== assignment.agentId || actor.taskId !== assignment.taskId ||
        actor.attemptId !== assignment.attemptId || actor.fence !== assignment.fence) unavailable();
    return { row, assignment };
  }

  function authorizeAssignment(action, actor, assignment, paths, write = false) {
    const allowed = write ? assignment.writePaths : assignment.readPaths;
    if (paths.some(path => !allowed.some(scope => includesPath(scope, path)))) unavailable();
    requirePolicy(action, actor, assignment.projectId, { assignment, paths: Object.freeze(paths) });
    requireFence(assignment);
  }

  function patchOf(row) {
    return Object.freeze({
      patchId: row.patch_id, assignment: assignmentOf(row), baseCommitId: row.base_commit_id,
      baseSnapshotId: row.base_snapshot_id, snapshotId: row.snapshot_id, workingRevision: row.working_revision,
      changes: Object.freeze(JSON.parse(row.changes_json).map(change => Object.freeze(change))),
      sequence: row.sequence, status: row.status, resolvedBy: row.resolved_by,
      resolutionCommitId: row.resolution_commit_id, reason: row.reason,
    });
  }

  function loadPatch(projectId, patchId) {
    const row = get(`SELECT a.*, p.*, q.sequence, q.status, q.resolved_by, q.resolution_commit_id, q.reason,
      c.snapshot_id AS base_snapshot_id FROM ac_ws_patch p JOIN ac_ws_assignment a USING (assignment_id)
      JOIN ac_ws_queue q USING (patch_id) JOIN ac_ws_project_commit c ON c.commit_id=a.base_commit_id
      WHERE a.project_id=? AND p.patch_id=?`, projectId, patchId);
    if (!row) unavailable();
    return patchOf(row);
  }

  function nextPatchId(projectId) {
    return get(`SELECT patch_id FROM ac_ws_queue WHERE project_id=? AND status='queued' ORDER BY sequence LIMIT 1`, projectId)?.patch_id;
  }

  function resolve(patch, actor, status, resolutionCommitId, reason = null) {
    const result = run(`UPDATE ac_ws_queue SET status=?, resolved_by=?, resolution_commit_id=?, reason=?
      WHERE patch_id=? AND status='queued'`, status, actor.agentId, resolutionCommitId, reason, patch.patchId);
    if (result.changes !== 1) fail('QUEUE_STATE', 'Patch is no longer queued');
    return { status, patchId: patch.patchId, baseCommitId: patch.baseCommitId, resolutionCommitId };
  }

  function checkQueue(patch, actor) {
    if (patch.status !== 'queued') fail('QUEUE_STATE', 'Patch is no longer queued');
    const projectId = patch.assignment.projectId;
    if (nextPatchId(projectId) !== patch.patchId) fail('QUEUE_ORDER', 'An earlier patch must be resolved first');
    const head = projectHead(projectId);
    if (!currentFence(patch.assignment, patch.patchId)) return resolve(patch, actor, 'stale_fence', head);
    if (head !== patch.baseCommitId) return resolve(patch, actor, 'conflict', head);
    return null;
  }

  function authorizePatch(action, actor, projectId, patch, extra = {}) {
    const paths = Object.freeze(patch.changes.map(change => change.path));
    requirePolicy(action, actor, projectId, { assignment: patch.assignment, patch, paths, ...extra });
  }

  return Object.freeze({
    initializeProject: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const files = fileInputs(args.files, MAX_FILES, false);
      const paths = Object.freeze(files.map(([path]) => path));
      requirePolicy('initializeProject', actor, projectId, { paths });
      if (projectHead(projectId)) fail('ALREADY_EXISTS', 'Project has already been initialized');
      const snapshotId = putSnapshot(files.map(([path, content]) => [path, putBlob(content)]));
      const commitId = objectId('commit', [projectId, null, snapshotId, null, null, actor.agentId]);
      run(`INSERT INTO ac_ws_project_commit (commit_id, project_id, snapshot_id, created_by) VALUES (?,?,?,?)`, commitId, projectId, snapshotId, actor.agentId);
      run('INSERT INTO ac_ws_project VALUES (?,?)', projectId, commitId);
      return commitFrom(commit(commitId));
    }),

    getHead: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      requirePolicy('getHead', actor, projectId);
      const head = projectHead(projectId);
      if (!head) unavailable();
      return commitFrom(commit(head));
    }),

    getCommit: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const row = commit(id(args.commitId, 'commit ID', HASH));
      if (!row || row.project_id !== projectId) unavailable();
      const record = Object.freeze(commitFrom(row));
      requirePolicy('getCommit', actor, projectId, { commit: record });
      return record;
    }),

    assignWork: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const assignmentId = id(args.assignmentId, 'assignment ID');
      const baseCommitId = id(args.baseCommitId, 'baseline commit ID', HASH);
      const taskId = id(args.taskId, 'task ID');
      const attemptId = id(args.attemptId, 'attempt ID');
      const agentId = id(args.agentId, 'assigned agent ID');
      const fence = number(args.fence, 'fence', 1);
      const readPaths = Object.freeze(scopes(args.readPaths));
      const writePaths = Object.freeze(scopes(args.writePaths));
      if (writePaths.some(path => !readPaths.some(scope => includesPath(scope, path)))) invalid('write scopes outside read scopes');
      const assignment = Object.freeze({ projectId, assignmentId, baseCommitId, taskId, attemptId, agentId, fence, readPaths, writePaths, assignedBy: actor.agentId });
      requirePolicy('assignWork', actor, projectId, { assignment, paths: Object.freeze([...new Set([...readPaths, ...writePaths])]) });
      const head = projectHead(projectId);
      if (!head) unavailable();
      if (head !== baseCommitId) fail('CONFLICT', 'Project baseline has changed');
      requireFence(assignment);
      if (get('SELECT 1 FROM ac_ws_assignment WHERE assignment_id=?', assignmentId)) fail('ALREADY_EXISTS', 'Work assignment already exists');
      run('INSERT INTO ac_ws_assignment VALUES (?,?,?,?,?,?,?,?,?,?)', assignmentId, projectId, baseCommitId,
        taskId, attemptId, agentId, fence, json(readPaths), json(writePaths), actor.agentId);
      run('INSERT INTO ac_ws_work_revision VALUES (?,0,?)', assignmentId, commit(head).snapshot_id);
      run('INSERT INTO ac_ws_working VALUES (?,0,NULL)', assignmentId);
      return { ...assignment, revision: 0 };
    }),

    readFile: operation((actor, args) => {
      const assignmentId = id(args.assignmentId, 'assignment ID');
      const path = normalizeWorkspacePath(args.path);
      const { row, assignment } = ownedAssignment(actor, assignmentId);
      authorizeAssignment('readFile', actor, assignment, [path]);
      return { revision: row.revision, file: readSnapshot(row.snapshot_id, path) };
    }),

    writeFiles: operation((actor, args) => {
      const assignmentId = id(args.assignmentId, 'assignment ID');
      const revision = number(args.expectedRevision, 'expected revision');
      const changes = fileInputs(args.changes, MAX_CHANGES, true);
      if (!changes.length) invalid('empty change list');
      const { row, assignment } = ownedAssignment(actor, assignmentId);
      authorizeAssignment('writeFiles', actor, assignment, changes.map(([path]) => path), true);
      if (row.submitted_patch_id) fail('SUBMITTED', 'Work assignment already has a patch');
      if (row.revision !== revision || revision === Number.MAX_SAFE_INTEGER) fail('CONFLICT', 'Working revision has changed or is exhausted');
      const files = manifest(row.snapshot_id);
      for (const [path, content] of changes) {
        if (content === null) files.delete(path);
        else files.set(path, putBlob(content));
      }
      const snapshotId = putSnapshot(files);
      if (row.snapshot_id === snapshotId) return { revision };
      run('INSERT INTO ac_ws_work_revision VALUES (?,?,?)', assignmentId, revision + 1, snapshotId);
      const changed = run(`UPDATE ac_ws_working SET revision=revision+1
        WHERE assignment_id=? AND revision=? AND submitted_patch_id IS NULL`, assignmentId, revision);
      if (changed.changes !== 1) fail('CONFLICT', 'Working revision has changed');
      return { revision: revision + 1 };
    }),

    submitPatch: operation((actor, args) => {
      const assignmentId = id(args.assignmentId, 'assignment ID');
      const revision = number(args.expectedRevision, 'expected revision');
      const { row, assignment } = ownedAssignment(actor, assignmentId);
      const baseSnapshotId = commit(assignment.baseCommitId).snapshot_id;
      const baseline = manifest(baseSnapshotId);
      const working = manifest(row.snapshot_id);
      const paths = [...new Set([...baseline.keys(), ...working.keys()])].sort(byName);
      const changes = paths.filter(path => baseline.get(path) !== working.get(path)).map(path => ({
        path, beforeBlobId: baseline.get(path) ?? null, afterBlobId: working.get(path) ?? null,
      }));
      authorizeAssignment('submitPatch', actor, assignment, changes.map(change => change.path), true);
      if (row.revision !== revision) fail('CONFLICT', 'Working revision has changed');
      if (!changes.length) fail('EMPTY_PATCH', 'Workspace has no changes from the baseline');
      if (row.submitted_patch_id) return loadPatch(assignment.projectId, row.submitted_patch_id);
      const patchId = objectId('patch', [assignment, baseSnapshotId, row.snapshot_id, revision, changes]);
      run('INSERT INTO ac_ws_patch VALUES (?,?,?,?,?)', patchId, assignmentId, row.snapshot_id, json(changes), revision);
      run('INSERT INTO ac_ws_queue (patch_id, project_id) VALUES (?,?)', patchId, assignment.projectId);
      const updated = run('UPDATE ac_ws_working SET submitted_patch_id=? WHERE assignment_id=? AND revision=? AND submitted_patch_id IS NULL', patchId, assignmentId, revision);
      if (updated.changes !== 1) fail('CONFLICT', 'Working revision has changed');
      return loadPatch(assignment.projectId, patchId);
    }),

    getPatch: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      authorizePatch('getPatch', actor, projectId, patch);
      return patch;
    }),

    prepareMerge: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patchId = nextPatchId(projectId);
      if (!patchId) {
        requirePolicy('prepareMerge', actor, projectId);
        if (!projectHead(projectId)) unavailable();
        return { status: 'empty' };
      }
      const patch = loadPatch(projectId, patchId);
      authorizePatch('prepareMerge', actor, projectId, patch);
      const rejected = checkQueue(patch, actor);
      return rejected ?? { status: 'ready', patchId, baseCommitId: patch.baseCommitId, snapshotId: patch.snapshotId };
    }),

    readMergeFile: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const path = normalizeWorkspacePath(args.path);
      requirePolicy('readMergeFile', actor, projectId, { assignment: patch.assignment, patch, paths: Object.freeze([path]) });
      return { snapshotId: patch.snapshotId, file: readSnapshot(patch.snapshotId, path) };
    }),

    recordVerification: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const snapshotId = id(args.snapshotId, 'snapshot ID', HASH);
      const outcome = args.outcome;
      if (outcome !== 'passed' && outcome !== 'failed') invalid('verification outcome');
      const evidenceRef = text(args.evidenceRef, 'verification evidence reference');
      const commitId = args.commitId === undefined ? null : id(args.commitId, 'verified commit ID', HASH);
      const claim = Object.freeze({ patchId: patch.patchId, snapshotId, commitId, outcome, evidenceRef, verifiedBy: actor.agentId });
      authorizePatch('recordVerification', actor, projectId, patch, { verification: claim });
      if (actor.agentId === patch.assignment.agentId) unavailable();
      if (snapshotId !== patch.snapshotId) fail('VERIFICATION_MISMATCH', 'Verification must target the exact patch snapshot');
      const verificationId = objectId('verification', claim);
      const recorded = verification(verificationId);
      if (recorded) return evidenceFrom(recorded);
      if (commitId === null) {
        const rejected = checkQueue(patch, actor);
        if (rejected) return rejected;
      } else if (patch.status !== 'merged' || patch.resolutionCommitId !== commitId) {
        fail('VERIFICATION_MISMATCH', 'Post-merge verification must target the exact merged commit');
      }
      run('INSERT INTO ac_ws_verification VALUES (?,?,?,?,?,?,?)', verificationId, patch.patchId,
        snapshotId, commitId, outcome, evidenceRef, actor.agentId);
      return evidenceFrom(verification(verificationId));
    }),

    mergePatch: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const verificationId = id(args.verificationId, 'verification ID', HASH);
      const row = verification(verificationId);
      const evidence = row?.patch_id === patch.patchId ? Object.freeze(evidenceFrom(row)) : null;
      authorizePatch('mergePatch', actor, projectId, patch, { verification: evidence });
      if (actor.agentId === patch.assignment.agentId) unavailable();
      if (patch.status === 'merged') {
        const savedCommit = commit(patch.resolutionCommitId);
        if (savedCommit.verification_id === verificationId) return { status: 'merged', ...commitFrom(savedCommit) };
      }
      const rejected = checkQueue(patch, actor);
      if (rejected) return rejected;
      if (!evidence || evidence.phase !== 'pre_merge' || evidence.snapshotId !== patch.snapshotId || evidence.outcome !== 'passed') {
        fail('VERIFICATION_REQUIRED', 'A passing verification of this patch candidate is required');
      }
      const commitId = objectId('commit', [projectId, patch.baseCommitId, patch.snapshotId, patch.patchId, verificationId, actor.agentId]);
      run('INSERT INTO ac_ws_project_commit VALUES (?,?,?,?,?,?,?)', commitId, projectId, patch.baseCommitId,
        patch.snapshotId, patch.patchId, verificationId, actor.agentId);
      const advanced = run('UPDATE ac_ws_project SET head_commit_id=? WHERE project_id=? AND head_commit_id=?', commitId, projectId, patch.baseCommitId);
      if (advanced.changes !== 1) fail('CONFLICT', 'Project baseline has changed');
      resolve(patch, actor, 'merged', commitId);
      return { status: 'merged', ...commitFrom(commit(commitId)) };
    }),

    discardPatch: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const reason = text(args.reason, 'discard reason');
      authorizePatch('discardPatch', actor, projectId, patch, { reason });
      return resolve(patch, actor, 'discarded', projectHead(projectId), reason);
    }),

    acceptVerification: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const verificationId = id(args.verificationId, 'verification ID', HASH);
      const row = verification(verificationId);
      const evidence = row?.patch_id === patch.patchId ? Object.freeze(evidenceFrom(row)) : null;
      authorizePatch('acceptVerification', actor, projectId, patch, { verification: evidence });
      if (actor.agentId === patch.assignment.agentId) unavailable();
      if (!evidence || patch.status !== 'merged' || evidence.snapshotId !== patch.snapshotId || evidence.outcome !== 'passed' ||
          evidence.phase !== 'post_merge' || patch.resolutionCommitId !== evidence.commitId) {
        fail('VERIFICATION_REQUIRED', 'Acceptance requires a passing verification of the merged commit');
      }
      let acceptance = get('SELECT * FROM ac_ws_acceptance WHERE verification_id=?', verificationId);
      if (!acceptance) {
        const acceptanceId = objectId('acceptance', [verificationId, actor.agentId]);
        run('INSERT INTO ac_ws_acceptance VALUES (?,?,?)', acceptanceId, verificationId, actor.agentId);
        acceptance = { acceptance_id: acceptanceId, accepted_by: actor.agentId };
      }
      return { ...evidence, acceptanceId: acceptance.acceptance_id, acceptedBy: acceptance.accepted_by };
    }),

    getVerification: operation((actor, args) => {
      const projectId = id(args.projectId, 'project ID');
      const patch = loadPatch(projectId, id(args.patchId, 'patch ID', HASH));
      const row = verification(id(args.verificationId, 'verification ID', HASH));
      if (!row || row.patch_id !== patch.patchId) unavailable();
      const evidence = Object.freeze(evidenceFrom(row));
      authorizePatch('getVerification', actor, projectId, patch, { verification: evidence });
      const record = get('SELECT * FROM ac_ws_acceptance WHERE verification_id=?', evidence.verificationId);
      const acceptance = record ? { acceptanceId: record.acceptance_id, acceptedBy: record.accepted_by } : null;
      return { verification: evidence, acceptance };
    }),
  });
}
