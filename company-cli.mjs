#!/usr/bin/env node
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { createManagedCompany } from './src/ac-company.mjs';
import { checkControlDirectory, initializeLocalCompany } from './src/ac-local-setup.mjs';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleService } from './src/ac-console.mjs';
import { createLocalConsoleServer } from './src/ac-console-web.mjs';
import { createConsoleApprovalService } from './src/ac-console-approvals.mjs';
import { createContextUsageService } from './src/ac-context-usage.mjs';
import { createActionService } from './src/ac-actions.mjs';
import { createActionReconciler } from './src/ac-action-reconciliation.mjs';
import { createUsageService } from './src/ac-usage.mjs';
import { once } from 'node:events';
import { createPolicyService } from './src/ac-policy.mjs';
import { assertWritableControlDatabase, createControlBackupService } from './src/ac-control-backup.mjs';

const help = `ac-company init --directory /absolute/control-dir --project PROJECT --as ADMIN --worker WORKER --reason TEXT
ac-company create-task --directory DIR --project PROJECT --as PRINCIPAL --task TASK --worker WORKER --objective TEXT --acceptance TEXT
ac-company schedule --directory DIR --project PROJECT --as PRINCIPAL --task TASK --revision N --eligible-at EPOCH_MS --reason TEXT
ac-company cancel --directory DIR --project PROJECT --as PRINCIPAL --task TASK --revision N --reason TEXT
ac-company pending-actions --directory DIR --project PROJECT --as PRINCIPAL --task TASK
ac-company pending-approvals --directory DIR --project PROJECT --as ADMIN --task TASK
ac-company approve-action|revoke-action --directory DIR --project PROJECT --as ADMIN --task TASK --approval ID --args-hash HASH --policy-epoch N --expires-at EPOCH_MS --reason TEXT
ac-company mode --directory DIR --as ADMIN [--mode MODE --revision N --reason TEXT]
ac-company backup --directory DIR --as ADMIN --backup-dir DIR --key-file FILE --reason TEXT
ac-company restore-inspect --directory DIR --as ADMIN --backup-dir DIR --key-file FILE --backup-id ID --target-dir DIR
ac-company status --directory DIR --project PROJECT --as PRINCIPAL [--task TASK]
ac-company web --directory DIR --project PROJECT --as PRINCIPAL [--port 0] [--manage]
Local web password comes from AC_COMPANY_CONSOLE_PASSWORD.`;
function usage(message) {
  console.error(`${message}\n${help}`);
  process.exitCode = 2;
}
const reviewCommands = new Set(['approve-action', 'revoke-action']);
const localCommands = new Set(['create-task', 'schedule', 'cancel', 'mode', ...reviewCommands]);
const backupCommands = new Set(['backup', 'restore-inspect']);
const globalCommands = new Set(['mode', ...backupCommands]);
const commands = new Set(['init', 'status', 'web', 'pending-actions', 'pending-approvals', ...localCommands, ...backupCommands]);

function readBackupKey(value, { controlDirectory, backupDirectory, targetDirectory }) {
  if (!isAbsolute(value ?? '')) throw new Error('An absolute backup key file path is required');
  const path = resolve(value);
  if (realpathSync(dirname(path)) !== dirname(path)) throw new Error('Backup key directory must resolve directly');
  for (const store of [controlDirectory, backupDirectory, targetDirectory].filter(Boolean)) {
    const directory = resolve(store);
    if (path === directory || path.startsWith(`${directory}/`)) throw new Error('Store the backup key outside data and backup directories');
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== 32 || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error('Expected a private 32-byte backup key file');
    const key = readFileSync(fd);
    if (key.length !== 32) throw new Error('Invalid backup key size');
    return key;
  } finally { closeSync(fd); }
}

function executeBackupCommand(db, directory, command, flags) {
  const policy = createPolicyService(db, { migrate: false });
  const actor = policy.bindActor(flags.as);
  if (!policy.isHumanAdmin(actor)) throw new Error('An active local administrator is required');
  const backupDirectory = flags['backup-dir'];
  const targetDirectory = flags['target-dir'];
  const key = readBackupKey(flags['key-file'], { controlDirectory: directory, backupDirectory, targetDirectory });
  try {
    const service = createControlBackupService({ db, backupDirectory, key,
      authorize: ({ actor: callingActor }) => policy.isHumanAdmin(callingActor),
    });
    if (command === 'backup') {
      const backup = service.createBackup(actor, { reason: flags.reason });
      return { backupId: backup.backupId, directory: backup.directory, snapshot: backup.manifest.snapshot };
    }
    return service.verifyRestore(actor, { backupId: flags['backup-id'], targetDirectory });
  } finally { key.fill(0); }
}

function inputInteger(value, name, minimum = 0) {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) throw new Error(`Invalid ${name}`);
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < minimum) throw new Error(`Invalid ${name}`);
  return result;
}
function executeLocalCommand(db, command, flags) {
  const { policy, control } = createManagedCompany(db);
  const actor = policy.bindActor(flags.as);
  if (command === 'mode') {
    if (!flags.mode) return control.operating.current(actor);
    return control.operating.set(actor, { mode: flags.mode,
      expectedRevision: inputInteger(flags.revision, 'mode revision'), reason: flags.reason });
  }
  const taskId = flags.task;
  if (!taskId) throw new Error('A task is required');
  if (reviewCommands.has(command)) {
    const approvalId = flags.approval;
    const normalizedArgsHash = flags['args-hash'];
    if (!approvalId || !/^[0-9a-f]{64}$/.test(normalizedArgsHash ?? '') || !flags.reason) {
      throw new Error('Supply the approval ID, reviewed arguments hash, and reason');
    }
    const input = { actor, approvalId, reason: flags.reason, expected: {
      projectId: flags.project, taskId, normalizedArgsHash,
      policyEpoch: inputInteger(flags['policy-epoch'], 'policy epoch'),
      expiresAt: inputInteger(flags['expires-at'], 'approval expiration', 1),
    } };
    return command === 'approve-action' ? control.actions.approve(input) : control.actions.revokeApproval(input);
  }
  if (command === 'create-task') {
    return control.tasks.createTask(actor, { taskId, projectId: flags.project, assigneeAgentId: flags.worker,
      objective: flags.objective, acceptanceRef: flags.acceptance, configVersion: 1, capabilityCeilingRef: 'local-review', memoryMode: 'no_memory' });
  }
  const task = control.tasks.getTask(actor, { taskId });
  if (task.project_id !== flags.project) throw new Error('Task is unavailable in this project');
  const input = { taskId, expectedRevision: inputInteger(flags.revision, 'task revision', 1), reason: flags.reason };
  if (command === 'schedule') {
    return control.tasks.schedule(actor, { ...input, eligibleAt: inputInteger(flags['eligible-at'], 'eligible timestamp') });
  }
  return control.tasks.cancel(actor, input);
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    directory: { type: 'string' }, project: { type: 'string' }, as: { type: 'string' },
    task: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' }, manage: { type: 'boolean' },
    worker: { type: 'string' }, reason: { type: 'string' }, objective: { type: 'string' }, acceptance: { type: 'string' },
    revision: { type: 'string' }, 'eligible-at': { type: 'string' }, mode: { type: 'string' },
    'backup-dir': { type: 'string' }, 'key-file': { type: 'string' },
    'backup-id': { type: 'string' }, 'target-dir': { type: 'string' },
    approval: { type: 'string' }, 'args-hash': { type: 'string' },
    'policy-epoch': { type: 'string' }, 'expires-at': { type: 'string' },
  } });
  const [command] = positionals;
  if (values.help || positionals.length === 0) {
    console.log(help);
  } else if (!commands.has(command) || positionals.length !== 1 || (!globalCommands.has(command) && !values.project) || !values.as) {
    usage('Supply a command, project and principal');
  } else if (command === 'init') {
    const result = initializeLocalCompany({ directory: values.directory, projectId: values.project,
      adminId: values.as, workerId: values.worker, reason: values.reason });
    console.log(JSON.stringify(result, null, 2));
  } else {
    const directory = checkControlDirectory(values.directory);
    if (values.manage && command !== 'web') throw new Error('Management flag requires the local web console');
    const mutation = localCommands.has(command);
    const managedWeb = command === 'web' && values.manage;
    const db = new DatabaseSync(join(directory, 'ac.db'), { readOnly: !mutation && !managedWeb });
    try {
      // The private local OS account is the CLI authority. Actor names are never accepted from a model.
      assertWritableControlDatabase(db);
      if (db.prepare("SELECT COUNT(*) AS total FROM main.sqlite_schema WHERE type='table' AND name IN ('ac_task','ac_policy_clock')").get().total !== 2) {
        throw new Error('An initialized AC control database is required');
      }
      if (mutation || managedWeb) db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
      if (backupCommands.has(command)) {
        console.log(JSON.stringify(executeBackupCommand(db, directory, command, values), null, 2));
      } else if (mutation) {
        console.log(JSON.stringify(executeLocalCommand(db, command, values), null, 2));
      } else {
        const managed = managedWeb ? createManagedCompany(db) : null;
        const policy = managed?.policy ?? createPolicyService(db, { migrate: false });
        const usage = createContextUsageService(db, { migrate: false, authorize: request => policy.authorize({ ...request, domain: 'context_usage' }) });
        let costStore;
        const view = managed?.control.console ?? createConsoleService(db, { authorize: request => policy.authorize({ ...request, domain: 'console' }),
          inspectContextUsage: ({ actor: principal, ...scope }) => usage.summary(principal, scope),
          inspectContextReferences: ({ actor: principal, ...scope }) => usage.list(principal, scope),
          inspectUsage: ({ actor: principal, ...scope }) => {
            costStore ??= createUsageService(db, { migrate: false, authorize: request => policy.authorize({ ...request, domain: 'usage' }) });
            return costStore.getReport(principal, scope);
          },
        });
        const actor = policy.bindActor(values.as);
        const input = { projectId: values.project };
        if (command === 'pending-approvals') {
          if (!values.task) throw new Error('A task is required');
          const actions = createActionService(db, { migrate: false, authorize: request => policy.authorize({ ...request, domain: 'actions' }) });
          console.log(JSON.stringify(actions.pendingApprovals({ ...input, actor, taskId: values.task }), null, 2));
        } else if (command === 'pending-actions') {
          if (!values.task) throw new Error('A task is required');
          const actions = createActionService(db, { migrate: false });
          const reconciliation = createActionReconciler(actions, {
            authorize: request => policy.authorize({ ...request, domain: 'action_reconciliation' }),
          });
          console.log(JSON.stringify(reconciliation.list(actor, { ...input, taskId: values.task }), null, 2));
        } else if (command === 'web') {
          const port = values.port ?? '0';
          if (values.task || !/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('Invalid console options');
          view.listTasks(actor, { ...input, limit: 1 });
          if (managed && !policy.isHumanAdmin(actor)) throw new Error('Local web management requires an active administrator');
          const management = managed ? {
            can({ actor: principal, detail, action }) {
              return policy.isHumanAdmin(principal) && managed.control.operating.allows('tasks', { action }) &&
                policy.authorize({ domain: 'tasks', action, actor: principal, task: detail.task });
            },
            execute({ actor: principal, taskId, expectedRevision, detail, action, reason }) {
              if (action === 'cancel') return managed.control.tasks.cancel(principal, { taskId, expectedRevision, reason });
              return managed.control.tasks.requestPause(principal, { taskId, expectedRevision, reason,
                attemptId: detail.attempt?.attempt_id, fence: detail.attempt?.fence });
            },
          } : undefined;
          const approvals = managed ? createConsoleApprovalService(managed) : undefined;
          const server = createLocalConsoleServer({ view, actor, ...input, password: process.env.AC_COMPANY_CONSOLE_PASSWORD, management, approvals });
          server.listen(Number(port), '127.0.0.1');
          await once(server, 'listening');
          console.log(`AC console at http://127.0.0.1:${server.address().port}/`);
          const stop = () => server.close();
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
          await once(server, 'close');
          process.removeListener('SIGINT', stop);
          process.removeListener('SIGTERM', stop);
        } else {
          if (values.port) throw new Error('Status does not take a port');
          const output = values.task ? view.getTaskDetail(actor, { ...input, taskId: values.task }) : view.listTasks(actor, input);
          console.log(JSON.stringify(output, null, 2));
        }
      }
    } finally { db.close(); }
  }
} catch (error) {
  console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  process.exitCode ||= 1;
}
