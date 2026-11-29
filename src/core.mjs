import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash } from 'node:crypto';
import { mkdirSync, existsSync, lstatSync, realpathSync, chmodSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { normalizeFtsFields, ftsTokenColumns } from './fts-normalize.mjs';
import { migrateV43 } from './migrations-v43.mjs';
import { Tier2WriteCoordinator } from './write-coordinator.mjs';

export class MemoryError extends Error {
  constructor(code, message) { super(message); this.name = 'MemoryError'; this.code = code; }
}
export function fail(code, message) { throw new MemoryError(code, message); }
export function id(prefix = 'id') { return `${prefix}_${randomUUID()}`; }
export function stable(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  return `{${Object.keys(value).filter(k => value[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`;
}
export function hash(value) { return createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : stable(value)).digest('hex'); }
const json = value => value == null ? null : JSON.parse(value);
const arr = value => Array.isArray(value) ? value : [];
const WRITE_ACTIONS = new Set(['write', 'review', 'delete', 'share']);
const MODES = new Set(['normal', 'read_only', 'no_memory', 'isolated']);
const EVIDENCE = new Set(['observed', 'verified', 'inferred', 'unverified']);
const scoped = (scope) => typeof scope === 'string' && /^(task|agent|project|organization|restricted):[^\s*]+$/.test(scope);
const text = (value, name) => { if (typeof value !== 'string' || !value.trim()) fail('INVALID', `${name} is required`); return value; };
const utcTime = (value,name) => { const ms=typeof value==='number'?value:Date.parse(value??''); if(!Number.isFinite(ms))fail('INVALID_TIME',`${name} must be a valid timestamp`); return new Date(ms).toISOString(); };

/** Local trusted-host API. Actor is supplied by the host, never an agent argument. */
export class MemoryStore {
  constructor({ directory, clock = () => new Date().toISOString(), allowIsolated = false }) {
    if (!isAbsolute(directory ?? '')) fail('INVALID', 'directory must be absolute');
    this.directory = resolve(directory); this.clock = clock; this.transactionDepth = 0;
    if (existsSync(resolve(this.directory,'RESTORE_ISOLATED')) && !allowIsolated) fail('RESTORE_ISOLATED','restored store requires trusted verification');
    let cursor=this.directory;
    for (;;) { if(existsSync(cursor)&&lstatSync(cursor).isSymbolicLink())fail('INVALID_PATH','store path cannot contain symbolic links');const parent=resolve(cursor,'..');if(parent===cursor)break;cursor=parent; }
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if(realpathSync(this.directory)!==this.directory||!lstatSync(this.directory).isDirectory())fail('INVALID_PATH','store directory identity mismatch');
    chmodSync(this.directory,0o700);
    for(const name of ['ac.db','ac.db-wal','ac.db-shm']){const path=resolve(this.directory,name);if(existsSync(path)&&(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink()))fail('INVALID_PATH','database must be a regular owned file');}
    this.db = new DatabaseSync(resolve(this.directory, 'ac.db'));
    chmodSync(resolve(this.directory,'ac.db'),0o600);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS principals(id TEXT PRIMARY KEY,kind TEXT NOT NULL,organization_id TEXT,admin INTEGER NOT NULL DEFAULT 0,active INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS grants(principal_id TEXT NOT NULL,scope TEXT NOT NULL,actions TEXT NOT NULL,active INTEGER NOT NULL DEFAULT 1,PRIMARY KEY(principal_id,scope));
      CREATE TABLE IF NOT EXISTS task_policies(task_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,project_id TEXT,mode TEXT NOT NULL,read_scopes TEXT NOT NULL,write_scope TEXT NOT NULL,archive_read_scopes TEXT NOT NULL,export_scopes TEXT NOT NULL,capabilities TEXT NOT NULL,version INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS security_log(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      INSERT OR IGNORE INTO meta VALUES('acl_epoch','1'),('restore_epoch','1');
      CREATE TABLE IF NOT EXISTS memory_record(memory_id TEXT PRIMARY KEY,scope TEXT NOT NULL,project_id TEXT,owner_agent_id TEXT NOT NULL,visibility TEXT NOT NULL,acl TEXT NOT NULL,state TEXT NOT NULL,head_revision INTEGER,acl_epoch INTEGER NOT NULL,taint TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,delete_reason TEXT,tombstone_id TEXT,retention_policy TEXT NOT NULL DEFAULT 'long',sensitivity TEXT NOT NULL DEFAULT 'internal',previous_state TEXT,memory_type TEXT NOT NULL DEFAULT 'fact',needs_revalidation INTEGER NOT NULL DEFAULT 0 CHECK(needs_revalidation IN (0,1)),delete_pending_review INTEGER NOT NULL DEFAULT 0 CHECK(delete_pending_review IN (0,1)),effective_taint_json TEXT NOT NULL DEFAULT '[]',intrinsic_taint_json TEXT NOT NULL DEFAULT '[]',last_accessed_at_ms INTEGER);
      CREATE TABLE IF NOT EXISTS memory_revision(memory_id TEXT NOT NULL,revision_no INTEGER NOT NULL,revision_id TEXT NOT NULL UNIQUE,previous_revision_id TEXT,revision_state TEXT NOT NULL,operation TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL,content TEXT NOT NULL,keywords TEXT NOT NULL,source_refs TEXT NOT NULL,content_hash TEXT NOT NULL,source_snapshot_hash TEXT NOT NULL,evidence_level TEXT NOT NULL,confidence REAL NOT NULL,valid_from TEXT,valid_to TEXT,recorded_from TEXT,recorded_to TEXT,created_by TEXT NOT NULL,task_id TEXT NOT NULL,taint TEXT NOT NULL,expected_revision INTEGER NOT NULL,acl_epoch INTEGER NOT NULL,created_at TEXT NOT NULL,approval_id TEXT,verification_refs TEXT NOT NULL DEFAULT '[]',evidence_review_id TEXT,evidence_upgraded_by TEXT,run_id TEXT,evolution_group_id TEXT,PRIMARY KEY(memory_id,revision_no),FOREIGN KEY(memory_id) REFERENCES memory_record(memory_id));
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(memory_id UNINDEXED,revision_id UNINDEXED,project_id UNINDEXED,title_summary_tokens,cjk_bigram_tokens,code_symbol_tokens,keywords_tokens,tokenize='unicode61 remove_diacritics 2');
      CREATE TABLE IF NOT EXISTS transcript_entry(entry_id TEXT PRIMARY KEY,source_version INTEGER NOT NULL,scope TEXT NOT NULL,project_id TEXT,owner_agent_id TEXT NOT NULL,visibility TEXT NOT NULL,acl TEXT NOT NULL,task_id TEXT NOT NULL,attempt_id TEXT,seq INTEGER NOT NULL,event_type TEXT NOT NULL,content TEXT NOT NULL,locator TEXT,content_hash TEXT NOT NULL,taint TEXT NOT NULL,acl_epoch INTEGER NOT NULL,created_at TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'active');
      CREATE TABLE IF NOT EXISTS memory_edge(edge_id TEXT PRIMARY KEY,from_id TEXT NOT NULL,to_id TEXT NOT NULL,type TEXT NOT NULL,strength REAL NOT NULL,floor REAL NOT NULL,evidence_refs TEXT NOT NULL,created_by TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,acl_epoch INTEGER NOT NULL,taint TEXT NOT NULL,created_at TEXT NOT NULL,last_confirmed_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS audit_event(event_id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,task_id TEXT,action TEXT NOT NULL,object_id TEXT,reason TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);
       CREATE TABLE IF NOT EXISTS memory_access_log(access_id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,task_id TEXT NOT NULL,memory_id TEXT NOT NULL,revision_id TEXT NOT NULL,accessed_at_ms INTEGER NOT NULL);
       CREATE INDEX IF NOT EXISTS memory_access_log_memory ON memory_access_log(memory_id,accessed_at_ms);
      CREATE TABLE IF NOT EXISTS outbox_job(job_id TEXT PRIMARY KEY,kind TEXT NOT NULL,object_id TEXT NOT NULL,revision INTEGER,payload TEXT NOT NULL,idempotency_key TEXT UNIQUE NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,lease_token INTEGER NOT NULL DEFAULT 0,last_error TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS idempotency(principal_id TEXT NOT NULL,key TEXT NOT NULL,request_hash TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(principal_id,key));
      CREATE TABLE IF NOT EXISTS tombstone(tombstone_id TEXT PRIMARY KEY,memory_id TEXT NOT NULL,scope TEXT NOT NULL,delete_generation INTEGER NOT NULL,deleted_at TEXT NOT NULL,retain_until TEXT,acl_epoch INTEGER NOT NULL,status TEXT NOT NULL,UNIQUE(memory_id,delete_generation));
      CREATE TABLE IF NOT EXISTS deletion_target(memory_id TEXT NOT NULL,target TEXT NOT NULL,status TEXT NOT NULL,detail TEXT NOT NULL,PRIMARY KEY(memory_id,target));
      CREATE TABLE IF NOT EXISTS dependency(parent_id TEXT NOT NULL,child_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(parent_id,child_id,revision));
      CREATE TABLE IF NOT EXISTS approvals(approval_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,action TEXT NOT NULL,scope TEXT NOT NULL,object_id TEXT,request_hash TEXT,expires_at TEXT NOT NULL,reason TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS consolidation_run(run_id TEXT PRIMARY KEY,scope_key TEXT NOT NULL,created_by TEXT NOT NULL,state TEXT NOT NULL,fencing_token INTEGER NOT NULL,restore_epoch INTEGER NOT NULL,lease_until TEXT NOT NULL,dependencies TEXT NOT NULL,candidate_ids TEXT NOT NULL,approval_id TEXT,idempotency_key TEXT NOT NULL,no_op_reason TEXT,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS writer_fence(scope_key TEXT PRIMARY KEY,token INTEGER NOT NULL,run_id TEXT NOT NULL,restore_epoch INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS dependency_child ON dependency(child_id);
      -- INDEX_MOVED_AFTER_V43_MIGRATION
      CREATE INDEX IF NOT EXISTS revision_state ON memory_revision(memory_id,revision_state);
       CREATE INDEX IF NOT EXISTS revision_content_hash ON memory_revision(content_hash);
    `);
    const columns=this.db.prepare('PRAGMA table_info(memory_record)').all();
    if(!columns.some(c=>c.name==='memory_type'))this.db.exec("ALTER TABLE memory_record ADD COLUMN memory_type TEXT NOT NULL DEFAULT 'fact'");
    if(!this.db.prepare('PRAGMA table_info(memory_revision)').all().some(c=>c.name==='run_id'))this.db.exec('ALTER TABLE memory_revision ADD COLUMN run_id TEXT');
    if(!this.db.prepare('PRAGMA table_info(consolidation_run)').all().some(c=>c.name==='request_hash'))this.db.exec("ALTER TABLE consolidation_run ADD COLUMN request_hash TEXT NOT NULL DEFAULT ''");
    const consolidationColumns = new Set(this.db.prepare('PRAGMA table_info(consolidation_run)').all().map(column => column.name));
    if (!consolidationColumns.has('candidate_request_hash')) this.db.exec('ALTER TABLE consolidation_run ADD COLUMN candidate_request_hash TEXT');
    if (!consolidationColumns.has('approval_task_id')) this.db.exec('ALTER TABLE consolidation_run ADD COLUMN approval_task_id TEXT');
    if(!this.db.prepare('PRAGMA table_info(memory_revision)').all().some(c=>c.name==='evolution_group_id'))this.db.exec('ALTER TABLE memory_revision ADD COLUMN evolution_group_id TEXT');
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_evolution_group(group_id TEXT PRIMARY KEY,old_memory_id TEXT NOT NULL,new_memory_id TEXT NOT NULL,old_candidate_revision INTEGER NOT NULL,new_candidate_revision INTEGER NOT NULL,old_expected_revision INTEGER NOT NULL,new_expected_revision INTEGER NOT NULL,transition_at TEXT NOT NULL,created_by TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL);`);
    this.db.exec('CREATE INDEX IF NOT EXISTS memory_evolution_old ON memory_evolution_group(old_memory_id,state); CREATE INDEX IF NOT EXISTS memory_evolution_new ON memory_evolution_group(new_memory_id,state);');
    this.db.exec(`CREATE TABLE IF NOT EXISTS break_glass(grant_id TEXT PRIMARY KEY,principal_id TEXT NOT NULL,task_id TEXT NOT NULL,object_ids TEXT NOT NULL,expires_at TEXT NOT NULL,reason TEXT NOT NULL,ticket TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS retention_hold(memory_id TEXT PRIMARY KEY,reason TEXT NOT NULL,responsible TEXT NOT NULL,expires_at TEXT NOT NULL);`);
    migrateV43(this.db,{nowMs:()=>{const value=Date.parse(this.now());if(!Number.isSafeInteger(value)||value<0)fail('INVALID_CLOCK','v4.3 migration requires a valid UTC clock');return value;}});
    this.db.exec('CREATE INDEX IF NOT EXISTS memory_scope ON memory_record(scope,state); CREATE INDEX IF NOT EXISTS revision_state ON memory_revision(memory_id,revision_state);');
    this.writeCoordinator = new Tier2WriteCoordinator({maxBatch:64,maxPending:4096,intervalMs:200,flushBatch:entries=>this.transaction(()=>{const insert=this.db.prepare('INSERT INTO memory_access_log(access_id,actor_id,task_id,memory_id,revision_id,accessed_at_ms) VALUES(?,?,?,?,?,?)');for(const entry of entries)insert.run(entry.access_id,entry.actor_id,entry.task_id,entry.memory_id,entry.revision_id,entry.accessed_at_ms);})});
  }
  now() { return utcTime(this.clock(),'system clock'); }
  flushTier2(reason='explicit') { return this.writeCoordinator.flushSync(reason); }
  close() { this.writeCoordinator.closeSync('store_close'); this.db.close(); }
  #deleteFts(memoryId,revisionId) {
    if(revisionId===undefined)this.db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId);
    else this.db.prepare('DELETE FROM memory_fts WHERE memory_id=? AND revision_id=?').run(memoryId,revisionId);
  }
  #writeFts(record,revision) {
    if(record.needs_revalidation===1||record.state!=='active'||revision.revision_state!=='published')return false;
    const tokens=normalizeFtsFields({title:revision.title,summary:revision.summary,content:revision.content,keywords:revision.keywords});
    this.#deleteFts(record.memory_id,revision.revision_id);
    this.db.prepare('INSERT INTO memory_fts(memory_id,revision_id,project_id,title_summary_tokens,cjk_bigram_tokens,code_symbol_tokens,keywords_tokens) VALUES(?,?,?,?,?,?,?)')
      .run(record.memory_id,revision.revision_id,record.project_id,...Object.values(tokens));
    return true;
  }
  #buildSourceClosure(memoryId,refs) {
    const closure=new Map(),effectiveTaint=new Set();let needsRevalidation=false;
    const add=(kind,sourceId,version,depth,taint)=>{
      if(depth<1||depth>5)fail('DERIVATION_DEPTH_EXCEEDED','Provenance depth exceeds the v4.3 maximum of five');
      const key=JSON.stringify([kind,sourceId,String(version)]);
      let row=closure.get(key);if(!row){row={derived_memory_id:memoryId,ancestor_source_kind:kind,ancestor_source_id:sourceId,ancestor_version:String(version),hop_depth:depth,taint:new Set(),created_at_ms:Date.parse(this.now())};closure.set(key,row);}
      row.hop_depth=Math.min(row.hop_depth,depth);for(const label of taint??[]){row.taint.add(label);effectiveTaint.add(label);}
    };
    for(const ref of refs??[]){
      add(ref.source_kind,ref.source_id,ref.source_version,1,ref.taint??[]);
      if(ref.source_kind==='memory'){
        const source=this.db.prepare('SELECT needs_revalidation,state FROM memory_record WHERE memory_id=?').get(ref.source_id);
        if(!source||source.needs_revalidation||source.state!=='active')needsRevalidation=true;
        for(const ancestor of this.db.prepare('SELECT * FROM memory_source_closure WHERE derived_memory_id=?').all(ref.source_id))add(ancestor.ancestor_source_kind,ancestor.ancestor_source_id,ancestor.ancestor_version,ancestor.hop_depth+1,JSON.parse(ancestor.ancestor_taint_json));
      } else if(ref.source_kind==='release'&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='release_snapshot'").get()) {
        const snapshot=this.db.prepare('SELECT * FROM release_snapshot WHERE release_id=?').get(ref.source_id);
        if(!snapshot||snapshot.status!=='active')needsRevalidation=true;
        if(snapshot){
          const source=this.db.prepare('SELECT needs_revalidation,state FROM memory_record WHERE memory_id=?').get(snapshot.source_memory_id);
          if(!source||source.needs_revalidation||source.state!=='active')needsRevalidation=true;
          add('memory',snapshot.source_memory_id,snapshot.source_revision,2,JSON.parse(snapshot.taint));
          for(const ancestor of this.db.prepare('SELECT * FROM memory_source_closure WHERE derived_memory_id=?').all(snapshot.source_memory_id))add(ancestor.ancestor_source_kind,ancestor.ancestor_source_id,ancestor.ancestor_version,ancestor.hop_depth+2,JSON.parse(ancestor.ancestor_taint_json));
        }
      }
    }
    return {rows:[...closure.values()].map(row=>({derived_memory_id:row.derived_memory_id,ancestor_source_kind:row.ancestor_source_kind,ancestor_source_id:row.ancestor_source_id,ancestor_version:row.ancestor_version,hop_depth:row.hop_depth,ancestor_taint_json:JSON.stringify([...row.taint].sort()),created_at_ms:row.created_at_ms})),effectiveTaint:[...effectiveTaint].sort(),needsRevalidation};
  }
  transaction(fn) {
    if(fn?.constructor?.name==='AsyncFunction')fail('INVALID','transactions must be synchronous');
    if (this.transactionDepth) { const result = fn(); if (result?.then) fail('INVALID', 'transactions must be synchronous'); return result; }
    this.db.exec('BEGIN IMMEDIATE'); this.transactionDepth++;
    try { const result = fn(); if (result?.then) fail('INVALID', 'transactions must be synchronous'); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
    finally { this.transactionDepth--; }
  }
  epoch() { return Number(this.db.prepare("SELECT value FROM meta WHERE key='acl_epoch'").get().value); }
  bumpEpoch() { this.db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='acl_epoch'").run(); return this.epoch(); }
  security(kind, payload) { this.db.prepare('INSERT INTO security_log(kind,payload,created_at) VALUES(?,?,?)').run(kind, stable(payload), this.now());this.audit({principal_id:'control-plane'},`security.${kind}`,payload.memory_id??payload.principal_id??payload.id??payload.task_id??null,'trusted security change',{payload_hash:hash(payload)}); }
  audit(actor, action, objectId, reason, payload = {}) {
    const now=this.now(),targetKind=action.startsWith('artifact.')?'artifact':action.startsWith('archive_')?'transcript':action.startsWith('context.')?'context':action.startsWith('projection.')?'projection':'memory';
    const row={event_id:id('audit'),audit_id:null,actor_id:actor.principal_id,actor_principal:actor.principal_id,task_id:actor.task_id??null,action,event_type:action,object_id:objectId??'',target_kind:targetKind,target_id:objectId??'',before_version:null,after_version:null,policy_version:String(this.epoch()),reason:reason||action,outcome:'allowed',correlation_id:null,payload:stable(payload),details_json:stable(payload),created_at:now,created_at_ms:Date.parse(now)};
    row.audit_id=row.event_id;
    const cols=Object.keys(row);this.db.prepare(`INSERT INTO audit_event(${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`).run(...Object.values(row));
  }
  enqueue(kind, objectId, revision, payload = {}) {
    const key=hash([kind,objectId,revision,payload]),now=this.now(),jobId=id('job'),body=stable(payload);
    const row={job_id:jobId,kind,object_id:objectId,revision:revision??null,payload:body,idempotency_key:key,state:'pending',attempts:0,lease_token:0,last_error:null,created_at:now,aggregate_kind:'memory',aggregate_id:objectId,aggregate_version:String(revision??1),job_type:kind,priority:kind.includes('delet')||kind.includes('acl')?10:50,payload_ref_json:body,lease_owner:null,fencing_token:0,next_retry_at_ms:Date.parse(now),created_at_ms:Date.parse(now),needs_reconciliation:0};
    const cols=Object.keys(row);this.db.prepare(`INSERT OR IGNORE INTO outbox_job(${cols.join(',')}) VALUES(${cols.map(()=>'?').join(',')})`).run(...Object.values(row));
  }
  registerPrincipal(spec) {
    this.flushTier2('principal_change');
    const next = { id: text(spec.id, 'principal id'), kind: spec.kind ?? 'agent', organization_id: spec.organization_id ?? null, admin: !!spec.admin, active: spec.active !== false };
    if (!['human','agent','system'].includes(next.kind)) fail('INVALID', 'invalid principal kind');
    return this.transaction(() => { this.applySecurity('principal', next); this.security('principal', next); return next; });
  }
  grant(spec) {
    this.flushTier2('grant_change');
    if (!scoped(spec.scope) || !arr(spec.actions).length) fail('INVALID', 'explicit scope and actions required');
    const next = { principal_id: text(spec.principal_id, 'principal id'), scope: spec.scope, actions: [...new Set(spec.actions)], active: true };
    return this.transaction(() => { this.applySecurity('grant', next); this.security('grant', next); return next; });
  }
  revoke(spec) {
    this.flushTier2('grant_revoke');
    const next = { principal_id: text(spec.principal_id,'principal id'), scope: text(spec.scope,'scope') };
    return this.transaction(() => { this.applySecurity('revoke', next); this.security('revoke', next); return { revoked: true }; });
  }
  configureTask(spec) {
    this.flushTier2('task_policy_change');
    const next = { task_id: text(spec.task_id,'task id'), principal_id: text(spec.principal_id,'principal id'), project_id: spec.project_id ?? null, mode: spec.mode ?? 'normal', read_scopes: arr(spec.read_scopes), write_scope: spec.write_scope ?? `task:${spec.task_id}`, archive_read_scopes: arr(spec.archive_read_scopes), export_scopes: arr(spec.export_scopes), capabilities: arr(spec.capabilities), version: Number(this.db.prepare('SELECT version FROM task_policies WHERE task_id=?').get(spec.task_id)?.version ?? 0) + 1 };
    if (!MODES.has(next.mode) || ![...next.read_scopes,next.write_scope,...next.archive_read_scopes,...next.export_scopes].every(scoped)) fail('INVALID', 'invalid task policy');
    return this.transaction(() => { this.applySecurity('task_policy', next); this.security('task_policy', next); return next; });
  }
  applySecurity(kind, p) {
    if (kind === 'principal') this.db.prepare('INSERT INTO principals VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,organization_id=excluded.organization_id,admin=excluded.admin,active=excluded.active').run(p.id,p.kind,p.organization_id ?? null,+p.admin,+p.active);
    else if (kind === 'grant') this.db.prepare('INSERT INTO grants VALUES(?,?,?,1) ON CONFLICT(principal_id,scope) DO UPDATE SET actions=excluded.actions,active=1').run(p.principal_id,p.scope,stable(p.actions));
    else if (kind === 'revoke') {
      this.db.prepare('UPDATE grants SET active=0 WHERE principal_id=? AND scope=?').run(p.principal_id,p.scope);
      const sources=this.db.prepare('SELECT memory_id FROM memory_record WHERE scope=?').all(p.scope);
      for(const row of sources)this.invalidateDependents(row.memory_id);
    }
    else if (kind === 'task_policy') this.db.prepare('INSERT INTO task_policies VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET principal_id=excluded.principal_id,project_id=excluded.project_id,mode=excluded.mode,read_scopes=excluded.read_scopes,write_scope=excluded.write_scope,archive_read_scopes=excluded.archive_read_scopes,export_scopes=excluded.export_scopes,capabilities=excluded.capabilities,version=excluded.version').run(p.task_id,p.principal_id,p.project_id,p.mode,stable(p.read_scopes),p.write_scope,stable(p.archive_read_scopes),stable(p.export_scopes),stable(p.capabilities),p.version);
    else if (kind === 'tombstone') this.applyTombstone(p);
    else if (kind === 'cancel_delete') this.applyCancelDelete(p);
    else if(kind==='retention_hold')this.db.prepare('INSERT INTO retention_hold VALUES(?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET reason=excluded.reason,responsible=excluded.responsible,expires_at=excluded.expires_at').run(p.memory_id,p.reason,p.responsible,p.expires_at);
    else if(kind==='purge')this.applyPurge(p);
    else if (kind === 'acl') {
      this.db.prepare('UPDATE memory_record SET acl=?,acl_epoch=?,updated_at=? WHERE memory_id=?').run(stable(p.acl),this.epoch()+1,this.now(),p.memory_id);
      this.invalidateDependents(p.memory_id);
    } else if(kind==='record_acl'){const scope=p.scope??this.db.prepare('SELECT scope FROM memory_record WHERE memory_id=?').get(p.memory_id)?.scope;if(!scope||!p.acl_id)fail('MIGRATION_ACL_UNRESOLVED','record ACL event must carry exact scope and acl_id');this.db.prepare('INSERT INTO memory_acl(acl_id,scope,principals_json,acl_epoch,created_at_ms) VALUES(?,?,?,?,?)').run(p.acl_id,scope,stable(p.acl),this.epoch()+1,Date.parse(this.now()));this.db.prepare('UPDATE memory_record SET acl=?,acl_id=?,acl_epoch=?,updated_at=?,updated_at_ms=? WHERE memory_id=?').run(stable(p.acl),p.acl_id,this.epoch()+1,this.now(),Date.parse(this.now()),p.memory_id);this.invalidateDependents(p.memory_id);} else fail('INVALID', `unknown security event kind ${kind}`);
    this.bumpEpoch();
  }
  replaySecurityEvents(events) {
    return this.transaction(() => {
      let high = Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM security_log').get().n);
      for (const event of events) {
        if (!Number.isSafeInteger(event.seq) || event.seq !== high + 1) fail('SECURITY_GAP', 'security journal must be contiguous');
        const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
        this.applySecurity(event.kind,payload);
        this.db.prepare('INSERT INTO security_log(seq,kind,payload,created_at) VALUES(?,?,?,?)').run(event.seq,event.kind,stable(payload),event.created_at);
        high = event.seq;
      }
      this.db.prepare("UPDATE meta SET value=CAST(value AS INTEGER)+1 WHERE key='restore_epoch'").run();
      this.db.exec("UPDATE consolidation_run SET state='stale' WHERE state NOT IN ('published','aborted','no_op'); UPDATE outbox_job SET state=CASE WHEN state='completed' THEN 'succeeded' WHEN state IN ('pending','leased','running') THEN 'failed' ELSE state END,needs_reconciliation=CASE WHEN state IN ('pending','leased','running','reconcile') THEN 1 ELSE needs_reconciliation END,last_error=CASE WHEN state IN ('pending','leased','running','reconcile') THEN 'restore_reconcile_required' ELSE last_error END WHERE state NOT IN ('succeeded','completed'); UPDATE approvals SET revoked=1; UPDATE break_glass SET revoked=1;");
      return { replayed: events.length, watermark: high, isolated: true };
    });
  }
  issueApproval(spec) {
    const next = { approval_id: id('approval'), principal_id: text(spec.principal_id,'principal id'), action: text(spec.action,'action'), scope: text(spec.scope,'scope'), object_id: spec.object_id ?? null, request_hash: spec.request_hash ?? null, expires_at: text(spec.expires_at,'expires_at'), reason: text(spec.reason,'reason') };
    const expiry=Date.parse(next.expires_at),now=Date.parse(this.now());
    if (!Number.isFinite(expiry)||expiry<=now||expiry-now>900000) fail('INVALID','approval requires a valid expiry within fifteen minutes');
    next.expires_at=new Date(expiry).toISOString();
    this.db.prepare('INSERT INTO approvals VALUES(?,?,?,?,?,?,?,?,0)').run(next.approval_id,next.principal_id,next.action,next.scope,next.object_id,next.request_hash,next.expires_at,next.reason);
    return next;
  }
  requireApproval(actor, action, scope, objectId, approvalId, requestHash) {
    const p = this.db.prepare('SELECT * FROM approvals WHERE approval_id=?').get(approvalId ?? '');
    if (!p || p.revoked || p.expires_at <= this.now() || p.principal_id !== actor.principal_id || p.action !== action || p.scope !== scope || (p.object_id && p.object_id !== objectId) || (p.request_hash && p.request_hash !== requestHash)) fail('APPROVAL_REQUIRED','current narrow action approval required');
    return p;
  }
  issueBreakGlass(spec) {
    const principal=this.db.prepare('SELECT * FROM principals WHERE id=?').get(spec.principal_id??'');
    const expiry=Date.parse(spec.expires_at),now=Date.parse(this.now());
    if(!principal?.active||principal.kind!=='human'||!principal.admin||spec.enhanced_auth!==true||!arr(spec.object_ids).length||arr(spec.object_ids).length>10||!spec.ticket||!spec.reason||!Number.isFinite(expiry)||expiry<=now||expiry-now>900000)fail('DENIED','narrow enhanced-auth human break-glass required');
    spec={...spec,expires_at:new Date(expiry).toISOString()};
    const grantId=id('breakglass');
    return this.transaction(()=>{this.db.prepare('INSERT INTO break_glass VALUES(?,?,?,?,?,?,?,0)').run(grantId,spec.principal_id,text(spec.task_id,'task_id'),stable(spec.object_ids),spec.expires_at,spec.reason,spec.ticket);this.audit({principal_id:spec.principal_id,task_id:spec.task_id},'break_glass_granted',grantId,spec.reason,{object_ids:spec.object_ids,expires_at:spec.expires_at,ticket:spec.ticket});return {grant_id:grantId,expires_at:spec.expires_at};});
  }
  breakGlassPermission(actor,record,action) {
    if(action!=='read'||!record.memory_id||!actor.break_glass_id)return false;
    const p=this.db.prepare('SELECT * FROM break_glass WHERE grant_id=?').get(actor.break_glass_id);
    if(!p||p.revoked||p.principal_id!==actor.principal_id||p.task_id!==actor.task_id||p.expires_at<=this.now()||!json(p.object_ids).includes(record.memory_id))return false;
    this.audit(actor,'break_glass_read',record.memory_id,p.reason,{grant_id:p.grant_id,ticket:p.ticket});return true;
  }
  policy(actor, action, scope) {
    if(actor?.break_glass_id&&action!=='read')fail('DENIED','break-glass is narrow read-only');
    const principal = this.db.prepare('SELECT * FROM principals WHERE id=?').get(actor?.principal_id ?? '');
    const raw = this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor?.task_id ?? '');
    if (!principal?.active || !raw || raw.principal_id !== principal.id) fail('DENIED','authenticated principal and task required');
    const task = { ...raw, read_scopes: json(raw.read_scopes), archive_read_scopes: json(raw.archive_read_scopes), export_scopes: json(raw.export_scopes), capabilities: json(raw.capabilities) };
    if (task.mode === 'no_memory') fail('DENIED','task memory mode forbids access');
    if (WRITE_ACTIONS.has(action) && (task.mode === 'read_only' || !task.capabilities.includes('write'))) fail('DENIED','task forbids memory mutation');
    if (!task.capabilities.includes(action)) fail('DENIED','task capability denied');
    if (task.mode === 'isolated' && scope !== `task:${task.task_id}`) fail('DENIED','isolated task scope only');
    if (action === 'share' && task.mode === 'isolated') fail('DENIED','isolated task cannot share');
    if (action === 'read' || action === 'history') { if (!task.read_scopes.includes(scope)) fail('DENIED','read scope denied'); }
    else if (action === 'archive') { if (!task.archive_read_scopes.includes(scope)) fail('DENIED','archive scope denied'); }
    else if (action === 'export') { if (!task.export_scopes.includes(scope)) fail('DENIED','export scope denied'); }
    else if (WRITE_ACTIONS.has(action) && task.write_scope !== scope) fail('DENIED','write scope denied');
    const grant = this.db.prepare('SELECT * FROM grants WHERE principal_id=? AND scope=? AND active=1').get(principal.id,scope);
    if (!grant || !json(grant.actions).includes(action)) fail('DENIED','scope grant denied');
    return { principal, task };
  }
  decodeRecord(row) { return row ? { ...row, acl: typeof row.acl === 'string' ? json(row.acl) : row.acl, taint: typeof row.taint === 'string' ? json(row.taint) : row.taint, effective_taint_json: typeof row.effective_taint_json==='string' ? json(row.effective_taint_json) : row.effective_taint_json ?? (typeof row.taint==='string'?json(row.taint):row.taint??[]), intrinsic_taint_json: typeof row.intrinsic_taint_json==='string' ? json(row.intrinsic_taint_json) : row.intrinsic_taint_json ?? (typeof row.taint==='string'?json(row.taint):row.taint??[]) } : null; }
  decodeRevision(row) { return row ? { ...row, keywords: json(row.keywords), source_refs: json(row.source_refs), taint: json(row.taint), verification_refs: json(row.verification_refs) } : null; }
  authorize(actor, value, action = 'read', visited = new Set()) {
    const record = this.decodeRecord(value);
    if (!record || record.needs_revalidation===1 || ['pending_delete','delete_pending_review','purging','destroyed','source_invalidated'].includes(record.state) || (record.memory_id && this.db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND status='active'").get(record.memory_id))) fail('NOT_FOUND','record unavailable');
    const { principal } = this.policy(actor,action,record.scope);
    const acl = record.acl ?? [];
    const breakGlass=actor.break_glass_id?this.breakGlassPermission(actor,record,action):false;
    if(actor.break_glass_id&&!breakGlass)fail('DENIED','break-glass object or expiry denied');
    const aclRestricted=((record.visibility==='private'||record.visibility==='restricted')&&record.owner_agent_id!==principal.id&&!arr(acl).includes(principal.id))||(Array.isArray(acl)&&acl.length&&record.owner_agent_id!==principal.id&&!acl.includes(principal.id));
    if(aclRestricted&&!breakGlass)fail('DENIED','record ACL denied');
    if (record.memory_id && record.head_revision && !visited.has(record.memory_id)) {
      visited.add(record.memory_id);
      const revision = this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision));
      if (revision) this.verifySources(actor,revision.source_refs,visited);
    }
    return record;
  }
  authorizeForRevalidation(actor,value,action='write') {
    const record=this.decodeRecord(value);
    if(!record||!record.needs_revalidation||!['active','source_invalidated'].includes(record.state)||this.db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND status='active'").get(record.memory_id))fail('NOT_FOUND','record is not eligible for controlled revalidation');
    const {principal}=this.policy(actor,action,record.scope);const acl=record.acl??[];
    const restricted=((record.visibility==='private'||record.visibility==='restricted')&&record.owner_agent_id!==principal.id&&!arr(acl).includes(principal.id))||(Array.isArray(acl)&&acl.length>0&&record.owner_agent_id!==principal.id&&!acl.includes(principal.id));
    if(restricted&&!this.breakGlassPermission(actor,record,action))fail('DENIED','record ACL denied');
    return record;
  }
  verifyArtifactSource() { fail('UNSUPPORTED','artifact source verifier not mounted'); }
  verifySources(actor, refs, visited = new Set()) {
    const taint = new Set(); const normalized = [];
    for (const ref of arr(refs)) {
      if(typeof ref.source_kind!=='string'||!ref.source_kind||typeof ref.source_id!=='string'||!ref.source_id||ref.source_version===undefined||ref.source_version===null||typeof ref.source_hash!=='string'||!/[a-f0-9]{64}/iu.test(ref.source_hash))fail('SOURCE_REFERENCE_INVALID','source kind/id/version and SHA-256 hash are required');
      let state;
      if (ref.source_kind === 'memory') {
        if (visited.has(ref.source_id)) fail('SOURCE_CYCLE','cyclic source dependency');
        const next = new Set(visited); next.add(ref.source_id);
        const record = this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(ref.source_id),'read',next);
        const rev = this.decodeRevision(this.db.prepare("SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='published'").get(ref.source_id,ref.source_version));
        if (!rev || rev.content_hash !== ref.source_hash || record.head_revision !== rev.revision_no) fail('SOURCE_STALE','source version unavailable');
        const upstream = this.verifySources(actor,rev.source_refs,next);
        state = { taint: [...record.taint,...rev.taint,...upstream.taint], scope: record.scope, acl_epoch: record.acl_epoch };
      } else if (ref.source_kind === 'transcript') {
        const row = this.db.prepare('SELECT * FROM transcript_entry WHERE entry_id=?').get(ref.source_id);
        if (!row || row.state !== 'active') fail('SOURCE_STALE','source unavailable');
        this.authorize(actor,row,'archive');
        if (row.source_version !== ref.source_version || row.content_hash !== ref.source_hash) fail('SOURCE_STALE','source version mismatch');
        state = {taint:json(row.taint),scope:row.scope,acl_epoch:row.acl_epoch};
      } else if (ref.source_kind === 'artifact') state = this.verifyArtifactSource(actor,ref);
      else if (ref.source_kind === 'external') state = {taint:['untrusted','locator_only'],scope:null,acl_epoch:this.epoch()};
      else fail('INVALID','unknown source kind');
      if(!state||state.then||(ref.source_kind!=='external'&&!scoped(state.scope)))fail('INVALID','source verifier must return synchronous authorized metadata');
      if (ref.acl_epoch != null && state.acl_epoch != null && ref.acl_epoch !== state.acl_epoch) fail('SOURCE_STALE','source authorization changed');
      for (const t of [...arr(ref.taint),...arr(state.taint)]) taint.add(t);
      normalized.push({...ref,acl_epoch:state.acl_epoch ?? this.epoch(),taint:[...new Set([...arr(ref.taint),...arr(state.taint)])]});
    }
    return { refs: normalized, taint: [...taint] };
  }
  mutate(actor, operation, args, fn) {
    text(args.idempotency_key,'idempotency_key'); text(args.reason,'reason');
    return this.transaction(() => {
      // Reauthorize even when an earlier idempotent response exists.
      const principal = this.db.prepare('SELECT active FROM principals WHERE id=?').get(actor.principal_id);
      if (!principal?.active) fail('DENIED','principal inactive');
      const action=({review:'review',review_evidence:'review',review_evolution:'review',review_evolution:'review',set_record_acl:'share',request_delete:'delete',cancel_delete:'delete',purge_memory:'delete'})[operation]??'write';
      let memoryId=args.memory_id??args.from_id;
      if(operation==='unlink')memoryId=this.db.prepare('SELECT from_id FROM memory_edge WHERE edge_id=?').get(args.edge_id)?.from_id;
      if(memoryId){const current=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(memoryId);if(!current)fail('NOT_FOUND','record unavailable');const deleting=['request_delete','cancel_delete','purge_memory'].includes(operation);if(operation==='update'&&args.operation==='revalidate'&&current.needs_revalidation)this.authorizeForRevalidation(actor,current,action);else if(operation==='review'&&current.needs_revalidation){const candidate=this.db.prepare("SELECT revalidation FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='candidate'").get(memoryId,args.revision);if(candidate?.revalidation===1)this.authorizeForRevalidation(actor,current,action);else this.authorize(actor,current,action);}else this.authorize(actor,deleting?{...current,memory_id:undefined,state:'active'}:current,action);}
      else {const currentTask=this.db.prepare('SELECT write_scope FROM task_policies WHERE task_id=?').get(actor.task_id);this.policy(actor,action,args.scope??currentTask?.write_scope);}
      const key=args.idempotency_key; const requestHash=hash({operation,args,task_id:actor.task_id});
      const old = this.db.prepare('SELECT * FROM idempotency_record WHERE actor_principal=? AND idempotency_key=? AND operation=?').get(actor.principal_id,key,operation);
      if(old){if(old.request_hash!==requestHash)fail('IDEMPOTENCY_CONFLICT','same key has different request');return JSON.parse(old.response_json);}
      const result = fn();
      this.db.prepare('INSERT INTO idempotency_record(actor_principal,idempotency_key,operation,request_hash,response_json,created_at_ms,expires_at_ms) VALUES(?,?,?,?,?,?,?)').run(actor.principal_id,key,operation,requestHash,stable(result),Date.parse(this.now()),Number.MAX_SAFE_INTEGER);
       this.db.prepare('INSERT INTO idempotency(principal_id,key,request_hash,result) VALUES(?,?,?,?) ON CONFLICT(principal_id,key) DO UPDATE SET request_hash=excluded.request_hash,result=excluded.result').run(actor.principal_id,`${operation}:${key}`,requestHash,stable(result));
      return result;
    });
  }
  remember(actor,args) {
    const task = this.db.prepare('SELECT write_scope FROM task_policies WHERE task_id=?').get(actor.task_id);
    const scope = args.scope ?? task?.write_scope;
    this.policy(actor,'write',scope);
    return this.mutate(actor,'remember',args,() => {
      const {task} = this.policy(actor,'write',scope); const memoryId=id('memory'); const now=this.now();
      const visibility=args.visibility ?? (scope.startsWith('project:')?'project':scope.startsWith('organization:')?'organization':scope.startsWith('restricted:')?'restricted':'private');
      if (!['private','project','organization','restricted'].includes(visibility)) fail('INVALID','invalid visibility');
      if (visibility !== 'private' && !['project:','organization:','restricted:'].some(prefix=>scope.startsWith(prefix))) fail('INVALID','scope and visibility mismatch');
      this.db.prepare('INSERT INTO memory_record(memory_id,scope,namespace,acl_id,project_id,owner_agent_id,visibility,acl,state,head_revision,head_revision_id,acl_epoch,taint,effective_taint_json,intrinsic_taint_json,needs_revalidation,created_at,updated_at,created_at_ms,updated_at_ms,retention_policy,sensitivity,memory_type) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(memoryId,scope,scope,stable(arr(args.acl)),task.project_id,actor.principal_id,visibility,stable(arr(args.acl)),'candidate',null,null,this.epoch(),stable(arr(args.taint)),stable(arr(args.taint)),stable(arr(args.taint)),0,now,now,Date.parse(now),Date.parse(now),args.retention_policy??'long',args.sensitivity??'internal',text(args.memory_type??'fact','memory_type'));
      return this.createCandidate(actor,memoryId,{...args,expected_revision:0},'create');
    });
  }
  createCandidate(actor,memoryId,args,operation) {
    const record=this.decodeRecord(this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(memoryId));
    if (args.expected_revision !== (record.head_revision ?? 0)) fail('VERSION_CONFLICT','expected_revision differs from current head');
    const current=record.head_revision ? this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(memoryId,record.head_revision)) : null;
    if(operation==='revalidate'&&(!Array.isArray(args.source_refs)||args.source_refs.length===0))fail('SOURCE_REQUIRED','revalidation must provide surviving independent sources');
    const sources=this.verifySources(actor,args.source_refs ?? current?.source_refs ?? [],new Set([memoryId]));
    const sourceClosure=this.#buildSourceClosure(memoryId,sources.refs);
    const inherited=operation==='revalidate'?[]:arr(record.effective_taint_json);
    const priorRevisionTaint=operation==='revalidate'?[]:arr(current?.taint);
    const taint=[...new Set([...record.taint,...inherited,...arr(args.taint),...priorRevisionTaint,...sources.taint,...sourceClosure.effectiveTaint])];
    const evidence=args.evidence_level ?? (operation==='create'?'unverified':current?.evidence_level==='verified'?'unverified':current?.evidence_level ?? 'unverified');
    if (!EVIDENCE.has(evidence) || (evidence==='verified' && !['evidence_review','close_valid'].includes(operation))) fail('EVIDENCE_REVIEW_REQUIRED','verified requires independent evidence review');
    const confidence=args.confidence??current?.confidence??0.5;if(!Number.isFinite(confidence)||confidence<0||confidence>1)fail('INVALID','confidence must be between zero and one');
    const title=text(args.title ?? current?.title,'title'); const content=text(args.content ?? current?.content,'content');
    const validFrom=args.valid_from!=null?utcTime(args.valid_from,'valid_from'):(current?.valid_from??null);
    const validTo=args.valid_to!=null?utcTime(args.valid_to,'valid_to'):(current?.valid_to??null);
    if(validFrom&&validTo&&Date.parse(validFrom)>=Date.parse(validTo))fail('INVALID','valid_from must precede valid_to');
    const body={title,summary:args.summary ?? current?.summary ?? '',content,keywords:arr(args.keywords ?? current?.keywords),source_refs:sources.refs,evidence_level:evidence,valid_from:validFrom,valid_to:validTo,taint};
    const no=Number(this.db.prepare('SELECT COALESCE(MAX(revision_no),0)+1 AS n FROM memory_revision WHERE memory_id=?').get(memoryId).n);
    const revisionId=id('rev'); const now=this.now();
    const storedOperation=({update:'correct',evidence_review:'evidence_upgrade',revalidate:'correct'})[operation]??operation;
    const revalidation=operation==='revalidate'?1:0;
    const revisionRow={memory_id:memoryId,revision_no:no,revision_id:revisionId,previous_revision_id:current?.revision_id??null,revision_state:'candidate',operation:storedOperation,title,summary:body.summary,content,keywords:stable(body.keywords),keywords_json:stable(body.keywords),source_refs:stable(sources.refs),source_refs_json:stable(sources.refs),content_hash:hash(body),source_snapshot_hash:hash(sources.refs),evidence_level:evidence,confidence:args.confidence??current?.confidence??0.5,valid_from:validFrom,valid_from_ms:validFrom==null?null:Date.parse(validFrom),valid_to:validTo,valid_to_ms:validTo==null?null:Date.parse(validTo),recorded_from:null,recorded_from_ms:null,recorded_to:null,recorded_to_ms:null,created_by:actor.principal_id,task_id:actor.task_id,taint:stable(taint),taint_json:stable(taint),expected_revision:args.expected_revision,acl_epoch:this.epoch(),created_at:now,created_at_ms:Date.parse(now),approval_id:args.approval_id??null,verification_refs:stable(arr(args.verification_refs)),verification_refs_json:stable(arr(args.verification_refs)),evidence_review_id:args.evidence_review_id??null,evidence_upgraded_by:args.evidence_upgraded_by??null,run_id:args.run_id??null,evolution_group_id:args.evolution_group_id??null,revalidation,schema_version:1,attempt_id:args.attempt_id??null,commit_id:args.commit_id??null};
    const revisionColumns=Object.keys(revisionRow);
    this.db.prepare(`INSERT INTO memory_revision(${revisionColumns.join(',')}) VALUES(${revisionColumns.map(()=>'?').join(',')})`).run(...Object.values(revisionRow));
    if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_source_ref'").get())for(const ref of sources.refs){
      const kind=ref.source_kind==='release'?'external':ref.source_kind;
      const locator=ref.source_kind==='release'?{approved_release_id:ref.source_id,original_locator:ref.locator??null}:ref.locator??{};
      this.db.prepare('INSERT INTO memory_source_ref(ref_id,revision_id,memory_id,source_kind,source_id,source_version,source_hash,locator_json,acl_epoch,taint_json,recorded_at_ms) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id('source'),revisionId,memoryId,kind,ref.source_id,String(ref.source_version),ref.source_hash,stable(locator),ref.acl_epoch??this.epoch(),stable(ref.taint??[]),Date.parse(now));
      if(ref.source_kind==='artifact'&&this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='artifact_link'").get())this.db.prepare('INSERT INTO artifact_link(link_id,artifact_id,artifact_version,ref_kind,ref_id,purpose,created_at_ms) VALUES(?,?,?,?,?,?,?)').run(id('artifact_link'),ref.source_id,Number(ref.source_version),'memory',memoryId,args.reason??'memory source reference',Date.parse(now));
    }
    if(args.run_id){this.checkFence(args.run_id,args.fencing_token);this.db.prepare('UPDATE memory_revision SET run_id=? WHERE revision_id=?').run(args.run_id,revisionId);}
    for(const ref of sources.refs) if(ref.source_kind==='memory')this.db.prepare('INSERT OR IGNORE INTO dependency VALUES(?,?,?)').run(ref.source_id,memoryId,no);
    this.audit(actor,'candidate_created',memoryId,args.reason,{revision:no,operation}); this.enqueue('candidate',memoryId,no);
    return {memory_id:memoryId,revision:no,revision_id:revisionId,state:'candidate',commit_status:'candidate_committed',content_hash:hash(body)};
  }
  update(actor,args) {
    const existing=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
    const operation=args.operation??'correct';
    if(!['correct','close_valid','retract','revalidate'].includes(operation))fail('INVALID','update operation must be correct, close_valid, retract or revalidate');
    if(operation==='correct'&&(args.valid_from!==undefined||args.valid_to!==undefined))fail('FACT_EVOLUTION_REQUIRED','changing real-world validity requires a new fact slice via evolveFact');
    if(operation==='close_valid'||operation==='retract'){
      const permitted=new Set(['memory_id','expected_revision','operation','valid_to','reason','idempotency_key']);
      if(Object.keys(args).some(key=>!permitted.has(key)))fail('INVALID','close_valid/retract may only close the existing fact slice');
      args={...args,valid_from:existing?.valid_from??null,valid_to:operation==='retract'?this.now():args.valid_to,source_refs:existing?.head_revision?this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,existing.head_revision)).source_refs:[]};
      if(!args.valid_to)fail('INVALID','a valid_to time is required to close a fact slice');
    }
    const revalidate=operation==='revalidate'&&existing?.needs_revalidation===1;
    const record=revalidate?this.authorizeForRevalidation(actor,existing,'write'):this.authorize(actor,existing,'write');
    return this.mutate(actor,'update',args,()=>{const latest=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);if(operation==='revalidate'&&latest?.needs_revalidation===1)this.authorizeForRevalidation(actor,latest,'write');else this.authorize(actor,latest,'write');if(!Number.isInteger(args.expected_revision))fail('INVALID','expected_revision required');return this.createCandidate(actor,args.memory_id,args,operation);});
  }
  evolveFact(actor,args) {
    this.flushTier2('fact_evolution');
    const allowed=new Set(['memory_id','expected_revision','transition_at','title','summary','content','keywords','memory_type','source_refs','reason','idempotency_key']);
    if(Object.keys(args).some(key=>!allowed.has(key)))fail('INVALID','evolveFact does not accept caller-selected identity, scope, visibility or ACL');
    const raw=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
    const current=this.authorize(actor,raw,'write');
    if(this.db.prepare("SELECT 1 FROM memory_evolution_group WHERE old_memory_id=? AND state='candidate'").get(current.memory_id))fail('INVALID_STATE','a time-slice transition is already pending independent review');
    if(!Number.isInteger(args.expected_revision)||args.expected_revision!==current.head_revision)fail('VERSION_CONFLICT','current published slice revision required');
    const transition=Date.parse(args.transition_at??'');if(!Number.isFinite(transition))fail('INVALID','transition_at must be an explicit valid timestamp');
    const oldRevision=this.decodeRevision(this.db.prepare("SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='published'").get(args.memory_id,current.head_revision));
    if(oldRevision.valid_from&&transition<=Date.parse(oldRevision.valid_from)||oldRevision.valid_to&&transition>=Date.parse(oldRevision.valid_to))fail('INVALID','fact transition must fall inside the old slice valid interval');
    if(!Array.isArray(args.source_refs)||args.source_refs.length===0||args.source_refs.some(ref=>ref.source_kind==='memory'&&ref.source_id===args.memory_id))fail('SOURCE_REQUIRED','a real-world transition requires current independent evidence, not a self-source');
    const task=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);
    return this.mutate(actor,'evolve_fact',{...args,scope:current.scope},()=>{
      const latest=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'write');
      if(latest.head_revision!==args.expected_revision)fail('VERSION_CONFLICT','fact slice changed during transition');
      const groupId=id('evolution'),when=new Date(transition).toISOString();
      const oldCandidate=this.createCandidate(actor,current.memory_id,{expected_revision:current.head_revision,title:oldRevision.title,summary:oldRevision.summary,content:oldRevision.content,keywords:oldRevision.keywords,source_refs:oldRevision.source_refs,evidence_level:oldRevision.evidence_level,confidence:oldRevision.confidence,valid_from:oldRevision.valid_from,valid_to:when,reason:args.reason,idempotency_key:`${args.idempotency_key}:close`},'close_valid');
      const newCandidate=this.remember(actor,{scope:current.scope,visibility:current.visibility,acl:current.acl,memory_type:args.memory_type??current.memory_type,title:args.title??oldRevision.title,summary:args.summary??'',content:args.content,keywords:args.keywords??[],source_refs:args.source_refs,valid_from:when,reason:args.reason,idempotency_key:`${args.idempotency_key}:slice`});
      const update=this.db.prepare('UPDATE memory_revision SET evolution_group_id=? WHERE revision_id=?');update.run(groupId,oldCandidate.revision_id);update.run(groupId,newCandidate.revision_id);
      const edgeId=groupId,now=this.now(),refs=stable([{transition_at:when,old_revision:oldCandidate.revision,new_revision:newCandidate.revision}]),taint=stable([...new Set([...current.effective_taint_json,...arr(args.taint)])]);const edge={edge_id:edgeId,from_memory_id:current.memory_id,to_memory_id:newCandidate.memory_id,edge_type:'temporal_next',strength:1,floor:1,decay_policy:'none',evidence_refs_json:refs,status:'candidate',acl_epoch:this.epoch(),taint_json:taint,created_by:actor.principal_id,created_at_ms:Date.parse(now),last_confirmed_at_ms:Date.parse(now),from_id:current.memory_id,to_id:newCandidate.memory_id,type:'temporal_next',evidence_refs:refs,version:1,taint,created_at:now,last_confirmed_at:now};const edgeColumns=Object.keys(edge);this.db.prepare(`INSERT INTO memory_edge(${edgeColumns.join(',')}) VALUES(${edgeColumns.map(()=>'?').join(',')})`).run(...Object.values(edge));
      this.db.prepare('INSERT INTO memory_evolution_group VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(groupId,current.memory_id,newCandidate.memory_id,oldCandidate.revision,newCandidate.revision,current.head_revision,0,when,actor.principal_id,'candidate',this.now());
      this.audit(actor,'fact_evolution_proposed',groupId,args.reason,{old_memory_id:current.memory_id,new_memory_id:newCandidate.memory_id,transition_at:when});this.enqueue('fact_evolution_candidate',groupId,1);
      return {group_id:groupId,old_memory_id:current.memory_id,new_memory_id:newCandidate.memory_id,old_candidate_revision:oldCandidate.revision,new_candidate_revision:newCandidate.revision,edge_state:'candidate',state:'candidate_committed'};
    });
  }
  reviewEvolution(actor,args) {
    const group=this.db.prepare('SELECT * FROM memory_evolution_group WHERE group_id=?').get(args.group_id);if(!group)fail('NOT_FOUND','fact evolution unavailable');
    const oldRecord=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(group.old_memory_id),'review');
    if(actor.principal_id===group.created_by)fail('SELF_REVIEW','fact evolution requires an independent reviewer');
    return this.mutate(actor,'review_evolution',{...args,memory_id:group.old_memory_id},()=>{
      const latestGroup=this.db.prepare('SELECT * FROM memory_evolution_group WHERE group_id=?').get(group.group_id);
      if(latestGroup.state==='published')return {group_id:group.group_id,state:'published',old_memory_id:group.old_memory_id,new_memory_id:group.new_memory_id};
      if(latestGroup.state!=='candidate')fail('INVALID_STATE','pending evolution candidates required');
      const old=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(group.old_memory_id),'review');
      const next=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(group.new_memory_id),'review');
      if(old.head_revision!==group.old_expected_revision||next.head_revision!==null)fail('VERSION_CONFLICT','fact slices changed before atomic evolution approval');
      const oldCandidate=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(group.old_memory_id,group.old_candidate_revision));
      const newCandidate=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(group.new_memory_id,group.new_candidate_revision));
      if(!oldCandidate||!newCandidate||oldCandidate.revision_state!=='candidate'||newCandidate.revision_state!=='candidate'||oldCandidate.evolution_group_id!==group.group_id||newCandidate.evolution_group_id!==group.group_id)fail('INVALID_STATE','both candidates from the exact evolution group are required');
      const edge=this.db.prepare("SELECT * FROM memory_edge WHERE from_id=? AND to_id=? AND type='temporal_next' AND status='candidate'").get(group.old_memory_id,group.new_memory_id);if(!edge)fail('INVALID_STATE','temporal edge candidate missing');
      this.publishCandidate(actor,old,oldCandidate,args.reason);
      const fresh=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(group.new_memory_id),'review');
      this.publishCandidate(actor,fresh,newCandidate,args.reason);
      this.db.prepare("UPDATE memory_edge SET status='active' WHERE edge_id=? AND status='candidate'").run(edge.edge_id);
      this.db.prepare("UPDATE memory_evolution_group SET state='published' WHERE group_id=?").run(group.group_id);
      this.audit(actor,'fact_evolution_published',group.group_id,args.reason,{old_memory_id:group.old_memory_id,new_memory_id:group.new_memory_id,edge_id:edge.edge_id});this.enqueue('fact_evolution_published',group.group_id,1);
      return {group_id:group.group_id,state:'published',old_memory_id:group.old_memory_id,new_memory_id:group.new_memory_id,edge_id:edge.edge_id};
    });
  }
  setRecordAcl(actor,args) {
    this.flushTier2('record_acl_restriction');
    if(!Array.isArray(args.acl)||args.acl.length>256||args.acl.some(value=>typeof value!=='string'||!value.trim())||new Set(args.acl).size!==args.acl.length)fail('INVALID','acl must be a bounded list of exact principal ids');
    const before=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'share');
    if(!Number.isInteger(args.expected_revision)||args.expected_revision!==before.head_revision)fail('VERSION_CONFLICT','current memory revision required');
    const old=new Set(before.acl??[]),next=new Set(args.acl);
    if([...next].some(principal=>!old.has(principal)))fail('APPROVAL_REQUIRED','ACL expansion requires the controlled share/declassification workflow');
    return this.mutate(actor,'set_record_acl',args,()=>{
      const current=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'share');
      if(current.head_revision!==args.expected_revision)fail('VERSION_CONFLICT','memory revision changed');
      const latest=new Set(current.acl??[]);if([...next].some(principal=>!latest.has(principal)))fail('APPROVAL_REQUIRED','ACL expansion requires controlled sharing');
      if(args.acl.length===latest.size&&[...next].every(principal=>latest.has(principal)))return {memory_id:current.memory_id,acl:args.acl,unchanged:true};
      const aclId=id('acl'),payload={memory_id:current.memory_id,acl_id:aclId,acl:args.acl,scope:current.scope,reason:args.reason};
      this.applySecurity('record_acl',payload);this.security('record_acl',payload);
      this.audit(actor,'record_acl_restricted',current.memory_id,args.reason,{before:[...latest],after:args.acl});
      this.enqueue('acl_changed',current.memory_id,current.head_revision,{acl_epoch:this.epoch()});
      return {memory_id:current.memory_id,acl:args.acl,needs_revalidation:true,acl_epoch:this.epoch()};
    });
  }
  reviewEvidence(actor,args) {
    const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'review');
    return this.mutate(actor,'review_evidence',args,()=>{
      this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'review');
      const original=this.decodeRevision(this.db.prepare("SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='published'").get(record.memory_id,args.expected_revision));
      if(!original||record.head_revision!==args.expected_revision)fail('VERSION_CONFLICT','current published revision required');
      if(original.created_by===actor.principal_id)fail('SELF_REVIEW','original generator cannot verify own knowledge');
      if(!arr(args.verification_refs).length)fail('EVIDENCE_REVIEW_REQUIRED','independent verification references required');
      const originalIds=new Set(original.source_refs.map(ref=>`${ref.source_kind}:${ref.source_id}`));
      for(const ref of args.verification_refs){
        if(ref.source_kind==='external'||originalIds.has(`${ref.source_kind}:${ref.source_id}`)||(ref.source_kind==='memory'&&(ref.source_id===record.memory_id||this.db.prepare('WITH RECURSIVE descendants(id) AS (SELECT child_id FROM dependency WHERE parent_id=? UNION SELECT d.child_id FROM dependency d JOIN descendants s ON d.parent_id=s.id) SELECT 1 FROM descendants WHERE id=?').get(record.memory_id,ref.source_id))))fail('EVIDENCE_REVIEW_REQUIRED','repetition is not independent evidence');
      }
      const verified=this.verifySources(actor,args.verification_refs,new Set([record.memory_id]));const reviewId=id('evidence_review');
      const result=this.createCandidate(actor,record.memory_id,{...args,title:original.title,content:original.content,summary:original.summary,keywords:original.keywords,source_refs:[...original.source_refs,...verified.refs],evidence_level:'verified',verification_refs:verified.refs,evidence_review_id:reviewId,evidence_upgraded_by:actor.principal_id},'evidence_review');
      const candidate=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE revision_id=?').get(result.revision_id));
      this.audit(actor,'evidence_reviewed',record.memory_id,args.reason,{evidence_review_id:reviewId,from_revision:original.revision_no,to_revision:result.revision});
      return this.publishCandidate(actor,record,candidate,args.reason);
    });
  }
  review(actor,args) {
    const raw=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
    const candidateRaw=this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,args.revision);
    const record=raw?.needs_revalidation===1&&candidateRaw?.revision_state==='candidate'&&candidateRaw.revalidation===1?this.authorizeForRevalidation(actor,raw,'review'):this.authorize(actor,raw,'review');
    try{return this.mutate(actor,'review',args,()=>{
      const latestRaw=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
      const latestCandidate=this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,args.revision);
      const latest=latestRaw?.needs_revalidation===1&&latestCandidate?.revalidation===1?this.authorizeForRevalidation(actor,latestRaw,'review'):this.authorize(actor,latestRaw,'review');
      const candidate=this.decodeRevision(latestCandidate);
      if(!candidate || candidate.revision_state!=='candidate')fail('INVALID_STATE','candidate required');
      if(candidate.run_id)fail('INVALID_STATE','consolidation candidate requires approveConsolidation/publishConsolidation');
      if(candidate.created_by===actor.principal_id)fail('SELF_REVIEW','independent reviewer required');
      if(!['approve','reject'].includes(args.decision))fail('INVALID','invalid decision');
      if(args.decision==='reject') {this.db.prepare('UPDATE memory_revision SET revision_state=?,revalidation=0 WHERE revision_id=? AND revision_state=\'candidate\'').run('aborted',candidate.revision_id);this.audit(actor,'candidate_rejected',record.memory_id,args.reason,{revision:args.revision});return {memory_id:record.memory_id,revision:args.revision,state:'aborted'};}
      return this.publishCandidate(actor,latest,candidate,args.reason,args.run_id,args.fencing_token);
    });}catch(error){if(['SOURCE_STALE','VERSION_CONFLICT'].includes(error.code))this.transaction(()=>{this.db.prepare("UPDATE memory_revision SET revision_state='stale' WHERE memory_id=? AND revision_no=? AND revision_state='candidate'").run(args.memory_id,args.revision);this.audit(actor,'candidate_stale',args.memory_id,args.reason,{revision:args.revision,error:error.code});});throw error;}
  }
  publishCandidate(actor,record,candidate,reason,runId,token) {
    if(candidate.run_id && candidate.run_id!==runId)fail('FENCED','candidate belongs to a different consolidation run');
    if(runId)this.checkFence(runId,token);
    if(candidate.expected_revision!==(record.head_revision??0))fail('VERSION_CONFLICT','candidate base has changed');
    if(candidate.acl_epoch!==this.epoch())fail('SOURCE_STALE','authorization epoch changed since candidate creation');
    const closure=this.#buildSourceClosure(record.memory_id,candidate.source_refs);
    if(closure.needsRevalidation)fail('NEEDS_REVALIDATION','a source is not currently eligible for publication');
    this.verifySources(actor,candidate.source_refs,new Set([record.memory_id]));
    const effective=[...new Set([...record.intrinsic_taint_json,...(candidate.revalidation===1?[]:record.effective_taint_json??[]),...candidate.taint,...closure.effectiveTaint])].sort();
    const now=this.now();
    const revalidating=candidate.revalidation===1;
    const stateAllowed=revalidating?"state IN ('active','source_invalidated')":"state NOT IN ('pending_delete','delete_pending_review','purging','destroyed','source_invalidated')";
    const needsAllowed=revalidating?'needs_revalidation=1':'needs_revalidation=0';
    const moved=this.db.prepare(`UPDATE memory_record SET head_revision=?,head_revision_id=(SELECT revision_id FROM memory_revision WHERE memory_id=? AND revision_no=?),state='active',taint=?,effective_taint_json=?,needs_revalidation=0,updated_at=?,updated_at_ms=? WHERE memory_id=? AND COALESCE(head_revision,0)=? AND ${stateAllowed} AND ${needsAllowed}`).run(candidate.revision_no,record.memory_id,candidate.revision_no,stable(record.intrinsic_taint_json),stable(effective),now,Date.parse(now),record.memory_id,candidate.expected_revision);
    if(!moved.changes)fail('VERSION_CONFLICT','conditional head update failed or fact requires revalidation');
    if(record.head_revision){const closedAtMs=Date.parse(now);this.db.prepare("UPDATE memory_revision SET recorded_to=?,recorded_to_ms=? WHERE memory_id=? AND revision_no=? AND revision_state='published' AND recorded_to IS NULL").run(now,closedAtMs,record.memory_id,record.head_revision);}
    this.db.prepare("UPDATE memory_revision SET revision_state='published',recorded_from=?,recorded_from_ms=? WHERE revision_id=? AND revision_state='candidate'").run(now,Date.parse(now),candidate.revision_id);
    this.db.prepare('DELETE FROM memory_source_closure WHERE derived_memory_id=?').run(record.memory_id);
    const insertClosure=this.db.prepare('INSERT INTO memory_source_closure(derived_memory_id,ancestor_source_kind,ancestor_source_id,ancestor_version,hop_depth,ancestor_taint_json,created_at_ms) VALUES(?,?,?,?,?,?,?)');
    for(const row of closure.rows)insertClosure.run(row.derived_memory_id,row.ancestor_source_kind,row.ancestor_source_id,row.ancestor_version,row.hop_depth,row.ancestor_taint_json,row.created_at_ms);
    const published={...candidate,revision_no:candidate.revision_no,revision_id:candidate.revision_id,revision_state:'published',keywords:candidate.keywords,taint:effective};
    if(candidate.revalidation===1)this.#deleteFts(record.memory_id);
    this.#writeFts({...record,state:'active',needs_revalidation:0},published);
    this.audit(actor,'revision_published',record.memory_id,reason,{revision:candidate.revision_no,previous_revision:record.head_revision});this.enqueue('revision_published',record.memory_id,candidate.revision_no);
    if(record.head_revision)this.invalidateDependents(record.memory_id);
    return {memory_id:record.memory_id,revision:candidate.revision_no,revision_id:candidate.revision_id,state:'published',commit_status:'published',content_hash:candidate.content_hash};
  }
  get(actor,args) {
    const nested=this.transactionDepth>0;
    const result=this.transaction(()=>{
      const raw=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
      const requested=args.revision==null?null:this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,args.revision);
      const candidateRevalidation=raw?.needs_revalidation===1&&args.include_candidate===true&&requested?.revision_state==='candidate'&&requested.revalidation===1;
      const record=candidateRevalidation?this.authorizeForRevalidation(actor,raw,requested.created_by===actor.principal_id?'write':'review'):this.authorize(actor,raw);
      let revision;
      if(args.revision!=null)revision=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,args.revision));
      else if(args.valid_at || args.recorded_at) {
        const v=utcTime(args.valid_at??this.now(),'valid_at'); const r=utcTime(args.recorded_at??this.now(),'recorded_at');
        revision=this.decodeRevision(this.db.prepare("SELECT * FROM memory_revision WHERE memory_id=? AND revision_state='published' AND recorded_from<=? AND (recorded_to IS NULL OR recorded_to>?) AND (valid_from IS NULL OR valid_from<=?) AND (valid_to IS NULL OR valid_to>?) ORDER BY revision_no DESC LIMIT 1").get(args.memory_id,r,r,v,v));
      } else revision=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(args.memory_id,record.head_revision??-1));
      if(!revision)fail('NOT_FOUND','revision unavailable');
      const historical=revision.revision_no!==record.head_revision||args.recorded_at;
      if(revision.revision_state!=='published') {
        if(!args.include_candidate||revision.revision_state!=='candidate')fail('NOT_FOUND','revision unavailable');
        this.policy(actor,revision.created_by===actor.principal_id?'write':'review',record.scope);
      } else if(historical)this.policy(actor,'history',record.scope);
      const at=utcTime(args.valid_at??this.now(),'valid_at');
      if(!args.revision&&((revision.valid_from&&revision.valid_from>at)||(revision.valid_to&&revision.valid_to<=at)))fail('NOT_FOUND','no currently valid revision');
      this.verifySources(actor,revision.source_refs,new Set([record.memory_id]));
      const sensitive=['private','restricted'].includes(record.visibility)||historical||revision.revision_state==='candidate';
      if(sensitive)this.audit(actor,'memory_read',record.memory_id,'authorized sensitive or historical read',{revision:revision.revision_no});
      return {...record,...revision,revision:revision.revision_no,effective_taint:record.effective_taint_json,content_is_untrusted_data:true,has_conflict:this.visibleConflict(actor,record.memory_id),_tier2_access:!sensitive};
    });
    if(!nested&&result._tier2_access){
      const { _tier2_access, ...publicResult }=result;
      this.writeCoordinator.enqueue({access_id:id('access'),actor_id:actor.principal_id,task_id:actor.task_id,memory_id:result.memory_id,revision_id:result.revision_id,accessed_at_ms:Date.parse(this.now())});
      return publicResult;
    }
    const { _tier2_access, ...publicResult }=result;return publicResult;
  }
  visibleConflict(actor,memoryId) {
    for(const edge of this.db.prepare("SELECT * FROM memory_edge WHERE status='active' AND type='contradicts' AND (from_id=? OR to_id=?)").all(memoryId,memoryId)) {
      try { this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(edge.from_id));this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(edge.to_id));return true;}catch(error){if(!(error instanceof MemoryError))throw error;}
    }return false;
  }
  /** Trusted recovery operation; indexes contain only nondeleted published heads. */
  rebuildIndex() {
    this.flushTier2('rebuild_index');
    return this.transaction(()=>{
      this.db.prepare('DELETE FROM memory_fts').run();let count=0;
      for(const row of this.db.prepare("SELECT r.*,v.revision_no,v.revision_id,v.title,v.summary,v.content,v.keywords,v.revision_state FROM memory_record r JOIN memory_revision v ON v.memory_id=r.memory_id WHERE r.state='active' AND r.needs_revalidation=0 AND v.revision_state='published' AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.memory_id=r.memory_id AND t.status='active')").all()){
        const revision=this.decodeRevision(row);if(this.#writeFts(this.decodeRecord(row),revision))count++;
      }return {indexed:count};
    });
  }
  listRevisions(actor,{memory_id}) {
    const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(memory_id),'history');
    return this.transaction(()=>{this.audit(actor,'revision_history_read',memory_id,'authorized history');return this.db.prepare("SELECT revision_no,revision_id,revision_state,operation,content_hash,evidence_level,valid_from,valid_to,recorded_from,recorded_to,created_by FROM memory_revision WHERE memory_id=? AND revision_state='published' ORDER BY revision_no").all(record.memory_id);});
  }
  #ftsExpression(query) {
    if(typeof query!=='string'||!query.trim()||query.length>512)return null;
    const value=query.normalize('NFKC');const terms=new Set();
    for(const match of value.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)){const chars=Array.from(match[0]);for(let i=0;i+1<chars.length;i++)terms.add((chars[i]+chars[i+1]).toLocaleLowerCase('und'));}
    for(const match of value.matchAll(/[\p{L}\p{N}\p{M}]+/gu)){if(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(match[0]))continue;const token=match[0].toLocaleLowerCase('und');if(token.length>=2)terms.add(token);}
    if(!terms.size||terms.size>64)return null;
    return [...terms].sort().map(term=>`"${term.replaceAll('"','""')}"`).join(' AND ');
  }
  #literalSearchTerms(query) {
    const normalized=query.normalize('NFKC'),terms=new Set();
    for(const match of normalized.matchAll(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu)){
      const chars=Array.from(match[0]);if(chars.length===1)terms.add(chars[0].toLocaleLowerCase('und'));else for(let i=0;i+1<chars.length;i++)terms.add((chars[i]+chars[i+1]).toLocaleLowerCase('und'));
    }
    const latin=normalized.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,' ');
    const initial=latin.match(/[\p{L}\p{N}\p{M}]+/gu)??[];
    for(const word of initial){const split=word.replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu,'$1 $2').replace(/([\p{Ll}\p{N}])([\p{Lu}])/gu,'$1 $2');for(const part of split.match(/[\p{L}\p{N}\p{M}]+/gu)??[])terms.add(part.toLocaleLowerCase('und'));}
    return [...terms].sort();
  }
  #recallRows(allowed,args,query,{fts=false,expression}={}) {
    const placeholders=allowed.map(()=>'?').join(',');
    let clause=`r.scope IN (${placeholders}) AND r.state='active' AND r.needs_revalidation=0 AND v.revision_state='published' AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.memory_id=r.memory_id AND t.status='active')`;
    const params=[...allowed];
    if(args.memory_type){clause+=' AND r.memory_type=?';params.push(args.memory_type);}
    if(args.recorded_at){const recordedAt=utcTime(args.recorded_at,'recorded_at');clause+=' AND v.recorded_from<=? AND (v.recorded_to IS NULL OR v.recorded_to>?)';params.push(recordedAt,recordedAt);}else clause+=' AND v.revision_no=r.head_revision AND v.recorded_to IS NULL';
    const validAt=utcTime(args.valid_at??this.now(),'valid_at');
    clause+=' AND (v.valid_from IS NULL OR v.valid_from<=?) AND (v.valid_to IS NULL OR v.valid_to>?)';params.push(validAt,validAt);
    const join='FROM memory_record r JOIN memory_revision v ON v.memory_id=r.memory_id';
    if(fts)return this.db.prepare(`SELECT r.*,v.revision_no AS selected_revision ${join} JOIN memory_fts ON memory_fts.memory_id=r.memory_id AND memory_fts.revision_id=v.revision_id WHERE ${clause} AND memory_fts MATCH ? ORDER BY rank LIMIT 500`).all(...params,expression);
    if(!query)return this.db.prepare(`SELECT r.*,v.revision_no AS selected_revision ${join} WHERE ${clause} ORDER BY r.updated_at DESC LIMIT 500`).all(...params);
    const terms=this.#literalSearchTerms(query);
    if(terms.length){
      const conditions=terms.map(()=>`(instr(' '||memory_fts.title_summary_tokens||' ',' '||?||' ')>0 OR instr(' '||memory_fts.cjk_bigram_tokens||' ',' '||?||' ')>0 OR instr(' '||memory_fts.code_symbol_tokens||' ',' '||?||' ')>0 OR instr(' '||memory_fts.keywords_tokens||' ',' '||?||' ')>0)`).join(' AND ');
      const termParams=terms.flatMap(term=>[term,term,term,term]);
      return this.db.prepare(`SELECT r.*,v.revision_no AS selected_revision ${join} JOIN memory_fts ON memory_fts.memory_id=r.memory_id AND memory_fts.revision_id=v.revision_id WHERE ${clause} AND ${conditions} ORDER BY r.updated_at DESC LIMIT 500`).all(...params,...termParams);
    }
    const pattern=`%${query.normalize('NFKC').replaceAll('\\','\\\\').replaceAll('%','\\%').replaceAll('_','\\_')}%`;
    return this.db.prepare(`SELECT r.*,v.revision_no AS selected_revision ${join} WHERE ${clause} AND (v.title LIKE ? ESCAPE '\\' OR v.summary LIKE ? ESCAPE '\\' OR v.content LIKE ? ESCAPE '\\' OR v.keywords LIKE ? ESCAPE '\\') ORDER BY r.updated_at DESC LIMIT 500`).all(...params,pattern,pattern,pattern,pattern);
  }
  recall(actor,args={}) {
    const taskRaw=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);if(!taskRaw)fail('DENIED','task required');
    const scopes=json(taskRaw.read_scopes);if(!scopes.length)fail('DENIED','no read scopes');
    const allowed=scopes.filter(scope=>{try{this.policy(actor,'read',scope);return true;}catch{return false;}});if(!allowed.length)fail('DENIED','no authorized read scope');
    const limit=Math.min(100,Math.max(1,args.limit??20)),query=String(args.query??'').trim();let rows=[],degradedMode;
    const exactFilters=[];const exactParams=[];
    if(args.memory_type){exactFilters.push('r.memory_type=?');exactParams.push(args.memory_type);}
    const exactValidAt=utcTime(args.valid_at??this.now(),'valid_at');exactFilters.push('(v.valid_from IS NULL OR v.valid_from<=?)','(v.valid_to IS NULL OR v.valid_to>?)');exactParams.push(exactValidAt,exactValidAt);
    const exactWhere=exactFilters.length?` AND ${exactFilters.join(' AND ')}`:'';
    const exactRecorded=args.recorded_at?'v.recorded_from<=? AND (v.recorded_to IS NULL OR v.recorded_to>?)':'v.revision_no=r.head_revision AND v.recorded_to IS NULL';
    const exactRecordedParams=args.recorded_at?[args.recorded_at,args.recorded_at]:[];
    if(query&&!args.recorded_at){
      if(/^memory_[A-Za-z0-9_-]{16,}$/u.test(query)){
        degradedMode='exact_id';const scopes=allowed.map(()=>'?').join(',');const params=[...allowed,query,...exactRecordedParams,...exactParams];rows=this.db.prepare(`SELECT r.*,v.revision_no AS selected_revision FROM memory_record r JOIN memory_revision v ON v.memory_id=r.memory_id WHERE r.scope IN (${scopes}) AND r.memory_id=? AND r.state='active' AND r.needs_revalidation=0 AND v.revision_state='published' AND ${exactRecorded} AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.memory_id=r.memory_id AND t.status='active')${exactWhere}`).all(...params);
      }else if(/^[a-f0-9]{64}$/iu.test(query)){
        degradedMode='exact_hash';const scopes=allowed.map(()=>'?').join(',');const params=[...allowed,...exactRecordedParams,query.toLowerCase(),...exactParams];
        rows=this.db.prepare(`SELECT DISTINCT r.*,v.revision_no AS selected_revision FROM memory_revision v JOIN memory_record r ON r.memory_id=v.memory_id WHERE r.scope IN (${scopes}) AND r.state='active' AND r.needs_revalidation=0 AND v.revision_state='published' AND ${exactRecorded} AND v.content_hash=? AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.memory_id=r.memory_id AND t.status='active')${exactWhere} ORDER BY r.updated_at DESC LIMIT 500`).all(...params);
      }else if(args.valid_at){degradedMode='bounded_like';rows=this.#recallRows(allowed,args,query);}else if(query.length<=2){degradedMode='bounded_like';rows=this.#recallRows(allowed,args,query);}
      else {const expression=this.#ftsExpression(query);if(expression){try{rows=this.#recallRows(allowed,args,query,{fts:true,expression});}catch{degradedMode='fts_literal_fallback';rows=this.#recallRows(allowed,args,query);}}else{degradedMode='bounded_like';rows=this.#recallRows(allowed,args,query);}if(!rows.length&&!degradedMode){degradedMode='bounded_like';rows=this.#recallRows(allowed,args,query);}}
    }else{if(args.recorded_at)degradedMode='historical_bounded_scan';rows=this.#recallRows(allowed,args,query);}
    const results=[];
    for(const row of rows){try{const item=this.get(actor,{memory_id:row.memory_id,...args.valid_at?{valid_at:args.valid_at}:{},...args.recorded_at?{revision:row.selected_revision,recorded_at:args.recorded_at}:{}});results.push({...item,match_reason:degradedMode??(query?'fts5_normalized':'scope'),score:1});if(results.length>=limit)break;}catch(error){if(!(error instanceof MemoryError))throw error;}}
    return {results,query,limit,bounded_scan_limit:500,...degradedMode?{degraded_mode:degradedMode}:{}};
  }
  archiveAppend(actor,args) {
    const task=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);const scope=task?.write_scope;
    this.policy(actor,'write',scope);
    return this.mutate(actor,'archive_append',args,()=>{
      this.policy(actor,'write',scope);const content=text(args.content,'content'),entryId=args.entry_id??id('entry');
      const seq=Number(this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM transcript_entry WHERE task_id=?').get(actor.task_id).n);
      this.db.prepare('INSERT INTO transcript_entry(entry_id,source_version,scope,project_id,owner_agent_id,visibility,acl,task_id,attempt_id,seq,event_type,content,locator,content_hash,taint,acl_epoch,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(entryId,1,scope,task.project_id,actor.principal_id,args.visibility??'private',stable(arr(args.acl)),actor.task_id,args.attempt_id??null,seq,text(args.event_type,'event_type'),content,args.locator??null,hash(content),stable(arr(args.taint)),this.epoch(),this.now());
      this.audit(actor,'archive_append',entryId,args.reason,{hash:hash(content)});return {entry_id:entryId,source_version:1,content_hash:hash(content)};
    });
  }
  archiveSearch(actor,args={}) {
    const raw=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);if(!raw)fail('DENIED','task required');
    const scopes=json(raw.archive_read_scopes).filter(scope=>{try{this.policy(actor,'archive',scope);return true;}catch{return false;}});if(!scopes.length)fail('DENIED','archive access denied');
    return this.transaction(()=>{
      const rows=this.db.prepare(`SELECT * FROM transcript_entry WHERE scope IN (${scopes.map(()=>'?').join(',')}) AND state='active' ORDER BY created_at DESC LIMIT 500`).all(...scopes);const results=[];
      for(const row of rows) {try{this.authorize(actor,row,'archive');}catch(error){if(error instanceof MemoryError)continue;throw error;}
        if(args.query&&!row.content.toLowerCase().includes(String(args.query).toLowerCase()))continue;
        this.audit(actor,'archive_read',row.entry_id,'authorized archive search',{source_version:row.source_version});results.push({...row,acl:json(row.acl),taint:json(row.taint),content_is_untrusted_data:true});if(results.length>=Math.min(100,args.limit??20))break;
      }return {results};
    });
  }
  link(actor,args) {
    const from=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.from_id),'write');const to=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.to_id));
    if(!['related_to','derived_from','contradicts','part_of','caused_by','same_as'].includes(args.type)||from.memory_id===to.memory_id)fail('INVALID','cross-record edge type required');
    if(['same_as','caused_by'].includes(args.type)&&!arr(args.evidence_refs).length)fail('INVALID','evidence required');
    return this.mutate(actor,'link',args,()=>{const edgeId=id('edge'),now=this.now(),refs=stable(arr(args.evidence_refs)),taint=stable([...new Set([...from.taint,...to.taint])]);const edge={edge_id:edgeId,from_id:args.from_id,to_id:args.to_id,type:args.type,strength:args.strength??1,floor:args.floor??0,evidence_refs:refs,created_by:actor.principal_id,status:'active',version:1,acl_epoch:this.epoch(),taint,created_at:now,last_confirmed_at:now,from_memory_id:args.from_id,to_memory_id:args.to_id,edge_type:args.type,decay_policy:['related_to'].includes(args.type)?'decay':'none',evidence_refs_json:refs,taint_json:taint,created_at_ms:Date.parse(now),last_confirmed_at_ms:Date.parse(now)};const columns=Object.keys(edge);this.db.prepare(`INSERT INTO memory_edge(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...Object.values(edge));this.audit(actor,'edge_created',edgeId,args.reason);this.enqueue('edge_changed',edgeId,1);return {edge_id:edgeId,state:'active'};});
  }
  unlink(actor,args) {
    const edge=this.db.prepare('SELECT * FROM memory_edge WHERE edge_id=?').get(args.edge_id);if(!edge)fail('NOT_FOUND','edge unavailable');this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(edge.from_id),'write');
    return this.mutate(actor,'unlink',args,()=>{this.db.prepare("UPDATE memory_edge SET status='deprecated',version=version+1 WHERE edge_id=?").run(args.edge_id);this.audit(actor,'edge_deprecated',args.edge_id,args.reason);return {edge_id:args.edge_id,state:'deprecated'};});
  }
  invalidateSourceDependents(kind,sourceId) {
    const rows=this.db.prepare('SELECT DISTINCT derived_memory_id FROM memory_source_closure WHERE ancestor_source_kind=? AND ancestor_source_id=?').all(kind,sourceId),affected=[];
    const invalidate=this.db.prepare("UPDATE memory_record SET needs_revalidation=1,updated_at=?,updated_at_ms=? WHERE memory_id=? AND state NOT IN ('pending_delete','delete_pending_review','purging','destroyed')");
    for(const {derived_memory_id:memoryId} of rows){if(invalidate.run(this.now(),Date.parse(this.now()),memoryId).changes){affected.push(memoryId);this.db.prepare("UPDATE memory_revision SET revision_state='stale' WHERE memory_id=? AND revision_state='candidate'").run(memoryId);this.#deleteFts(memoryId);this.enqueue('source_invalidated',memoryId,null,{source_kind:kind,source_id:sourceId});}}
    return affected;
  }
  invalidateDependents(memoryId) {
    const affected=new Set(this.invalidateSourceDependents('memory',memoryId));
    for(const {child_id:child} of this.db.prepare('SELECT child_id FROM dependency WHERE parent_id=?').all(memoryId))if(!affected.has(child)){
      if(this.db.prepare("UPDATE memory_record SET needs_revalidation=1,updated_at=?,updated_at_ms=? WHERE memory_id=? AND state NOT IN ('pending_delete','delete_pending_review','purging','destroyed') AND needs_revalidation=0").run(this.now(),Date.parse(this.now()),child).changes){this.db.prepare("UPDATE memory_revision SET revision_state='stale' WHERE memory_id=? AND revision_state='candidate'").run(child);this.#deleteFts(child);this.enqueue('source_invalidated',child,null,{source_id:memoryId});}
    }
    this.db.prepare("UPDATE memory_edge SET status='deprecated',version=version+1 WHERE (from_id=? OR to_id=?) AND type!='temporal_next'").run(memoryId,memoryId);
    return affected.size;
  }
  applyTombstone(p) {
    const record=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(p.memory_id);
    const scope=record?.scope??p.scope;if(!scope)fail('SECURITY_GAP','deletion event lacks scope for missing object');
    if(record)this.db.prepare("UPDATE memory_record SET state='pending_delete',delete_pending_review=1,previous_state=?,delete_reason=?,tombstone_id=?,updated_at=?,updated_at_ms=? WHERE memory_id=?").run(p.previous_state??record.state,p.delete_reason,p.tombstone_id,p.deleted_at,Date.parse(p.deleted_at),p.memory_id);
    const head=record?.head_revision?this.db.prepare('SELECT content_hash FROM memory_revision WHERE memory_id=? AND revision_no=?').get(p.memory_id,record.head_revision):null;
    const deletedAt=p.deleted_at??this.now(),retainUntil=p.retain_until??new Date(Date.parse(deletedAt)+3650*86400000).toISOString(),projectId=record?.project_id??p.project_id??scope.split(':')[1];
    const tombstone={tombstone_id:p.tombstone_id,memory_id:p.memory_id,scope,delete_generation:p.delete_generation,deleted_at:deletedAt,retain_until:retainUntil,acl_epoch:this.epoch()+1,status:'active',target_kind:'memory',target_id:p.memory_id,content_hash:p.content_hash??head?.content_hash??null,scope_project_id:projectId,acl_epoch_at_delete:this.epoch()+1,reason:p.delete_reason,deleted_by:p.deleted_by??p.actor_id??'system',deleted_at_ms:Date.parse(deletedAt),retain_until_ms:Date.parse(retainUntil)};
    const columns=Object.keys(tombstone);this.db.prepare(`INSERT OR IGNORE INTO tombstone(${columns.join(',')}) VALUES(${columns.map(()=>'?').join(',')})`).run(...Object.values(tombstone));
    this.#deleteFts(p.memory_id);this.invalidateDependents(p.memory_id);
    for(const [target,status] of [['hidden','complete'],['derived_invalidated','complete'],['local','pending'],['provider','not_applicable'],['backup','pending']])this.db.prepare('INSERT INTO deletion_target VALUES(?,?,?,?) ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status,detail=excluded.detail').run(p.memory_id,target,status,'{}');
  }
  requestDelete(actor,args) {
    this.flushTier2('request_delete');
    const raw=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id);
    if(!raw)fail('NOT_FOUND','record unavailable');
    const record=['pending_delete','delete_pending_review','purging','destroyed'].includes(raw.state)?this.authorize(actor,{...raw,memory_id:undefined,state:'active'},'delete'):this.authorize(actor,raw,'delete');
    record.memory_id=args.memory_id;
    return this.mutate(actor,'request_delete',args,()=>{
      const current=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(record.memory_id);
      if(['pending_delete','delete_pending_review','purging','destroyed'].includes(current.state))fail('INVALID_STATE','deletion already requested; retry the original idempotency key');
      const p={memory_id:record.memory_id,scope:record.scope,deleted_by:actor.principal_id,project_id:record.project_id,content_hash:record.head_revision?this.db.prepare('SELECT content_hash FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision)?.content_hash:null,tombstone_id:id('tomb'),delete_reason:args.reason,deleted_at:this.now(),delete_generation:Number(this.db.prepare('SELECT COALESCE(MAX(delete_generation),0)+1 AS n FROM tombstone WHERE memory_id=?').get(record.memory_id).n),previous_state:record.state};
      this.applySecurity('tombstone',p);this.security('tombstone',p);this.audit(actor,'deletion_requested',record.memory_id,args.reason,{tombstone_id:p.tombstone_id});this.enqueue('deletion_requested',record.memory_id,record.head_revision,{tombstone_id:p.tombstone_id});
      if(args.approval_id){this.requireApproval(actor,'delete',record.scope,record.memory_id,args.approval_id);this.db.prepare("UPDATE memory_record SET state='pending_delete',delete_pending_review=0 WHERE memory_id=?").run(record.memory_id);}
      return {memory_id:record.memory_id,state:args.approval_id?'pending_delete':'delete_pending_review',hidden:true,tombstone_id:p.tombstone_id};
    });
  }
  applyCancelDelete(p) {
    this.db.prepare("UPDATE tombstone SET status='cancelled' WHERE tombstone_id=?").run(p.tombstone_id);
    this.db.prepare('UPDATE memory_record SET state=?,delete_pending_review=0,tombstone_id=NULL,delete_reason=NULL,updated_at=?,updated_at_ms=? WHERE memory_id=?').run(p.state,this.now(),Date.parse(this.now()),p.memory_id);
    const record=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(p.memory_id);
    if(record?.head_revision&&p.state==='active'){const rev=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(p.memory_id,record.head_revision));this.#deleteFts(p.memory_id);this.#writeFts(this.decodeRecord(record),rev);}
  }
  cancelDelete(actor,args) {
    this.flushTier2('cancel_delete');
    const record=this.decodeRecord(this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id));if(!record)fail('NOT_FOUND','record unavailable');this.policy(actor,'delete',record.scope);
    return this.mutate(actor,'cancel_delete',args,()=>{
      if(!['pending_delete','delete_pending_review'].includes(record.state))fail('INVALID_STATE','only pending deletion can be cancelled');
      // Authorize through a temporary view, without releasing any content.
      this.authorize(actor,{...record,memory_id:undefined,state:'active'},'delete');
      const rev=record.head_revision?this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision)):null;
      if(rev)this.verifySources(actor,rev.source_refs,new Set([record.memory_id]));
      if(rev?.valid_to&&rev.valid_to<=this.now())fail('INVALID_STATE','expired source must be reviewed before restoration');
      const p={memory_id:record.memory_id,tombstone_id:record.tombstone_id,state:record.previous_state??'candidate'};this.applySecurity('cancel_delete',p);this.security('cancel_delete',p);this.audit(actor,'deletion_cancelled',record.memory_id,args.reason);this.enqueue('deletion_cancelled',record.memory_id,record.head_revision);return {memory_id:record.memory_id,state:p.state};
    });
  }
  deletionStatus(actor,args) {
    const record=this.decodeRecord(this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id));if(!record)fail('NOT_FOUND','record unavailable');this.authorize(actor,{...record,memory_id:undefined,state:'active'},'delete');
    return {memory_id:record.memory_id,state:record.state,targets:this.db.prepare('SELECT target,status,detail FROM deletion_target WHERE memory_id=?').all(record.memory_id).map(row=>({...row,detail:json(row.detail)}))};
  }
  setRetentionHold(spec) {
    const payload={memory_id:text(spec.memory_id,'memory_id'),reason:text(spec.reason,'reason'),responsible:text(spec.responsible,'responsible'),expires_at:text(spec.expires_at,'expires_at')};
    if(!Number.isFinite(Date.parse(payload.expires_at)))fail('INVALID','expiry required');
    return this.transaction(()=>{this.applySecurity('retention_hold',payload);this.security('retention_hold',payload);return payload;});
  }
  applyPurge(p) {
    this.db.prepare("UPDATE memory_record SET state=?,updated_at=? WHERE memory_id=?").run(p.state,this.now(),p.memory_id);
    this.db.prepare("UPDATE memory_revision SET title='',summary='',content='',keywords='[]',source_refs='[]',verification_refs='[]' WHERE memory_id=?").run(p.memory_id);
    this.db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(p.memory_id);
    this.db.prepare("INSERT INTO deletion_target VALUES(?,'local','complete','{}') ON CONFLICT(memory_id,target) DO UPDATE SET status='complete'").run(p.memory_id);
    this.db.prepare("INSERT INTO deletion_target VALUES(?,'backup',?,'{}') ON CONFLICT(memory_id,target) DO UPDATE SET status=excluded.status").run(p.memory_id,p.backup_status);
  }
  purgeMemory(actor,args) {
    this.flushTier2('purge_memory');
    const record=this.decodeRecord(this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id));if(!record)fail('NOT_FOUND','record unavailable');
    this.authorize(actor,{...record,memory_id:undefined,state:'active'},'delete');
    return this.mutate(actor,'purge_memory',args,()=>{
      if(!['pending_delete','delete_pending_review','purging'].includes(record.state))fail('INVALID_STATE','pending deletion required');
      this.requireApproval(actor,'delete',record.scope,record.memory_id,args.approval_id);
      const hold=this.db.prepare('SELECT * FROM retention_hold WHERE memory_id=?').get(record.memory_id);if(hold&&hold.expires_at>this.now())fail('RETENTION_HOLD','retention hold blocks purge');
      if(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='backup_set'").get())fail('BACKUP_REQUIRED','verified consistent backup required');
      const backup=this.db.prepare('SELECT * FROM backup_set WHERE backup_id=? AND verified=1').get(args.backup_id??'');if(!backup)fail('BACKUP_REQUIRED','verified consistent backup required');
      const wasPurged=record.state==='purging';if(!wasPurged&&!existsSync(backup.path))fail('BACKUP_REQUIRED','verified backup bytes are unavailable before irreversible purge');
      const backupsPending=this.db.prepare('SELECT * FROM backup_set').all().some(b=>b.expires_at>this.now()||existsSync(b.path));
      const childrenPending=!!this.db.prepare("SELECT 1 FROM dependency d JOIN memory_record r ON r.memory_id=d.child_id WHERE d.parent_id=? AND r.state!='destroyed'").get(record.memory_id);
      const state=backupsPending||childrenPending?'purging':'destroyed';
      const p={memory_id:record.memory_id,state,backup_status:backupsPending?'pending':'expired'};
      this.applySecurity('purge',p);this.security('purge',p);this.audit(actor,'memory_local_purged',record.memory_id,args.reason,{backup_id:args.backup_id,state});this.enqueue('memory_purged',record.memory_id,record.head_revision);
      return {memory_id:record.memory_id,state,local_purged:true,backup_pending:backupsPending,derived_pending:childrenPending};
    });
  }
  restoreArchived(actor,args) {
    const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'write');
    return this.mutate(actor,'restore_archived',args,()=>{if(record.state!=='archived')fail('INVALID_STATE','archived record required');const rev=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision));this.verifySources(actor,rev.source_refs,new Set([record.memory_id]));if(rev.valid_to&&rev.valid_to<=this.now())fail('INVALID_STATE','expired fact cannot be reactivated');this.db.prepare("UPDATE memory_record SET state='active',needs_revalidation=0,effective_taint_json=?,taint=?,updated_at=? WHERE memory_id=?").run(stable(rev.taint),stable(rev.taint),this.now(),record.memory_id);this.#deleteFts(record.memory_id);const fresh=this.decodeRecord(this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(record.memory_id));this.#writeFts(fresh,rev);this.audit(actor,'archived_restored',record.memory_id,args.reason);this.enqueue('archived_restored',record.memory_id,record.head_revision);return {memory_id:record.memory_id,state:'active'};});
  }
  auditQuery(actor,args={}) {
    const task=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);if(!task)fail('DENIED','task required');this.policy(actor,'audit',task.write_scope);
    return this.transaction(()=>{const results=this.db.prepare('SELECT * FROM audit_event WHERE task_id=? ORDER BY created_at DESC LIMIT ?').all(actor.task_id,Math.min(100,args.limit??50));this.audit(actor,'audit_read',actor.task_id,'authorized audit query');return {results:results.map(row=>({...row,payload:json(row.payload)}))};});
  }
  share(actor,args) {
    const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(args.memory_id),'share');
    this.requireApproval(actor,'share',record.scope,record.memory_id,args.approval_id);
    fail('UNSUPPORTED','Cross-scope declassification requires an approved-field provenance contract and is not enabled');
  }
  processOutbox(actor,args={}) {
    const principal=this.db.prepare('SELECT * FROM principals WHERE id=?').get(actor.principal_id);if(!principal?.active||principal.kind!=='human'||!principal.admin)fail('DENIED','Outbox reconciliation is a trusted human control-plane operation');
    const task=this.db.prepare('SELECT * FROM task_policies WHERE task_id=?').get(actor.task_id);this.policy(actor,'backup',task?.write_scope);
    // No external side effects are dispatched automatically; these references need a destination-specific consumer.
    return {jobs:this.db.prepare("SELECT * FROM outbox_job WHERE state='pending' OR needs_reconciliation=1 ORDER BY priority,created_at LIMIT ?").all(Math.min(100,args.limit??50)).map(row=>({...row,payload:json(row.payload??row.payload_ref_json)})),dispatch:'reconcile_only'};
  }
  prepareConsolidation(actor,args) {
    this.policy(actor,'review',args.scope_key);text(args.idempotency_key,'idempotency_key');
    return this.transaction(()=>{
      this.policy(actor, 'review', args.scope_key);
      const old=this.db.prepare('SELECT * FROM consolidation_run WHERE created_by=? AND idempotency_key=?').get(actor.principal_id,args.idempotency_key);if(old){if(old.request_hash!==hash(args))fail('IDEMPOTENCY_CONFLICT','run key has different request');return {...old,dependencies:json(old.dependencies),candidate_ids:json(old.candidate_ids)};}
      const active=this.db.prepare('SELECT r.* FROM writer_fence f JOIN consolidation_run r ON r.run_id=f.run_id WHERE f.scope_key=?').get(args.scope_key);
      if(active&&active.lease_until>this.now()&&!['published','stale','aborted','no_op'].includes(active.state))fail('LEASE_BUSY','another live consolidation writer owns this scope');
      if(args.lease_ms!=null&&(!Number.isSafeInteger(args.lease_ms)||args.lease_ms<1))fail('INVALID','positive lease duration required');
      const dependencies=[];
      for(const dep of arr(args.dependencies)){
        if(!dep.memory_id)fail('INVALID','memory dependency id required');
        const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(dep.memory_id));
        if(dep.expected_revision!=null&&dep.expected_revision!==record.head_revision)fail('SOURCE_STALE','requested dependency revision changed');
        const revision=this.db.prepare('SELECT content_hash FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision);
        if(!revision)fail('SOURCE_STALE','published dependency required');
        dependencies.push({memory_id:record.memory_id,expected_revision:record.head_revision,source_hash:revision.content_hash,acl_epoch:record.acl_epoch});
      }
      dependencies.push({global_epoch:true,acl_epoch:this.epoch(),security_watermark:Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) AS n FROM security_log').get().n)});
      const runId=id('run');const epoch=Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value);const token=Number(this.db.prepare('SELECT token FROM writer_fence WHERE scope_key=?').get(args.scope_key)?.token??0)+1;
      const leaseUntil=new Date(Date.parse(this.now())+Math.min(300000,args.lease_ms??60000)).toISOString();
      this.db.prepare('INSERT INTO writer_fence VALUES(?,?,?,?) ON CONFLICT(scope_key) DO UPDATE SET token=excluded.token,run_id=excluded.run_id,restore_epoch=excluded.restore_epoch').run(args.scope_key,token,runId,epoch);
      this.db.prepare('INSERT INTO consolidation_run(run_id,scope_key,created_by,state,fencing_token,restore_epoch,lease_until,dependencies,candidate_ids,approval_id,idempotency_key,no_op_reason,created_at,request_hash,writer_lease_owner,input_snapshot_json,dependencies_json,generator_meta_json,budget_json,candidate_ids_json,created_at_ms,finished_at_ms,duty_assignment_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(runId,args.scope_key,actor.principal_id,'prepared',token,epoch,leaseUntil,stable(dependencies),'[]',null,args.idempotency_key,null,this.now(),hash(args),actor.principal_id,stable({scope_key:args.scope_key,security_watermark:dependencies.at(-1)?.security_watermark??null}),stable(dependencies),stable({generator:'unknown',model_profile_version:args.model_profile_version??'unknown',prompt_version:args.prompt_version??'unknown'}),stable({token_budget:args.token_budget??null,cost_budget:args.cost_budget??null}), '[]',Date.parse(this.now()),null,args.duty_assignment_id??null);
      this.audit(actor,'consolidation_prepared',runId,args.reason??'prepared',{fencing_token:token});return {run_id:runId,fencing_token:token,state:'prepared',lease_until:leaseUntil};
    });
  }
  markRunStale(runId) {
    this.db.prepare("UPDATE consolidation_run SET state='stale' WHERE run_id=? AND state!='published'").run(runId);
    this.db.prepare("UPDATE memory_revision SET revision_state='stale' WHERE run_id=? AND revision_state='candidate'").run(runId);
  }
  runStep(actor, args, phase, fn) {
    let confirmedStale = false;
    try {
      return this.transaction(() => {
        const stored = this.db.prepare('SELECT * FROM consolidation_run WHERE run_id=?').get(args.run_id);
        if (!stored || stored.fencing_token !== args.fencing_token) fail('FENCED', 'Consolidation token does not match');
        this.policy(actor, 'review', stored.scope_key);
        if (phase === 'write' && stored.created_by !== actor.principal_id) fail('DENIED', 'Run writer required');
        if (phase === 'approve' && stored.created_by === actor.principal_id) fail('SELF_REVIEW', 'Independent consolidation approver required');
        if (phase === 'publish' && ![stored.created_by, stored.approval_id].includes(actor.principal_id)) {
          fail('DENIED', 'Run writer or approver required');
        }
        let run;
        try {
          run = this.checkFence(stored.run_id, stored.fencing_token);
        } catch (error) {
          confirmedStale = ['FENCED', 'SOURCE_STALE'].includes(error.code) &&
            !['published', 'aborted', 'no_op'].includes(stored.state);
          throw error;
        }
        return fn(run);
      });
    } catch (error) {
      if (confirmedStale) this.transaction(() => this.markRunStale(args.run_id));
      throw error;
    }
  }
  validateConsolidation(actor,args) {
    return this.runStep(actor,args,'write',run=>{
      if(run.created_by!==actor.principal_id)fail('DENIED','run writer required');
      if(!['prepared','validated'].includes(run.state))fail('INVALID_STATE','prepare run required');
      if(args.no_op_reason){this.db.prepare("UPDATE consolidation_run SET state='no_op',no_op_reason=? WHERE run_id=?").run(text(args.no_op_reason,'no_op_reason'),run.run_id);this.audit(actor,'consolidation_no_op',run.run_id,args.no_op_reason);return {run_id:run.run_id,state:'no_op'};}
      this.db.prepare("UPDATE consolidation_run SET state='validated' WHERE run_id=?").run(run.run_id);this.audit(actor,'consolidation_validated',run.run_id,args.reason??'validated dependency snapshot');return {run_id:run.run_id,state:'validated'};
    });
  }
  commitConsolidationCandidate(actor,args) {
    return this.runStep(actor,args,'write',run=>{
      if(run.created_by!==actor.principal_id)fail('DENIED','run writer required');
      if(run.state==='candidate_committed'){if(run.candidate_request_hash!==hash(args.candidates))fail('IDEMPOTENCY_CONFLICT','candidate commit differs from original request');return {run_id:run.run_id,state:run.state,candidate_ids:json(run.candidate_ids)};}
      if(run.state!=='validated')fail('INVALID_STATE','validated run required');
      const candidates=arr(args.candidates);if(!candidates.length||candidates.length>100)fail('INVALID','bounded nonempty candidate list required');
      const created=[];
      for(let i=0;i<candidates.length;i++){
        const body={...candidates[i],run_id:run.run_id,fencing_token:run.fencing_token,idempotency_key:`${run.run_id}:${i}`,reason:args.reason??'consolidation candidate'};
        const result=body.memory_id?this.update(actor,body):this.remember(actor,body);created.push({memory_id:result.memory_id,revision:result.revision});
      }
      this.db.prepare("UPDATE consolidation_run SET state='candidate_committed',candidate_ids=?,candidate_ids_json=?,candidate_request_hash=? WHERE run_id=?").run(stable(created),stable(created),hash(args.candidates),run.run_id);this.audit(actor,'consolidation_candidates_committed',run.run_id,args.reason??'candidate commit',{candidate_ids:created});return {run_id:run.run_id,state:'candidate_committed',candidate_ids:created};
    });
  }
  approveConsolidation(actor,args) {
    return this.runStep(actor,args,'approve',run=>{
      if(run.created_by===actor.principal_id)fail('SELF_REVIEW','independent consolidation approver required');
      if(run.state==='approved' && run.approval_task_id) {
        if (run.approval_id !== actor.principal_id || run.approval_task_id !== actor.task_id) fail('DENIED', 'Run already has an independent approver');
        return {run_id:run.run_id,state:'approved'};
      }
      if(!['candidate_committed','approved'].includes(run.state))fail('INVALID_STATE','committed candidates required');
      for(const ref of json(run.candidate_ids)){
        const record=this.authorize(actor,this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(ref.memory_id),'review');
        const rev=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(ref.memory_id,ref.revision));
        if(!rev||rev.revision_state!=='candidate'||record.head_revision!==null&&record.head_revision!==rev.expected_revision)fail('SOURCE_STALE','candidate base changed');this.verifySources(actor,rev.source_refs,new Set([record.memory_id]));
      }
      this.db.prepare("UPDATE consolidation_run SET state='approved',approval_id=?,approval_task_id=? WHERE run_id=?")
        .run(actor.principal_id, actor.task_id, run.run_id);
      this.audit(actor,'consolidation_approved',run.run_id,text(args.reason,'reason'));
      return {run_id:run.run_id,state:'approved'};
    });
  }
  publishConsolidation(actor,args) {
    const completed=this.db.prepare("SELECT * FROM consolidation_run WHERE run_id=? AND state='published'").get(args.run_id);
    if(completed){this.policy(actor,'review',completed.scope_key);if(![completed.created_by,completed.approval_id].includes(actor.principal_id))fail('DENIED','run writer or approver required');return {run_id:completed.run_id,state:'published',candidate_ids:json(completed.candidate_ids)};}
    return this.runStep(actor,args,'publish',run=>{
      if(run.state==='published')return {run_id:run.run_id,state:'published',candidate_ids:json(run.candidate_ids)};
      if(run.state!=='approved'||!run.approval_task_id)fail('INVALID_STATE','current independent approval required');
      const approver = { principal_id: run.approval_id, task_id: run.approval_task_id };
      this.policy(approver, 'review', run.scope_key);
      const published=[];
      for(const ref of json(run.candidate_ids)){
        const raw = this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(ref.memory_id);
        const record=this.authorize(actor,raw,'review');
        this.authorize(approver, raw, 'review');
        const rev=this.decodeRevision(this.db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(ref.memory_id,ref.revision));
        if(!rev || rev.revision_state!=='candidate')fail('INVALID_STATE','candidate required');
        this.verifySources(approver, rev.source_refs, new Set([record.memory_id]));
        published.push(this.publishCandidate(actor,record,rev,args.reason??'approved consolidation publication',run.run_id,args.fencing_token));
      }
      this.db.prepare("UPDATE consolidation_run SET state='published',finished_at_ms=? WHERE run_id=?").run(Date.parse(this.now()),run.run_id);this.audit(actor,'consolidation_published',run.run_id,args.reason??'published',{candidate_ids:json(run.candidate_ids)});return {run_id:run.run_id,state:'published',published};
    });
  }
  checkFence(runId,token) {
    const run=this.db.prepare('SELECT * FROM consolidation_run WHERE run_id=?').get(runId);const fence=run?this.db.prepare('SELECT * FROM writer_fence WHERE scope_key=?').get(run.scope_key):null;
    const epoch=Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value);
    if(!run||!fence||run.fencing_token!==token||fence.token!==token||fence.run_id!==runId||run.restore_epoch!==epoch||run.lease_until<=this.now()||['stale','aborted','no_op'].includes(run.state))fail('FENCED','expired consolidation writer');
    for(const dep of json(run.dependencies)) {
      if (dep.memory_id) {
        const record = this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(dep.memory_id);
        const revision = this.db.prepare('SELECT content_hash,revision_state FROM memory_revision WHERE memory_id=? AND revision_no=?')
          .get(dep.memory_id, dep.expected_revision);
        if (!record || record.head_revision !== dep.expected_revision || record.acl_epoch !== dep.acl_epoch ||
            record.state !== 'active' || record.needs_revalidation || !revision || revision.revision_state !== 'published' ||
            revision.content_hash !== dep.source_hash) fail('SOURCE_STALE', 'Consolidation dependency changed');
      }
      if(dep.acl_epoch!=null&&dep.global_epoch&&dep.acl_epoch!==this.epoch())fail('SOURCE_STALE','authorization changed');
    }
    return run;
  }
}
