import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GovernedStore } from '../src/governance.mjs';
import { compileBindings } from '../plugin/integration.mjs';
import { withDshErrors } from '../plugin/dsh-errors.mjs';
import { governanceTool } from '../deploy/governance/tool.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
const hasCode = code => error => error.code === code;
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-governance-plugin-'));
  const store = new GovernedStore({ directory }); t.after(() => store.close());
  const all = ['read','write','share','review','history','export','declassify'];
  for (const id of ['author','reviewer','source-reviewer']) store.registerPrincipal({ id, kind:'agent' });
  store.registerPrincipal({id:'admin',kind:'human',admin:true});
  for (const id of ['author','source-reviewer','admin']) store.grant({principal_id:id,scope:'agent:author',actions:all});
  for (const id of ['author','reviewer','admin']) store.grant({principal_id:id,scope:'project:public',actions:all});
  const configure=(id,p,scope,reads)=>store.configureTask({task_id:id,principal_id:p,mode:'normal',write_scope:scope,read_scopes:reads,export_scopes:['project:public'],capabilities:all});
  configure('source','author','agent:author',['agent:author','project:public']);
  configure('target','author','project:public',['project:public']);
  configure('review','reviewer','project:public',['project:public']);
  configure('source-review','source-reviewer','agent:author',['agent:author']);
  configure('admin','admin','project:public',['agent:author','project:public']);
  const sourceActor={principal_id:'author',task_id:'source'};
  const source=store.remember(sourceActor,{title:'Private source',content:'Allowed APAC; SECRET original',acl:['source-reviewer','admin'],visibility:'private',reason:'Source fixture',idempotency_key:'source'});
  store.review({principal_id:'source-reviewer',task_id:'source-review'},{memory_id:source.memory_id,revision:1,decision:'approve',reason:'Independent source review',idempotency_key:'source-review'});
  const author={id:'s-author',session:{id:'s-author'}},reviewer={id:'s-reviewer',session:{id:'s-reviewer'}};
  const agents=new Map([[author.id,author],[reviewer.id,reviewer]]);
  const bindings=compileBindings({directory,bindings:[{sessionId:author.id,principalId:'author',taskId:'source'},{sessionId:reviewer.id,principalId:'reviewer',taskId:'review'}]});
  const tool=governanceTool({store,agents,bindings});
  const call=(action,payload,agent=author)=>tool.execute({action,payload},{agent,signal:new AbortController().signal});
  const proposal=()=>call('propose',{memory_id:source.memory_id,expected_revision:1,expected_hash:source.content_hash,target_task_id:'target',title:'Public region',content:'APAC',reason:'Propose safe fields',idempotency_key:'propose'});
  return {store,directory,source,author,reviewer,agents,bindings,tool,call,proposal,admin:{principal_id:'admin',task_id:'admin'}};
}

test('addon manifest, relative imports, Config and default-deny package are valid',async()=>{
  const {Config,apply}=await import('../deploy/governance/index.mjs');
  Config({directory:'/tmp/ac-governance',bindings:[]});assert.equal(typeof apply,'function');
  const manifest=JSON.parse(readFileSync(new URL('../deploy/governance/package.json',import.meta.url)));
  assert.equal(manifest.name,'@local/ac-memory-governance');
  assert.match(readFileSync(new URL('../deploy/governance/cordis.patch.yml',import.meta.url),'utf8'),/bindings: \[\]/);
  assert.equal(defineTool(governanceTool({})).name,'ac_governance');
});

test('governance has exact live bindings and rejects unbound or human principals',async t=>{
  const f=fixture(t);const unbound={id:'x',session:{id:'x'}};f.agents.set('x',unbound);
  await assert.rejects(f.call('recall',{},unbound),hasCode('UNBOUND_SESSION'));
  await assert.rejects(f.call('recall',{}, {...f.author}),hasCode('UNAUTHENTICATED'));
  f.store.registerPrincipal({id:'author',kind:'human',admin:true});
  await assert.rejects(f.call('recall',{}),hasCode('INVALID_AGENT_PRINCIPAL'));
});

test('all actions reject control fields and unsupported actions cannot reach the store',async t=>{
  const f=fixture(t);
  for(const action of ['approve','revoke','import','grant','configure','clear','restore'])await assert.rejects(f.call(action,{}),hasCode('UNSUPPORTED_ACTION'));
  for(const action of ['propose','status','publish','get','recall','review','export_dry_run'])for(const field of ['principal_id','task_id','enhanced_auth','approval_id','mode','acl','scope','dry_run']){
    await assert.rejects(f.call(action,{[field]:'forged'}),hasCode('INVALID_ARGUMENT'));
  }
  await assert.rejects(f.tool.execute({action:'recall',payload:{},actor:'admin'},{agent:f.author}),hasCode('INVALID_ARGUMENT'));
});

test('target task selection cannot borrow another principal or create a task',async t=>{
  const f=fixture(t);const payload={memory_id:f.source.memory_id,expected_revision:1,expected_hash:f.source.content_hash,target_task_id:'review',title:'Safe',content:'APAC',reason:'Invalid target',idempotency_key:'target'};
  await assert.rejects(f.call('propose',payload),hasCode('DENIED'));
  await assert.rejects(f.call('propose',{...payload,target_task_id:'not-created'}),hasCode('DENIED'));
  await assert.rejects(f.call('propose',{...payload,expected_hash:'bad'}),hasCode('INVALID_ARGUMENT'));
});

test('real governed proposal, human approval, bounded candidate and independent tool review',async t=>{
  const f=fixture(t);const p=(await f.proposal()).result;
  assert.equal((await f.call('status',{proposal_id:p.proposal_id})).result.state,'proposed');
  const publication={proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,reason:'Create approved candidate',idempotency_key:'publish'};
  await assert.rejects(f.call('publish',publication),hasCode('APPROVAL_REQUIRED'));
  f.store.approveShare(f.admin,{proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,payload_hash:p.payload_hash,enhanced_auth:true,reason:'Human exact fields approval',idempotency_key:'human-approve'});
  const c=(await f.call('publish',publication)).result;
  assert.equal(c.independent_review_required,true);
  await assert.rejects(f.call('get',{memory_id:f.source.memory_id},f.reviewer));
  await assert.rejects(f.call('status',{proposal_id:p.proposal_id},f.reviewer));
  const candidate=(await f.call('get',{memory_id:c.memory_id,revision:c.revision,include_candidate:true},f.reviewer)).result;
  assert.equal(candidate.content,'APAC');assert.equal(JSON.stringify(candidate).includes('SECRET'),false);assert.equal(JSON.stringify(candidate).includes(f.source.memory_id),false);
  assert.equal((await f.call('recall',{query:'APAC'},f.reviewer)).result.results.length,0);
  const reviewed=await f.call('review',{memory_id:c.memory_id,revision:c.revision,decision:'approve',reason:'Read candidate then independent review',idempotency_key:'review'},f.reviewer);
  assert.equal(reviewed.result.state,'published');
  assert.equal((await f.call('recall',{query:'APAC'},f.reviewer)).result.results.length,1);
  assert.equal((await f.call('get',{memory_id:c.memory_id},f.reviewer)).result.evidence_level,'unverified');
});

test('export preview cannot consume approval or return artifact/body packages',async t=>{
  const f=fixture(t);
  const result=await f.call('export_dry_run',{project_id:'public'},f.reviewer);
  assert.equal(result.result.dry_run,true);assert.equal(Object.hasOwn(result.result,'revisions'),false);
  assert.equal(Object.hasOwn(result.result,'artifacts'),false);
  await assert.rejects(f.call('export_dry_run',{project_id:'public',dry_run:false},f.reviewer),hasCode('INVALID_ARGUMENT'));
  await assert.rejects(f.call('recall',{limit:51},f.reviewer),hasCode('INVALID_ARGUMENT'));
});

test('installed ToolExecutionPipeline retains governance refusal error codes',async t=>{
  const f=fixture(t),definition=defineTool(withDshErrors(f.tool));
  const host={tools:{checkGuards:()=>undefined},waterfall:(_carrier,_name,...args)=>args.at(-1)(),events:{dispatch:()=>[]},logger:{warn:()=>{}}};
  const pipeline=new ToolExecutionPipeline(host,{get:()=>definition});
  const prep=await pipeline.prepare({name:'ac_governance',callId:'forged-control',arguments:{action:'approve',payload:{}},agent:f.author,signal:new AbortController().signal});
  const outcome=prep.kind==='dispatch'?await pipeline.dispatch(prep.exec):prep;
  const result=await pipeline.complete(prep.exec,outcome);
  assert.equal(result.isError,true);assert.equal(result.error.info.code,'INVALID_ARGS');
  const next=await pipeline.prepare({name:'ac_governance',callId:'forged-identity',arguments:{action:'recall',payload:{principal_id:'admin'}},agent:f.author,signal:new AbortController().signal});
  const denied=await pipeline.complete(next.exec,next.kind==='dispatch'?await pipeline.dispatch(next.exec):next);
  assert.equal(denied.isError,true);assert.equal(denied.error.info.code,'INVALID_ARGUMENT');
});
