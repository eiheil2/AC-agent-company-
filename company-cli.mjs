#!/usr/bin/env node
import { join } from 'node:path';
import { createManagedCompany } from './src/ac-company.mjs';
import { checkControlDirectory, initializeLocalCompany } from './src/ac-local-setup.mjs';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleService } from './src/ac-console.mjs';
import { createLocalConsoleServer } from './src/ac-console-web.mjs';
import { createContextUsageService } from './src/ac-context-usage.mjs';
import { once } from 'node:events';
import { createPolicyService } from './src/ac-policy.mjs';
import { assertWritableControlDatabase } from './src/ac-control-backup.mjs';

const help = `ac-company init --directory /absolute/control-dir --project PROJECT --as ADMIN --worker WORKER --reason TEXT
ac-company create-task --directory DIR --project PROJECT --as PRINCIPAL --task TASK --worker WORKER --objective TEXT --acceptance TEXT
ac-company schedule --directory DIR --project PROJECT --as PRINCIPAL --task TASK --revision N --eligible-at EPOCH_MS --reason TEXT
ac-company cancel --directory DIR --project PROJECT --as PRINCIPAL --task TASK --revision N --reason TEXT
ac-company mode --directory DIR --as ADMIN [--mode MODE --revision N --reason TEXT]
ac-company status --directory DIR --project PROJECT --as PRINCIPAL [--task TASK]
ac-company web --directory DIR --project PROJECT --as PRINCIPAL [--port 0]
Local web password comes from AC_COMPANY_CONSOLE_PASSWORD.`;
function usage(message) {
  console.error(`${message}\n${help}`);
  process.exitCode = 2;
}
const localCommands = new Set(['create-task', 'schedule', 'cancel', 'mode']);
const commands = new Set(['init', 'status', 'web', ...localCommands]);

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
    task: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' },
    worker: { type: 'string' }, reason: { type: 'string' }, objective: { type: 'string' }, acceptance: { type: 'string' },
    revision: { type: 'string' }, 'eligible-at': { type: 'string' }, mode: { type: 'string' },
  } });
  const [command] = positionals;
  if (values.help || positionals.length === 0) {
    console.log(help);
  } else if (!commands.has(command) || positionals.length !== 1 || (command !== 'mode' && !values.project) || !values.as) {
    usage('Supply a command, project and principal');
  } else if (command === 'init') {
    const result = initializeLocalCompany({ directory: values.directory, projectId: values.project,
      adminId: values.as, workerId: values.worker, reason: values.reason });
    console.log(JSON.stringify(result, null, 2));
  } else {
    const directory = checkControlDirectory(values.directory);
    const mutation = localCommands.has(command);
    const db = new DatabaseSync(join(directory, 'ac.db'), { readOnly: !mutation });
    try {
      // The private local OS account is the CLI authority. Actor names are never accepted from a model.
      assertWritableControlDatabase(db);
      if (db.prepare("SELECT COUNT(*) AS total FROM main.sqlite_schema WHERE type='table' AND name IN ('ac_task','ac_policy_clock')").get().total !== 2) {
        throw new Error('An initialized AC control database is required');
      }
      if (mutation) {
        db.exec('PRAGMA busy_timeout=3000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
        console.log(JSON.stringify(executeLocalCommand(db, command, values), null, 2));
      } else {
        const policy = createPolicyService(db, { migrate: false });
        const usage = createContextUsageService(db, { migrate: false, authorize: request => policy.authorize({ ...request, domain: 'context_usage' }) });
        const view = createConsoleService(db, { authorize: request => policy.authorize({ ...request, domain: 'console' }),
          inspectContextUsage: ({ actor: principal, ...scope }) => usage.summary(principal, scope),
        });
        const actor = policy.bindActor(values.as);
        const input = { projectId: values.project };
        if (command === 'web') {
          const port = values.port ?? '0';
          if (values.task || !/^\d{1,5}$/.test(port) || Number(port) > 65535) throw new Error('Invalid console options');
          view.listTasks(actor, { ...input, limit: 1 });
          const server = createLocalConsoleServer({ view, actor, ...input, password: process.env.AC_COMPANY_CONSOLE_PASSWORD });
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
