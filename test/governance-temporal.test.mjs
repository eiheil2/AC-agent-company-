import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GovernedStore } from '../src/governance.mjs';

test('approved release refuses an expired transitive memory source without authorization epoch changes', () => {
  let time = new Date('2026-11-19T00:00:00.000Z');
  const store = new GovernedStore({ directory: mkdtempSync(join(tmpdir(), 'ac-release-time-')), clock: () => time.toISOString() });
  const caps = ['read','write','history','review','share','delete','declassify','export'];
  for (const [name,kind] of [['author','agent'],['source-reviewer','agent'],['reader','agent'],['admin','human']]) store.registerPrincipal({id:name,kind,admin:kind==='human',organization_id:'local'});
  for (const name of ['author','source-reviewer','admin']) store.grant({principal_id:name,scope:'agent:author',actions:caps});
  for (const name of ['author','reader','admin']) store.grant({principal_id:name,scope:'project:p',actions:caps});
  const task=(name,principal,scope,reads)=>store.configureTask({task_id:name,principal_id:principal,mode:'normal',read_scopes:reads,write_scope:scope,archive_read_scopes:[],export_scopes:['project:p'],capabilities:caps});
  task('source','author','agent:author',['agent:author']);task('dest','author','project:p',['project:p']);task('review-source','source-reviewer','agent:author',['agent:author']);task('read','reader','project:p',['project:p']);task('approve','admin','project:p',['agent:author','project:p']);
  const author={principal_id:'author',task_id:'source'}, reviewer={principal_id:'source-reviewer',task_id:'review-source'}, reader={principal_id:'reader',task_id:'read'}, admin={principal_id:'admin',task_id:'approve'};
  const create=(key,body)=>{const c=store.remember(author,{title:key,content:key,visibility:'private',acl:['source-reviewer','admin'],idempotency_key:key,reason:'fixture',...body});store.review(reviewer,{memory_id:c.memory_id,revision:c.revision,decision:'approve',idempotency_key:`review:${key}`,reason:'independent'});return c;};
  try {
    const upstream=create('short-lived',{valid_to:'2026-11-19T00:10:00.000Z'});
    const source=create('summary',{source_refs:[{source_kind:'memory',source_id:upstream.memory_id,source_version:1,source_hash:upstream.content_hash}]});
    const p=store.proposeShare(author,{memory_id:source.memory_id,expected_revision:1,target_task_id:'dest',title:'Approved region',content:'APAC',idempotency_key:'proposal',reason:'safe fields'});
    store.approveShare(admin,{proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,payload_hash:p.payload_hash,enhanced_auth:true,idempotency_key:'approve',reason:'review fields'});
    const c=store.publishShare(author,{proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,idempotency_key:'publish',reason:'candidate'});
    store.review(reader,{memory_id:c.memory_id,revision:c.revision,decision:'approve',idempotency_key:'review-target',reason:'independent'});
    const epoch=store.epoch();
    time=new Date('2026-11-19T00:11:00.000Z');assert.equal(store.epoch(),epoch);
    assert.throws(()=>store.get(reader,{memory_id:c.memory_id}),/effective interval/);
    assert.equal(store.recall(reader,{query:'APAC'}).results.length,0);
  } finally {store.close();}
});
