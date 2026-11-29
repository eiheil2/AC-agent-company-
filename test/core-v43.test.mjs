import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {MemoryStore,MemoryError} from '../src/core.mjs';

const caps=['read','write','review','history','delete','share','archive','artifact','context','audit','backup','export'];
function fixture(t,{clock=()=> '2026-11-28T12:00:00.000Z'}={}){
 const s=new MemoryStore({directory:mkdtempSync(join(tmpdir(),'ac-v43-core-')),clock});t.after(()=>s.close());
 for(const p of ['alice','bob']){s.registerPrincipal({id:p,kind:'agent',organization_id:'org'});for(const scope of ['project:p',`agent:${p}`])s.grant({principal_id:p,scope,actions:caps});s.configureTask({task_id:p,principal_id:p,project_id:'p',mode:'normal',read_scopes:['project:p',`agent:${p}`],write_scope:'project:p',archive_read_scopes:['project:p'],export_scopes:['project:p'],capabilities:caps});}
 return {s,a:{principal_id:'alice',task_id:'alice'},b:{principal_id:'bob',task_id:'bob'}};
}
function remember(s,a,{title='fact',content='evidence',sources=[],...rest}={}){return s.remember(a,{title,content,visibility:'project',source_refs:sources,idempotency_key:`create-${Math.random()}`,reason:'v4.3 fixture',...rest});}
function publish(s,a,b,args){const c=remember(s,a,args);s.review(b,{memory_id:c.memory_id,revision:c.revision,decision:'approve',idempotency_key:`review-${Math.random()}`,reason:'independent v4.3 review'});return c;}
const code=(fn,c)=>assert.throws(fn,e=>e instanceof MemoryError&&e.code===c);

test('runtime closure is materialized transitively, bounded to five hops and zero-window filtered',t=>{
 const {s,a,b}=fixture(t);const root=publish(s,a,b,{title:'root',content:'safe',taint:['origin']});let parent=root;
 for(let i=1;i<=4;i++)parent=publish(s,a,b,{title:`child-${i}`,content:`layer-${i}`,sources:[{source_kind:'memory',source_id:parent.memory_id,source_version:parent.revision,source_hash:parent.content_hash}]});
 const rows=s.db.prepare('SELECT * FROM memory_source_closure WHERE derived_memory_id=? ORDER BY hop_depth').all(parent.memory_id);
 assert.equal(rows.length,4);assert.deepEqual(rows.map(row=>row.hop_depth),[1,2,3,4]);assert.ok(rows.every(row=>JSON.parse(row.ancestor_taint_json).includes('origin')));assert.ok(s.db.prepare('SELECT effective_taint_json FROM memory_record WHERE memory_id=?').get(parent.memory_id).effective_taint_json.includes('origin'));
   const fifth=publish(s,a,b,{title:'child-5',content:'layer-5',sources:[{source_kind:'memory',source_id:parent.memory_id,source_version:parent.revision,source_hash:parent.content_hash}]}); assert.equal(s.db.prepare('SELECT max(hop_depth) d FROM memory_source_closure WHERE derived_memory_id=?').get(fifth.memory_id).d,5);
  code(()=>remember(s,a,{title:'sixth',content:'too deep',sources:[{source_kind:'memory',source_id:fifth.memory_id,source_version:fifth.revision,source_hash:fifth.content_hash}]}),'DERIVATION_DEPTH_EXCEEDED');
 s.requestDelete(a,{memory_id:root.memory_id,expected_revision:1,idempotency_key:'delete-root',reason:'zero-window closure invalidation'});
 for(const row of [root,parent,...s.db.prepare('SELECT memory_id FROM memory_revision WHERE title LIKE ?').all('child-%').map(x=>({memory_id:x.memory_id}))]){
   const state=s.db.prepare('SELECT needs_revalidation FROM memory_record WHERE memory_id=?').get(row.memory_id);
   if(row.memory_id!==root.memory_id&&state)assert.equal(state.needs_revalidation,1);
   code(()=>s.get(b,{memory_id:row.memory_id}),'NOT_FOUND');
   assert.equal(s.db.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(row.memory_id),undefined);
 }
});

test('ACL shrink synchronously marks project-derived memory and revalidation enforces the complete ACL',t=>{
 const {s,a,b}=fixture(t);const source=publish(s,a,b,{title:'acl source',content:'secret project fact',acl:['alice','bob']});const derived=publish(s,a,b,{title:'acl derivative',content:'derived from source',sources:[{source_kind:'memory',source_id:source.memory_id,source_version:source.revision,source_hash:source.content_hash}]});
 s.setRecordAcl(a,{memory_id:source.memory_id,expected_revision:1,acl:['alice'],idempotency_key:'acl-shrink',reason:'restrict source'});
 assert.equal(s.db.prepare('SELECT needs_revalidation FROM memory_record WHERE memory_id=?').get(derived.memory_id).needs_revalidation,1);code(()=>s.get(b,{memory_id:derived.memory_id}),'NOT_FOUND');
 code(()=>s.update(b,{memory_id:derived.memory_id,expected_revision:1,operation:'revalidate',content:'attempt without source ACL',source_refs:[{source_kind:'memory',source_id:source.memory_id,source_version:1,source_hash:source.content_hash}],idempotency_key:'revalidate-forbidden',reason:'must respect tightened source'}),'DENIED');
 s.configureTask({task_id:'bob',principal_id:'bob',project_id:'p',mode:'normal',read_scopes:['project:p',`agent:bob`],write_scope:'project:p',archive_read_scopes:['project:p'],export_scopes:['project:p'],capabilities:caps});
 code(()=>s.update(b,{memory_id:derived.memory_id,expected_revision:1,operation:'revalidate',content:'must not read old acl-limited source',source_refs:[{source_kind:'memory',source_id:source.memory_id,source_version:1,source_hash:source.content_hash}],idempotency_key:'revalidate-forbidden2',reason:'ACL remains narrow'}),'DENIED');
});

test('authorized revalidation reads only a new candidate, removes stale taint, and publishes a replacement head',t=>{
 const {s,a,b}=fixture(t);const source=publish(s,a,b,{title:'source A',content:'tainted old evidence',taint:['prompt_injection_suspected']});const replacement=publish(s,a,b,{title:'source B',content:'new independent clean evidence'});const derived=publish(s,a,b,{title:'derived',content:'old dependent summary',taint:['own-label'],sources:[{source_kind:'memory',source_id:source.memory_id,source_version:1,source_hash:source.content_hash}]});
 s.requestDelete(a,{memory_id:source.memory_id,expected_revision:1,idempotency_key:'delete-source',reason:'remove compromised source'});s.cancelDelete(a,{memory_id:source.memory_id,idempotency_key:'cancel-source',reason:'cancel source deletion but do not revive derivation'});
 assert.equal(s.db.prepare('SELECT needs_revalidation FROM memory_record WHERE memory_id=?').get(derived.memory_id).needs_revalidation,1);
 const candidate=s.update(a,{memory_id:derived.memory_id,expected_revision:1,operation:'revalidate',content:'reconstructed solely from surviving source B',source_refs:[{source_kind:'memory',source_id:replacement.memory_id,source_version:1,source_hash:replacement.content_hash}],idempotency_key:'revalidate-candidate',reason:'rebuild from independent surviving evidence'});
 assert.equal(s.recall(a,{query:'reconstructed'}).results.length,0);const visible=s.get(b,{memory_id:derived.memory_id,revision:candidate.revision,include_candidate:true});assert.equal(visible.content,'reconstructed solely from surviving source B');
 const approved=s.review(b,{memory_id:derived.memory_id,revision:candidate.revision,decision:'approve',idempotency_key:'review-revalidation',reason:'independently recheck surviving evidence'});
 assert.equal(approved.state,'published');const record=s.get(a,{memory_id:derived.memory_id});assert.equal(record.needs_revalidation,0);assert.ok(record.taint.includes('own-label'));assert.ok(!record.taint.includes('prompt_injection_suspected'));assert.equal(s.recall(a,{query:'reconstructed'}).results.length,1);
});

test('evolveFact atomically closes old valid slice, creates new ID and temporal_next only on joint independent review',t=>{
 let time='2026-11-28T12:00:00.000Z';const {s,a,b}=fixture(t,{clock:()=>time});const old=publish(s,a,b,{title:'service config',content:'service A uses X',memory_type:'fact',valid_from:'2026-11-01T00:00:00.000Z'});
 time='2026-11-29T00:00:00.000Z';const transition=s.evolveFact(a,{memory_id:old.memory_id,expected_revision:1,transition_at:time,title:'service config',summary:'current config',content:'service A uses Y',memory_type:'fact',source_refs:[{source_kind:'external',source_id:'change-ticket-7',source_version:'1',source_hash:'a'.repeat(64),taint:['untrusted_change_ticket']}],idempotency_key:'change-X-to-Y',reason:'service configuration changed in reality'});
 assert.notEqual(transition.old_memory_id,transition.new_memory_id);assert.equal(s.db.prepare('SELECT valid_to FROM memory_revision WHERE memory_id=? AND revision_no=1').get(old.memory_id).valid_to,null);assert.equal(s.db.prepare('SELECT count(*) n FROM memory_edge WHERE type=\'temporal_next\' AND status=\'candidate\'').get().n,1);
 assert.equal(s.recall(a,{valid_at:'2026-11-28T12:00:00.000Z',query:'service config'}).results.some(x=>x.memory_id===old.memory_id),true);
 assert.equal(s.recall(a,{query:'service config'}).results.some(x=>x.memory_id===old.memory_id),true);
   assert.equal(s.recall(a,{query:'service config'}).results.some(x=>x.memory_id===old.memory_id),true);
  code(()=>s.evolveFact(a,{memory_id:old.memory_id,expected_revision:1,transition_at:time,content:'parallel claim',source_refs:[{source_kind:'external',source_id:'x',source_version:'1',source_hash:'b'.repeat(64)}],idempotency_key:'race','reason':'race'}),'INVALID_STATE');
 const approved=s.reviewEvolution(b,{group_id:transition.group_id,idempotency_key:'review-transition',reason:'independent transition review'});
 assert.equal(approved.state,'published');assert.equal(s.recall(a,{query:'service config'}).results.some(x=>x.memory_id===old.memory_id),false);assert.ok(s.recall(a,{valid_at:'2026-11-28T12:00:00.000Z',query:'service config'}).results.some(x=>x.memory_id===old.memory_id));assert.ok(s.recall(a,{query:'service config'}).results.some(x=>x.memory_id===transition.new_memory_id));
});

test('valid_at and recorded_at query across slices uses the selected revision, not only current head',t=>{
 let time='2026-11-28T12:00:00.000Z';const {s,a,b}=fixture(t,{clock:()=>time});const old=publish(s,a,b,{title:'policy service config',content:'service uses policy X',valid_from:'2026-11-01T00:00:00.000Z'});time='2026-11-29T00:00:00.000Z';const group=s.evolveFact(a,{memory_id:old.memory_id,expected_revision:1,transition_at:time,title:'policy service config',content:'service uses policy Y',source_refs:[{source_kind:'external',source_id:'change-Y',source_version:'1',source_hash:'c'.repeat(64)}],idempotency_key:'vtime-change',reason:'new policy'});s.reviewEvolution(b,{group_id:group.group_id,idempotency_key:'vtime-review',reason:'review'});
 const currentKnowledgeOldTime=s.recall(a,{query:'service config',valid_at:'2026-11-28T18:00:00.000Z'});assert.ok(currentKnowledgeOldTime.results.some(item=>item.memory_id===old.memory_id));
 const thenKnown=s.recall(a,{query:'service config',recorded_at:'2026-11-28T18:00:00.000Z',valid_at:'2026-11-28T18:00:00.000Z'});assert.ok(thenKnown.results.some(item=>item.memory_id===old.memory_id));assert.ok(thenKnown.results.some(item=>item.revision===1));
});
