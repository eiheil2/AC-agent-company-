#!/usr/bin/env node
import { resolve } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { GovernedStore } from './src/governance.mjs';

const help = `AC memory — local trusted control plane

Usage:
  node cli.mjs status [--directory /absolute/path]
  node cli.mjs bootstrap --project NAME [--directory /absolute/path]
  node cli.mjs control OPERATION --json JSON [--directory /absolute/path]
  node cli.mjs call OPERATION --principal ID --task ID --json JSON [--directory /absolute/path]

--json-file PATH reads arguments from a local JSON file.
Control operations: registerPrincipal, grant, revoke, configureTask, issueApproval,
  issueBreakGlass, setRetentionHold, approveExport, approveShare, revokeShare,
  backup, expireBackup, verifyRestore, rebuildIndex.
Data operations: remember, recall, get, listRevisions, update, review, reviewEvidence,
  archiveAppend, archiveSearch, link, unlink, requestDelete, cancelDelete, purgeMemory,
  restoreArchived, deletionStatus, auditQuery, putArtifact, getArtifact,
  createContextCheckpoint, rebuildContext, exportProject, stageImport, inspectImport,
  proposeShare, getShareProposal, publishShare, fileView,
  prepareConsolidation, validateConsolidation, commitConsolidationCandidate,
  approveConsolidation, publishConsolidation.

Control commands are for the trusted local operating-system account. They must
not be exposed as Agent tools, web requests, or model-generated shell arguments.
The bootstrap policy is a local demonstration project; DSH session binding is
configured separately through a trusted configuration bundle or profile override. No remote service is started.
`;
const args = process.argv.slice(2), command = args.shift();
function take(name, fallback) {
  const at = args.indexOf(name);
  if (at < 0) return fallback;
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) throw Error(`Missing value for ${name}`);
  args.splice(at, 2); return value;
}
let store;
try {
  if (!command || command === 'help' || command === '--help') { console.log(help); process.exit(0); }
  const directory = resolve(take('--directory', './.ac-memory'));
  const principal = take('--principal', 'local-admin'), task = take('--task', 'control');
  const project = take('--project', 'default');
  const json = take('--json'), jsonFile = take('--json-file');
  if (json && jsonFile) throw Error('Choose --json or --json-file');
  const payload = jsonFile ? JSON.parse(readFileSync(resolve(jsonFile), 'utf8')) : JSON.parse(json ?? '{}');
  const operation = args.shift();
  if (args.length) throw Error(`Unknown arguments: ${args.join(' ')}`);
  if (existsSync(resolve(directory, 'RESTORE_ISOLATED'))) throw Error('This directory is an isolated restore. Explicit reviewed activation is required.');
  store = new GovernedStore({ directory });
  const actor = { principal_id: principal, task_id: task };
  let result;
  if (command === 'status') {
    result = { directory, database: 'SQLite WAL', node: process.version, format: 'ac-memory-v1',
      memories: store.db.prepare('SELECT count(*) AS n FROM memory_record').get().n,
      artifacts: store.db.prepare('SELECT count(*) AS n FROM artifact').get().n,
      security_watermark: store.db.prepare('SELECT coalesce(max(seq),0) AS n FROM security_log').get().n,
      external_providers: false, vector_index: false, raw_database_encryption: false,
      object_and_backup_encryption: 'AES-256-GCM', recovery_key_path: store.recoveryKeyPath };
  } else if (command === 'bootstrap') {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(project)) throw Error('Invalid project name');
    const capabilities = ['read','write','archive','history','review','delete','share','export','artifact','context','audit','backup'];
    store.registerPrincipal({ id: 'local-admin', kind: 'human', organization_id: 'local', admin: true });
    for (const name of ['alice','bob']) {
      store.registerPrincipal({ id: name, kind: 'agent', organization_id: 'local' });
      for (const scope of [`project:${project}`, `agent:${name}`]) store.grant({ principal_id: name, scope, actions: capabilities });
      store.configureTask({ task_id: `demo-${name}`, principal_id: name, project_id: project, mode: 'normal',
        read_scopes: [`project:${project}`, `agent:${name}`], write_scope: `project:${project}`,
        archive_read_scopes: [], export_scopes: [], capabilities });
    }
    result = { bootstrapped: true, project, principals: ['local-admin','alice','bob'], tasks: ['demo-alice','demo-bob'],
      next: 'Use alice to create a candidate and bob to independently review; configure DSH bindings separately.' };
  } else if (command === 'control') {
    const methods = new Set(['registerPrincipal','grant','revoke','configureTask','issueApproval','issueBreakGlass','setRetentionHold','approveExport','approveShare','revokeShare','backup','expireBackup','verifyRestore','rebuildIndex']);
    if (!methods.has(operation) || typeof store[operation] !== 'function') throw Error('Unsupported control operation');
    result = ['registerPrincipal','grant','revoke','configureTask','issueApproval','issueBreakGlass','setRetentionHold'].includes(operation) ? store[operation](payload) : operation === 'rebuildIndex' ? store.rebuildIndex() : store[operation](actor, payload);
  } else if (command === 'call') {
    const methods = new Set(['remember','recall','get','listRevisions','update','review','reviewEvidence','archiveAppend','archiveSearch','link','unlink','requestDelete','cancelDelete','purgeMemory','restoreArchived','deletionStatus','auditQuery','putArtifact','getArtifact','createContextCheckpoint','rebuildContext','exportProject','stageImport','inspectImport','proposeShare','getShareProposal','publishShare','fileView','prepareConsolidation','validateConsolidation','commitConsolidationCandidate','approveConsolidation','publishConsolidation']);
    if (!methods.has(operation) || typeof store[operation] !== 'function') throw Error('Unsupported data operation');
    result = store[operation](actor, payload);
  } else throw Error('Unknown command; use --help');
  console.log(JSON.stringify({ ok: true, result: result ?? null }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: { code: error.code ?? 'ERROR', message: error.message } }));
  process.exitCode = 1;
} finally { store?.close(); }
