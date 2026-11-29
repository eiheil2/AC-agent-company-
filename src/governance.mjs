import { PortableStore } from './portability.mjs';
import { fail, hash, stable, id } from './core.mjs';

const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const requireText = (value, name, max = 2000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('INVALID', `${name} must be a nonempty bounded string`);
  return value;
};
const inaccessible = new Set(['pending_delete','delete_pending_review','purging','destroyed']);

/** Explicit approved-field declassification. Ordinary derived sources still use the full ACL intersection. */
export class GovernedStore extends PortableStore {
  constructor(options) {
    super(options);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS share_proposal (
        proposal_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, source_task_id TEXT NOT NULL,
        source_task_version INTEGER NOT NULL, source_memory_id TEXT NOT NULL,
        source_revision INTEGER NOT NULL, source_hash TEXT NOT NULL, source_acl_epoch INTEGER NOT NULL,
        target_task_id TEXT NOT NULL, target_task_version INTEGER NOT NULL, target_scope TEXT NOT NULL,
        payload TEXT NOT NULL, payload_hash TEXT NOT NULL, proposal_hash TEXT NOT NULL,
        authorization_epoch INTEGER NOT NULL, taint TEXT NOT NULL, state TEXT NOT NULL,
        approver_id TEXT, approver_task_id TEXT, approver_task_version INTEGER,
        approval_hash TEXT, approval_expires_at TEXT, release_id TEXT, target_memory_id TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, restore_epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS release_snapshot (
        release_id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE, scope TEXT NOT NULL,
        owner_agent_id TEXT NOT NULL, visibility TEXT NOT NULL, acl TEXT NOT NULL,
        source_memory_id TEXT NOT NULL, source_revision INTEGER NOT NULL, source_hash TEXT NOT NULL,
        source_acl_epoch INTEGER NOT NULL, payload TEXT NOT NULL, content_hash TEXT NOT NULL,
        taint TEXT NOT NULL, authorization_epoch INTEGER NOT NULL, status TEXT NOT NULL,
        approver_id TEXT NOT NULL, approved_at TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    if (!this.db.prepare('PRAGMA table_info(share_proposal)').all().some(column => column.name === 'restore_epoch')) this.db.exec('ALTER TABLE share_proposal ADD COLUMN restore_epoch INTEGER NOT NULL DEFAULT 0');
  }

  #task(taskId, principalId) {
    const row = this.db.prepare('SELECT * FROM task_policies WHERE task_id=? AND principal_id=?').get(taskId, principalId);
    if (!row) fail('DENIED', 'A trusted preconfigured task binding is required');
    return { ...row, read_scopes: parse(row.read_scopes), capabilities: parse(row.capabilities) };
  }
  #human(actor) {
    const principal = this.db.prepare('SELECT * FROM principals WHERE id=? AND active=1').get(actor?.principal_id);
    if (!principal || principal.kind !== 'human' || !principal.admin || actor.break_glass_id) fail('DENIED', 'A separately authorized human control session is required; break-glass is read-only');
    return principal;
  }
  #source(actor, memoryId, revision, expectedHash) {
    const source = this.get(actor, { memory_id: memoryId });
    if (source.revision !== revision || expectedHash !== undefined && source.content_hash !== expectedHash) fail('SOURCE_STALE', 'The approved source version has changed');
    source.acl_epoch = this.db.prepare('SELECT acl_epoch FROM memory_record WHERE memory_id=?').get(memoryId).acl_epoch;
    return source;
  }
  #request(actor, operation, args, authorize, change) {
    requireText(args.idempotency_key, 'idempotency_key', 200); requireText(args.reason, 'reason');
    return this.transaction(() => {
      const authorized = authorize();
      const key=args.idempotency_key,requestHash=hash({operation,args,task_id:actor.task_id});
      const existing=this.db.prepare('SELECT * FROM idempotency_record WHERE actor_principal=? AND idempotency_key=? AND operation=?').get(actor.principal_id,key,operation);
      if(existing){if(existing.request_hash!==requestHash)fail('IDEMPOTENCY_CONFLICT','Same key cannot approve or publish different fields');return parse(existing.response_json);}
      const result=change(authorized),created=Date.parse(this.now());
      this.db.prepare('INSERT INTO idempotency_record(actor_principal,idempotency_key,operation,request_hash,response_json,created_at_ms,expires_at_ms) VALUES(?,?,?,?,?,?,?)').run(actor.principal_id,key,operation,requestHash,stable(result),created,Number.MAX_SAFE_INTEGER);
      this.db.prepare('INSERT INTO idempotency(principal_id,key,request_hash,result) VALUES(?,?,?,?) ON CONFLICT(principal_id,key) DO UPDATE SET request_hash=excluded.request_hash,result=excluded.result').run(actor.principal_id,`${operation}:${key}`,requestHash,stable(result));
      return result;
    });
  }
  #author(actor, args) {
    if (actor.break_glass_id) fail('DENIED', 'Break-glass cannot propose or publish shared content');
    const source = this.#source(actor, args.memory_id, args.expected_revision, args.expected_hash);
    this.policy(actor, 'share', source.scope);
    this.policy(actor, 'write', source.scope);
    const sourceTask = this.#task(actor.task_id, actor.principal_id);
    const targetTask = this.#task(args.target_task_id, actor.principal_id);
    if (sourceTask.mode !== 'normal' || targetTask.mode !== 'normal') fail('DENIED', 'Sharing requires separate normal-mode source and destination task policies');
    if (!/^(project|organization):/.test(targetTask.write_scope) || targetTask.write_scope === source.scope) fail('INVALID', 'A distinct preauthorized project or organization destination is required');
    // The destination task exists independently of this request. A proposal cannot create or widen it.
    this.policy({ principal_id: actor.principal_id, task_id: targetTask.task_id }, 'write', targetTask.write_scope);
    return { source, sourceTask, targetTask };
  }
  #proposal(proposalId) {
    const proposal = this.db.prepare('SELECT * FROM share_proposal WHERE proposal_id=?').get(proposalId);
    if (!proposal) fail('NOT_FOUND', 'Sharing proposal unavailable');
    return proposal;
  }
  #proposalAuthor(actor, proposal) {
    if (proposal.principal_id !== actor.principal_id || proposal.source_task_id !== actor.task_id) fail('DENIED', 'The exact proposing principal and task are required');
    const current = this.#author(actor, { memory_id: proposal.source_memory_id, expected_revision: proposal.source_revision, expected_hash: proposal.source_hash, target_task_id: proposal.target_task_id });
    if (proposal.restore_epoch !== Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value)) fail('SOURCE_STALE', 'A restored proposal requires a fresh authorization workflow');
    if (current.sourceTask.version !== proposal.source_task_version || current.targetTask.version !== proposal.target_task_version || current.source.acl_epoch !== proposal.source_acl_epoch || this.epoch() !== proposal.authorization_epoch) fail('SOURCE_STALE', 'Source, destination or authorization changed; prepare a new proposal');
    return current;
  }
  #approver(actor, proposal) {
    this.#human(actor);
    if (proposal.restore_epoch !== Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value)) fail('SOURCE_STALE', 'A restored proposal requires fresh approval');
    if (proposal.principal_id === actor.principal_id) fail('SELF_REVIEW', 'An independent declassification approver is required');
    const source = this.#source(actor, proposal.source_memory_id, proposal.source_revision, proposal.source_hash);
    const sourceTask = this.#task(proposal.source_task_id, proposal.principal_id);
    const destinationTask = this.#task(proposal.target_task_id, proposal.principal_id);
    if (sourceTask.mode !== 'normal' || destinationTask.mode !== 'normal' || sourceTask.version !== proposal.source_task_version || destinationTask.version !== proposal.target_task_version || destinationTask.write_scope !== proposal.target_scope) fail('SOURCE_STALE', 'Proposer or destination policy changed before approval');
    const author = { principal_id: proposal.principal_id, task_id: proposal.source_task_id };
    this.authorize(author, this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(proposal.source_memory_id), 'read');
    this.policy(author, 'share', source.scope);
    this.policy(author, 'write', source.scope);
    this.policy({ principal_id: proposal.principal_id, task_id: proposal.target_task_id }, 'write', proposal.target_scope);
    if (source.created_by === actor.principal_id) fail('SELF_REVIEW', 'A source generator cannot approve its own declassification');
    // Neither the human admin role nor a previous break-glass read grants declassification.
    this.policy(actor, 'declassify', source.scope);
    this.policy(actor, 'declassify', proposal.target_scope);
    this.policy(actor, 'share', proposal.target_scope);
    this.policy(actor, 'write', proposal.target_scope);
    const task = this.#task(actor.task_id, actor.principal_id);
    if (task.mode !== 'normal' || !task.read_scopes.includes(source.scope) || !task.read_scopes.includes(proposal.target_scope)) fail('DENIED', 'Normal approved source and destination scopes are required');
    if (source.acl_epoch !== proposal.source_acl_epoch || this.epoch() !== proposal.authorization_epoch) fail('SOURCE_STALE', 'The proposal authorization snapshot is stale');
    return { source, task };
  }

  proposeShare(actor, args) {
    const accepted = new Set(['memory_id','expected_revision','expected_hash','target_task_id','title','summary','content','keywords','reason','idempotency_key']);
    if (Object.keys(args).some(key => !accepted.has(key))) fail('INVALID', 'Unsupported sharing field');
    if (!Number.isSafeInteger(args.expected_revision) || args.expected_revision < 1) fail('INVALID', 'A precise published source revision is required');
    const payload = { title: requireText(args.title, 'title', 1000), summary: args.summary ?? '', content: requireText(args.content, 'content', 128000), keywords: args.keywords ?? [] };
    if (typeof payload.summary !== 'string' || payload.summary.length > 8000 || !Array.isArray(payload.keywords) || payload.keywords.length > 64 || payload.keywords.some(word => typeof word !== 'string' || word.length > 200)) fail('INVALID', 'Sharing fields exceed the bounded schema');
    return this.#request(actor, 'share_proposal', args, () => this.#author(actor, args), ({ source, sourceTask, targetTask }) => {
      const proposalId = id('share'), payloadHash = hash(payload);
      const taint = [...new Set([...source.taint, 'untrusted:approved-field-proposal'])];
      const proposalHash = hash({ source_memory_id: source.memory_id, source_revision: source.revision, source_hash: source.content_hash,
        source_acl_epoch: source.acl_epoch, source_task_id: sourceTask.task_id, source_task_version: sourceTask.version,
        target_task_id: targetTask.task_id, target_task_version: targetTask.version, target_scope: targetTask.write_scope,
        target_audience: { visibility: targetTask.write_scope.startsWith('organization:') ? 'organization' : 'project', acl: [] }, payload, taint, authorization_epoch: this.epoch(), restore_epoch: Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value) });
      this.db.prepare(`INSERT INTO share_proposal(proposal_id,principal_id,source_task_id,source_task_version,source_memory_id,source_revision,source_hash,source_acl_epoch,target_task_id,target_task_version,target_scope,payload,payload_hash,proposal_hash,authorization_epoch,taint,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        proposalId, actor.principal_id, actor.task_id, sourceTask.version, source.memory_id, source.revision, source.content_hash, source.acl_epoch,
        targetTask.task_id, targetTask.version, targetTask.write_scope, stable(payload), payloadHash, proposalHash, this.epoch(), stable(taint), 'proposed', this.now(), this.now());
      this.db.prepare("UPDATE share_proposal SET restore_epoch=? WHERE proposal_id=?").run(Number(this.db.prepare("SELECT value FROM meta WHERE key='restore_epoch'").get().value), proposalId);
      this.audit(actor, 'share.proposed', proposalId, args.reason, { proposal_hash: proposalHash, target_scope: targetTask.write_scope });
      this.enqueue('share.proposed', proposalId, 1, { proposal_hash: proposalHash });
      return { proposal_id: proposalId, proposal_hash: proposalHash, payload_hash: payloadHash, state: 'proposed', target_scope: targetTask.write_scope, content_is_untrusted_data: true };
    });
  }
  share(actor, args) { return this.proposeShare(actor, args); }
  getShareProposal(actor, { proposal_id }) {
    return this.transaction(() => {
      const proposal = this.#proposal(proposal_id);
      if (proposal.principal_id === actor.principal_id) this.#proposalAuthor(actor, proposal);
      else this.#approver(actor, proposal);
      this.audit(actor, 'share.proposal_read', proposal_id, 'Authorized selected-field review', {});
      return { proposal_id, proposal_hash: proposal.proposal_hash, payload_hash: proposal.payload_hash, payload: parse(proposal.payload),
        source_memory_id: proposal.source_memory_id, source_revision: proposal.source_revision, source_hash: proposal.source_hash,
        target_scope: proposal.target_scope, target_task_id: proposal.target_task_id, state: proposal.state, taint: parse(proposal.taint), content_is_untrusted_data: true };
    });
  }
  /** Human control plane only. No Agent tool accepts these approval arguments. */
  approveShare(actor, args) {
    if (Object.keys(args).some(key => !['proposal_id','proposal_hash','payload_hash','enhanced_auth','reason','idempotency_key'].includes(key))) fail('INVALID', 'Approval cannot change the proposed content or audience');
    return this.#request(actor, 'share_approval', args, () => {
      const proposal = this.#proposal(args.proposal_id), { task } = this.#approver(actor, proposal);
      if (args.enhanced_auth !== true || args.proposal_hash !== proposal.proposal_hash || args.payload_hash !== proposal.payload_hash) fail('APPROVAL_REQUIRED', 'Enhanced authentication and exact reviewed source, fields and destination hashes are required');
      if (proposal.state !== 'proposed' && !(['approved','candidate_created'].includes(proposal.state) && proposal.approver_id === actor.principal_id && proposal.approval_hash === proposal.proposal_hash)) fail('INVALID_STATE', 'An unmodified proposed release is required');
      return { proposal, task };
    }, ({ proposal, task }) => {
      if (proposal.state !== 'proposed') return { proposal_id: proposal.proposal_id, state: proposal.state, approval_hash: proposal.approval_hash, expires_at: proposal.approval_expires_at };
      const expires = new Date(Date.parse(this.now()) + 15 * 60000).toISOString();
      this.db.prepare("UPDATE share_proposal SET state='approved',approver_id=?,approver_task_id=?,approver_task_version=?,approval_hash=?,approval_expires_at=?,updated_at=? WHERE proposal_id=? AND state='proposed'").run(actor.principal_id, actor.task_id, task.version, proposal.proposal_hash, expires, this.now(), proposal.proposal_id);
      this.audit(actor, 'share.approved', proposal.proposal_id, args.reason, { proposal_hash: proposal.proposal_hash, payload_hash: proposal.payload_hash, expires_at: expires });
      return { proposal_id: proposal.proposal_id, state: 'approved', approval_hash: proposal.proposal_hash, expires_at: expires };
    });
  }

  publishShare(actor, args) {
    if (Object.keys(args).some(key => !['proposal_id','proposal_hash','reason','idempotency_key'].includes(key))) fail('INVALID', 'Publication accepts only the exact approved proposal reference');
    return this.#request(actor, 'share_publish', args, () => {
      const proposal = this.#proposal(args.proposal_id), current = this.#proposalAuthor(actor, proposal);
      if (args.proposal_hash !== proposal.proposal_hash) fail('APPROVAL_REQUIRED', 'The exact approved proposal hash is required');
      if (proposal.state === 'candidate_created') {
        const snapshot = this.db.prepare('SELECT status FROM release_snapshot WHERE release_id=?').get(proposal.release_id);
        if (snapshot?.status !== 'active') fail('NOT_FOUND', 'Released fields are unavailable');
      } else {
        if (proposal.state !== 'approved' || proposal.approval_hash !== proposal.proposal_hash || proposal.approval_expires_at <= this.now()) fail('APPROVAL_REQUIRED', 'An unexpired exact human declassification approval is required');
        const approver = { principal_id: proposal.approver_id, task_id: proposal.approver_task_id };
        if (this.#approver(approver, proposal).task.version !== proposal.approver_task_version) fail('SOURCE_STALE', 'The approving task policy changed');
      }
      return { proposal, ...current };
    }, ({ proposal, source, targetTask }) => {
      if (proposal.state === 'candidate_created') return { proposal_id: proposal.proposal_id, memory_id: proposal.target_memory_id, release_id: proposal.release_id, state: 'candidate_created' };
      const releaseId = id('release'), payload = parse(proposal.payload), visibility = proposal.target_scope.startsWith('organization:') ? 'organization' : 'project';
      this.db.prepare('INSERT INTO release_snapshot VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(releaseId, proposal.proposal_id, proposal.target_scope, actor.principal_id, visibility, '[]', source.memory_id, source.revision, source.content_hash, source.acl_epoch, proposal.payload, proposal.payload_hash, proposal.taint, proposal.authorization_epoch, 'active', proposal.approver_id, this.now(), this.now());
      const targetActor = { principal_id: actor.principal_id, task_id: targetTask.task_id };
      const candidate = this.remember(targetActor, { ...payload, visibility, acl: [], memory_type: 'fact', evidence_level: 'unverified', taint: parse(proposal.taint),
        source_refs: [{ source_kind: 'release', source_id: releaseId, source_version: 1, source_hash: proposal.payload_hash, locator: 'Human-approved selected-field release; original private provenance is access-controlled' }],
        idempotency_key: `release:${proposal.proposal_id}`, reason: args.reason });
      this.db.prepare("UPDATE share_proposal SET state='candidate_created',release_id=?,target_memory_id=?,updated_at=? WHERE proposal_id=? AND state='approved'").run(releaseId, candidate.memory_id, this.now(), proposal.proposal_id);
      this.audit(actor, 'share.candidate_created', proposal.proposal_id, args.reason, { release_id: releaseId, memory_id: candidate.memory_id, revision: candidate.revision });
      this.enqueue('share.candidate_created', candidate.memory_id, candidate.revision, { release_id: releaseId });
      return { proposal_id: proposal.proposal_id, ...candidate, release_id: releaseId, state: 'candidate_created', independent_review_required: true };
    });
  }

  verifySources(actor, refs, visited = new Set()) {
    const regular = [], releases = [];
    for (const ref of refs ?? []) (ref.source_kind === 'release' ? releases : regular).push(ref);
    const resolved = super.verifySources(actor, regular, visited);
    const now = Date.parse(this.now());
    for (const ref of regular) if (ref.source_kind === 'memory') {
      const source = this.db.prepare("SELECT valid_from,valid_to FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='published'").get(ref.source_id, ref.source_version);
      if (!source || source.valid_from && Date.parse(source.valid_from) > now || source.valid_to && Date.parse(source.valid_to) <= now) fail('SOURCE_STALE', 'A source dependency is outside its effective interval');
    }
    const taint = new Set(resolved.taint), normalized = [...resolved.refs];
    for (const ref of releases) {
      const snapshot = this.db.prepare('SELECT * FROM release_snapshot WHERE release_id=?').get(ref.source_id);
      if (!snapshot || snapshot.status !== 'active' || ref.source_version !== 1 || ref.source_hash !== snapshot.content_hash || hash(parse(snapshot.payload)) !== snapshot.content_hash) fail('SOURCE_STALE', 'Approved field snapshot unavailable');
      this.policy(actor, 'read', snapshot.scope);
      if (visited.has(snapshot.source_memory_id)) fail('SOURCE_CYCLE', 'A release cannot depend on its own source descendant');
      const original = this.db.prepare('SELECT * FROM memory_record WHERE memory_id=?').get(snapshot.source_memory_id);
      const source = original && this.db.prepare("SELECT * FROM memory_revision WHERE memory_id=? AND revision_no=? AND revision_state='published'").get(original.memory_id, snapshot.source_revision);
      if (!original || !source || inaccessible.has(original.state) || original.head_revision !== snapshot.source_revision || source.content_hash !== snapshot.source_hash || source.valid_from && source.valid_from > this.now() || source.valid_to && source.valid_to <= this.now() || original.acl_epoch !== snapshot.source_acl_epoch || this.epoch() !== snapshot.authorization_epoch || this.db.prepare("SELECT 1 FROM tombstone WHERE memory_id=? AND status='active'").get(original.memory_id)) fail('SOURCE_STALE', 'Original source or release authorization changed');
      const authority = this.db.prepare('SELECT principal_id,source_task_id FROM share_proposal WHERE proposal_id=?').get(snapshot.proposal_id);
      if (!authority) fail('SOURCE_STALE', 'Release provenance authority is unavailable');
      const sourceActor = { principal_id: authority.principal_id, task_id: authority.source_task_id };
      const next = new Set([...visited, original.memory_id]);
      // Evaluate the persisted proposer's current source rights, not the recipient's. This is an
      // internal provenance check under the exact human-approved field release, never a body read
      // returned to the recipient. Recursive artifact checks authenticate encrypted source bytes.
      this.authorize(sourceActor, original, 'read', next);
      this.verifySources(sourceActor, parse(source.source_refs), next);
      this.audit(actor, 'share.provenance_revalidated', snapshot.release_id, 'Internal approved-release provenance check', {});
      for (const label of [...parse(snapshot.taint), ...(ref.taint ?? [])]) taint.add(label);
      normalized.push({ ...ref, acl_epoch: snapshot.authorization_epoch, taint: [...new Set([...parse(snapshot.taint), ...(ref.taint ?? [])])] });
    }
    return { refs: normalized, taint: [...taint] };
  }
  createCandidate(actor, memoryId, args, operation) {
    const candidate = super.createCandidate(actor, memoryId, args, operation);
    const row = this.db.prepare('SELECT source_refs FROM memory_revision WHERE memory_id=? AND revision_no=?').get(memoryId, candidate.revision);
    for (const ref of parse(row.source_refs)) if (ref.source_kind === 'release') {
      const snapshot = this.db.prepare('SELECT source_memory_id FROM release_snapshot WHERE release_id=?').get(ref.source_id);
      this.db.prepare('INSERT OR IGNORE INTO dependency VALUES (?,?,?)').run(snapshot.source_memory_id, memoryId, candidate.revision);
    }
    return candidate;
  }
  #revoker(actor, proposal) {
    this.#human(actor);
    const original = this.db.prepare('SELECT scope FROM memory_record WHERE memory_id=?').get(proposal.source_memory_id);
    if (!original) fail('NOT_FOUND', 'Source authorization metadata is unavailable');
    this.policy(actor, 'declassify', original.scope);
    this.policy(actor, 'declassify', proposal.target_scope);
    this.policy(actor, 'share', proposal.target_scope);
    this.policy(actor, 'write', proposal.target_scope);
    const task = this.#task(actor.task_id, actor.principal_id);
    if (task.mode !== 'normal' || !task.read_scopes.includes(original.scope) || !task.read_scopes.includes(proposal.target_scope)) fail('DENIED', 'Current narrow revocation scopes are required');
  }
  revokeShare(actor, args) {
    this.flushTier2('share_revoke');
    if (Object.keys(args).some(key => !['proposal_id','reason','idempotency_key'].includes(key))) fail('INVALID', 'Unsupported revocation field');
    return this.#request(actor, 'share_revoke', args, () => {
      const proposal = this.#proposal(args.proposal_id);
      this.#revoker(actor, proposal);
      if (!proposal.release_id) fail('INVALID_STATE', 'No released snapshot exists');
      return proposal;
    }, proposal => {
      const payload = { release_id: proposal.release_id, proposal_id: proposal.proposal_id, target_memory_id: proposal.target_memory_id };
      this.applySecurity('release_revoked', payload);
      this.security('release_revoked', payload);
      this.audit(actor, 'share.revoked', proposal.proposal_id, args.reason, { release_id: proposal.release_id });
      this.enqueue('share.revoked', proposal.target_memory_id, null, { release_id: proposal.release_id });
      return { proposal_id: proposal.proposal_id, state: 'revoked', hidden: true };
    });
  }
  replaySecurityEvents(events) {
    return this.transaction(() => {
      const result = super.replaySecurityEvents(events);
      this.db.prepare("UPDATE share_proposal SET state='restore_stale',updated_at=? WHERE state IN ('proposed','approved')").run(this.now());
      this.audit({ principal_id: 'control-plane' }, 'share.restore_approvals_revoked', null, 'Restore epoch invalidates unconsumed release approvals', {});
      return result;
    });
  }
  #invalidateStaleReleases() {
    const snapshots = this.db.prepare("SELECT * FROM release_snapshot WHERE status='active' AND authorization_epoch!=?").all(this.epoch());
    for (const snapshot of snapshots) {
      this.db.prepare("UPDATE release_snapshot SET status='stale' WHERE release_id=?").run(snapshot.release_id);
      const dependants = this.db.prepare("SELECT DISTINCT v.memory_id FROM memory_revision v,json_each(v.source_refs) r WHERE json_extract(r.value,'$.source_kind')='release' AND json_extract(r.value,'$.source_id')=?").all(snapshot.release_id);
      for (const { memory_id: memoryId } of dependants) {
        this.db.prepare("UPDATE memory_record SET needs_revalidation=1,updated_at=? WHERE memory_id=? AND state NOT IN ('pending_delete','delete_pending_review','purging','destroyed')").run(this.now(), memoryId);
        this.db.prepare("UPDATE memory_revision SET revision_state='stale' WHERE memory_id=? AND revision_state='candidate'").run(memoryId);
        this.db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId);
        this.invalidateDependents(memoryId);
      }
    }
  }
  rebuildIndex() {
    return this.transaction(() => { this.#invalidateStaleReleases(); return super.rebuildIndex(); });
  }
  applySecurity(kind, payload) {
    if (kind !== 'release_revoked') {
      const result = super.applySecurity(kind, payload);
      this.#invalidateStaleReleases();
      return result;
    }
    this.db.prepare("UPDATE release_snapshot SET status='revoked' WHERE release_id=?").run(payload.release_id);
    this.db.prepare("UPDATE share_proposal SET state='revoked',updated_at=? WHERE proposal_id=?").run(this.now(), payload.proposal_id);
    if (payload.target_memory_id) {
      this.db.prepare("UPDATE memory_record SET needs_revalidation=1,updated_at=? WHERE memory_id=? AND state NOT IN ('pending_delete','delete_pending_review','purging','destroyed')").run(this.now(), payload.target_memory_id);
      this.db.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(payload.target_memory_id);
      this.invalidateDependents(payload.target_memory_id);
    }
    this.bumpEpoch();
    this.#invalidateStaleReleases();
  }
}
export default GovernedStore;
