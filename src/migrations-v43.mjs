import { normalizeFtsFields } from './fts-normalize.mjs';

const MAX_DERIVATION_DEPTH = 5;;
const NEW_FTS_COLUMNS = [
  'memory_id','revision_id','project_id','title_summary_tokens',
  'cjk_bigram_tokens','code_symbol_tokens','keywords_tokens',
];
let savepointCounter = 0;

function migrationError(code,message){const error=new Error(message);error.name='MigrationError';error.code=code;throw error;}
const tableExists=(db,name)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?").get(name);
const columns=(db,name)=>tableExists(db,name)?db.prepare(`PRAGMA table_info(${name})`).all().map(row=>row.name):[];
const hasColumn=(db,table,column)=>columns(db,table).includes(column);
function parseJson(value,label){try{return typeof value==='string'?JSON.parse(value):value;}catch{migrationError('MIGRATION_AMBIGUOUS',`${label} is invalid JSON`);}}
function normalizeVersion(value){if(value===undefined||value===null||value==='')migrationError('MIGRATION_AMBIGUOUS','source_version is required for provenance closure');return String(value);}
function timestamp(nowMs,revision){
  const raw=revision.created_at_ms??revision.created_at;
  const parsed=typeof raw==='number'?raw:Date.parse(raw??'');
  const value=Number.isFinite(parsed)?Math.trunc(parsed):nowMs;
  if(!Number.isSafeInteger(value)||value<0)migrationError('MIGRATION_INVALID_CLOCK','nowMs must resolve to a nonnegative safe integer');
  return value;
}
const hasActiveTombstone=(db,memoryId)=>{
  if(!tableExists(db,'tombstone'))return false;
  const tombColumns=columns(db,'tombstone');
  if(tombColumns.includes('memory_id')&&tombColumns.includes('status'))return !!db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND status='active'").get(memoryId);
  if(tombColumns.includes('target_kind')&&tombColumns.includes('target_id'))return !!db.prepare("SELECT 1 FROM tombstone WHERE target_kind='memory' AND target_id=?").get(memoryId);
  migrationError('MIGRATION_TOMBSTONE_SCHEMA','unsupported tombstone schema');
};
const activeTombstoneFilter=(db,memoryAlias='r')=>{
  if(!tableExists(db,'tombstone'))return '';
  const tombColumns=columns(db,'tombstone');
  if(tombColumns.includes('memory_id')&&tombColumns.includes('status'))return ` AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.memory_id=${memoryAlias}.memory_id AND t.status='active')`;
  if(tombColumns.includes('target_kind')&&tombColumns.includes('target_id'))return ` AND NOT EXISTS(SELECT 1 FROM tombstone t WHERE t.target_kind='memory' AND t.target_id=${memoryAlias}.memory_id)`;
  migrationError('MIGRATION_TOMBSTONE_SCHEMA','unsupported tombstone schema');
};
const hasRevalidationState=record=>record.needs_revalidation===1||['pending_delete','delete_pending_review','purging','destroyed','source_invalidated'].includes(record.state);
function revisionSources(db,revision){
  const embedded=revision.source_refs??revision.source_refs_json;
  if(embedded!==undefined){const value=parseJson(embedded,`sources of revision ${revision.revision_id??revision.revision_no}`);if(Array.isArray(value)&&value.length)return value;}
  if(tableExists(db,'memory_source_ref'))return db.prepare('SELECT source_kind,source_id,source_version,source_hash,locator_json,acl_epoch,taint_json FROM memory_source_ref WHERE revision_id=? ORDER BY ref_id').all(revision.revision_id).map(row=>({source_kind:row.source_kind,source_id:row.source_id,source_version:row.source_version,source_hash:row.source_hash,locator:parseJson(row.locator_json??'{}','source locator'),acl_epoch:row.acl_epoch,taint:parseJson(row.taint_json??'[]','source taint')}));
  return [];
}
function memoryRevision(db,memoryId,version){
  const revision=Number.isInteger(version)||/^\d+$/.test(String(version))
    ? db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(memoryId,Number(version))
    : db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_id=?').get(memoryId,String(version));
  return revision;
}
function recordHead(db,record){
  if(record.head_revision!=null)return db.prepare('SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,record.head_revision);
  if(record.head_revision_id!=null)return db.prepare('SELECT * FROM memory_revision WHERE revision_id=? AND memory_id=?').get(record.head_revision_id,record.memory_id);
  return null;
}
function ensureRuntimeColumns(db){
  const additions={memory_record:[
    ['scope',"TEXT NOT NULL DEFAULT ''"],['namespace',"TEXT NOT NULL DEFAULT ''"],['acl_id',"TEXT NOT NULL DEFAULT '[]'"],['visibility',"TEXT NOT NULL DEFAULT 'private'"],['project_id',"TEXT NOT NULL DEFAULT ''"],['owner_agent_id',"TEXT NOT NULL DEFAULT 'migration'"],['acl',"TEXT NOT NULL DEFAULT '[]'"],['head_revision','INTEGER'],['head_revision_id','TEXT'],['taint',"TEXT NOT NULL DEFAULT '[]'"],['created_at',"TEXT NOT NULL DEFAULT ''"],['updated_at',"TEXT NOT NULL DEFAULT ''"],['created_at_ms','INTEGER'],['updated_at_ms','INTEGER'],['delete_reason','TEXT'],['tombstone_id','TEXT'],['retention_policy',"TEXT NOT NULL DEFAULT 'long'"],['sensitivity',"TEXT NOT NULL DEFAULT 'internal'"],['memory_type',"TEXT NOT NULL DEFAULT 'fact'"],['needs_revalidation','INTEGER NOT NULL DEFAULT 0 CHECK(needs_revalidation IN (0,1))'],['delete_pending_review','INTEGER NOT NULL DEFAULT 0 CHECK(delete_pending_review IN (0,1))'],['effective_taint_json',"TEXT NOT NULL DEFAULT '[]'"],['intrinsic_taint_json',"TEXT NOT NULL DEFAULT '[]'"],['last_accessed_at_ms','INTEGER']
  ],memory_revision:[
    ['keywords_json',"TEXT NOT NULL DEFAULT '[]'"],['source_refs_json',"TEXT NOT NULL DEFAULT '[]'"],['valid_from_ms','INTEGER'],['valid_to_ms','INTEGER'],['recorded_from_ms','INTEGER'],['recorded_to_ms','INTEGER'],['taint_json',"TEXT NOT NULL DEFAULT '[]'"],['schema_version','INTEGER NOT NULL DEFAULT 1'],['attempt_id','TEXT'],['commit_id','TEXT'],
     ['keywords',"TEXT NOT NULL DEFAULT '[]'"],['source_refs',"TEXT NOT NULL DEFAULT '[]'"],['recorded_from','TEXT'],['recorded_to','TEXT'],['valid_from','TEXT'],['valid_to','TEXT'],
    ['taint',"TEXT NOT NULL DEFAULT '[]'"],['expected_revision','INTEGER NOT NULL DEFAULT 0'],['approval_id','TEXT'],['verification_refs',"TEXT NOT NULL DEFAULT '[]'"],
    ['evidence_review_id','TEXT'],['evidence_upgraded_by','TEXT'],['verification_refs_json',"TEXT NOT NULL DEFAULT '[]'"],['run_id','TEXT'],['evolution_group_id','TEXT'],['revalidation','INTEGER NOT NULL DEFAULT 0'],
    ['acl_epoch','INTEGER NOT NULL DEFAULT 1'],['created_by',"TEXT NOT NULL DEFAULT 'migration'"],['task_id','TEXT'],['created_at',"TEXT NOT NULL DEFAULT ''"],['created_at_ms','INTEGER'],
    ['operation',"TEXT NOT NULL DEFAULT 'correct'"],['title',"TEXT NOT NULL DEFAULT ''"],['summary',"TEXT NOT NULL DEFAULT ''"],['content',"TEXT NOT NULL DEFAULT ''"],
    ['content_hash',"TEXT NOT NULL DEFAULT ''"],['source_snapshot_hash',"TEXT NOT NULL DEFAULT ''"],['revision_state',"TEXT NOT NULL DEFAULT 'candidate'"],
    ['previous_revision_id','TEXT'],['confidence','REAL NOT NULL DEFAULT 0.5'],['evidence_level',"TEXT NOT NULL DEFAULT 'unverified'"],['memory_id',"TEXT NOT NULL DEFAULT ''"],['revision_no','INTEGER NOT NULL DEFAULT 0']
  ],memory_edge:[['edge_id','TEXT'],['from_id','TEXT'],['to_id','TEXT'],['type','TEXT'],['strength','REAL NOT NULL DEFAULT 1'],['floor','REAL NOT NULL DEFAULT 0'],['evidence_refs',"TEXT NOT NULL DEFAULT '[]'"],['created_by',"TEXT NOT NULL DEFAULT 'migration'"],['status',"TEXT NOT NULL DEFAULT 'active'"],['version','INTEGER NOT NULL DEFAULT 1'],['acl_epoch','INTEGER NOT NULL DEFAULT 1'],['taint',"TEXT NOT NULL DEFAULT '[]'"],['created_at',"TEXT NOT NULL DEFAULT ''"],['last_confirmed_at',"TEXT NOT NULL DEFAULT ''"],['from_memory_id','TEXT'],['to_memory_id','TEXT'],['edge_type','TEXT'],['decay_policy',"TEXT NOT NULL DEFAULT 'none'"],['evidence_refs_json',"TEXT NOT NULL DEFAULT '[]'"],['taint_json',"TEXT NOT NULL DEFAULT '[]'"],['created_at_ms','INTEGER'],['last_confirmed_at_ms','INTEGER']],
  audit_event:[['event_id','TEXT'],['actor_id',"TEXT NOT NULL DEFAULT 'migration'"],['task_id','TEXT'],['action',"TEXT NOT NULL DEFAULT 'legacy'"],['object_id','TEXT'],['reason',"TEXT NOT NULL DEFAULT 'legacy audit'"],['payload',"TEXT NOT NULL DEFAULT '{}'"],['created_at',"TEXT NOT NULL DEFAULT ''"],['audit_id','TEXT'],['event_type','TEXT'],['actor_principal','TEXT'],['target_kind','TEXT'],['target_id','TEXT'],['before_version','TEXT'],['after_version','TEXT'],['policy_version',"TEXT NOT NULL DEFAULT 'legacy'"],['outcome',"TEXT NOT NULL DEFAULT 'unknown'"],['correlation_id','TEXT'],['details_json',"TEXT NOT NULL DEFAULT '{}'"],['created_at_ms','INTEGER']],
  outbox_job:[['job_id','TEXT'],['kind','TEXT'],['object_id','TEXT'],['revision','INTEGER'],['payload',"TEXT NOT NULL DEFAULT '{}'"],['idempotency_key','TEXT'],['state',"TEXT NOT NULL DEFAULT 'pending'"],['attempts','INTEGER NOT NULL DEFAULT 0'],['lease_token','INTEGER NOT NULL DEFAULT 0'],['last_error','TEXT'],['created_at',"TEXT NOT NULL DEFAULT ''"],['aggregate_kind','TEXT'],['aggregate_id','TEXT'],['aggregate_version',"TEXT NOT NULL DEFAULT '1'"],['job_type','TEXT'],['priority','INTEGER NOT NULL DEFAULT 50'],['payload_ref_json',"TEXT NOT NULL DEFAULT '{}'"],['lease_owner','TEXT'],['fencing_token','INTEGER NOT NULL DEFAULT 0'],['next_retry_at_ms','INTEGER NOT NULL DEFAULT 0'],['created_at_ms','INTEGER'],['needs_reconciliation','INTEGER NOT NULL DEFAULT 0 CHECK(needs_reconciliation IN (0,1))']],
  tombstone:[['tombstone_id','TEXT'],['memory_id','TEXT'],['scope','TEXT'],['delete_generation','INTEGER'],['deleted_at','TEXT'],['retain_until','TEXT'],['acl_epoch','INTEGER'],['status',"TEXT NOT NULL DEFAULT 'active'"],['target_kind',"TEXT NOT NULL DEFAULT 'memory'"],['target_id','TEXT'],['content_hash','TEXT'],['scope_project_id',"TEXT NOT NULL DEFAULT ''"],['delete_generation','INTEGER NOT NULL DEFAULT 1'],['acl_epoch_at_delete','INTEGER NOT NULL DEFAULT 1'],['reason',"TEXT NOT NULL DEFAULT ''"],['deleted_by',"TEXT NOT NULL DEFAULT 'migration'"],['deleted_at_ms','INTEGER NOT NULL DEFAULT 0'],['retain_until_ms','INTEGER NOT NULL DEFAULT 0']],
   idempotency_record:['actor_principal','idempotency_key','operation','request_hash','response_json','created_at_ms','expires_at_ms'].map(column=>[column,column.endsWith('_ms')?'INTEGER':'TEXT']),
   artifact:['version','scope','visibility','acl','taint','task_id','mime','size','object_key','scan_state','created_at','idempotency_key','request_hash'].map(column=>[column,column==='version'||column==='size'?'INTEGER':'TEXT']),
   consolidation_run:[['scope_key','TEXT'],['created_by','TEXT'],['state',"TEXT NOT NULL DEFAULT 'prepared'"],['fencing_token','INTEGER NOT NULL DEFAULT 0'],['restore_epoch','INTEGER NOT NULL DEFAULT 1'],['lease_until',"TEXT NOT NULL DEFAULT ''"],['dependencies',"TEXT NOT NULL DEFAULT '[]'"],['candidate_ids',"TEXT NOT NULL DEFAULT '[]'"],['approval_id','TEXT'],['idempotency_key','TEXT'],['no_op_reason','TEXT'],['created_at',"TEXT NOT NULL DEFAULT ''"],['request_hash','TEXT'],['candidate_request_hash','TEXT'],['duty_assignment_id','TEXT'],['writer_lease_owner','TEXT'],['input_snapshot_json',"TEXT NOT NULL DEFAULT '{}'"],['dependencies_json',"TEXT NOT NULL DEFAULT '[]'"],['generator_meta_json',"TEXT NOT NULL DEFAULT '{}'"],['budget_json',"TEXT NOT NULL DEFAULT '{}'"],['candidate_ids_json',"TEXT NOT NULL DEFAULT '[]'"],['created_at_ms','INTEGER'],['finished_at_ms','INTEGER']]
  };
  db.exec('CREATE TABLE IF NOT EXISTS idempotency_record(actor_principal TEXT NOT NULL,idempotency_key TEXT NOT NULL,operation TEXT NOT NULL,request_hash TEXT NOT NULL,response_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,PRIMARY KEY(actor_principal,idempotency_key,operation))');
  db.exec(`CREATE TABLE IF NOT EXISTS artifact(artifact_id TEXT NOT NULL,artifact_version INTEGER NOT NULL,project_id TEXT NOT NULL,owner_agent_id TEXT NOT NULL,visibility TEXT NOT NULL,acl_id TEXT NOT NULL,acl_epoch INTEGER NOT NULL DEFAULT 1,mime_type TEXT NOT NULL,size_bytes INTEGER NOT NULL,content_hash TEXT NOT NULL,storage_key TEXT NOT NULL,scan_status TEXT NOT NULL DEFAULT 'pending',taint_json TEXT NOT NULL DEFAULT '[]',retention_policy TEXT NOT NULL DEFAULT 'short_term',state TEXT NOT NULL DEFAULT 'active',created_at_ms INTEGER NOT NULL,version INTEGER,scope TEXT,acl TEXT,task_id TEXT,mime TEXT,size INTEGER,object_key TEXT,scan_state TEXT,created_at TEXT,idempotency_key TEXT,request_hash TEXT,PRIMARY KEY(artifact_id,artifact_version));
    CREATE TABLE IF NOT EXISTS artifact_link(link_id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL,artifact_version INTEGER NOT NULL,ref_kind TEXT NOT NULL,ref_id TEXT NOT NULL,purpose TEXT NOT NULL,created_at_ms INTEGER NOT NULL,FOREIGN KEY(artifact_id,artifact_version) REFERENCES artifact(artifact_id,artifact_version));
    CREATE TABLE IF NOT EXISTS context_checkpoint(context_checkpoint_id TEXT PRIMARY KEY,parent_context_checkpoint_id TEXT REFERENCES context_checkpoint(context_checkpoint_id),task_id TEXT NOT NULL,attempt_id_observed TEXT NOT NULL,execution_checkpoint_id TEXT NOT NULL,execution_checkpoint_hash TEXT NOT NULL,checkpoint_kind TEXT NOT NULL CHECK(checkpoint_kind IN ('pre_cleanup','post_cleanup','post_compact','manual')),task_config_version TEXT NOT NULL,model_profile_version TEXT NOT NULL,context_budget_tokens INTEGER NOT NULL,acl_epoch_snapshot INTEGER NOT NULL,pinned_items_json TEXT NOT NULL,retained_items_json TEXT NOT NULL,omitted_or_masked_json TEXT NOT NULL,open_tool_groups_json TEXT NOT NULL,memory_revision_refs_json TEXT NOT NULL,artifact_refs_json TEXT NOT NULL,summary_provenance_json TEXT NOT NULL DEFAULT '[]',taint_json TEXT NOT NULL DEFAULT '[]',context_hash TEXT NOT NULL,created_at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS context_ledger(operation_id TEXT PRIMARY KEY,checkpoint_id TEXT NOT NULL,actor_id TEXT NOT NULL,task_id TEXT NOT NULL,payload TEXT NOT NULL,created_at TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS memory_source_ref(ref_id TEXT PRIMARY KEY,revision_id TEXT NOT NULL REFERENCES memory_revision(revision_id),memory_id TEXT NOT NULL REFERENCES memory_record(memory_id),source_kind TEXT NOT NULL,source_id TEXT NOT NULL,source_version TEXT NOT NULL,source_hash TEXT NOT NULL,locator_json TEXT NOT NULL DEFAULT '{}',acl_epoch INTEGER NOT NULL,taint_json TEXT NOT NULL DEFAULT '[]',recorded_at_ms INTEGER NOT NULL);CREATE INDEX IF NOT EXISTS idx_source_ref_lookup ON memory_source_ref(source_kind,source_id);CREATE INDEX IF NOT EXISTS idx_source_ref_memory ON memory_source_ref(memory_id,revision_id);`);
  for(const [table,fields] of Object.entries(additions))if(tableExists(db,table))for(const [column,definition] of fields)if(!hasColumn(db,table,column))db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  db.exec('CREATE TABLE IF NOT EXISTS memory_acl(acl_id TEXT PRIMARY KEY,scope TEXT NOT NULL,principals_json TEXT NOT NULL,acl_epoch INTEGER NOT NULL,created_at_ms INTEGER NOT NULL)');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS artifact_idempotency_owner ON artifact(owner_agent_id,idempotency_key)');

  if(tableExists(db,'memory_edge'))db.prepare("UPDATE memory_edge SET from_memory_id=coalesce(from_memory_id,from_id),to_memory_id=coalesce(to_memory_id,to_id),edge_type=coalesce(edge_type,type),from_id=coalesce(from_id,from_memory_id),to_id=coalesce(to_id,to_memory_id),type=coalesce(type,edge_type),evidence_refs_json=coalesce(evidence_refs_json,evidence_refs),evidence_refs=coalesce(evidence_refs,evidence_refs_json),status=CASE WHEN status='invalidated' THEN 'deprecated' ELSE status END,created_at=CASE WHEN created_at='' THEN coalesce(datetime(created_at_ms/1000,'unixepoch'),'') ELSE created_at END,last_confirmed_at=CASE WHEN last_confirmed_at='' THEN coalesce(datetime(last_confirmed_at_ms/1000,'unixepoch'),'') ELSE last_confirmed_at END").run();
  if(tableExists(db,'audit_event'))db.prepare("UPDATE audit_event SET event_id=coalesce(event_id,audit_id),audit_id=coalesce(audit_id,event_id),actor_id=coalesce(actor_id,actor_principal),actor_principal=coalesce(actor_principal,actor_id),action=coalesce(action,event_type),event_type=coalesce(event_type,action),object_id=coalesce(object_id,target_id),target_id=coalesce(target_id,object_id),reason=coalesce(reason,'legacy audit'),payload=coalesce(payload,details_json),details_json=coalesce(details_json,payload),created_at=CASE WHEN created_at='' THEN coalesce(datetime(created_at_ms/1000,'unixepoch'),'') ELSE created_at END").run();
  if(tableExists(db,'outbox_job'))db.prepare("UPDATE outbox_job SET kind=coalesce(kind,job_type),object_id=coalesce(object_id,aggregate_id),revision=coalesce(revision,CAST(aggregate_version AS INTEGER)),payload=CASE WHEN payload='{}' THEN coalesce(payload_ref_json,payload) ELSE payload END,aggregate_kind=coalesce(aggregate_kind,'memory'),aggregate_id=coalesce(aggregate_id,object_id),job_type=coalesce(job_type,kind),payload_ref_json=CASE WHEN payload_ref_json='{}' THEN coalesce(payload,payload_ref_json) ELSE payload_ref_json END,state=CASE WHEN state='completed' THEN 'succeeded' WHEN state IN ('running','reconcile') THEN 'failed' ELSE state END,needs_reconciliation=CASE WHEN state IN ('reconcile','running') OR last_error='restore_reconcile_required' THEN 1 ELSE needs_reconciliation END,last_error=CASE WHEN state IN ('reconcile','running') AND last_error IS NULL THEN 'restore_reconcile_required' ELSE last_error END").run();
  if(tableExists(db,'tombstone'))db.prepare("UPDATE tombstone SET memory_id=coalesce(memory_id,CASE WHEN target_kind='memory' THEN target_id END),target_kind=coalesce(target_kind,'memory'),target_id=coalesce(target_id,memory_id),scope=coalesce(scope,'project:'||scope_project_id),scope_project_id=coalesce(scope_project_id,substr(scope,9)),delete_generation=coalesce(delete_generation,1),deleted_at=coalesce(deleted_at,datetime(deleted_at_ms/1000,'unixepoch')),retain_until=coalesce(retain_until,datetime(retain_until_ms/1000,'unixepoch')),acl_epoch=coalesce(acl_epoch,acl_epoch_at_delete)").run();
  db.exec('CREATE TABLE IF NOT EXISTS idempotency_record(actor_principal TEXT NOT NULL,idempotency_key TEXT NOT NULL,operation TEXT NOT NULL,request_hash TEXT NOT NULL,response_json TEXT NOT NULL,created_at_ms INTEGER NOT NULL,expires_at_ms INTEGER NOT NULL,PRIMARY KEY(actor_principal,idempotency_key,operation))');
  if(tableExists(db,'idempotency'))db.prepare("INSERT OR IGNORE INTO idempotency_record SELECT principal_id,substr(key,instr(key,':')+1),substr(key,1,instr(key,':')-1),request_hash,result,0,9223372036854775807 FROM idempotency").run();
  for(const record of db.prepare('SELECT * FROM memory_record').all()){
    let scope=record.scope;
    if(!scope){
      if(typeof record.namespace==='string'&&/^(task|agent|project|organization|restricted):[^\\s*]+$/.test(record.namespace))scope=record.namespace;
      else if(record.visibility==='private')scope=`agent:${record.owner_agent_id}`;
      else if(record.visibility==='project')scope=`project:${record.project_id}`;
      else if(record.visibility==='restricted'&&record.acl_id)scope=`restricted:${record.acl_id}`;
      else migrationError('MIGRATION_SCOPE_UNRESOLVED',`memory ${record.memory_id} scope cannot be mapped without guessing`);
    }
    let acl=parseJson(record.acl??'[]',`ACL for ${record.memory_id}`);
    let aclId=record.acl_id;let registry=db.prepare('SELECT scope,principals_json FROM memory_acl WHERE acl_id=?').get(aclId??'');
    if(!aclId||aclId==='[]'||(!registry&&record.acl!=='[]'))aclId=`acl_legacy_${record.memory_id}`;
    else if(!registry&&record.acl==='[]'){
      try{const parsed=JSON.parse(aclId);if(Array.isArray(parsed)&&parsed.every(item=>typeof item==='string')){acl=parsed;aclId=`acl_legacy_${record.memory_id}`;}else migrationError('MIGRATION_ACL_UNRESOLVED',`memory ${record.memory_id} acl_id is not registered`);}
      catch(error){if(error?.code==='MIGRATION_ACL_UNRESOLVED')throw error;migrationError('MIGRATION_ACL_UNRESOLVED',`memory ${record.memory_id} ACL reference cannot be resolved locally`);}
    }
    if(registry){acl=parseJson(registry.principals_json,`ACL registry ${aclId}`);if(registry.scope!==scope)migrationError('MIGRATION_ACL_SCOPE','ACL registry scope differs from memory scope');}
    else db.prepare('INSERT OR IGNORE INTO memory_acl(acl_id,scope,principals_json,acl_epoch,created_at_ms) VALUES(?,?,?,?,?)').run(aclId,scope,JSON.stringify(acl),record.acl_epoch??1,Date.parse(record.created_at||new Date(record.created_at_ms??0).toISOString()));
    const visibility=record.acl_id&&record.acl_id!=='[]'&&!Array.isArray(acl)?'restricted':record.visibility;
    const legacyCreated=record.created_at||new Date(record.created_at_ms??0).toISOString(),legacyUpdated=record.updated_at||new Date(record.updated_at_ms??record.created_at_ms??0).toISOString();
    const headId=record.head_revision_id??null;let headNo=record.head_revision??null;
    if(headId&&headNo==null)headNo=db.prepare('SELECT revision_no FROM memory_revision WHERE revision_id=? AND memory_id=?').get(headId,record.memory_id)?.revision_no??null;
    if(headNo!=null){const resolvedHeadId=headId??db.prepare('SELECT revision_id FROM memory_revision WHERE memory_id=? AND revision_no=?').get(record.memory_id,headNo)?.revision_id;if(!resolvedHeadId)migrationError('MIGRATION_AMBIGUOUS_HEAD',`memory ${record.memory_id} points to a missing head`);db.prepare('UPDATE memory_record SET head_revision=?,head_revision_id=? WHERE memory_id=?').run(headNo,resolvedHeadId,record.memory_id);}
    db.prepare(`UPDATE memory_record SET scope=?,acl=?,acl_id=?,head_revision=?,created_at=?,updated_at=?,memory_type=coalesce(memory_type,'fact'),state=CASE WHEN state='source_invalidated' THEN 'active' WHEN state='delete_pending_review' THEN 'pending_delete' ELSE state END,delete_pending_review=CASE WHEN state='delete_pending_review' THEN 1 ELSE delete_pending_review END,needs_revalidation=CASE WHEN state='source_invalidated' THEN 1 ELSE needs_revalidation END,intrinsic_taint_json=CASE WHEN intrinsic_taint_json='[]' THEN taint ELSE intrinsic_taint_json END,effective_taint_json=CASE WHEN effective_taint_json='[]' THEN taint ELSE effective_taint_json END,created_at_ms=coalesce(created_at_ms,?),updated_at_ms=coalesce(updated_at_ms,?),namespace=CASE WHEN namespace='' THEN ? ELSE namespace END,visibility=? WHERE memory_id=?`).run(scope,JSON.stringify(acl),aclId,headNo,legacyCreated,legacyUpdated,Date.parse(legacyCreated),Date.parse(legacyUpdated),scope,visibility,record.memory_id);
  }
  for(const revision of db.prepare('SELECT * FROM memory_revision').all()){
    const validFrom=revision.valid_from??(revision.valid_from_ms==null?null:new Date(revision.valid_from_ms).toISOString()),validTo=revision.valid_to??(revision.valid_to_ms==null?null:new Date(revision.valid_to_ms).toISOString());
    const recordedFrom=revision.recorded_from??(revision.recorded_from_ms==null?null:new Date(revision.recorded_from_ms).toISOString()),recordedTo=revision.recorded_to??(revision.recorded_to_ms==null?null:new Date(revision.recorded_to_ms).toISOString());
    const revisionSet=['keywords=coalesce(keywords_json,keywords)','keywords_json=coalesce(keywords_json,keywords)','source_refs=coalesce(source_refs,\'[]\')','valid_from=?','valid_to=?','recorded_from=?','recorded_to=?'];
    const revisionParams=[validFrom,validTo,recordedFrom,recordedTo];
    for(const [column,value] of [['valid_from_ms',validFrom==null?null:Date.parse(validFrom)],['valid_to_ms',validTo==null?null:Date.parse(validTo)],['recorded_from_ms',recordedFrom==null?null:Date.parse(recordedFrom)],['recorded_to_ms',recordedTo==null?null:Date.parse(recordedTo)]])if(hasColumn(db,'memory_revision',column)){revisionSet.push(`${column}=coalesce(${column},?)`);revisionParams.push(value);}
    revisionSet.push('taint=coalesce(taint_json,taint)','taint_json=coalesce(taint_json,taint)');
    if(hasColumn(db,'memory_revision','created_at'))revisionSet.push("created_at=coalesce(nullif(created_at,''),datetime(created_at_ms/1000,'unixepoch'))");
    if(hasColumn(db,'memory_revision','created_at_ms')){revisionSet.push('created_at_ms=coalesce(created_at_ms,?)');revisionParams.push(Date.parse(revision.created_at||new Date(revision.created_at_ms??0).toISOString()));}
    revisionParams.push(revision.memory_id,revision.revision_no);
    db.prepare(`UPDATE memory_revision SET ${revisionSet.join(',')} WHERE memory_id=? AND revision_no=?`).run(...revisionParams);
  }
  if(tableExists(db,'memory_source_ref')){
    const insert=db.prepare('UPDATE memory_revision SET source_refs=? WHERE revision_id=? AND (source_refs IS NULL OR source_refs=\'[]\')');
    for(const revision of db.prepare("SELECT revision_id FROM memory_revision WHERE source_refs='[]' OR source_refs IS NULL").all()){
      const refs=db.prepare('SELECT source_kind,source_id,source_version,source_hash,locator_json,acl_epoch,taint_json FROM memory_source_ref WHERE revision_id=? ORDER BY ref_id').all(revision.revision_id).map(row=>({source_kind:row.source_kind,source_id:row.source_id,source_version:row.source_version,source_hash:row.source_hash,locator:parseJson(row.locator_json??'{}','source locator'),acl_epoch:row.acl_epoch,taint:parseJson(row.taint_json??'[]','source taint')}));
      insert.run(JSON.stringify(refs),revision.revision_id);
    }
  }
}

function checkActiveHeadAmbiguity(db){
  const revisionColumns=columns(db,'memory_revision');
  if(!revisionColumns.includes('revision_state')||!revisionColumns.includes('memory_id'))migrationError('MIGRATION_SCHEMA','memory_revision lacks required identity/state columns');
  const recordedTo=revisionColumns.includes('recorded_to_ms')?'recorded_to_ms':revisionColumns.includes('recorded_to')?'recorded_to':null;
  if(!recordedTo)migrationError('MIGRATION_SCHEMA','memory_revision lacks recorded_to timestamp');
  const duplicates=db.prepare(`SELECT memory_id,COUNT(*) AS n FROM memory_revision WHERE revision_state='published' AND ${recordedTo} IS NULL GROUP BY memory_id HAVING COUNT(*)>1 LIMIT 1`).get();
  if(duplicates)migrationError('MIGRATION_DUPLICATE_HEAD',`memory ${duplicates.memory_id} has ${duplicates.n} current published revisions`);
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='uq_memory_revision_active_recorded'").get();
  const normalizedIndex = index?.sql?.toLowerCase().replace(/\s+/gu, '');
  const expected = column => `createuniqueindexuq_memory_revision_active_recordedonmemory_revision(memory_id)whererevision_state='published'and${column}isnull`;
  if (normalizedIndex === expected('recorded_to') && recordedTo === 'recorded_to_ms') {
    db.exec('DROP INDEX uq_memory_revision_active_recorded');
  } else if (index && normalizedIndex !== expected(recordedTo)) {
    migrationError('MIGRATION_SCHEMA','active revision index name conflicts with another definition');
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS uq_memory_revision_active_recorded ON memory_revision(memory_id) WHERE revision_state='published' AND ${recordedTo} IS NULL`);
  if(!tableExists(db,'memory_record'))migrationError('MIGRATION_SCHEMA','memory_record table is required');
  for(const record of db.prepare('SELECT * FROM memory_record').all()){
    const head=recordHead(db,record);
    if(record.head_revision!=null||record.head_revision_id!=null){
      if(!head||head.revision_state!=='published'||head[recordedTo]!==null)migrationError('MIGRATION_AMBIGUOUS_HEAD',`memory ${record.memory_id} head pointer does not select its unique current published revision`);
    }else if(record.state==='active')migrationError('MIGRATION_AMBIGUOUS_HEAD',`active memory ${record.memory_id} has no published head`);
  }
}
function createClosure(db){
  const ddl=`CREATE TABLE IF NOT EXISTS memory_source_closure (
    derived_memory_id TEXT NOT NULL REFERENCES memory_record(memory_id),
    ancestor_source_kind TEXT NOT NULL,
    ancestor_source_id TEXT NOT NULL,
    ancestor_version TEXT NOT NULL,
    hop_depth INTEGER NOT NULL CHECK(hop_depth>=1 AND hop_depth<=5),
    ancestor_taint_json TEXT NOT NULL DEFAULT '[]',
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(derived_memory_id,ancestor_source_kind,ancestor_source_id,ancestor_version)
  )`;
  db.exec(ddl);
  const expected=['derived_memory_id','ancestor_source_kind','ancestor_source_id','ancestor_version','hop_depth','ancestor_taint_json','created_at_ms'];
  if(JSON.stringify(columns(db,'memory_source_closure'))!==JSON.stringify(expected))migrationError('MIGRATION_SCHEMA','memory_source_closure has an incompatible schema');
  db.exec('CREATE INDEX IF NOT EXISTS idx_closure_ancestor_reverse ON memory_source_closure(ancestor_source_kind,ancestor_source_id)');
}
function mergeTaint(target,values){
  for(const value of values??[]){if(typeof value!=='string'||!value)migrationError('MIGRATION_AMBIGUOUS','taint labels must be nonempty strings');target.add(value);}
}
function sourceTaint(ref,record,revision){
  const set=new Set();mergeTaint(set,parseJson(ref?.taint??[],'source taint'));
  if(record){mergeTaint(set,parseJson(record.taint??'[]','source record taint'));mergeTaint(set,parseJson(record.effective_taint_json??'[]','effective source taint'));}
  if(revision)mergeTaint(set,parseJson(revision.taint??revision.taint_json??'[]','source revision taint'));return set;
}
function expandForRecord(db,root,head,nowMs){
  const closure=new Map();let requiresRevalidation=false;const createdAt=timestamp(nowMs,head);
  const add=(kind,sourceId,version,depth,taint)=>{
    if(depth<1||depth>MAX_DERIVATION_DEPTH)migrationError('MIGRATION_DERIVATION_DEPTH',`memory ${root.memory_id} has provenance deeper than ${MAX_DERIVATION_DEPTH}`);
    if(typeof kind!=='string'||!kind||typeof sourceId!=='string'||!sourceId)migrationError('MIGRATION_AMBIGUOUS','source kind/id must be nonempty strings');
    const ver=normalizeVersion(version),key=`${kind}\0${sourceId}\0${ver}`;
    let previous=closure.get(key);
    if(!previous){previous={derived_memory_id:root.memory_id,ancestor_source_kind:kind,ancestor_source_id:sourceId,ancestor_version:ver,hop_depth:depth,taint:new Set(),created_at_ms:createdAt};closure.set(key,previous);}
    previous.hop_depth=Math.min(previous.hop_depth,depth);mergeTaint(previous.taint,taint);
  };
  const visitMemory=(memoryId,revision,depth,stack,refTaint=[])=>{
    const record=db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(memoryId);
    if(!record)migrationError('MIGRATION_SOURCE_MISSING',`referenced memory ${memoryId} is missing`);
    const key=`${memoryId}\0${revision.revision_id??revision.revision_no}`;
    if(stack.has(key))migrationError('MIGRATION_DERIVATION_CYCLE',`provenance cycle includes memory ${memoryId}`);
    const taint=sourceTaint({taint:refTaint},record,revision);
    add('memory',memoryId,revision.revision_no??revision.revision_id,depth,taint);
    if(hasRevalidationState(record)||hasActiveTombstone(db,memoryId))requiresRevalidation=true;
    const nextStack=new Set(stack);nextStack.add(key);
    const refs=revisionSources(db,revision);
    if(!Array.isArray(refs))migrationError('MIGRATION_AMBIGUOUS',`sources of memory ${memoryId} are not an array`);
    for(const child of refs)visitSource(child,depth+1,nextStack);
  };
  const visitSource=(ref,depth,stack)=>{
    if(!ref||typeof ref!=='object'||Array.isArray(ref))migrationError('MIGRATION_AMBIGUOUS','source reference must be an object');
    const kind=ref.source_kind??ref.kind,sourceId=ref.source_id??ref.id,version=ref.source_version??ref.version;
    if(typeof kind!=='string'||!kind||typeof sourceId!=='string'||!sourceId)migrationError('MIGRATION_AMBIGUOUS','source reference lacks kind or id');
    if(typeof ref.source_hash!=='string'||!ref.source_hash)migrationError('MIGRATION_AMBIGUOUS','source reference lacks immutable source_hash');
    if(kind==='memory'){
      const upstream=memoryRevision(db,sourceId,version);
      if(!upstream)migrationError('MIGRATION_SOURCE_MISSING',`memory source ${sourceId}@${version} is missing`);
      if(upstream.content_hash!==ref.source_hash)migrationError('MIGRATION_SOURCE_HASH','memory source hash does not match its revision');
      add(kind,sourceId,upstream.revision_no??upstream.revision_id,depth,parseJson(ref.taint??[],'source reference taint'));
      // Its own source references are one edge deeper. The first memory node has
      // already been inserted above; visitMemory therefore only expands children.
      const record=db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(sourceId);
      if(!record)migrationError('MIGRATION_SOURCE_MISSING',`memory source ${sourceId} is missing`);
      const sourceLabels=sourceTaint(ref,record,upstream);
      add('memory',sourceId,upstream.revision_no??upstream.revision_id,depth,sourceLabels);
      if(hasRevalidationState(record)||hasActiveTombstone(db,sourceId))requiresRevalidation=true;
      const key=`${sourceId}\0${upstream.revision_id??upstream.revision_no}`;
      if(stack.has(key))migrationError('MIGRATION_DERIVATION_CYCLE',`provenance cycle includes memory ${sourceId}`);
      const nextStack=new Set(stack);nextStack.add(key);
      const refs=revisionSources(db,upstream);
      if(!Array.isArray(refs))migrationError('MIGRATION_AMBIGUOUS',`sources of memory ${sourceId} are not an array`);
      for(const child of refs)visitSource(child,depth+1,nextStack);
    } else {
       add(kind,sourceId,version,depth,parseJson(ref.taint??[],'source reference taint'));
       if(kind==='release'&&tableExists(db,'release_snapshot')){
      const snapshot=db.prepare('SELECT * FROM release_snapshot WHERE release_id=?').get(sourceId);
      if(!snapshot){requiresRevalidation=true;return;}
      if(snapshot.status!=='active')requiresRevalidation=true;
      const originalId=snapshot.source_memory_id,originalVersion=snapshot.source_revision;
      const original=memoryRevision(db,originalId,originalVersion);
      if(!original)migrationError('MIGRATION_SOURCE_MISSING',`release source ${originalId}@${originalVersion} is missing`);
      if(snapshot.source_hash&&original.content_hash!==snapshot.source_hash)migrationError('MIGRATION_SOURCE_HASH','release source hash does not match its revision');
      visitMemory(originalId,original,depth+1,stack,parseJson(snapshot.taint??'[]','release taint'));
    }
    }
     // Non-memory source kinds (including provider-specific opaque kinds) are
    // recorded as direct ancestors. Their owners can expand them later.
  };
  const refs=revisionSources(db,head);
  if(!Array.isArray(refs))migrationError('MIGRATION_AMBIGUOUS',`sources of root memory ${root.memory_id} are not an array`);
  const rootStack=new Set([`${root.memory_id}\0${head.revision_id??head.revision_no}`]);
  for(const ref of refs)visitSource(ref,1,rootStack);
  const ownTaint=new Set();mergeTaint(ownTaint,parseJson(root.taint??'[]',`record taint for ${root.memory_id}`));mergeTaint(ownTaint,parseJson(root.effective_taint_json??'[]',`effective taint for ${root.memory_id}`));mergeTaint(ownTaint,parseJson(head.taint??head.taint_json??'[]',`head taint for ${root.memory_id}`));
  for(const row of closure.values())mergeTaint(ownTaint, row.taint);
  return {rows:[...closure.values()].map(row=>({...row,ancestor_taint_json:JSON.stringify([...row.taint].sort())})),requiresRevalidation,effectiveTaint:[...ownTaint].sort()};
}
function ensureFtsSchema(db,nowMs,forceRebuild=false){
  const current=columns(db,'memory_fts');
  const sql=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory_fts'").get()?.sql??'';
  const tokenizer=/tokenize\s*=\s*['"]unicode61 remove_diacritics 2['"]/iu.test(sql);
  if(!forceRebuild&&JSON.stringify(current)===JSON.stringify(NEW_FTS_COLUMNS)&&tokenizer)return false;
  if(tableExists(db,'memory_fts'))db.exec('DROP TABLE memory_fts');
  db.exec(`CREATE VIRTUAL TABLE memory_fts USING fts5(memory_id UNINDEXED,revision_id UNINDEXED,project_id UNINDEXED,title_summary_tokens,cjk_bigram_tokens,code_symbol_tokens,keywords_tokens,tokenize='unicode61 remove_diacritics 2')`);
  const hasHeadId=hasColumn(db,'memory_record','head_revision_id');
  const hasProject=hasColumn(db,'memory_record','project_id');
  const tombstoneFilter=activeTombstoneFilter(db,'r');
  const keywordColumn=hasColumn(db,'memory_revision','keywords_json')?'keywords_json':hasColumn(db,'memory_revision','keywords')?'keywords':null;
  if(!keywordColumn)migrationError('MIGRATION_SCHEMA','memory_revision lacks keywords JSON column');
  const validFrom=hasColumn(db,'memory_revision','valid_from_ms')?'valid_from_ms':hasColumn(db,'memory_revision','valid_from')?'valid_from':null;
  const validTo=hasColumn(db,'memory_revision','valid_to_ms')?'valid_to_ms':hasColumn(db,'memory_revision','valid_to')?'valid_to':null;
  const recordedTo=hasColumn(db,'memory_revision','recorded_to_ms')?'recorded_to_ms':hasColumn(db,'memory_revision','recorded_to')?'recorded_to':null;
  const recordedFilter=recordedTo?` AND v.${recordedTo} IS NULL`:'';
  const keywordSelect=`v.${keywordColumn} AS keyword_blob`;
  const query=hasHeadId
    ? `SELECT r.memory_id,r.project_id,v.revision_id,v.title,v.summary,v.content,${keywordSelect} FROM memory_record r JOIN memory_revision v ON v.memory_id=r.memory_id AND v.revision_state='published' WHERE r.state='active' AND r.needs_revalidation=0${tombstoneFilter}`
    : `SELECT r.memory_id,r.project_id,v.revision_id,v.title,v.summary,v.content,${keywordSelect} FROM memory_record r JOIN memory_revision v ON v.memory_id=r.memory_id AND v.revision_state='published' WHERE r.state='active' AND r.needs_revalidation=0${tombstoneFilter}`;
  if(!hasColumn(db,'memory_record','needs_revalidation'))migrationError('MIGRATION_SCHEMA','needs_revalidation must be added before FTS rebuild');
  if(!hasProject)migrationError('MIGRATION_SCHEMA','project_id is required for FTS rebuild');
  for(const row of db.prepare(query).all()){
    const keywords=parseJson(row.keyword_blob??'[]',`keywords for ${row.memory_id}`);
    if(!Array.isArray(keywords)||keywords.some(word=>typeof word!=='string'))migrationError('MIGRATION_AMBIGUOUS','keywords must be a string array');
    const tokens=normalizeFtsFields({title:row.title,summary:row.summary,content:row.content,keywords});
    db.prepare('INSERT INTO memory_fts(memory_id,revision_id,project_id,title_summary_tokens,cjk_bigram_tokens,code_symbol_tokens,keywords_tokens) VALUES(?,?,?,?,?,?,?)').run(row.memory_id,row.revision_id,row.project_id,...Object.values(tokens));
  }
  return true;
}

/**
 * Upgrade an existing ac.db to v4.3 closure, revalidation, active-head and FTS invariants.
 * Synchronous and caller-owned; uses SAVEPOINT if invoked inside an existing transaction.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{nowMs?:number|(()=>number)}} options
 * @returns {{closureRows:number,revalidatedRecords:number,ftsRebuilt:boolean}}
 */
export function migrateV43(db,{nowMs=Date.now}={}){
  if(!db||typeof db.exec!=='function'||typeof db.prepare!=='function')migrationError('MIGRATION_INVALID_DB','DatabaseSync connection required');
  const clock=typeof nowMs==='function'?nowMs():nowMs;
  if(!Number.isSafeInteger(clock)||clock<0)migrationError('MIGRATION_INVALID_CLOCK','nowMs must be a nonnegative safe integer or clock');
  const inTransaction=db.isTransaction;
  const savepoint=`migrate_v43_${++savepointCounter}`;
  db.exec(inTransaction?`SAVEPOINT ${savepoint}`:'BEGIN IMMEDIATE');
  try{
    if(!tableExists(db,'memory_record')||!tableExists(db,'memory_revision'))migrationError('MIGRATION_SCHEMA','memory_record and memory_revision are required');
    db.exec('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,applied_at_ms INTEGER NOT NULL)');
         ensureRuntimeColumns(db);
     const already=db.prepare("SELECT 1 FROM schema_migrations WHERE version='v4.3'").get();
    if(!hasColumn(db,'memory_record','needs_revalidation'))db.exec('ALTER TABLE memory_record ADD COLUMN needs_revalidation INTEGER NOT NULL DEFAULT 0 CHECK(needs_revalidation IN (0,1))');
    if(!hasColumn(db,'memory_record','effective_taint_json'))db.exec("ALTER TABLE memory_record ADD COLUMN effective_taint_json TEXT NOT NULL DEFAULT '[]'");
    if(!hasColumn(db,'memory_record','last_accessed_at_ms'))db.exec('ALTER TABLE memory_record ADD COLUMN last_accessed_at_ms INTEGER');
    checkActiveHeadAmbiguity(db);
    createClosure(db);
    let closureRows=0,revalidatedRecords=0;
    if(!already){
      db.exec('DELETE FROM memory_source_closure');
      const insert=db.prepare('INSERT INTO memory_source_closure(derived_memory_id,ancestor_source_kind,ancestor_source_id,ancestor_version,hop_depth,ancestor_taint_json,created_at_ms) VALUES(?,?,?,?,?,?,?) ON CONFLICT(derived_memory_id,ancestor_source_kind,ancestor_source_id,ancestor_version) DO UPDATE SET hop_depth=min(hop_depth,excluded.hop_depth),ancestor_taint_json=excluded.ancestor_taint_json');
      const updateRevalidation=db.prepare('UPDATE memory_record SET needs_revalidation=1 WHERE memory_id=? AND needs_revalidation=0');
      const records=db.prepare('SELECT * FROM memory_record').all().filter(record=>record.head_revision!=null||record.head_revision_id!=null);
      for(const record of records){
        const head=recordHead(db,record);
        if(!head||head.revision_state!=='published')migrationError('MIGRATION_AMBIGUOUS_HEAD',`memory ${record.memory_id} has no current published source revision`);
        const expanded=expandForRecord(db,record,head,clock);
        for(const row of expanded.rows){insert.run(row.derived_memory_id,row.ancestor_source_kind,row.ancestor_source_id,row.ancestor_version,row.hop_depth,row.ancestor_taint_json,row.created_at_ms);closureRows++;}
        const taintColumn='effective_taint_json';
        const old=parseJson(record[taintColumn]??'[]',`effective taint for ${record.memory_id}`);const merged=[...new Set([...old,...expanded.effectiveTaint])].sort();db.prepare('UPDATE memory_record SET effective_taint_json=? WHERE memory_id=?').run(JSON.stringify(merged),record.memory_id);
        if(expanded.requiresRevalidation&&updateRevalidation.run(record.memory_id).changes)revalidatedRecords++;
      }
    }else closureRows=Number(db.prepare('SELECT COUNT(*) AS n FROM memory_source_closure').get().n);
    const ftsRebuilt=ensureFtsSchema(db,clock,!already);
    if(!already)db.prepare("INSERT INTO schema_migrations(version,applied_at_ms) VALUES('v4.3',?)").run(clock);
    db.exec(inTransaction?`RELEASE SAVEPOINT ${savepoint}`:'COMMIT');
    return {closureRows,revalidatedRecords,ftsRebuilt};
  }catch(error){
    try{db.exec(inTransaction?`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`:'ROLLBACK');}catch{}
    throw error;
  }
}
