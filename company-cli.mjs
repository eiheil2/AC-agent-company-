#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleService } from './src/ac-console.mjs';
import { createLocalConsoleServer } from './src/ac-console-web.mjs';
import { createContextUsageService } from './src/ac-context-usage.mjs';
import { once } from 'node:events';
import { createPolicyService } from './src/ac-policy.mjs';
import { CONTROL_RESTORE_MARKER, assertWritableControlDatabase } from './src/ac-control-backup.mjs';

const help = `ac-company status --directory /absolute/control-dir --project PROJECT --as PRINCIPAL [--task TASK]
ac-company web --directory /absolute/control-dir --project PROJECT --as PRINCIPAL [--port 0]
Local web password comes from AC_COMPANY_CONSOLE_PASSWORD.`;
function usage(message) {
  console.error(`${message}\n${help}`);
  process.exitCode = 2;
}
function privateDirectory(value) {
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
    if (entry && (!entry.isFile() || (process.getuid && entry.uid !== process.getuid()))) {
      throw new Error('Invalid control database path');
    }
  }
  return directory;
}

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    directory: { type: 'string' }, project: { type: 'string' }, as: { type: 'string' },
    task: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help || positionals.length === 0) {
    console.log(help);
  } else if (!['status', 'web'].includes(positionals[0]) || positionals.length !== 1 || !values.project || !values.as) {
    usage('Supply a command, project and principal');
  } else {
    const directory = privateDirectory(values.directory);
    const db = new DatabaseSync(join(directory, 'ac.db'), { open: true, readOnly: true });
    try {
      // The private local OS account is the CLI authority. Actor names are never accepted from a model.
      assertWritableControlDatabase(db);
      const policy = createPolicyService(db, { migrate: false });
      const usage = createContextUsageService(db, { migrate: false, authorize: request => policy.authorize({ ...request, domain: 'context_usage' }) });
      const view = createConsoleService(db, { authorize: request => policy.authorize({ ...request, domain: 'console' }),
        inspectContextUsage: ({ actor: principal, ...scope }) => usage.summary(principal, scope),
      });
      const actor = policy.bindActor(values.as);
      const input = { projectId: values.project };
      if (positionals[0] === 'web') {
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
    } finally { db.close(); }
  }
} catch (error) {
  console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  process.exitCode ||= 1;
}
