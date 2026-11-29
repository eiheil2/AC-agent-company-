import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GovernedStore } from '../src/governance.mjs';

function setup(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-governance-'));
  const store = new GovernedStore({ directory, ...options });
  for (const name of ['alice','source-reviewer','public-reviewer']) store.registerPrincipal({ id: name, kind: 'agent', organization_id: 'local' });
  store.registerPrincipal({ id: 'admin', kind: 'human', admin: true, organization_id: 'local' });
  const all = ['read','write','history','review','share','delete','artifact','context','export'];
  for (const name of ['alice','source-reviewer']) store.grant({ principal_id: name, scope: 'agent:alice', actions: all });
  for (const name of ['alice','public-reviewer']) store.grant({ principal_id: name, scope: 'project:public', actions: all });
  store.grant({ principal_id: 'admin', scope: 'agent:alice', actions: ['read','history','declassify'] });
  store.grant({ principal_id: 'admin', scope: 'project:public', actions: [...all,'declassify'] });
  const configure = (task, principal, scope, reads, capabilities = all) => store.configureTask({ task_id: task, principal_id: principal, mode: 'normal', project_id: 'public', read_scopes: reads, write_scope: scope, archive_read_scopes: [], export_scopes: ['project:public'], capabilities });
  configure('source-task','alice','agent:alice',['agent:alice','project:public']);
  configure('destination-task','alice','project:public',['project:public']);
  configure('source-review','source-reviewer','agent:alice',['agent:alice']);
  configure('target-review','public-reviewer','project:public',['project:public']);
  configure('approval-task','admin','project:public',['agent:alice','project:public'],[...all,'declassify']);
  const author = { principal_id: 'alice', task_id: 'source-task' }, reviewer = { principal_id: 'source-reviewer', task_id: 'source-review' };
  const targetReviewer = { principal_id: 'public-reviewer', task_id: 'target-review' }, admin = { principal_id: 'admin', task_id: 'approval-task' };
  const source = store.remember(author, { title: 'Private deployment notes', content: 'Public region is APAC. PRIVATE-SECRET-42 must remain private.', visibility: 'private', acl: ['source-reviewer','admin'], taint: ['sensitive','untrusted:external'], memory_type: 'fact', idempotency_key: 'source', reason: 'Private source fixture' });
  store.review(reviewer, { memory_id: source.memory_id, revision: source.revision, decision: 'approve', idempotency_key: 'source-review', reason: 'Independent source review without evidence upgrade' });
  return { store, directory, author, reviewer, targetReviewer, admin, source, configure, all };
}
function proposal(f, key = 'proposal') {
  return f.store.proposeShare(f.author, { memory_id: f.source.memory_id, expected_revision: f.source.revision, expected_hash: f.source.content_hash, target_task_id: 'destination-task', title: '公开部署区域', summary: '仅公开获批区域字段', content: '服务部署区域为 APAC。', keywords: ['部署区域'], idempotency_key: key, reason: 'Propose selected safe fields only' });
}
function approve(f, p, extra = {}) {
  return f.store.approveShare(f.admin, { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash, payload_hash: p.payload_hash, enhanced_auth: true, idempotency_key: `approve:${p.proposal_id}`, reason: 'Human approved exact selected fields and audience', ...extra });
}
function publish(f, p, key = 'publish') {
  return f.store.publishShare(f.author, { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash, idempotency_key: key, reason: 'Create only the approved destination candidate' });
}
function publishAndReview(f) {
  const p = proposal(f); approve(f,p); const c = publish(f,p);
  f.store.review(f.targetReviewer, { memory_id: c.memory_id, revision: c.revision, decision: 'approve', idempotency_key: 'target-review', reason: 'Independent review of released fields' });
  return { p,c };
}

test('selected-field release requires human declassification and independent target review', () => {
  const f = setup();
  try {
    const p = proposal(f);
    assert.throws(() => publish(f,p), /unexpired exact human/);
    approve(f,p);
    const c = publish(f,p);
    assert.equal(c.independent_review_required, true);
    assert.equal(f.store.recall(f.targetReviewer, { query: 'APAC' }).results.length, 0);
    assert.throws(() => f.store.get(f.targetReviewer, { memory_id: f.source.memory_id }));
    const candidate = f.store.get(f.targetReviewer, { memory_id: c.memory_id, revision: c.revision, include_candidate: true });
    assert.equal(candidate.content, '服务部署区域为 APAC。');
    assert.equal(JSON.stringify(candidate).includes('PRIVATE-SECRET-42'), false);
    assert.equal(JSON.stringify(candidate).includes(f.source.memory_id), false);
    assert.ok(candidate.taint.includes('sensitive'));
    assert.equal(candidate.evidence_level, 'unverified');
    f.store.review(f.targetReviewer, { memory_id: c.memory_id, revision: c.revision, decision: 'approve', idempotency_key: 'public-review', reason: 'Independent target review' });
    assert.equal(f.store.recall(f.targetReviewer, { query: '部署区域' }).results.length, 1);
    assert.throws(() => f.store.get(f.targetReviewer, { memory_id: f.source.memory_id }));
  } finally { f.store.close(); }
});

test('an Agent cannot approve and approval hashes cannot be substituted', () => {
  const f = setup();
  try {
    const p = proposal(f);
    assert.throws(() => f.store.approveShare(f.author, { proposal_id: p.proposal_id, proposal_hash: p.proposal_hash, payload_hash: p.payload_hash, enhanced_auth: true, idempotency_key: 'self', reason: 'Self approval attack' }), /human control/);
    assert.throws(() => approve(f,p,{ proposal_hash: '0'.repeat(64) }), /exact reviewed/);
    assert.throws(() => approve(f,p,{ enhanced_auth: false }), /Enhanced/);
    assert.throws(() => approve(f,p,{ content: 'replace approved text' }), /cannot change/);
    approve(f,p);
    assert.throws(() => f.store.publishShare(f.author,{ proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,content:'PRIVATE-SECRET-42',reason:'Replace',idempotency_key:'replace' }), /only the exact approved/);
  } finally { f.store.close(); }
});

test('break-glass and administrator role do not replace normal declassification scope', () => {
  const f = setup();
  try {
    const p = proposal(f);
    assert.throws(() => f.store.approveShare({ ...f.admin, break_glass_id:'fake-read-only' }, { proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,payload_hash:p.payload_hash,enhanced_auth:true,idempotency_key:'bg',reason:'Read only must not declassify' }), /break-glass is read-only/);
    f.store.grant({ principal_id:'admin',scope:'agent:alice',actions:['read','history'] });
    const fresh = proposal(f,'after-role-change');
    assert.throws(() => approve(f,fresh), /scope grant denied/);
  } finally { f.store.close(); }
});

test('destination task and active approver grants are rechecked at commit', () => {
  const f = setup();
  try {
    const p = proposal(f); approve(f,p);
    f.store.revoke({ principal_id:'admin',scope:'project:public' });
    assert.throws(() => publish(f,p), /authorization changed|authorization snapshot|authorization changed|Source, destination/i);
    f.configure('destination-task','alice','project:public',['project:public'],['read']);
    assert.throws(() => proposal(f,'no-write-target'));
  } finally { f.store.close(); }
});

test('approval TTL limits new candidate creation but does not erase an already approved field snapshot', () => {
  let time = new Date('2026-11-19T00:00:00.000Z');
  const f = setup({ clock: () => time.toISOString() });
  try {
    const p = proposal(f); approve(f,p);
    time = new Date('2026-11-19T00:16:00.000Z');
    assert.throws(() => publish(f,p), /unexpired/);
    const fresh = proposal(f,'fresh'); approve(f,fresh); const c = publish(f,fresh,'fresh-publish');
    time = new Date('2026-11-19T01:00:00.000Z');
    f.store.review(f.targetReviewer,{memory_id:c.memory_id,revision:c.revision,decision:'approve',idempotency_key:'late-target-review',reason:'Review already-created immutable approved snapshot'});
    assert.equal(f.store.get(f.targetReviewer,{memory_id:c.memory_id}).content,'服务部署区域为 APAC。');
  } finally { f.store.close(); }
});

test('proposal, human approval and publication retries are idempotent', () => {
  const f = setup();
  try {
    const p = proposal(f); assert.deepEqual(proposal(f),p);
    const a = approve(f,p); assert.deepEqual(approve(f,p),a);
    const c = publish(f,p); assert.deepEqual(publish(f,p),c);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM release_snapshot').get().n,1);
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_record').get().n,2);
  } finally { f.store.close(); }
});

test('source deletion immediately hides released fields and never broadens the private original', () => {
  const f = setup();
  try {
    const { c } = publishAndReview(f);
    f.store.requestDelete(f.author,{memory_id:f.source.memory_id,expected_revision:1,idempotency_key:'delete-source',reason:'Remove original and dependent releases'});
    assert.throws(() => f.store.get(f.targetReviewer,{memory_id:c.memory_id}));
    assert.equal(f.store.recall(f.targetReviewer,{query:'APAC'}).results.length,0);
    f.store.cancelDelete(f.author,{memory_id:f.source.memory_id,idempotency_key:'cancel-source',reason:'Withdraw pending deletion'});
    assert.throws(() => f.store.get(f.targetReviewer,{memory_id:c.memory_id}));
  } finally { f.store.close(); }
});

test('source correction invalidates its released derivative without rewriting either history', () => {
  const f = setup();
  try {
    const { c } = publishAndReview(f);
    const updated = f.store.update(f.author,{memory_id:f.source.memory_id,expected_revision:1,content:'Region changed to EU; PRIVATE-SECRET-42 remains private.',idempotency_key:'correct',reason:'Correct source'});
    f.store.review(f.reviewer,{memory_id:f.source.memory_id,revision:updated.revision,decision:'approve',idempotency_key:'correct-review',reason:'Review source correction'});
    assert.throws(() => f.store.get(f.targetReviewer,{memory_id:c.memory_id}));
    assert.equal(f.store.db.prepare('SELECT content FROM memory_revision WHERE memory_id=? AND revision_no=1').get(c.memory_id).content,'服务部署区域为 APAC。');
  } finally { f.store.close(); }
});

test('upstream encrypted evidence corruption blocks approved released fields without disclosing source', () => {
  const f = setup();
  try {
    f.store.grant({principal_id:'admin',scope:'agent:alice',actions:['read','history','declassify','artifact']});
    const artifact = f.store.putArtifact(f.author,{content:'Private original evidence',acl:['source-reviewer','admin'],idempotency_key:'private-evidence',reason:'Preserve encrypted source'});
    const updated = f.store.update(f.author,{memory_id:f.source.memory_id,expected_revision:1,source_refs:[{source_kind:'artifact',source_id:artifact.artifact_id,source_version:1,source_hash:artifact.content_hash}],idempotency_key:'attach-evidence',reason:'Attach preserved source'});
    f.store.review(f.reviewer,{memory_id:f.source.memory_id,revision:updated.revision,decision:'approve',idempotency_key:'attach-review',reason:'Independent evidence review'});
    f.source = updated;
    const {c} = publishAndReview(f);
    assert.throws(() => f.store.getArtifact(f.targetReviewer,{artifact_id:artifact.artifact_id}));
    const key=f.store.db.prepare('SELECT object_key FROM artifact WHERE artifact_id=?').get(artifact.artifact_id).object_key;
    const path=join(f.directory,'objects',key), bytes=readFileSync(path); bytes[14]^=1; writeFileSync(path,bytes);
    assert.throws(() => f.store.get(f.targetReviewer,{memory_id:c.memory_id}),/authentication failed/);
    assert.equal(f.store.recall(f.targetReviewer,{query:'APAC'}).results.length,0);
  } finally {f.store.close();}
});

test('unrelated security drift and source deletion cannot prevent authorized revocation retries', () => {
  const f=setup();
  try {
    const {p,c}=publishAndReview(f);
    f.store.registerPrincipal({id:'new-unrelated-agent',kind:'agent',organization_id:'local'});
    f.store.requestDelete(f.author,{memory_id:f.source.memory_id,idempotency_key:'delete-before-revoke',reason:'Source removal'});
    const args={proposal_id:p.proposal_id,idempotency_key:'revoke-stale',reason:'Revoke even though source is no longer readable'};
    const result=f.store.revokeShare(f.admin,args);
    assert.equal(result.hidden,true);
    assert.deepEqual(f.store.revokeShare(f.admin,args),result);
    assert.throws(()=>f.store.get(f.targetReviewer,{memory_id:c.memory_id}));
  } finally {f.store.close();}
});

test('restoring a backup revokes unconsumed sharing approval before publication', () => {
  const f=setup();
  try {
    const p=proposal(f); approve(f,p);
    const backup=f.store.backup(f.admin,{reason:'Backup with unconsumed approval'});
    const target=`${f.directory}-approval-restore`;
    assert.equal(f.store.verifyRestore(f.admin,{backup_path:backup.path,target_directory:target}).verified,true);
    const restored=new GovernedStore({directory:target,recoveryKeyPath:f.store.recoveryKeyPath,allowIsolated:true});
    try {
      assert.equal(restored.db.prepare('SELECT state FROM share_proposal WHERE proposal_id=?').get(p.proposal_id).state,'restore_stale');
      assert.throws(()=>restored.publishShare(f.author,{proposal_id:p.proposal_id,proposal_hash:p.proposal_hash,idempotency_key:'restored-publish',reason:'Must not reuse old approval'}),/restored proposal/);
      assert.equal(restored.db.prepare('SELECT count(*) AS n FROM release_snapshot').get().n,0);
    } finally {restored.close();}
  } finally {f.store.close();}
});

test('release revocation journal replays through the dynamically selected governance class', () => {
  const f=setup();
  try {
    const {p,c}=publishAndReview(f), backup=f.store.backup(f.admin,{reason:'Backup before release revocation'});
    f.store.revokeShare(f.admin,{proposal_id:p.proposal_id,idempotency_key:'revoke-after-backup',reason:'Withdraw released fields'});
    const target=`${f.directory}-release-restore`;
    assert.equal(f.store.verifyRestore(f.admin,{backup_path:backup.path,target_directory:target}).verified,true);
    const restored=new GovernedStore({directory:target,recoveryKeyPath:f.store.recoveryKeyPath,allowIsolated:true});
    try {assert.throws(()=>restored.get(f.targetReviewer,{memory_id:c.memory_id}));assert.equal(restored.db.prepare('SELECT status FROM release_snapshot WHERE release_id=?').get(c.release_id).status,'revoked');}
    finally {restored.close();}
  } finally {f.store.close();}
});

test('revocation synchronously marks other epoch-dependent releases stale and removes their FTS rows', () => {
  const f=setup();
  try {
    const first=publishAndReview(f);
    const p2=proposal(f,'second');approve(f,p2);const second=publish(f,p2,'second-publish');
    f.store.review(f.targetReviewer,{memory_id:second.memory_id,revision:second.revision,decision:'approve',idempotency_key:'second-review',reason:'Independent review'});
    f.store.revokeShare(f.admin,{proposal_id:first.p.proposal_id,idempotency_key:'revoke-first',reason:'Withdraw first shared release'});
    assert.equal(f.store.db.prepare('SELECT status FROM release_snapshot WHERE release_id=?').get(second.release_id).status,'stale');
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM memory_fts WHERE memory_id=?').get(second.memory_id).n,0);
    assert.equal(f.store.db.prepare('SELECT needs_revalidation FROM memory_record WHERE memory_id=?').get(second.memory_id).needs_revalidation,1);
  } finally {f.store.close();}
});

test('approval with a different retry key never extends the stored approval TTL', () => {
  let time=new Date('2026-11-19T00:00:00.000Z');const f=setup({clock:()=>time.toISOString()});
  try {
    const p=proposal(f),original=approve(f,p);
    time=new Date('2026-11-19T00:05:00.000Z');
    const retry=approve(f,p,{idempotency_key:'another-approval-key'});
    assert.equal(retry.expires_at,original.expires_at);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM audit_event WHERE action='share.approved'").get().n,1);
  } finally {f.store.close();}
});

test('released metadata, history, export and file projection omit private source identity and dates', () => {
  const f=setup();
  try {
    const {c}=publishAndReview(f);
    const direct=f.store.get(f.targetReviewer,{memory_id:c.memory_id});
    const history=f.store.listRevisions(f.targetReviewer,{memory_id:c.memory_id});
    const file=f.store.fileView(f.targetReviewer,{path:`/memories/${c.memory_id}.md`});
    const plan=f.store.exportProject(f.targetReviewer,{project_id:'public'});
    const all=JSON.stringify({direct,history,file,plan});
    assert.equal(all.includes('PRIVATE-SECRET-42'),false);
    assert.equal(all.includes(f.source.memory_id),false);
    assert.equal(all.includes('agent:alice'),false);
    assert.equal(direct.valid_from,null);assert.equal(direct.valid_to,null);
  } finally {f.store.close();}
});

test('explicit release revocation is journaled and blocks new exact and FTS reads', () => {
  const f = setup();
  try {
    const { p,c } = publishAndReview(f);
    const result = f.store.revokeShare(f.admin,{proposal_id:p.proposal_id,idempotency_key:'revoke',reason:'Human withdrew the declassification'});
    assert.equal(result.hidden,true);
    assert.throws(() => f.store.get(f.targetReviewer,{memory_id:c.memory_id}));
    assert.equal(f.store.recall(f.targetReviewer,{query:'部署区域'}).results.length,0);
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM security_log WHERE kind='release_revoked'").get().n,1);
  } finally { f.store.close(); }
});
