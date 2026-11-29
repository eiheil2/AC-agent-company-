import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { closeSync, constants, fstatSync, openSync, opendirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { isPromise, isProxy } from 'node:util/types';

const DEFAULT_BWRAP = '/usr/bin/bwrap';
const O_PATH = constants.O_PATH ?? 0o10000000;
const DIRECTORY = O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const MAX_ENTRIES = 2_048;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_TREE_DEPTH = 32;
const MAX_COMMANDS = 32;
const MAX_RUNNING = 8;
const MAX_STATUS_BYTES = 8_192;
const namespaceNames = ['net', 'pid', 'mnt', 'ipc', 'uts'];
const isAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const fdPath = fd => `/proc/self/fd/${fd}`;
const stat = fd => fstatSync(fd, { bigint: true });
const sameInode = (left, right) => left.dev === right.dev && left.ino === right.ino;
const sameExecutable = (left, right) => sameInode(left, right) && left.size === right.size &&
  left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;

export class IsolatedRunnerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'IsolatedRunnerError';
    this.code = code;
  }
}

function fail(code, message) { throw new IsolatedRunnerError(code, message); }
function unsafeWorkspace() { fail('UNSAFE_WORKSPACE', 'Checkout path or contents do not satisfy isolation requirements'); }
function unavailable() { fail('ISOLATION_UNAVAILABLE', 'Bubblewrap could not verify an isolated command exit'); }

function record(value, allowed) {
  if (!value || typeof value !== 'object' || isProxy(value)) fail('INVALID', 'Expected a plain options record');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) fail('INVALID', 'Expected a plain options record');
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!allowed.includes(key) || !descriptor || !Object.hasOwn(descriptor, 'value')) fail('INVALID', 'Unsupported options field');
    result[key] = descriptor.value;
  }
  return result;
}

function absolutePath(value) {
  if (typeof value !== 'string' || value.length > 4_096 || !value.isWellFormed() || !isAbsolute(value) ||
      value === '/' || resolve(value) !== value || /[\u0000-\u001f\u007f]/u.test(value)) fail('INVALID', 'Expected a canonical absolute path');
  return value;
}

function bound(value, maximum, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('INVALID', `Invalid ${name}`);
  return value;
}

function commandIdMatches(id) { return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u.test(id); }

function withOpen(path, flags, run) {
  const fd = openSync(path, flags);
  try { return run(fd); }
  finally { closeSync(fd); }
}

function withRoot(path, run) {
  const components = path.slice(1).split('/');
  function descend(fd, index) {
    if (index === components.length) return run(fd);
    return withOpen(`${fdPath(fd)}/${components[index]}`, DIRECTORY, next => descend(next, index + 1));
  }
  return withOpen('/', DIRECTORY, fd => descend(fd, 0));
}

function workspaceIO(run) {
  try { return run(); }
  catch (error) {
    if (error instanceof IsolatedRunnerError) throw error;
    unsafeWorkspace();
  }
}

function privateDirectory(info, uid) {
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o7077n) !== 0n) unsafeWorkspace();
}

function mountId(fd) {
  const id = /^mnt_id:\s*(\d+)$/mu.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1];
  if (!id) unsafeWorkspace();
  return id;
}

function validateTree(fd, uid, mount, budget, depth = 0) {
  if (depth > MAX_TREE_DEPTH) fail('CHECKOUT_LIMIT', 'Checkout exceeds the isolation scan depth');
  const before = stat(fd);
  privateDirectory(before, uid);
  if (mountId(fd) !== mount) unsafeWorkspace();
  const directory = opendirSync(fdPath(fd), { bufferSize: 16 });
  try {
    let entry;
    while ((entry = directory.readSync()) !== null) {
      if (++budget.entries > MAX_ENTRIES) fail('CHECKOUT_LIMIT', 'Checkout exceeds the isolation scan size');
      withOpen(`${fdPath(fd)}/${entry.name}`, O_PATH | constants.O_NOFOLLOW, childFd => {
        const info = stat(childFd);
        if (info.isDirectory()) {
          validateTree(childFd, uid, mount, budget, depth + 1);
          return;
        }
        if (!info.isFile() || info.uid !== uid || info.nlink !== 1n || (info.mode & 0o7022n) !== 0n || mountId(childFd) !== mount) unsafeWorkspace();
        budget.bytes += Number(info.size);
        if (budget.bytes > MAX_TREE_BYTES) fail('CHECKOUT_LIMIT', 'Checkout exceeds the isolation scan size');
      });
    }
  } finally { directory.closeSync(); }
  const after = stat(fd);
  if (before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs) unsafeWorkspace();
}

function executableMetadata(path) {
  const info = statSync(path, { bigint: true });
  if (!info.isFile() || info.uid !== 0n || (info.mode & 0o7022n) !== 0n || (info.mode & 0o111n) === 0n) unavailable();
  return info;
}

function loadCommands(specs) {
  if (!Array.isArray(specs) || specs.length > MAX_COMMANDS) fail('INVALID', 'Expected a bounded command list');
  const commands = new Map();
  for (const spec of specs) {
    const { id, executable, args } = record(spec, ['id', 'executable', 'args']);
    if (!commandIdMatches(id) || commands.has(id) || !Array.isArray(args) || args.length > 32) fail('INVALID', 'Invalid approved command');
    absolutePath(executable);
    const name = basename(executable);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/u.test(name)) fail('INVALID', 'Invalid executable name');
    const argv = [...args];
    if (argv.some(arg => typeof arg !== 'string' || !arg.isWellFormed() || arg.includes('\0') || Buffer.byteLength(arg) > 8_192) ||
        argv.reduce((total, arg) => total + Buffer.byteLength(arg), 0) > 32_768) fail('INVALID', 'Invalid approved arguments');
    let canonical;
    let metadata;
    try {
      canonical = realpathSync(executable);
      metadata = executableMetadata(canonical);
    } catch { unavailable(); }
    commands.set(id, { command: Object.freeze({ id, executable, args: Object.freeze(argv) }), name, canonical, metadata });
  }
  return commands;
}

function currentNamespaces() {
  return Object.fromEntries(namespaceNames.map(name => [name, statSync(`/proc/self/ns/${name}`).ino]));
}

function verifyExit(statusOutput, exitCode, hostNamespaces) {
  if (!Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255) unavailable();
  try {
    const lines = statusOutput.trim().split('\n');
    if (lines.length !== 2) unavailable();
    const namespaces = JSON.parse(lines[0]);
    const status = JSON.parse(lines[1]);
    if (!Number.isSafeInteger(namespaces['child-pid']) || namespaces['child-pid'] <= 0 ||
        namespaceNames.some(name => !Number.isSafeInteger(namespaces[`${name}-namespace`]) ||
          namespaces[`${name}-namespace`] <= 0 || namespaces[`${name}-namespace`] === hostNamespaces[name]) ||
        status['exit-code'] !== exitCode) unavailable();
  } catch { unavailable(); }
}

// PID 1 observes the supervisor pipe and reaps the entire namespace on exit,
// including detached processes. The workload cannot inherit the pipe.
const namespaceSupervisor = `
  const { spawn } = require('node:child_process');
  const { constants } = require('node:os');
  const [timeout, executable, ...args] = process.argv.slice(1);
  const stop = () => process.exit(124);
  process.stdin.on('end', stop).on('error', stop).resume();
  setTimeout(stop, Number(timeout)).unref();
  process.stdin.once('data', () => {
    const workload = spawn(executable, args, { stdio: ['ignore', 'inherit', 'inherit'] });
    workload.once('error', () => process.exit(125));
    workload.once('exit', (code, signal) => process.exit(code ?? (128 + (constants.signals[signal] ?? 0))));
  });
`;

function spawnBubblewrap({ bubblewrap, workspaceFd, executableFd, supervisorFd, selected, signal, deadline, outputLimit }) {
  return new Promise((done, reject) => {
    const executable = `/run/ac-bin/${selected.name}`;
    let child;
    let hostNamespaces;
    try {
      hostNamespaces = currentNamespaces();
      child = spawn(bubblewrap, [
        '--unshare-all', '--unshare-user', '--unshare-net', '--disable-userns', '--cap-drop', 'ALL',
        '--die-with-parent', '--as-pid-1', '--new-session', '--clearenv', '--ro-bind', '/usr/bin', '/usr/bin',
        '--ro-bind', '/usr/lib', '/usr/lib', '--ro-bind-try', '/usr/lib64', '/usr/lib64',
        '--ro-bind-try', '/usr/lib32', '/usr/lib32', '--symlink', 'usr/bin', '/bin',
        '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib32', '/lib32',
        '--proc', '/proc', '--dev', '/dev', '--size', '16777216', '--tmpfs', '/tmp',
        '--ro-bind-fd', '3', '/work', '--ro-bind-fd', '5', executable,
        '--ro-bind-fd', '6', '/run/ac-supervisor/node', '--chdir', '/work',
        '--setenv', 'PATH', '/run/ac-bin:/usr/bin', '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp',
        '--setenv', 'LANG', 'C.UTF-8', '--json-status-fd', '4', '--', '/run/ac-supervisor/node', '-e', namespaceSupervisor,
        '--', String(Math.max(1, Math.ceil(deadline - performance.now()))), executable, ...selected.command.args,
      ], { cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe', workspaceFd, 'pipe', executableFd, supervisorFd] });
    } catch { reject(new IsolatedRunnerError('ISOLATION_UNAVAILABLE', 'Bubblewrap could not be started')); return; }

    const stdout = [];
    const stderr = [];
    const status = [];
    let outputBytes = 0;
    let statusBytes = 0;
    let stopError;
    let watchdog;
    const stop = (code, message) => {
      if (stopError) return;
      stopError = new IsolatedRunnerError(code, message);
      // Closing stdin reaches PID 1 even if Bubblewrap has already forked.
      child.stdin.end();
      watchdog = setTimeout(() => child.kill('SIGKILL'), 1000);
    };
    const cancel = () => stop('CANCELLED', 'Isolated execution was cancelled');
    const remaining = Math.max(0, deadline - performance.now());
    const timer = setTimeout(() => stop('TIMEOUT', 'Isolated execution exceeded its deadline'), remaining);
    const listener = signal && addAbortListener(signal, cancel);
    const collect = target => chunk => {
      if (stopError) return;
      outputBytes += chunk.length;
      if (outputBytes > outputLimit) stop('OUTPUT_LIMIT', 'Isolated command exceeded its output limit');
      else target.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdio[4].on('data', chunk => {
      if (stopError) return;
      statusBytes += chunk.length;
      if (statusBytes > MAX_STATUS_BYTES) stop('ISOLATION_UNAVAILABLE', 'Bubblewrap status exceeded its limit');
      else status.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.once('spawn', () => {
      if (!stopError && !(signal && isAborted.call(signal))) child.stdin.write(Buffer.from([1]));
      else if (!stopError) cancel();
    });
    child.on('error', () => stop('ISOLATION_UNAVAILABLE', 'Bubblewrap execution failed'));
    child.once('close', exitCode => {
      clearTimeout(timer);
      clearTimeout(watchdog);
      child.stdin.destroy();
      listener?.[Symbol.dispose]();
      if (stopError) { reject(stopError); return; }
      if (performance.now() >= deadline) { reject(new IsolatedRunnerError('TIMEOUT', 'Isolated execution exceeded its deadline')); return; }
      try {
        verifyExit(Buffer.concat(status, statusBytes).toString('utf8'), exitCode, hostNamespaces);
        done(Object.freeze({ commandId: selected.command.id, exitCode,
          stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
      } catch (error) { reject(error); }
    });
  });
}

/**
 * Trusted Linux host API. The host selects commands and resolves a private, one-level
 * checkout for an authenticated lease or test approval. Only a synchronous authorization
 * decision permits a spawn. Use a service-controlled checkout without concurrent host
 * writers. The mounted checkout is read-only and the command gets a bounded writable /tmp.
 * This runner confines filesystem and network access. Host scheduling must enforce CPU,
 * memory and process quotas where untrusted code can exhaust shared resources.
 */
export function createIsolatedRunner({ enabled = false, workspaceRoot, commands = [], authorize,
  bubblewrapPath = DEFAULT_BWRAP, timeoutMs = 30_000, maxOutputBytes = 128 * 1024 } = {}) {
  if (typeof enabled !== 'boolean') fail('INVALID', 'enabled must be a boolean');
  if (!enabled) return Object.freeze({ async run() { fail('DISABLED', 'Isolated execution is disabled'); } });
  if (process.platform !== 'linux') unavailable();
  const root = absolutePath(workspaceRoot);
  const bubblewrap = absolutePath(bubblewrapPath);
  if (authorize !== undefined && typeof authorize !== 'function') fail('INVALID', 'authorize must be a synchronous function');
  bound(timeoutMs, 300_000, 'execution deadline');
  bound(maxOutputBytes, 1024 * 1024, 'output limit');
  const uid = BigInt(process.geteuid());
  const rootMeta = workspaceIO(() => withRoot(root, fd => {
    const info = stat(fd);
    privateDirectory(info, uid);
    return { info, mount: mountId(fd) };
  }));
  const approved = loadCommands(commands);
  const supervisor = realpathSync(process.execPath);
  const supervisorMeta = executableMetadata(supervisor);
  let active = 0;

  return Object.freeze({
    async run(input) {
      const { commandId, workspacePath, actor, signal } = record(input, ['commandId', 'workspacePath', 'actor', 'signal']);
      if (!commandIdMatches(commandId)) fail('INVALID', 'Invalid approved command ID');
      const selected = approved.get(commandId);
      if (!selected || !authorize) fail('DENIED', 'Isolated command is not authorized');
      const path = absolutePath(workspacePath);
      if (dirname(path) !== root) unsafeWorkspace();
      if (signal !== undefined) {
        let cancelled;
        try { cancelled = isAborted.call(signal); }
        catch { fail('INVALID', 'Expected an AbortSignal'); }
        if (cancelled) fail('CANCELLED', 'Isolated execution was cancelled');
      }
      if (active >= MAX_RUNNING) fail('BUSY', 'The isolated runner is at its concurrent process limit');
      const deadline = performance.now() + timeoutMs;
      const allowed = () => {
        try {
          const result = authorize(Object.freeze({ actor, workspacePath: path, command: selected.command }));
          if (isPromise(result)) Promise.prototype.catch.call(result, () => {});
          return result === true;
        } catch { return false; }
      };
      if (!allowed()) fail('DENIED', 'Isolated command is not authorized');
      active++;
      try {
        return await workspaceIO(() => withRoot(root, rootFd => {
          if (!sameInode(rootMeta.info, stat(rootFd)) || rootMeta.mount !== mountId(rootFd)) unsafeWorkspace();
          return withOpen(`${fdPath(rootFd)}/${basename(path)}`, DIRECTORY, workspaceFd => {
            validateTree(workspaceFd, uid, rootMeta.mount, { entries: 0, bytes: 0 });
            let fd;
            try {
              executableMetadata(bubblewrap);
              fd = openSync(selected.canonical, O_PATH | constants.O_NOFOLLOW);
              if (!sameExecutable(selected.metadata, stat(fd))) unavailable();
            } catch {
              if (fd !== undefined) closeSync(fd);
              unavailable();
            }
            try {
              // Recheck policy directly before spawn. A false, asynchronous, or throwing
              // decision cannot start the command, even after successful filesystem checks.
              if (signal && isAborted.call(signal)) fail('CANCELLED', 'Isolated execution was cancelled');
              if (performance.now() >= deadline) fail('TIMEOUT', 'Isolated execution exceeded its deadline');
              if (!allowed()) fail('DENIED', 'Isolated command is not authorized');
              if (signal && isAborted.call(signal)) fail('CANCELLED', 'Isolated execution was cancelled');
              if (performance.now() >= deadline) fail('TIMEOUT', 'Isolated execution exceeded its deadline');
              return withOpen(supervisor, O_PATH | constants.O_NOFOLLOW, supervisorFd => {
                if (!sameExecutable(supervisorMeta, stat(supervisorFd))) unavailable();
                return spawnBubblewrap({ bubblewrap, workspaceFd, executableFd: fd, supervisorFd, selected, signal,
                  deadline, outputLimit: maxOutputBytes });
              });
            } finally { closeSync(fd); }
          });
        }));
      } finally { active--; }
    },
  });
}
