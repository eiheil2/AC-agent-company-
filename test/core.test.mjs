import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore, MemoryError, hash } from '../src/core.mjs';
const actions=['read','write','review','delete','share','history','archive','artifact','context','audit','backup','export'];
function fixture(t,{clock}={}){
  const directory=mkdtempSync('/tmp/ac-core-test-');const store=new MemoryStore({directory,clock});t.after(()=>store.close());
  for(const p of ['alice','bob','admin']){store.registerPrincipal({id:p,kind:p==='admin'?'human':'agent',admin:p==='admin',organization_id:'org'});store.grant({principal_id:p,scope:'project:p',actions});store.configureTask({task_id:`task-${p}`,principal_id:p,project_id:'p',read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:['project:p'],export_scopes:['project:p'],capabilities:actions});}
  return {s:store,directory,a:{principal_id:'alice',task_id:'task-alice'},b:{principal_id:'bob',task_id:'task-bob'},admin:{principal_id:'admin',task_id:'task-admin'}};
}
function remember(s,a,extra={}){return s.remember(a,{title:'中文工程事实',content:'service_A uses config v1; 错误发生于 CI',idempotency_key:Math.random().toString(),reason:'preserve evidence',...extra});}
function publish(s,a,b,extra={}){const r=remember(s,a,extra);s.review(b,{memory_id:r.memory_id,revision:r.revision,decision:'approve',reason:'independent source inspection',idempotency_key:`review-${r.memory_id}`});return r;}
const throwsCode=(fn,code)=>assert.throws(fn,e=>e instanceof MemoryError&&e.code===code);

test('candidate is invisible by default; independent review publishes atomically',t=>{
 const {s,a,b}=fixture(t);const r=remember(s,a);assert.equal(s.recall(a).results.length,0);throwsCode(()=>s.get(a,{memory_id:r.memory_id}),'NOT_FOUND');
 assert.equal(s.get(a,{memory_id:r.memory_id,revision:1,include_candidate:true}).revision_state,'candidate');
 throwsCode(()=>s.review(a,{...r,decision:'approve',reason:'self',idempotency_key:'self'}),'SELF_REVIEW');
 s.review(b,{...r,decision:'approve',reason:'independent',idempotency_key:'review'});assert.equal(s.recall(a,{query:'中文'}).results.length,1);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM memory_fts').get().n,1);assert.ok(s.db.prepare("SELECT 1 FROM audit_event WHERE action='revision_published'").get());assert.ok(s.db.prepare("SELECT 1 FROM outbox_job WHERE kind='revision_published'").get());
});
test('version concurrency and bitemporal close occur only at publication',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b}=fixture(t,{clock:()=>time});const r=publish(s,a,b,{valid_from:'2025-01-01T00:00:00.000Z'});
 time='2026-01-02T00:00:00.000Z';const v2=s.update(a,{memory_id:r.memory_id,expected_revision:1,content:'new fact',idempotency_key:'u2',reason:'correction'});const competing=s.update(a,{memory_id:r.memory_id,expected_revision:1,content:'other fact',idempotency_key:'u3',reason:'alternative'});
 assert.equal(s.db.prepare('SELECT recorded_to FROM memory_revision WHERE memory_id=? AND revision_no=1').get(r.memory_id).recorded_to,null);
 s.review(b,{...v2,decision:'approve',reason:'verify correction',idempotency_key:'r2'});throwsCode(()=>s.review(b,{...competing,decision:'approve',reason:'stale',idempotency_key:'r3'}),'VERSION_CONFLICT');
 assert.equal(s.get(a,{memory_id:r.memory_id,recorded_at:'2026-01-01T12:00:00.000Z'}).revision,1);assert.equal(s.get(a,{memory_id:r.memory_id}).revision,2);
});
test('idempotent writes reuse result, conflicting request refuses; readonly cannot retry write',t=>{
 const {s,a}=fixture(t);const args={title:'idempotent',content:'stable',idempotency_key:'same',reason:'test'};const r=s.remember(a,args);assert.deepEqual(s.remember(a,args),r);throwsCode(()=>s.remember(a,{...args,content:'different'}),'IDEMPOTENCY_CONFLICT');
 s.configureTask({task_id:a.task_id,principal_id:a.principal_id,mode:'read_only',read_scopes:['project:p'],write_scope:'project:p',capabilities:actions});throwsCode(()=>s.remember(a,args),'DENIED');
});
test('FTS write failure rolls back record head, revision, audit and outbox',t=>{
 const {s,a,b}=fixture(t);const r=remember(s,a);const count=()=>s.db.prepare('SELECT count(*) n FROM audit_event').get().n;const before=count();const jobs=s.db.prepare('SELECT count(*) n FROM outbox_job').get().n;
 s.db.exec('DROP TABLE memory_fts');assert.throws(()=>s.review(b,{...r,decision:'approve',idempotency_key:'broken',reason:'forced FTS failure'}));
 assert.equal(s.db.prepare('SELECT head_revision FROM memory_record WHERE memory_id=?').get(r.memory_id).head_revision,null);assert.equal(s.db.prepare('SELECT revision_state FROM memory_revision WHERE memory_id=?').get(r.memory_id).revision_state,'candidate');assert.equal(count(),before);assert.equal(s.db.prepare('SELECT count(*) n FROM outbox_job').get().n,jobs);
});
test('sensitive reads fail closed when audit persistence fails',t=>{
 const {s,a,b}=fixture(t);const r=publish(s,a,b,{visibility:'private',acl:['alice','bob']});s.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_event WHEN NEW.action='memory_read' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;");assert.throws(()=>s.get(a,{memory_id:r.memory_id}));
});
test('private ACL and admin are separate; scope grant alone does not open private',t=>{
 const {s,a,b,admin}=fixture(t);const r=remember(s,a,{visibility:'private'});throwsCode(()=>s.get(b,{memory_id:r.memory_id,revision:1,include_candidate:true}),'DENIED');throwsCode(()=>s.get(admin,{memory_id:r.memory_id,revision:1,include_candidate:true}),'DENIED');
 const p=publish(s,a,b,{visibility:'private',acl:['alice','bob']});throwsCode(()=>s.get(admin,{memory_id:p.memory_id}),'DENIED');
});
test('four task memory modes and archive scopes are enforced on exact reads and writes',t=>{
 const {s,a,b}=fixture(t);const r=publish(s,a,b);s.archiveAppend(a,{content:'raw private event',event_type:'tool',idempotency_key:'raw',reason:'append'});
 s.configureTask({task_id:a.task_id,principal_id:a.principal_id,mode:'read_only',read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:['project:p'],capabilities:actions});assert.equal(s.get(a,{memory_id:r.memory_id}).revision,1);throwsCode(()=>s.requestDelete(a,{memory_id:r.memory_id,idempotency_key:'d',reason:'delete'}),'DENIED');
 s.configureTask({task_id:a.task_id,principal_id:a.principal_id,mode:'no_memory',read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:['project:p'],capabilities:actions});for(const call of [()=>s.get(a,{memory_id:r.memory_id}),()=>s.recall(a),()=>s.archiveSearch(a)])throwsCode(call,'DENIED');
 s.configureTask({task_id:a.task_id,principal_id:a.principal_id,mode:'isolated',read_scopes:['project:p'],write_scope:`task:${a.task_id}`,capabilities:actions});throwsCode(()=>s.get(a,{memory_id:r.memory_id}),'DENIED');
});
test('archive access is independent and private events do not leak via project authorization',t=>{
 const {s,a,b}=fixture(t);s.archiveAppend(a,{content:'transcript secret',event_type:'tool',idempotency_key:'raw',reason:'evidence'});assert.equal(s.archiveSearch(b,{query:'secret'}).results.length,0);
 s.configureTask({task_id:a.task_id,principal_id:a.principal_id,read_scopes:['project:p'],write_scope:'project:p',archive_read_scopes:[],capabilities:actions});throwsCode(()=>s.archiveSearch(a),'DENIED');
});
test('sources carry taint and deletion invalidates descendants synchronously',t=>{
 const {s,a,b}=fixture(t);const source=publish(s,a,b,{taint:['injection_suspected']});const derived=publish(s,a,b,{source_refs:[{source_kind:'memory',source_id:source.memory_id,source_version:1,source_hash:source.content_hash}]});assert.ok(s.get(a,{memory_id:derived.memory_id}).taint.includes('injection_suspected'));
 const deletion=s.requestDelete(a,{memory_id:source.memory_id,idempotency_key:'del',reason:'withdraw source'});assert.equal(deletion.state,'delete_pending_review');throwsCode(()=>s.get(a,{memory_id:source.memory_id}),'NOT_FOUND');throwsCode(()=>s.get(a,{memory_id:derived.memory_id}),'NOT_FOUND');assert.equal(s.recall(a).results.length,0);assert.equal(s.db.prepare('SELECT count(*) n FROM memory_fts').get().n,0);
 assert.ok(s.db.prepare("SELECT 1 FROM security_log WHERE kind='tombstone'").get());
 s.cancelDelete(a,{memory_id:source.memory_id,idempotency_key:'cancel',reason:'restore source'});assert.ok(s.get(a,{memory_id:source.memory_id}));throwsCode(()=>s.get(a,{memory_id:derived.memory_id}),'NOT_FOUND');
});
test('source versions/hash and automatic verified upgrades are rejected',t=>{
 const {s,a,b}=fixture(t);const source=publish(s,a,b);throwsCode(()=>remember(s,a,{source_refs:[{source_kind:'memory',source_id:source.memory_id,source_version:1,source_hash:'0'.repeat(64)}]}),'SOURCE_STALE');throwsCode(()=>remember(s,a,{evidence_level:'verified'}),'EVIDENCE_REVIEW_REQUIRED');
});
test('independent EvidenceReview produces new verified revision and records provenance',t=>{
 const {s,a,b}=fixture(t);const original=publish(s,a,b);const raw=s.archiveAppend(b,{event_type:'tool',content:'independent reproduction succeeded',visibility:'project',idempotency_key:'proof',reason:'reproduction'});
 const reviewed=s.reviewEvidence(b,{memory_id:original.memory_id,expected_revision:1,verification_refs:[{source_kind:'transcript',source_id:raw.entry_id,source_version:1,source_hash:raw.content_hash}],idempotency_key:'verify',reason:'separate reproduction'});assert.equal(reviewed.revision,2);const value=s.get(a,{memory_id:original.memory_id});assert.equal(value.evidence_level,'verified');assert.equal(value.evidence_upgraded_by,'bob');assert.equal(value.verification_refs.length,1);
});
test('conflict flag is visible only when both edge endpoints are readable',t=>{
 const {s,a,b,admin}=fixture(t);const publicR=publish(s,a,b);const secret=publish(s,a,b,{visibility:'private',acl:['alice','bob']});s.link(a,{from_id:publicR.memory_id,to_id:secret.memory_id,type:'contradicts',reason:'different claims',idempotency_key:'edge'});assert.equal(s.get(a,{memory_id:publicR.memory_id}).has_conflict,true);assert.equal(s.get(admin,{memory_id:publicR.memory_id}).has_conflict,false);
});
test('memory type filtering and CJK/short/literal queries are bounded and exact',t=>{
 const {s,a,b}=fixture(t);publish(s,a,b,{memory_type:'skill'});publish(s,a,b,{title:'second decision',memory_type:'decision'});assert.equal(s.recall(a,{memory_type:'skill',query:'中文'}).results.length,1);assert.equal(s.recall(a,{query:'A'}).results.length,2);assert.equal(s.recall(a,{query:'"NEAR(:)'}).results.length,0);
});
test('security event replay requires contiguous journal and does not blindly dispatch Outbox',t=>{
 const {s,a,b}=fixture(t);const r=publish(s,a,b);const watermark=s.db.prepare('SELECT max(seq) n FROM security_log').get().n;
 const target=new MemoryStore({directory:mkdtempSync('/tmp/ac-replay-test-')});t.after(()=>target.close());const seed=s.db.prepare('SELECT * FROM security_log WHERE seq<=? ORDER BY seq').all(watermark);target.replaySecurityEvents(seed);
 const copy=s.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(r.memory_id);target.db.prepare(`INSERT INTO memory_record(${Object.keys(copy).join(',')}) VALUES(${Object.keys(copy).map(()=>'?').join(',')})`).run(...Object.values(copy));
 s.requestDelete(a,{memory_id:r.memory_id,idempotency_key:'del',reason:'delete after backup'});s.revoke({principal_id:'bob',scope:'project:p'});const events=s.db.prepare('SELECT * FROM security_log WHERE seq>? ORDER BY seq').all(watermark);
 throwsCode(()=>target.replaySecurityEvents(events.slice(1)),'SECURITY_GAP');assert.equal(target.db.prepare('SELECT max(seq) n FROM security_log').get().n,watermark);
 target.replaySecurityEvents(events);assert.equal(target.db.prepare('SELECT state,delete_pending_review FROM memory_record WHERE memory_id=?').get(r.memory_id).state,'pending_delete');assert.equal(target.db.prepare('SELECT delete_pending_review FROM memory_record WHERE memory_id=?').get(r.memory_id).delete_pending_review,1);assert.equal(target.db.prepare('SELECT active FROM grants WHERE principal_id=?').get('bob').active,0);
});
test('consolidation five phases commit candidates only, publish after independent approval',t=>{
 const {s,a,b}=fixture(t);const run=s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'run',reason:'daily'});assert.equal(s.validateConsolidation(a,run).state,'validated');const commit=s.commitConsolidationCandidate(a,{...run,candidates:[{title:'日结',content:'independent candidate'}]});assert.equal(s.recall(a).results.length,0);throwsCode(()=>s.approveConsolidation(a,{...run,reason:'self'}),'SELF_REVIEW');s.approveConsolidation(b,{...run,reason:'independent review'});assert.equal(s.publishConsolidation(a,run).state,'published');assert.equal(s.recall(a).results.length,1);assert.equal(commit.candidate_ids.length,1);
});
test('expired workers and dependency drift cannot commit or publish',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b}=fixture(t,{clock:()=>time});const source=publish(s,a,b);const run=s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'run',dependencies:[{memory_id:source.memory_id}],lease_ms:1000});s.validateConsolidation(a,run);time='2026-01-01T00:00:02.000Z';throwsCode(()=>s.commitConsolidationCandidate(a,{...run,candidates:[{title:'late',content:'late'}]}),'FENCED');assert.equal(s.db.prepare('SELECT state FROM consolidation_run WHERE run_id=?').get(run.run_id).state,'stale');
 const next=s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'run2',dependencies:[{memory_id:source.memory_id}]});s.validateConsolidation(a,next);s.commitConsolidationCandidate(a,{...next,candidates:[{title:'stale candidate',content:'old evidence'}]});s.approveConsolidation(b,{...next,reason:'review'});s.requestDelete(a,{memory_id:source.memory_id,idempotency_key:'delete-source',reason:'withdraw'});throwsCode(()=>s.publishConsolidation(a,next),'SOURCE_STALE');assert.equal(s.recall(a).results.length,0);
});
test('an invalid consolidation fence cannot invalidate the live owner or its candidates', t => {
  const { s, a, b } = fixture(t);
  const run = s.prepareConsolidation(a, { scope_key: 'project:p', idempotency_key: 'fence-safe' });
  s.validateConsolidation(a, run);
  const committed = s.commitConsolidationCandidate(a, { ...run, candidates: [{ title: 'Trial', content: 'Candidate revision' }] });
  const wrongFence = { ...run, fencing_token: run.fencing_token + 1, reason: 'Misaddressed check' };
  throwsCode(() => s.approveConsolidation(b, wrongFence), 'FENCED');
  throwsCode(() => s.validateConsolidation(b, run), 'DENIED');
  assert.equal(s.db.prepare('SELECT state FROM consolidation_run WHERE run_id=?').get(run.run_id).state, 'candidate_committed');
  const candidate = committed.candidate_ids[0];
  assert.equal(s.get(a, { ...candidate, include_candidate: true }).revision_state, 'candidate');
  assert.equal(s.approveConsolidation(b, { ...run, reason: 'Exact independent review' }).state, 'approved');
  assert.equal(s.publishConsolidation(a, run).state, 'published');
});
test('consolidation no-op is legitimate and same-key different prepare is refused',t=>{
 const {s,a}=fixture(t);const run=s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'noop'});assert.equal(s.validateConsolidation(a,{...run,no_op_reason:'no new evidence'}).state,'no_op');throwsCode(()=>s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'noop',lease_ms:2000}),'IDEMPOTENCY_CONFLICT');
});
test('human break-glass is narrow, short-lived and read-only with audit',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b,admin}=fixture(t,{clock:()=>time});const secret=publish(s,a,b,{visibility:'private',acl:['alice','bob']});const other=publish(s,a,b,{visibility:'private',acl:['alice','bob']});throwsCode(()=>s.get(admin,{memory_id:secret.memory_id}),'DENIED');
 const grant=s.issueBreakGlass({principal_id:'admin',task_id:admin.task_id,object_ids:[secret.memory_id],expires_at:'2026-01-01T00:05:00.000Z',enhanced_auth:true,ticket:'INC-1',reason:'incident'});const actor={...admin,break_glass_id:grant.grant_id};assert.ok(s.get(actor,{memory_id:secret.memory_id}));throwsCode(()=>s.get(actor,{memory_id:other.memory_id}),'DENIED');throwsCode(()=>s.update(actor,{memory_id:secret.memory_id,expected_revision:1,content:'mutate',idempotency_key:'bad',reason:'not allowed'}),'DENIED');time='2026-01-01T00:06:00.000Z';throwsCode(()=>s.get(actor,{memory_id:secret.memory_id}),'DENIED');assert.ok(s.db.prepare("SELECT 1 FROM audit_event WHERE action='break_glass_read'").get());
});
test('invalid action expiry and unrelated public objects cannot bypass narrow break-glass',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b,admin}=fixture(t,{clock:()=>time});const own=publish(s,a,b);const other=publish(s,a,b);const spec={principal_id:'admin',task_id:admin.task_id,object_ids:[own.memory_id],enhanced_auth:true,ticket:'INC-2',reason:'incident'};
 throwsCode(()=>s.issueBreakGlass({...spec,expires_at:'zzz'}),'DENIED');throwsCode(()=>s.issueApproval({principal_id:'admin',action:'delete',scope:'project:p',expires_at:'zzz',reason:'bad'}),'INVALID');throwsCode(()=>s.issueApproval({principal_id:'admin',action:'delete',scope:'project:p',expires_at:'2027-01-01T00:00:00.000Z',reason:'too long'}),'INVALID');
 const grant=s.issueBreakGlass({...spec,expires_at:'2026-01-01T00:05:00.000Z'});const actor={...admin,break_glass_id:grant.grant_id};throwsCode(()=>s.get(actor,{memory_id:other.memory_id}),'DENIED');assert.ok(s.get(actor,{memory_id:own.memory_id}));time='2026-01-01T00:06:00.000Z';throwsCode(()=>s.get(actor,{memory_id:own.memory_id}),'DENIED');
});
test('deletion retries are idempotent after hiding and reauthorize current grants',t=>{
 const {s,a,b}=fixture(t);const r=publish(s,a,b);const args={memory_id:r.memory_id,idempotency_key:'delete',reason:'remove'};const first=s.requestDelete(a,args);assert.deepEqual(s.requestDelete(a,args),first);s.revoke({principal_id:'alice',scope:'project:p'});throwsCode(()=>s.requestDelete(a,args),'DENIED');
});
test('idempotent result rechecks policy inside transaction after preflight grant drift',t=>{
 const {s,a}=fixture(t);const args={title:'retry',content:'knowledge',reason:'write',idempotency_key:'retry'};s.remember(a,args);const base=s.mutate.bind(s);s.mutate=(actor,operation,input,fn)=>{s.revoke({principal_id:'alice',scope:'project:p'});return base(actor,operation,input,fn);};throwsCode(()=>s.remember(a,args),'DENIED');
});
test('purge requires approval, verified available backup, retention clearance and actual backup expiry',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b,directory}=fixture(t,{clock:()=>time});const r=publish(s,a,b);s.requestDelete(a,{memory_id:r.memory_id,idempotency_key:'delete',reason:'delete'});
 throwsCode(()=>s.purgeMemory(a,{memory_id:r.memory_id,idempotency_key:'purge-no-approval',reason:'purge'}),'APPROVAL_REQUIRED');
 const approval=s.issueApproval({principal_id:'alice',action:'delete',scope:'project:p',object_id:r.memory_id,expires_at:'2026-01-01T00:10:00.000Z',reason:'approved deletion'});
 const args={memory_id:r.memory_id,approval_id:approval.approval_id,backup_id:'backup-1',idempotency_key:'purge',reason:'approved irreversible purge'};
 throwsCode(()=>s.purgeMemory(a,args),'BACKUP_REQUIRED');s.db.exec('CREATE TABLE backup_set(backup_id TEXT PRIMARY KEY,path TEXT,verified INTEGER,expires_at TEXT)');
 s.db.prepare('INSERT INTO backup_set VALUES(?,?,1,?)').run('backup-1',directory,'2025-12-31T00:00:00.000Z');
 s.setRetentionHold({memory_id:r.memory_id,reason:'incident',responsible:'human',expires_at:'2026-01-01T00:01:00.000Z'});throwsCode(()=>s.purgeMemory(a,args),'RETENTION_HOLD');time='2026-01-01T00:02:00.000Z';
 const result=s.purgeMemory(a,args);assert.equal(result.local_purged,true);assert.equal(result.backup_pending,true);assert.equal(result.state,'purging');assert.equal(s.db.prepare('SELECT content FROM memory_revision WHERE memory_id=?').get(r.memory_id).content,'');assert.ok(s.db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND status='active'").get(r.memory_id));throwsCode(()=>s.get(a,{memory_id:r.memory_id}),'NOT_FOUND');
});
test('published consolidation retry remains idempotent after lease expiry and rejects changed candidate commit',t=>{
 let time='2026-01-01T00:00:00.000Z';const {s,a,b}=fixture(t,{clock:()=>time});const run=s.prepareConsolidation(a,{scope_key:'project:p',idempotency_key:'r',lease_ms:1000});s.validateConsolidation(a,run);const request={...run,candidates:[{title:'knowledge',content:'fact'}]};s.commitConsolidationCandidate(a,request);throwsCode(()=>s.commitConsolidationCandidate(a,{...run,candidates:[{title:'knowledge',content:'different'}]}),'IDEMPOTENCY_CONFLICT');s.approveConsolidation(b,{...run,reason:'independent'});s.publishConsolidation(a,run);time='2026-01-02T00:00:00.000Z';assert.equal(s.publishConsolidation(a,run).state,'published');
});
test('nested transaction rollback, FTS rebuild and safe filesystem bootstrap',t=>{
 const {s,directory}=fixture(t);assert.throws(()=>s.transaction(()=>{s.transaction(()=>s.db.prepare("INSERT INTO meta VALUES('nested-test','1')").run());throw Error('abort');}));assert.equal(s.db.prepare("SELECT * FROM meta WHERE key='nested-test'").get(),undefined);throwsCode(()=>s.transaction(async()=>{}),'INVALID');assert.deepEqual(s.rebuildIndex(),{indexed:0});assert.equal(statSync(join(directory,'ac.db')).mode&0o777,0o600);
 const outer=mkdtempSync('/tmp/ac-path-test-');const real=join(outer,'real');mkdirSync(real);symlinkSync(real,join(outer,'link'));throwsCode(()=>new MemoryStore({directory:join(outer,'link')}),'INVALID_PATH');writeFileSync(join(real,'RESTORE_ISOLATED'),'isolated');throwsCode(()=>new MemoryStore({directory:real}),'RESTORE_ISOLATED');
});
