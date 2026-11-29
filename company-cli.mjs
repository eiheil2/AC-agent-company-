#!/usr/bin/env node
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleService } from './src/ac-console.mjs';
import { createPolicyService } from './src/ac-policy.mjs';
import { CONTROL_RESTORE_MARKER, assertWritableControlDatabase } from './src/ac-control-backup.mjs';

const help = 'ac-company status --directory /absolute/control-dir --project PROJECT --as PRINCIPAL [--task TASK]';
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
    directory: { type: 'string' }, project: { type: 'string' }, as: { type: 'string' }, task: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help || positionals.length === 0) {
    console.log(help);
  } else if (positionals[0] !== 'status' || positionals.length !== 1 || !values.project || !values.as) {
    usage('A status command and its project and principal are required');
  } else {
    const directory = privateDirectory(values.directory);
    const db = new DatabaseSync(join(directory, 'ac.db'), { open: true, readOnly: true });
    try {
      // The private local OS account is the CLI authority. Actor names are never accepted from a model.
      assertWritableControlDatabase(db);
      const policy = createPolicyService(db, { migrate: false });
      const view = createConsoleService(db, { authorize: request => policy.authorize({ ...request, domain: 'console' }) });
      const actor = policy.bindActor(values.as);
      const input = { projectId: values.project };
      const output = values.task ? view.getTaskDetail(actor, { ...input, taskId: values.task }) : view.listTasks(actor, input);
      console.log(JSON.stringify(output, null, 2));
    } finally { db.close(); }
  }
} catch (error) {
  console.error(error.code ? `${error.code}: ${error.message}` : error.message);
  process.exitCode ||= 1;
}
