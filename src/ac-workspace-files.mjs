import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, mkdirSync, mkdtempSync,
  openSync, opendirSync, readSync, writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { normalizeWorkspacePath, WorkspaceError } from './ac-workspaces.mjs';

const MAX_FILES = 512;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_CHECKOUT_BYTES = 32 * 1024 * 1024;
const MAX_OPEN_CHECKOUTS = 128;
// Linux O_PATH opens an inode handle without opening a special device for I/O.
const O_PATH = constants.O_PATH ?? 0o10000000;
const DIRECTORY = O_PATH | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const FILE_CREATE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const fsPath = fd => `/proc/self/fd/${fd}`;
const childPath = (fd, name) => `${fsPath(fd)}/${name}`;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const identityKeys = ['agentId', 'taskId', 'attemptId', 'fence'];

function fail(code, message) { throw new WorkspaceError(code, message); }
const conflict = () => fail('CONFLICT', 'Logical workspace changed since checkout');
const unsafe = () => fail('UNSAFE_PATH', 'Workspace path has an unsafe filesystem type or identity');
const drift = () => fail('FILES_CHANGED', 'Checkout changed while files were being collected');
const stat = fd => fstatSync(fd, { bigint: true });
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino;
const unchanged = (a, b) => sameInode(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const io = operation => {
  try { return operation(); }
  catch (error) {
    if (error instanceof WorkspaceError) throw error;
    if (['ELOOP', 'ENOTDIR', 'EISDIR'].includes(error.code)) unsafe();
    if (error.code === 'ENOENT') drift();
    fail('WORKSPACE_IO', 'Could not access the local checkout');
  }
};

function withFd(path, flags, operation, mode) {
  const fd = openSync(path, flags, mode);
  try { return operation(fd); }
  finally { closeSync(fd); }
}

function withRoot(path, operation) {
  // Open each component separately to avoid traversing a symlink in the configured path.
  const components = path.slice(1).split('/');
  function walk(fd, index) {
    return index === components.length ? operation(fd) :
      withFd(childPath(fd, components[index]), DIRECTORY, next => walk(next, index + 1));
  }
  return withFd('/', DIRECTORY, fd => walk(fd, 0));
}

function privateDirectory(meta, uid, device = meta.dev) {
  if (!meta.isDirectory() || meta.uid !== uid || meta.dev !== device || (meta.mode & 0o077n) !== 0n) unsafe();
}

function planFiles(specs) {
  if (!Array.isArray(specs) || specs.length === 0 || specs.length > MAX_FILES) {
    fail('INVALID', 'Expected a bounded list of exact checkout files');
  }
  const entries = [];
  const tree = { children: new Map() };
  for (const spec of specs) {
    const path = normalizeWorkspacePath(spec?.path);
    if (spec.writable !== undefined && typeof spec.writable !== 'boolean') fail('INVALID', 'writable must be a boolean');
    const entry = { path, writable: spec.writable === true, baseline: null };
    const parts = path.split('/');
    let parent = tree;
    for (const [index, part] of parts.entries()) {
      const key = part.toLowerCase();
      const isFile = index === parts.length - 1;
      let child = parent.children.get(key);
      if (child && (child.name !== part || isFile || child.entry)) {
        fail('PATH_CONFLICT', 'Checkout contains a duplicate, case-folded or file/directory path conflict');
      }
      if (!child) {
        child = isFile ? { name: part, entry } : { name: part, children: new Map() };
        parent.children.set(key, child);
      }
      parent = child;
    }
    entries.push(entry);
  }
  return { tree, entries };
}

function boundedTotal(current, increment) {
  if (increment > MAX_FILE_BYTES || current + increment > MAX_CHECKOUT_BYTES) {
    fail('CHECKOUT_LIMIT', 'Checkout exceeds the file or aggregate byte limit');
  }
  return current + increment;
}

function createTree(fd, node, uid, device, baseline) {
  for (const child of node.children.values()) {
    const path = childPath(fd, child.name);
    if (child.entry) {
      const contents = baseline.get(child.entry.path);
      if (contents === null) continue;
      const mode = child.entry.writable ? 0o600 : 0o400;
      withFd(path, FILE_CREATE, fileFd => {
        writeFileSync(fileFd, contents);
        fchmodSync(fileFd, mode);
      }, mode);
    } else {
      mkdirSync(path, { mode: 0o700 });
      withFd(path, DIRECTORY, dirFd => {
        privateDirectory(stat(dirFd), uid, device);
        createTree(dirFd, child, uid, device, baseline);
      });
    }
  }
}

function readFileBounded(parentFd, name, uid, device, budget) {
  return withFd(childPath(parentFd, name), O_PATH | constants.O_NOFOLLOW, handle => {
    const before = stat(handle);
    if (!before.isFile() || before.dev !== device || before.uid !== uid || before.nlink !== 1n) unsafe();
    const size = Number(before.size);
    budget.total = boundedTotal(budget.total, size);
    return withFd(fsPath(handle), constants.O_RDONLY | constants.O_NONBLOCK, fileFd => {
      const opened = stat(fileFd);
      if (!unchanged(before, opened) || opened.nlink !== 1n) drift();
      const contents = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const count = readSync(fileFd, contents, offset, size - offset, offset);
        if (count === 0) drift();
        offset += count;
      }
      const end = stat(fileFd);
      if (!unchanged(before, end) || end.size !== before.size || end.nlink !== 1n) drift();
      return contents;
    });
  });
}

function collectTree(fd, node, uid, device, budget, results) {
  const before = stat(fd);
  privateDirectory(before, uid, device);
  const directory = opendirSync(fsPath(fd), { bufferSize: 16 });
  const visited = new Set();
  try {
    for (let item; (item = directory.readSync()) !== null;) {
      const child = node.children.get(item.name.toLowerCase());
      if (!child || child.name !== item.name || visited.has(item.name)) {
        fail('OUT_OF_SCOPE', 'Checkout contains an unlisted path');
      }
      visited.add(item.name);
      if (child.entry) {
        results.set(child.entry.path, readFileBounded(fd, child.name, uid, device, budget));
      } else {
        withFd(childPath(fd, child.name), DIRECTORY, childFd => collectTree(childFd, child, uid, device, budget, results));
      }
    }
  } finally { directory.closeSync(); }
  if (!unchanged(before, stat(fd))) drift();
}

/**
 * Trusted Linux host adapter. Supply a dedicated, private scratch root owned by the service uid.
 * Each checkout tracks an exact set of paths and a logical revision in memory. The caller owns
 * process lifecycle, work-directory permissions and retention of materialized directories.
 * Use a separate OS sandbox for untrusted executables and stop writers before collecting.
 * Descriptor-relative opens reject symlink traversal and pin opened inodes. Directory/metadata
 * checks detect common concurrent mutations. They cannot freeze a hostile concurrent filesystem
 * or enforce containment against an adversary that can rename/mount directories as the host uid.
 */
export function createWorkspaceFilesBridge(workspaces, { scratchRoot } = {}) {
  if (process.platform !== 'linux') fail('UNSUPPORTED_PLATFORM', 'Workspace files bridge requires Linux procfs and no-follow opens');
  if (typeof workspaces?.readFile !== 'function' || typeof workspaces?.writeFiles !== 'function' ||
      typeof scratchRoot !== 'string' || !isAbsolute(scratchRoot) || scratchRoot === '/' || resolve(scratchRoot) !== scratchRoot ||
      /[\u0000-\u001f\u007f]/.test(scratchRoot)) fail('INVALID', 'Expected a logical workspace service and an absolute private scratch root');

  const uid = BigInt(process.geteuid());
  const rootMeta = io(() => withRoot(scratchRoot, fd => {
    const meta = stat(fd);
    privateDirectory(meta, uid);
    return meta;
  }));
  const checkouts = new Map();

  function openRoot(operation) {
    return io(() => withRoot(scratchRoot, fd => {
      const meta = stat(fd);
      privateDirectory(meta, uid);
      if (!sameInode(meta, rootMeta)) unsafe();
      return operation(fd);
    }));
  }

  function readLogical(actor, assignmentId, path, revision) {
    const result = workspaces.readFile(actor, { assignmentId, path });
    if (result.revision !== revision) conflict();
    if (result.file === null) return null;
    const { content, blobId } = result.file;
    if (result.file.path !== path || !Buffer.isBuffer(content) || digest(content) !== blobId) {
      fail('INTEGRITY', 'Logical workspace file content failed verification');
    }
    return content;
  }

  function ownedCheckout(actor, checkoutId) {
    const checkout = checkouts.get(checkoutId);
    if (!checkout || !identityKeys.every(key => actor?.[key] === checkout.actor[key])) {
      fail('DENIED', 'Workspace checkout is unavailable');
    }
    return checkout;
  }

  return Object.freeze({
    materialize(actor, { assignmentId, expectedRevision, files }) {
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('INVALID', 'Expected an exact logical revision');
      if (checkouts.size >= MAX_OPEN_CHECKOUTS) fail('CHECKOUT_LIMIT', 'Too many open workspace checkouts');
      const { tree, entries } = planFiles(files);
      const baseline = new Map();
      const writable = [];
      let bytes = 0;
      for (const entry of entries) {
        const content = readLogical(actor, assignmentId, entry.path, expectedRevision);
        if (content !== null) {
          bytes = boundedTotal(bytes, content.byteLength);
          entry.baseline = digest(content);
        }
        baseline.set(entry.path, content);
        if (entry.writable) writable.push({ path: entry.path, content });
      }
      if (writable.length) {
        // A CAS of the original bytes verifies exact write scope without a new logical revision.
        if (workspaces.writeFiles(actor, { assignmentId, expectedRevision, changes: writable }).revision !== expectedRevision) conflict();
      }
      const { name, meta } = openRoot(fd => {
        const name = basename(mkdtempSync(childPath(fd, 'ac-work-')));
        const meta = withFd(childPath(fd, name), DIRECTORY, checkoutFd => {
          const meta = stat(checkoutFd);
          privateDirectory(meta, uid, rootMeta.dev);
          createTree(checkoutFd, tree, uid, rootMeta.dev, baseline);
          return meta;
        });
        return { name, meta };
      });
      const checkoutId = randomUUID();
      checkouts.set(checkoutId, { actor: Object.fromEntries(identityKeys.map(key => [key, actor[key]])),
        assignmentId, revision: expectedRevision, entries, tree, name, meta });
      return Object.freeze({ checkoutId, assignmentId, revision: expectedRevision, directory: join(scratchRoot, name) });
    },

    collect(actor, { checkoutId }) {
      const checkout = ownedCheckout(actor, checkoutId);
      const { assignmentId, revision: expectedRevision, entries, tree, name, meta } = checkout;
      // Recheck live policy and logical content before accessing the local copy.
      for (const { path, baseline } of entries) {
        const contents = readLogical(actor, assignmentId, path, expectedRevision);
        if ((contents === null ? null : digest(contents)) !== baseline) conflict();
      }
      const results = new Map();
      openRoot(fd => withFd(childPath(fd, name), DIRECTORY, checkoutFd => {
        if (!sameInode(meta, stat(checkoutFd))) unsafe();
        collectTree(checkoutFd, tree, uid, rootMeta.dev, { total: 0 }, results);
      }));
      const changes = [];
      const patch = [];
      for (const { path, baseline, writable } of entries) {
        const content = results.get(path) ?? null;
        if ((content === null ? null : digest(content)) === baseline) continue;
        if (!writable) fail('READ_ONLY_PATH', 'A read-only checkout file was changed');
        changes.push({ path, content });
        patch.push(Object.freeze({ path, kind: content === null ? 'deleted' : baseline === null ? 'added' : 'modified' }));
      }
      const revision = changes.length ? workspaces.writeFiles(actor, { assignmentId, expectedRevision, changes }).revision : expectedRevision;
      checkouts.delete(checkoutId);
      return Object.freeze({ assignmentId, revision, changes: Object.freeze(patch) });
    },

    forgetCheckout(actor, { checkoutId }) {
      ownedCheckout(actor, checkoutId);
      checkouts.delete(checkoutId);
    },
  });
}
