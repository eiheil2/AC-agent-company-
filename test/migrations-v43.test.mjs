import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { migrateV43 } from '../src/migrations-v43.mjs';
import { MemoryStore } from '../src/core.mjs';

function database(){
  const db=new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE memory_record(memory_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,state TEXT NOT NULL,head_revision INTEGER,taint TEXT NOT NULL DEFAULT '[]',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE memory_revision(memory_id TEXT NOT NULL,revision_no INTEGER NOT NULL,revision_id TEXT NOT NULL UNIQUE,revision_state TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL,content TEXT NOT NULL,keywords TEXT NOT NULL DEFAULT '[]',source_refs TEXT NOT NULL DEFAULT '[]',content_hash TEXT NOT NULL,taint TEXT NOT NULL DEFAULT '[]',recorded_to TEXT,created_at TEXT NOT NULL,PRIMARY KEY(memory_id,revision_no),FOREIGN KEY(memory_id) REFERENCES memory_record(memory_id));
    CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED,title,summary,content,keywords);
  `);
  return db;
}
function addMemory(db,{id,project='p',state='active',sources=[],taint='[]',created='2024-01-02T03:04:05.006Z',revisions=1}){
  db.prepare('INSERT INTO memory_record(memory_id,project_id,state,head_revision,taint,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(id,project,state,revisions,taint,created,created);
  for(let n=1;n<=revisions;n++)db.prepare('INSERT INTO memory_revision(memory_id,revision_no,revision_id,revision_state,title,summary,content,keywords,source_refs,content_hash,taint,recorded_to,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,n,`${id}-r${n}`,'published',`Title ${id}`,`Summary ${id}`,`Body ${id}`,'["tag"]',JSON.stringify(n===revisions?sources:[]),`hash-${id}-${n}`,'[]',n===revisions?null:`2024-01-01T00:00:00.000Z`,created);
}
const closure=(db,derived)=>db.prepare('SELECT * FROM memory_source_closure WHERE derived_memory_id=? ORDER BY hop_depth,ancestor_source_kind,ancestor_source_id').all(derived);
function json(value){return JSON.parse(value);}

test('upgrades legacy core schema, backfills closure/taint, rebuilds eight-column FTS',()=>{
  const db=database();try{
    addMemory(db,{id:'source',taint:'["sensitive"]'});
    addMemory(db,{id:'child',sources:[{source_kind:'memory',source_id:'source',source_version:1,source_hash:'hash-source-1'},{source_kind:'transcript',source_id:'entry-1',source_version:3,source_hash:'entry-hash'}]});
    const result=migrateV43(db,{nowMs:Date.parse('2026-11-28T12:00:00.000Z')});
    assert.deepEqual(result,{closureRows:2,revalidatedRecords:0,ftsRebuilt:true});
    assert.ok(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='needs_revalidation'));
    assert.ok(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='effective_taint_json'));
    assert.ok(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='last_accessed_at_ms'));
    const rows=closure(db,'child');assert.equal(rows.length,2);assert.equal(rows.find(r=>r.ancestor_source_id==='source').hop_depth,1);assert.equal(rows.find(r=>r.ancestor_source_id==='source').ancestor_version,'1');assert.equal(rows.find(r=>r.ancestor_source_id==='entry-1').hop_depth,1);
    assert.deepEqual(json(db.prepare('SELECT effective_taint_json FROM memory_record WHERE memory_id=?').get('child').effective_taint_json),['sensitive']);assert.equal(rows[0].created_at_ms,Date.parse('2024-01-02T03:04:05.006Z'));
    const ftsColumns=db.prepare('PRAGMA table_info(memory_fts)').all().map(row=>row.name);assert.deepEqual(ftsColumns,['memory_id','revision_id','project_id','title_summary_tokens','cjk_bigram_tokens','code_symbol_tokens','keywords_tokens']);
    const fts=db.prepare('SELECT * FROM memory_fts WHERE memory_id=?').get('child');assert.equal(fts.revision_id,'child-r1');assert.ok(fts.code_symbol_tokens.includes('child'));
    const again=migrateV43(db,{nowMs:Date.now()});assert.deepEqual(again,{closureRows:2,revalidatedRecords:0,ftsRebuilt:false});assert.equal(db.prepare('SELECT COUNT(*) n FROM memory_source_closure').get().n,2);
  }finally{db.close();}
});
test('replaces the legacy active-head index and preserves closed revision timestamps', () => {
  const db = database();
  try {
    addMemory(db, { id: 'published', revisions: 2 });
    db.exec("CREATE UNIQUE INDEX uq_memory_revision_active_recorded ON memory_revision(memory_id) WHERE revision_state='published' AND recorded_to IS NULL");
    db.prepare('INSERT INTO memory_record VALUES(?,?,?,?,?,?,?)').run('hidden', 'p', 'delete_pending_review', null, '[]', '2024-01-01T00:00:00.000Z', '2024-01-01T00:00:00.000Z');
    migrateV43(db);
    migrateV43(db);
    assert.match(db.prepare("SELECT sql FROM sqlite_master WHERE name='uq_memory_revision_active_recorded'").get().sql, /recorded_to_ms IS NULL/);
    assert.equal(db.prepare("SELECT recorded_to_ms FROM memory_revision WHERE revision_id='published-r1'").get().recorded_to_ms, Date.parse('2024-01-01T00:00:00.000Z'));
    assert.equal(db.prepare("SELECT head_revision FROM memory_record WHERE memory_id='hidden'").get().head_revision, null);
  } finally { db.close(); }
});

test('release sources stay opaque direct ancestors and expand their original memory lineage',()=>{
 const db=database();try{
  db.exec('CREATE TABLE release_snapshot(release_id TEXT PRIMARY KEY,source_memory_id TEXT,source_revision INTEGER,source_hash TEXT,status TEXT,taint TEXT);');
  addMemory(db,{id:'origin',sources:[{source_kind:'artifact',source_id:'art-1',source_version:2,source_hash:'artifact-hash'}]});
  db.prepare('INSERT INTO release_snapshot VALUES(?,?,?,?,?,?)').run('release-1','origin',1,'hash-origin-1','active','["approved-field"]');
  addMemory(db,{id:'recipient',sources:[{source_kind:'release',source_id:'release-1',source_version:1,source_hash:'release-hash'}]});
  const result=migrateV43(db,{nowMs:1});assert.equal(result.closureRows,4);
  const rows=closure(db,'recipient');assert.equal(rows.length,3);assert.equal(rows.find(r=>r.ancestor_source_kind==='release').hop_depth,1);assert.equal(rows.find(r=>r.ancestor_source_kind==='memory').hop_depth,2);assert.equal(rows.find(r=>r.ancestor_source_kind==='artifact').hop_depth,3);
  assert.deepEqual(json(rows.find(r=>r.ancestor_source_kind==='memory').ancestor_taint_json),['approved-field']);
 }finally{db.close();}
});
test('tombstoned, invalidated, or revoked release ancestors mark derived records for revalidation',()=>{
 const db=database();try{
  db.exec(`CREATE TABLE tombstone(tombstone_id TEXT PRIMARY KEY,memory_id TEXT,status TEXT);CREATE TABLE release_snapshot(release_id TEXT PRIMARY KEY,source_memory_id TEXT,source_revision INTEGER,source_hash TEXT,status TEXT,taint TEXT);`);
  addMemory(db,{id:'gone',state:'destroyed'});db.prepare('INSERT INTO tombstone VALUES(?,?,?)').run('tomb','gone','active');
  addMemory(db,{id:'retracted'});db.prepare('INSERT INTO release_snapshot VALUES(?,?,?,?,?,?)').run('rel','retracted',1,'hash-retracted-1','revoked','[]');
  addMemory(db,{id:'derived',sources:[{source_kind:'memory',source_id:'gone',source_version:1,source_hash:'hash-gone-1'},{source_kind:'release',source_id:'rel',source_version:1,source_hash:'release-hash'}]});
  const result=migrateV43(db,{nowMs:50});assert.equal(result.revalidatedRecords,1);assert.equal(db.prepare('SELECT needs_revalidation FROM memory_record WHERE memory_id=?').get('derived').needs_revalidation,1);
 }finally{db.close();}
});
test('duplicate active published heads fail closed and DDL/data roll back',()=>{
 const db=database();try{
  addMemory(db,{id:'ambiguous',revisions:2});db.prepare("UPDATE memory_revision SET recorded_to=NULL WHERE memory_id='ambiguous'").run();
  assert.throws(()=>migrateV43(db,{nowMs:2}),e=>e.code==='MIGRATION_DUPLICATE_HEAD');
  assert.equal(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='needs_revalidation'),false);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_source_closure'").get(),undefined);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='uq_memory_revision_active_recorded'").get(),undefined);
 }finally{db.close();}
});
test('a six-hop lineage fails closed and leaves schema and closure untouched',()=>{
 const db=database();try{
  for(let i=1;i<=7;i++)addMemory(db,{id:`m${i}`,sources:i===1?[]:[{source_kind:'memory',source_id:`m${i-1}`,source_version:1,source_hash:`hash-m${i-1}-1`}]});
  assert.throws(()=>migrateV43(db,{nowMs:4}),e=>e.code==='MIGRATION_DERIVATION_DEPTH');
  assert.equal(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='needs_revalidation'),false);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE name='memory_source_closure'").get().n,0);
 }finally{db.close();}
});
test('provenance cycles fail closed and savepoint rollback preserves caller transaction',()=>{
 const db=database();try{
  addMemory(db,{id:'left',sources:[{source_kind:'memory',source_id:'right',source_version:1,source_hash:'hash-right-1'}]});addMemory(db,{id:'right',sources:[{source_kind:'memory',source_id:'left',source_version:1,source_hash:'hash-left-1'}]});
  db.exec('BEGIN IMMEDIATE');db.prepare("INSERT INTO memory_record(memory_id,project_id,state,head_revision,taint,created_at,updated_at) VALUES('sentinel','p','candidate',NULL,'[]','x','x')").run();
  assert.throws(()=>migrateV43(db,{nowMs:5}),e=>['MIGRATION_DERIVATION_CYCLE','MIGRATION_AMBIGUOUS_HEAD'].includes(e.code));assert.equal(db.isTransaction,true);assert.ok(db.prepare("SELECT 1 FROM memory_record WHERE memory_id='sentinel'").get());assert.equal(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='needs_revalidation'),false);
  db.exec('ROLLBACK');
 }finally{if(db.isTransaction)db.exec('ROLLBACK');db.close();}
});
test('invalid source JSON, missing version, and stale source hash are not guessed',()=>{
 for(const [id,source,expected] of [
  ['bad-json','not json','MIGRATION_AMBIGUOUS'],
  ['no-version',[{source_kind:'external',source_id:'url'}],'MIGRATION_AMBIGUOUS'],
  ['bad-hash',[{source_kind:'memory',source_id:'root',source_version:1,source_hash:'forged'}],'MIGRATION_SOURCE_HASH'],
 ]){
  const db=database();try{addMemory(db,{id:'root'});addMemory(db,{id,sources:Array.isArray(source)?source:[]});if(!Array.isArray(source))db.prepare('UPDATE memory_revision SET source_refs=? WHERE memory_id=?').run(source,id);
   if(id==='no-version')db.prepare('UPDATE memory_revision SET source_refs=? WHERE memory_id=?').run(JSON.stringify(source),id);
   assert.throws(()=>migrateV43(db,{nowMs:7}),e=>e.code===expected);assert.equal(db.prepare('PRAGMA table_info(memory_record)').all().some(c=>c.name==='needs_revalidation'),false);
  }finally{db.close();}
 }
});
test('migration clock is deterministic and validates safe integer bounds',()=>{
 const db=database();try{addMemory(db,{id:'one'});migrateV43(db,{nowMs:()=>1234});assert.equal(closure(db,'one').length,0);assert.throws(()=>migrateV43(db,{nowMs:NaN}),e=>e.code==='MIGRATION_INVALID_CLOCK');}finally{db.close();}
});
test('canonical v4.3 head_revision_id and recorded_to_ms schema migrates without old aliases',()=>{
 const directory=mkdtempSync('/tmp/ac-v43-canonical-start-');const db=new DatabaseSync(join(directory,'ac.db'));try{
  db.exec(`CREATE TABLE memory_record(memory_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,owner_agent_id TEXT NOT NULL,visibility TEXT NOT NULL,acl_id TEXT NOT NULL,memory_type TEXT NOT NULL,head_revision_id TEXT,state TEXT NOT NULL,retention_policy TEXT NOT NULL,sensitivity TEXT NOT NULL,acl_epoch INTEGER NOT NULL,effective_taint_json TEXT NOT NULL DEFAULT '[]',needs_revalidation INTEGER NOT NULL DEFAULT 0,created_at_ms INTEGER NOT NULL,updated_at_ms INTEGER NOT NULL);
  CREATE TABLE memory_revision(revision_id TEXT PRIMARY KEY,memory_id TEXT NOT NULL,revision_no INTEGER NOT NULL,previous_revision_id TEXT,revision_state TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL,content TEXT NOT NULL,keywords_json TEXT NOT NULL,source_refs TEXT NOT NULL,content_hash TEXT NOT NULL,taint_json TEXT NOT NULL,recorded_from_ms INTEGER,recorded_to_ms INTEGER,created_at_ms INTEGER NOT NULL,UNIQUE(memory_id,revision_no));
  CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED,revision_id UNINDEXED,project_id UNINDEXED,title_summary_tokens,cjk_bigram_tokens,code_symbol_tokens,keywords_tokens,tokenize='unicode61 remove_diacritics 2');`);
  db.prepare('INSERT INTO memory_record VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('canonical','p','alice','project','acl-p','fact','canonical-r1','active','long','internal',1,'[]',0,1000,1000);
  db.prepare('INSERT INTO memory_revision VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('canonical-r1','canonical',1,null,'published','权限制定','租户隔离','ContextCheckpoint','["scope"]','[]','canonical-hash','["reviewed"]',500,null,900);
  db.exec('CREATE TABLE memory_acl(acl_id TEXT PRIMARY KEY,scope TEXT NOT NULL,principals_json TEXT NOT NULL,acl_epoch INTEGER NOT NULL,created_at_ms INTEGER NOT NULL)');db.prepare('INSERT INTO memory_acl VALUES(?,?,?,?,?)').run('acl-p','project:p','[]',1,1000);const result=migrateV43(db,{nowMs:2000});assert.deepEqual(result,{closureRows:0,revalidatedRecords:0,ftsRebuilt:true});
  assert.equal(db.prepare('SELECT last_accessed_at_ms FROM memory_record WHERE memory_id=?').get('canonical').last_accessed_at_ms,null);
  assert.deepEqual(json(db.prepare('SELECT effective_taint_json FROM memory_record WHERE memory_id=?').get('canonical').effective_taint_json),['reviewed']);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name='uq_memory_revision_active_recorded'").get());
  assert.equal(db.prepare('SELECT revision_id FROM memory_fts WHERE memory_id=?').get('canonical').revision_id,'canonical-r1');
  const result2=migrateV43(db,{nowMs:2001});assert.deepEqual(result2,{closureRows:0,revalidatedRecords:0,ftsRebuilt:false});db.close();
  const store=new MemoryStore({directory,clock:()=> '2026-11-29T07:00:00.000Z'});
  try{
   const caps=['read','write','review','history','delete','share','archive','artifact','context','audit','backup','export'];
   store.registerPrincipal({id:'alice',kind:'agent',organization_id:'org'});store.grant({principal_id:'alice',scope:'project:p',actions:caps});store.configureTask({task_id:'task-canonical',principal_id:'alice',project_id:'p',mode:'normal',read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:['project:p'],export_scopes:['project:p'],capabilities:caps});
   const actor={principal_id:'alice',task_id:'task-canonical'};assert.equal(store.get(actor,{memory_id:'canonical'}).revision_id,'canonical-r1');
   store.registerPrincipal({id:'reviewer',kind:'agent',organization_id:'org'});store.grant({principal_id:'reviewer',scope:'project:p',actions:caps});store.configureTask({task_id:'review-task',principal_id:'reviewer',project_id:'p',mode:'normal',read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:['project:p'],export_scopes:['project:p'],capabilities:caps});
   const candidate=store.remember(actor,{title:'new canonical fact',content:'canonical write works',visibility:'project',idempotency_key:'canonical-write',reason:'cold start roundtrip'});
   const published=store.review({principal_id:'reviewer',task_id:'review-task'},{memory_id:candidate.memory_id,revision:candidate.revision,decision:'approve',idempotency_key:'canonical-review',reason:'independent fixture reviewer'});
   assert.equal(published.state,'published');assert.equal(store.db.prepare('SELECT head_revision_id FROM memory_record WHERE memory_id=?').get(candidate.memory_id).head_revision_id,published.revision_id);
   assert.equal(store.db.prepare('SELECT count(*) AS n FROM memory_fts WHERE memory_id=?').get(candidate.memory_id).n,1);
  }finally{store.close();}
 }finally{if(db.isOpen)db.close();}
});
