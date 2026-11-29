import { OperationalStore } from './operations.mjs';
import { fail, id, hash, stable } from './core.mjs';
import { readFileSync, existsSync, lstatSync, realpathSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync } from 'node:fs';
import { resolve, join, dirname, isAbsolute } from 'node:path';
import { createHmac, timingSafeEqual, createDecipheriv } from 'node:crypto';
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const list = (value, name, max = 1000) => {
  if (!Array.isArray(value) || value.length > max || value.some(item => typeof item !== 'string' || !item || item.length > 300)) fail('INVALID', `${name} must be a bounded list of identifiers`);
  if (new Set(value).size !== value.length) fail('INVALID', `${name} contains duplicate identifiers`);
  return [...value].sort();
};
const denied = error => ['DENIED','NOT_FOUND','SOURCE_STALE'].includes(error.code);
const pick = (object, fields) => Object.fromEntries(fields.filter(field => object[field] !== undefined).map(field => [field, object[field]]));
const recordFields = ['memory_id','scope','project_id','owner_agent_id','visibility','acl','state','head_revision','acl_epoch','taint','created_at','updated_at','retention_policy','sensitivity','memory_type'];
const revisionFields = ['memory_id','revision_no','revision_id','previous_revision_id','revision_state','operation','title','summary','content','keywords','source_refs','content_hash','source_snapshot_hash','evidence_level','confidence','valid_from','valid_to','recorded_from','recorded_to','created_by','task_id','taint','verification_refs','evidence_review_id','evidence_upgraded_by'];

function declarative(value,depth=0,seen=new Set()){
  if(depth>100)fail('INVALID','import JSON nesting exceeds limit');
  if(value===null||typeof value==='string'||typeof value==='boolean')return;
  if(typeof value==='number'&&Number.isFinite(value))return;
  if(typeof value!=='object'||seen.has(value)||(!Array.isArray(value)&&![Object.prototype,null].includes(Object.getPrototypeOf(value))))fail('INVALID','import accepts plain JSON data only');
  const descriptors=Object.getOwnPropertyDescriptors(value);if(Object.values(descriptors).some(item=>item.get||item.set)||Object.getOwnPropertySymbols(value).length)fail('INVALID','import JSON cannot contain accessors or symbols');
  seen.add(value);for(const child of Object.values(value))declarative(child,depth+1,seen);seen.delete(value);
}
function checkedDirectory(path,create=false){
  if(typeof path!=='string'||!isAbsolute(path))fail('INVALID_PATH','absolute directory required');
  const absolute=resolve(path);
  for(let cursor=absolute;;cursor=dirname(cursor)){if(existsSync(cursor)&&lstatSync(cursor).isSymbolicLink())fail('INVALID_PATH','symlink path rejected');if(dirname(cursor)===cursor)break;}
  if(create)mkdirSync(absolute,{recursive:true,mode:0o700});
  if(existsSync(absolute)&&(!lstatSync(absolute).isDirectory()||realpathSync(absolute)!==absolute))fail('INVALID_PATH','directory identity mismatch');
  return absolute;
}
function durableWrite(path,bytes){const fd=openSync(path,'wx',0o600);try{writeFileSync(fd,bytes);fsyncSync(fd);}finally{closeSync(fd);}const dir=openSync(dirname(path),'r');try{fsyncSync(dir);}finally{closeSync(dir);}}
function decrypt(bytes,key,aad){
  if(bytes.length<28)fail('INTEGRITY','encrypted object is truncated');
  try{const cipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));cipher.setAAD(Buffer.from(aad));cipher.setAuthTag(bytes.subarray(-16));return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]);}catch{fail('INTEGRITY','authenticated object decryption failed');}
}
/** Declarative, bounded export and quarantine. No network transport or automatic import publication. */
export class PortableStore extends OperationalStore {
  constructor(options) {
    super(options);
    this.maxPortableBytes = options.maxPortableBytes ?? 16 * 1024 * 1024;
    if(!Number.isSafeInteger(this.maxPortableBytes)||this.maxPortableBytes<1)fail('INVALID','positive portable byte quota required');
    this.db.exec(`CREATE TABLE IF NOT EXISTS import_staging (
      import_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, task_id TEXT NOT NULL,
      scope TEXT NOT NULL, package_hash TEXT NOT NULL, payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state='quarantined'), created_at TEXT NOT NULL,
      format_claim TEXT NOT NULL, idempotency_key TEXT NOT NULL,
      UNIQUE(principal_id,idempotency_key));`);
  }
  verifyRestore(actor,args) {
    const principal=this.db.prepare('SELECT * FROM principals WHERE id=? AND active=1').get(actor.principal_id);
    if(!principal||principal.kind!=='human'||!principal.admin)fail('DENIED','restore verification requires trusted human control plane');
    const folder=checkedDirectory(args.backup_path);
    const manifestPath=join(folder,'manifest.json');
    if(!lstatSync(manifestPath).isFile()||lstatSync(manifestPath).isSymbolicLink())fail('INTEGRITY','invalid manifest file');
    let envelope;try{envelope=JSON.parse(readFileSync(manifestPath,'utf8'));}catch{fail('INTEGRITY','invalid backup manifest');}
    const {manifest,authentication}=envelope;
    const signature=createHmac('sha256',this.recoveryKey).update(stable(manifest)).digest('hex');
    if(typeof authentication!=='string'||!/^[a-f0-9]{64}$/.test(authentication)||!timingSafeEqual(Buffer.from(signature),Buffer.from(authentication)))fail('INTEGRITY','backup manifest authentication failed');
    if(manifest.format!=='ac-memory-backup-v1'||!Array.isArray(manifest.files)||manifest.files.length>100000||!Number.isSafeInteger(manifest.security_watermark)||manifest.security_watermark<0)fail('UNSUPPORTED','unsupported backup contract');
    const names=new Set();
    for(const file of manifest.files){
      if(!/^(database\.enc|[a-f0-9]{64}\.object)$/.test(file.name)||names.has(file.name))fail('INTEGRITY','unsafe or duplicate backup member');names.add(file.name);
      const path=join(folder,file.name);if(!lstatSync(path).isFile()||lstatSync(path).isSymbolicLink())fail('INTEGRITY','invalid backup member');
      const bytes=readFileSync(path);if(bytes.length!==file.size||hash(bytes)!==file.hash)fail('INTEGRITY','backup member hash mismatch');
    }
    if(!names.has('database.enc'))fail('INTEGRITY','backup database missing');
    const events=this.db.prepare('SELECT * FROM security_log WHERE seq>? ORDER BY seq').all(manifest.security_watermark);
    const high=Number(this.db.prepare("SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='security_log'),0) AS n").get().n);
    if(high<manifest.security_watermark||events.length!==high-manifest.security_watermark||events.some((event,i)=>Number(event.seq)!==manifest.security_watermark+i+1))fail('SECURITY_LOG_GAP','continuous live security history is required');
    const target=checkedDirectory(args.target_directory);
    if(existsSync(target)||target===this.directory)fail('INVALID_PATH','restore target must be a new isolated directory');
    checkedDirectory(target,true);
    durableWrite(join(target,'RESTORE_ISOLATED'),stable({backup_id:manifest.backup_id,watermark:high}));
    durableWrite(join(target,'ac.db'),decrypt(readFileSync(join(folder,'database.enc')),this.recoveryKey,`${manifest.backup_id}:database`));
    const objectDir=checkedDirectory(join(target,'objects'),true);
    for(const file of manifest.files.filter(file=>file.name.endsWith('.object'))){const bytes=readFileSync(join(folder,file.name));decrypt(bytes,this.recoveryKey,file.name.slice(0,-7));durableWrite(join(objectDir,file.name.slice(0,-7)),bytes);}
    let restored;
    try {
      restored=new this.constructor({directory:target,recoveryKeyPath:this.recoveryKeyPath,executionCheckpointVerifier:this.executionCheckpointVerifier,allowIsolated:true,maxArtifactBytes:this.maxArtifactBytes,maxObjectBytes:this.maxObjectBytes,maxPortableBytes:this.maxPortableBytes});
      const snapshotHigh=Number(restored.db.prepare('SELECT coalesce(max(seq),0) n FROM security_log').get().n);
      if(snapshotHigh!==manifest.security_watermark)fail('SECURITY_LOG_GAP','snapshot watermark does not match authenticated manifest');
      restored.replaySecurityEvents(events);
      restored.db.exec("UPDATE export_approval SET used=1; UPDATE approvals SET revoked=1; UPDATE break_glass SET revoked=1; UPDATE outbox_job SET state=CASE WHEN state IN ('pending','leased','running') THEN 'failed' WHEN state='completed' THEN 'succeeded' ELSE state END,needs_reconciliation=CASE WHEN state IN ('pending','leased','running','reconcile') THEN 1 ELSE needs_reconciliation END,last_error=CASE WHEN state IN ('pending','leased','running','reconcile') THEN 'restore_reconcile_required' ELSE last_error END;");
      restored.rebuildIndex();
      if(restored.db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok')fail('INTEGRITY','restored database integrity failure');
      const tombstones=this.db.prepare("SELECT * FROM tombstone WHERE status='active'").all();
      for(const tomb of tombstones){
        if(!restored.db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND delete_generation=? AND status='active'").get(tomb.memory_id,tomb.delete_generation))fail('RESURRECTION','active deletion generation was not restored');
        const record=restored.db.prepare('SELECT state FROM memory_record WHERE memory_id=?').get(tomb.memory_id);
        if(record&&!['pending_delete','delete_pending_review','purging','destroyed'].includes(record.state))fail('RESURRECTION','deleted content became active');
        if(restored.db.prepare('SELECT 1 FROM memory_fts WHERE memory_id=?').get(tomb.memory_id))fail('RESURRECTION','deleted content entered restored index');
      }
      // Verify current security identities against live authority after replay, including revoked grants.
      for(const table of ['principals','grants','task_policies']){
        const expected=this.db.prepare(`SELECT * FROM ${table}`).all().map(stable).sort();
        const actual=restored.db.prepare(`SELECT * FROM ${table}`).all().map(stable).sort();
        if(stable(expected)!==stable(actual))fail('SECURITY_LOG_GAP',`restored ${table} differs from live authorization authority`);
      }
      const epoch=restored.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value;
      restored.audit(actor,'restore.verified',manifest.backup_id,args.reason??'isolated dynamic-store recovery',{replayed:events.length,restore_epoch:epoch});
      this.transaction(()=>{this.db.prepare('UPDATE backup_set SET verified=1 WHERE backup_id=?').run(manifest.backup_id);this.audit(actor,'restore.verified',manifest.backup_id,args.reason??'restore verification',{replayed:events.length,restore_epoch:epoch});});
      return {verified:true,isolated:true,target_directory:target,replayed_security_events:events.length,security_watermark:high,index_rebuilt:true,integrity:'ok',store_class:this.constructor.name};
    } finally {restored?.close();}
  }
  exportProject(actor, args) {
    if (typeof args.project_id !== 'string' || !/^[^\s:*]{1,200}$/.test(args.project_id)) fail('INVALID','explicit project_id required');
    if (args.include_history !== undefined && typeof args.include_history !== 'boolean') fail('INVALID','include_history must be boolean');
    const scope = `project:${args.project_id}`;
    return this.transaction(() => {
      const { task } = this.policy(actor,'export',scope);
      const history = args.include_history !== false;
      const artifactIds = list(args.artifact_ids ?? [],'artifact_ids',100);
      const archiveIds = list(args.archive_entry_ids ?? [],'archive_entry_ids',1000);
      const selection = args.memory_ids === undefined ? null : list(args.memory_ids,'memory_ids');
      const rows = selection ? selection.map(memoryId => {
        const row=this.db.prepare('SELECT * FROM memory_record WHERE memory_id=? AND scope=?').get(memoryId,scope);
        if(!row)fail('NOT_FOUND','selected memory is unavailable');return row;
      }) : this.db.prepare('SELECT * FROM memory_record WHERE scope=? ORDER BY memory_id LIMIT 1001').all(scope);
      if(rows.length>1000)fail('QUOTA','export requires at most 1000 explicitly selected memories');
      const records=[], revisions=[], tombstones=[];
      let omittedCount=0;
      for(const row of rows) {
        if(['pending_delete','delete_pending_review','purging','destroyed'].includes(row.state)) {
          try {
            // Tombstones carry no body; current record ACL and project export remain mandatory.
            this.authorize(actor,{...row,memory_id:undefined,state:'active'},'export');
            for(const tomb of this.db.prepare('SELECT * FROM tombstone WHERE memory_id=? ORDER BY delete_generation').all(row.memory_id)) {
              tombstones.push(pick(tomb,['memory_id','tombstone_id','scope','delete_generation','deleted_at','retain_until','status']));
            }
            this.audit(actor,'export.deletion_metadata_read',row.memory_id,'Authorized minimal deletion metadata',{});
          } catch(error){if(!denied(error))throw error;if(selection)throw error;omittedCount++;}
          continue;
        }
        if(!row.head_revision || !['active','cooling','archived'].includes(row.state)){omittedCount++;continue;}
        let currentAuthorized=false;
        try {
          const current=this.get(actor,{memory_id:row.memory_id,revision:row.head_revision});
          currentAuthorized=true;
          if(history)this.policy(actor,'history',scope);
          const versions=history?this.listRevisions(actor,{memory_id:row.memory_id}):[{revision_no:row.head_revision}];
          if(revisions.length+versions.length>5000)fail('QUOTA','export revision limit exceeded');
          const checked=[];
          for(const version of versions) checked.push(this.get(actor,{memory_id:row.memory_id,revision:version.revision_no}));
          records.push(pick(current,recordFields));
          for(const revision of checked)revisions.push(pick(revision,revisionFields));
        }catch(error){if(!denied(error))throw error;if(selection||currentAuthorized)throw error;omittedCount++;}
      }
      const artifacts=[];
      let estimatedBytes=Buffer.byteLength(stable({records,revisions,tombstones}));
      if(estimatedBytes>this.maxPortableBytes)fail('QUOTA','export byte quota exceeded');
      for(const artifactId of artifactIds){
        const row=this.db.prepare("SELECT * FROM artifact WHERE artifact_id=? AND scope=? AND state='active'").get(artifactId,scope);
        if(!row)fail('NOT_FOUND','selected artifact is unavailable');
        this.policy(actor,'export',row.scope);
        estimatedBytes+=Math.ceil(row.size/3)*4+2048;if(estimatedBytes>this.maxPortableBytes)fail('QUOTA','explicit artifact selection exceeds export byte quota');
        const value=this.getArtifact(actor,{artifact_id:artifactId,version:row.version,expected_hash:row.content_hash,encoding:'base64'});
        artifacts.push({...pick(row,['artifact_id','scope','owner_agent_id','visibility','version','content_hash','mime','size','scan_state','created_at']),acl:parse(row.acl),taint:parse(row.taint),encoding:'base64',content:value.content,content_is_untrusted_data:true});
      }
      const transcripts=[];
      for(const entryId of archiveIds){
        const row=this.db.prepare("SELECT * FROM transcript_entry WHERE entry_id=? AND scope=? AND state='active'").get(entryId,scope);
        if(!row)fail('NOT_FOUND','selected raw event is unavailable');
        this.authorize(actor,row,'archive');this.policy(actor,'export',row.scope);
        this.audit(actor,'export.archive_read',entryId,'Explicit original-history export',{source_version:row.source_version});
        transcripts.push({...pick(row,['entry_id','source_version','scope','project_id','owner_agent_id','visibility','task_id','attempt_id','seq','event_type','content','locator','content_hash','acl_epoch','created_at']),acl:parse(row.acl),taint:parse(row.taint),content_is_untrusted_data:true});
      }
      const inventory={records,revisions,tombstones,artifacts,transcripts};
      const payloadHash=hash(inventory);
      const plan={format:'ac-memory-export-v2',format_version:2,scope,actor_id:actor.principal_id,task_id:actor.task_id,
        task_config_version:task.version,acl_epoch:this.epoch(),include_history:history,
        selection:{memory_ids:selection,artifact_ids:artifactIds,archive_entry_ids:archiveIds},
        records:records.map(row=>({memory_id:row.memory_id,head_revision:row.head_revision,metadata_hash:hash(row)})),
        revisions:revisions.map(row=>({memory_id:row.memory_id,revision:row.revision_no,content_hash:row.content_hash,payload_hash:hash(row)})),
        tombstones:tombstones.map(row=>({...row,metadata_hash:hash(row)})),
        artifacts:artifacts.map(row=>({artifact_id:row.artifact_id,version:row.version,content_hash:row.content_hash,metadata_hash:hash({...row,content:undefined})})),
        transcripts:transcripts.map(row=>({entry_id:row.entry_id,source_version:row.source_version,content_hash:row.content_hash,metadata_hash:hash({...row,content:undefined})})),
        payload_hash:payloadHash,omissions:'Inaccessible and unpublished objects are excluded without disclosing their identities or counts',
        excluded:['unselected_artifacts','unselected_raw_transcript','candidate_stale_aborted_revisions','projection_bytes','keys','production_configuration','other_projects','deleted_content',...(history?[]:['historical_revisions'])],
        provenance:'Exact exported references are retained; referenced bytes not explicitly selected are not included',
        encryption:{transport:'caller_controlled',package:'not_encrypted_in_memory',remote_upload:'not_implemented'},
        warning:'Downloaded copies cannot be recalled by future deletion or access revocation'};
      if(Buffer.byteLength(stable(inventory))>this.maxPortableBytes)fail('QUOTA','export package exceeds configured byte limit');
      const planHash=hash(plan);
      this.audit(actor,'export.planned',args.project_id,args.reason??'Controlled project export plan',{plan_hash:planHash,record_count:records.length,revision_count:revisions.length});
      if(args.dry_run!==false)return {dry_run:true,plan,plan_hash:planHash};
      const approval=this.db.prepare('SELECT * FROM export_approval WHERE approval_id=? AND actor_id=? AND task_id=? AND plan_hash=? AND used=0 AND expires_at>?').get(args.approval_id??'',actor.principal_id,actor.task_id,planHash,this.now());
      if(!approval)fail('APPROVAL_REQUIRED','exact current export plan requires a short-lived approval');
      const consumed=this.db.prepare('UPDATE export_approval SET used=1 WHERE approval_id=? AND used=0 AND expires_at>?').run(approval.approval_id,this.now());
      if(!consumed.changes)fail('APPROVAL_REQUIRED','approval no longer available');
      this.audit(actor,'project.exported',args.project_id,args.reason??approval.reason,{plan_hash:planHash,approval_id:approval.approval_id,payload_hash:payloadHash});
      this.enqueue('project.exported',args.project_id,null,{plan_hash:planHash,approval_id:approval.approval_id});
      const manifest={...plan,generated_at:this.now(),approval_id:approval.approval_id,plan_hash:planHash,content_is_untrusted_data:true};
      return {manifest,...inventory};
    });
  }
  stageImport(actor,args) {
    const raw=this.db.prepare('SELECT write_scope FROM task_policies WHERE task_id=?').get(actor.task_id);
    const scope=raw?.write_scope;this.policy(actor,'write',scope);
    let payload;
    if(typeof args.package==='string'&&Buffer.byteLength(args.package)>this.maxPortableBytes)fail('QUOTA','import package exceeds configured byte limit');
    try{payload=typeof args.package==='string'?JSON.parse(args.package):args.package;}catch{fail('INVALID','import package must be valid JSON');}
    if(!payload||Array.isArray(payload)||typeof payload!=='object')fail('INVALID','import package must be a JSON object');
    declarative(payload);
    let canonical;
    try{canonical=stable(payload);}catch{fail('INVALID','import package must be declarative JSON');}
    if(Buffer.byteLength(canonical)>this.maxPortableBytes)fail('QUOTA','import package exceeds configured byte limit');
    const hashValue=hash(canonical);
    const formatClaim=typeof payload.manifest?.format==='string'?payload.manifest.format.slice(0,200):'unknown';
    return this.mutate(actor,'stage_import',args,()=>{
      this.policy(actor,'write',scope);
      const importId=id('import');
      this.db.prepare('INSERT INTO import_staging VALUES(?,?,?,?,?,?,?,?,?,?)').run(importId,actor.principal_id,actor.task_id,scope,hashValue,canonical,'quarantined',this.now(),formatClaim,args.idempotency_key);
      this.audit(actor,'import.staged',importId,args.reason,{package_hash:hashValue,bytes:Buffer.byteLength(canonical),format_claim:formatClaim});
      return {import_id:importId,state:'quarantined',package_hash:hashValue,format_claim:formatClaim,production_records_created:0,production_indexed:false,claims_trusted:false,publication:'unsupported'};
    });
  }
  inspectImport(actor,args) {
    return this.transaction(()=>{
      const row=this.db.prepare('SELECT * FROM import_staging WHERE import_id=?').get(args.import_id??'');
      if(!row)fail('NOT_FOUND','import package unavailable');
      this.policy(actor,'read',row.scope);
      if(row.principal_id!==actor.principal_id||row.task_id!==actor.task_id)fail('DENIED','quarantine belongs to another authenticated task');
      if(hash(row.payload)!==row.package_hash)fail('INTEGRITY','quarantine payload hash mismatch');
      this.audit(actor,'import.inspected',row.import_id,'Authorized quarantine inspection',{package_hash:row.package_hash});
      const result={import_id:row.import_id,state:'quarantined',package_hash:row.package_hash,format_claim:row.format_claim,
        content_is_untrusted_data:true,claims_trusted:false,publication:'unsupported',
        ignored_claims:['author','created_by','owner_agent_id','acl','visibility','evidence_level','evidence_upgraded_by','head_revision','supersedes','scripts','configuration'],
        production_records_created:0,production_indexed:false};
      if(args.include_payload===true)result.untrusted_package=parse(row.payload);
      return result;
    });
  }
}
export default PortableStore;
