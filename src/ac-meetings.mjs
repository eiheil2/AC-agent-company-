import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

const MAX_PARTICIPANTS = 32;
const MAX_STATEMENTS = 128;
const MAX_ROUNDS = 8;
const MAX_REFS = 8;
const DEFAULT_DURATION_MS = 30 * 60_000;
const MAX_DURATION_MS = 24 * 60 * 60_000;
const IMPACTS = ['normal', 'high', 'irreversible'];
const POSITIONS = ['support', 'oppose', 'abstain'];
const OUTCOMES = ['recommendation', 'unresolved', 'escalated'];
const REFERENCE_KINDS = ['evidence', 'artifact', 'memory', 'review'];
export class MeetingError extends Error {
  constructor(code, message) { super(message); this.name = 'MeetingError'; this.code = code; }
}
const fail = (code, message) => { throw new MeetingError(code, message); };
const unavailable = () => fail('UNAVAILABLE', 'Meeting information is unavailable');

export function migrateMeetings(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_meeting (
      meeting_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, organizer_id TEXT NOT NULL, reviewer_id TEXT NOT NULL,
      title TEXT NOT NULL, background TEXT, proposal TEXT NOT NULL, impact TEXT NOT NULL,
      evidence_refs TEXT NOT NULL, quorum INTEGER NOT NULL, max_rounds INTEGER NOT NULL,
      current_round INTEGER NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL,
      CHECK (revision >= 1), CHECK (current_round BETWEEN 1 AND max_rounds), CHECK (deadline_at > created_at),
      CHECK (state IN ('open','closed')), CHECK (impact IN ('normal','high','irreversible'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_meeting_due ON ac_meeting(project_id,state,deadline_at,meeting_id);
    CREATE TRIGGER IF NOT EXISTS ac_meeting_agenda_immutable
      BEFORE UPDATE OF meeting_id,project_id,organizer_id,reviewer_id,title,background,proposal,impact,
        evidence_refs,quorum,max_rounds,created_at,deadline_at ON ac_meeting
      BEGIN SELECT RAISE(ABORT,'immutable meeting agenda'); END;
    CREATE TRIGGER IF NOT EXISTS ac_meeting_no_delete BEFORE DELETE ON ac_meeting
      BEGIN SELECT RAISE(ABORT,'immutable meeting agenda'); END;
    CREATE TRIGGER IF NOT EXISTS ac_meeting_no_replace BEFORE INSERT ON ac_meeting
      WHEN EXISTS (SELECT 1 FROM ac_meeting WHERE meeting_id=NEW.meeting_id)
      BEGIN SELECT RAISE(ABORT,'immutable meeting agenda'); END;
    CREATE TABLE IF NOT EXISTS ac_meeting_member (
      meeting_id TEXT NOT NULL REFERENCES ac_meeting(meeting_id), principal_id TEXT NOT NULL,
      PRIMARY KEY (meeting_id, principal_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_meeting_statement (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, statement_id TEXT NOT NULL UNIQUE,
      meeting_id TEXT NOT NULL REFERENCES ac_meeting(meeting_id), round INTEGER NOT NULL, author_id TEXT NOT NULL,
      kind TEXT NOT NULL, reply_to TEXT REFERENCES ac_meeting_statement(statement_id),
      body TEXT NOT NULL, evidence_refs TEXT NOT NULL, created_at INTEGER NOT NULL,
      CHECK ((kind='claim' AND reply_to IS NULL) OR (kind='objection' AND reply_to IS NOT NULL))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_meeting_statement_scope ON ac_meeting_statement(meeting_id,seq);
    CREATE TABLE IF NOT EXISTS ac_meeting_position (
      meeting_id TEXT NOT NULL REFERENCES ac_meeting(meeting_id), round INTEGER NOT NULL, author_id TEXT NOT NULL,
      position TEXT NOT NULL CHECK(position IN ('support','oppose','abstain')), reason TEXT NOT NULL,
      evidence_refs TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY (meeting_id, round, author_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_meeting_decision (
      meeting_id TEXT PRIMARY KEY REFERENCES ac_meeting(meeting_id), decision_id TEXT NOT NULL UNIQUE,
      meeting_revision INTEGER NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('recommendation','unresolved','escalated')),
      record TEXT NOT NULL, sha256 TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_meeting_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL REFERENCES ac_meeting(meeting_id),
      revision INTEGER NOT NULL, action TEXT NOT NULL, actor_id TEXT NOT NULL, object_id TEXT NOT NULL, at INTEGER NOT NULL,
      UNIQUE (meeting_id, revision)
    ) STRICT;
  `);
  for (const [table, existing] of Object.entries({
    ac_meeting_member: 'meeting_id=NEW.meeting_id AND principal_id=NEW.principal_id',
    ac_meeting_statement: 'statement_id=NEW.statement_id OR seq=NEW.seq',
    ac_meeting_position: 'meeting_id=NEW.meeting_id AND round=NEW.round AND author_id=NEW.author_id',
    ac_meeting_decision: 'meeting_id=NEW.meeting_id OR decision_id=NEW.decision_id',
    ac_meeting_audit: '(meeting_id=NEW.meeting_id AND revision=NEW.revision) OR seq=NEW.seq',
  })) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS ${table}_no_update BEFORE UPDATE ON ${table}
        BEGIN SELECT RAISE(ABORT,'immutable meeting record'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_delete BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'immutable meeting record'); END;
      CREATE TRIGGER IF NOT EXISTS ${table}_no_replace BEFORE INSERT ON ${table}
        WHEN EXISTS (SELECT 1 FROM ${table} WHERE ${existing})
        BEGIN SELECT RAISE(ABORT,'immutable meeting record'); END;
    `);
  }
}

function fields(input, required, optional = []) {
  if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) {
    fail('INVALID', 'Expected a plain meeting input');
  }
  const properties = Object.getOwnPropertyDescriptors(input);
  const keys = Reflect.ownKeys(properties);
  const allowed = new Set([...required, ...optional]);
  if (required.some(key => !Object.hasOwn(properties, key)) || keys.some(key =>
    !allowed.has(key) || !properties[key].enumerable || !Object.hasOwn(properties[key], 'value'))) {
    fail('INVALID', 'Invalid meeting input fields');
  }
  return Object.fromEntries(keys.map(key => [key, properties[key].value]));
}

function id(value, label = 'identifier') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:@+\/-]{0,127}$/u.test(value)) {
    fail('INVALID', `Invalid ${label}`);
  }
  return value;
}

function integer(value, label, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0) || value < min || value > max) {
    fail('INVALID', `Invalid ${label}`);
  }
  return value;
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed() ||
      Buffer.byteLength(value) > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value)) {
    fail('INVALID', `Invalid ${label}`);
  }
  return value;
}

function choice(value, values, label) {
  if (!values.includes(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}

function list(value, label, max, mapper, min = 0) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length < min || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) {
    fail('INVALID', `Expected a bounded ${label} list`);
  }
  return Array.from({ length: value.length }, (_, index) => {
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) fail('INVALID', `Invalid ${label} list item`);
    return mapper(property.value);
  });
}

function normalizeRefs(value) {
  const entries = list(value, 'evidence reference', MAX_REFS, entry => {
    const input = fields(entry, ['kind', 'id', 'version', 'sha256']);
    const kind = choice(input.kind, REFERENCE_KINDS, 'evidence kind');
    if (typeof input.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(input.sha256)) fail('INVALID', 'Invalid evidence digest');
    return { kind, id: id(input.id, 'reference ID'), version: integer(input.version, 'evidence version'), sha256: input.sha256 };
  });
  const identities = new Set(entries.map(ref => JSON.stringify([ref.kind, ref.id, ref.version])));
  if (identities.size !== entries.length) fail('INVALID', 'Duplicate evidence identity and version');
  return entries;
}

function normalizeFollowUps(value) {
  const entries = list(value, 'follow-up', MAX_STATEMENTS, entry => {
    const input = fields(entry, ['objectionId', 'ownerId', 'verificationPlan']);
    return { objectionId: id(input.objectionId), ownerId: id(input.ownerId),
      verificationPlan: text(input.verificationPlan, 'verification plan', 1024) };
  });
  if (new Set(entries.map(entry => entry.objectionId)).size !== entries.length) fail('INVALID', 'Duplicate objection follow-up');
  return entries;
}

function trustedTrue(hook, request) {
  try {
    const result = hook(Object.freeze(request));
    if (types.isPromise(result)) Promise.prototype.catch.call(result, () => {});
    return result === true;
  } catch {
    return false;
  }
}

const byAuthor = position => ({ authorId: position.author_id, round: position.round, position: position.position,
  reason: position.reason, evidenceRefs: JSON.parse(position.evidence_refs), createdAt: position.created_at });
const statementView = statement => ({ statementId: statement.statement_id, round: statement.round,
  authorId: statement.author_id, kind: statement.kind, replyTo: statement.reply_to, body: statement.body,
  evidenceRefs: JSON.parse(statement.evidence_refs), createdAt: statement.created_at,
  evidentiaryStatus: 'asserted' });
const hashRecord = value => createHash('sha256').update(value).digest('hex');

/** Trusted host service. Policy and reference hooks must be synchronous and side-effect free. */
export function createMeetingService(db, { authorize = () => false, verifyReference = () => false, clock = Date.now } = {}) {
  for (const hook of [authorize, verifyReference, clock]) {
    if (typeof hook !== 'function' || types.isAsyncFunction(hook)) fail('INVALID', 'Expected synchronous meeting hooks');
  }
  migrateMeetings(db);
  const get = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);
  const run = (sql, ...params) => db.prepare(sql).run(...params);
  let transactionSequence = 0;
  let running = false;
  function transaction(write, work) {
    if (running) fail('REENTRANT', 'Nested meeting service operation is forbidden');
    const nested = db.isTransaction;
    const savepoint = `ac_meeting_op_${++transactionSequence}`;
    db.exec(nested ? `SAVEPOINT ${savepoint}` : write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    running = true;
    try {
      const result = work();
      db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
      throw error;
    } finally {
      running = false;
    }
  }
  function now(record) {
    const time = clock();
    if (!Number.isSafeInteger(time) || time < 0 || (record && time < record.updated_at)) {
      fail('CLOCK', 'Meeting clock must advance monotonically');
    }
    return time;
  }
  function lookup(projectId, meetingId) {
    const record = get('SELECT * FROM ac_meeting WHERE project_id=? AND meeting_id=?', projectId, meetingId);
    if (!record) unavailable();
    return record;
  }
  function isMember(record, principalId) {
    return !!get('SELECT 1 FROM ac_meeting_member WHERE meeting_id=? AND principal_id=?', record.meeting_id, principalId);
  }
  function meetingScope(row) {
    return Object.freeze({ meetingId: row.meeting_id, projectId: row.project_id, organizerId: row.organizer_id,
      reviewerId: row.reviewer_id, impact: row.impact, state: row.state, revision: row.revision, currentRound: row.current_round });
  }
  function allow(action, actor, row, extra = {}) {
    return trustedTrue(authorize, { action, actor, projectId: row.project_id, meeting: meetingScope(row), ...extra });
  }
  function permit(action, actor, row, { member = true, organizer = false } = {}) {
    const principalId = id(actor?.principal_id, 'actor');
    if ((member && !isMember(row, principalId)) || (organizer && row.organizer_id !== principalId) || !allow(action, actor, row)) {
      unavailable();
    }
    return principalId;
  }
  function requireReferences(action, actor, row, refs) {
    for (const reference of refs) {
      if (!trustedTrue(verifyReference, { action, actor, projectId: row.project_id, meetingId: row.meeting_id,
        reference: Object.freeze(reference) })) unavailable();
    }
  }
  function requireRevision(row, expectedRevision) {
    if (integer(expectedRevision, 'expected revision') !== row.revision) fail('CONFLICT', 'Meeting revision changed');
  }
  function requireWritable(row, at) {
    if (row.state !== 'open') fail('MEETING_CLOSED', 'The meeting is closed');
    if (at >= row.deadline_at) fail('MEETING_EXPIRED', 'The meeting deadline has passed');
  }
  function audit(row, action, actorId, objectId, at) {
    run('INSERT INTO ac_meeting_audit(meeting_id,revision,action,actor_id,object_id,at) VALUES(?,?,?,?,?,?)',
      row.meeting_id, row.revision, action, actorId, objectId, at);
  }
  function advance(row, at, action, actorId, objectId, { round = row.current_round, state = row.state } = {}) {
    const changed = run('UPDATE ac_meeting SET revision=revision+1,current_round=?,state=?,updated_at=? WHERE meeting_id=? AND revision=?',
      round, state, at, row.meeting_id, row.revision);
    if (changed.changes !== 1) fail('CONFLICT', 'Meeting revision changed');
    const next = lookup(row.project_id, row.meeting_id);
    audit(next, action, actorId, objectId, at);
    return next;
  }
  const statements = row => all('SELECT * FROM ac_meeting_statement WHERE meeting_id=? ORDER BY seq', row.meeting_id).map(statementView);
  const positions = row => all('SELECT * FROM ac_meeting_position WHERE meeting_id=? ORDER BY round,author_id', row.meeting_id).map(byAuthor);
  function decisionView(row) {
    const saved = get('SELECT * FROM ac_meeting_decision WHERE meeting_id=?', row.meeting_id);
    if (!saved) {
      if (row.state === 'closed') fail('INTEGRITY', 'Meeting decision is missing');
      return null;
    }
    const decision = JSON.parse(saved.record);
    if (hashRecord(saved.record) !== saved.sha256 || decision.outcome !== saved.outcome ||
        decision.meetingId !== row.meeting_id || decision.projectId !== row.project_id ||
        decision.decisionId !== saved.decision_id || decision.meetingRevision !== row.revision ||
        saved.meeting_revision !== row.revision || row.state !== 'closed') fail('INTEGRITY', 'Meeting decision integrity check failed');
    return { ...decision, reference: { kind: 'decision', id: saved.decision_id, version: 1, sha256: saved.sha256 } };
  }
  const refLists = (...records) => records.flatMap(items => items.flatMap(item => item.evidenceRefs));
  function scopeOf(input) {
    return [id(input.projectId, 'project ID'), id(input.meetingId, 'meeting ID')];
  }
  function openMutation(action, actor, input, work, organizer = false) {
    const scope = scopeOf(input);
    return transaction(true, () => {
      const row = lookup(...scope);
      const principalId = permit(action, actor, row, { organizer });
      requireRevision(row, input.expectedRevision);
      const at = now(row);
      requireWritable(row, at);
      // Meeting background and proposal can derive from agenda materials.
      requireReferences(action, actor, row, JSON.parse(row.evidence_refs));
      return work(row, principalId, at);
    });
  }
  function addStatement(kind, actor, args) {
    const input = fields(args, ['projectId', 'meetingId', 'expectedRevision', 'body', ...(kind === 'objection' ? ['claimId'] : [])], ['evidenceRefs']);
    const evidenceRefs = normalizeRefs(input.evidenceRefs ?? []);
    const body = text(input.body, 'statement', 4096);
    const replyTo = kind === 'objection' ? id(input.claimId, 'claim ID') : null;
    return openMutation(kind === 'claim' ? 'addClaim' : 'addObjection', actor, input, (row, principalId, at) => {
      if (replyTo !== null) {
        const claim = get("SELECT evidence_refs FROM ac_meeting_statement WHERE meeting_id=? AND statement_id=? AND kind='claim'", row.meeting_id, replyTo);
        if (!claim) unavailable();
        requireReferences('replyToClaim', actor, row, JSON.parse(claim.evidence_refs));
      }
      if (get('SELECT COUNT(*) AS count FROM ac_meeting_statement WHERE meeting_id=?', row.meeting_id).count >= MAX_STATEMENTS) {
        fail('LIMIT', 'The meeting statement limit has been reached');
      }
      requireReferences(kind === 'claim' ? 'addClaim' : 'addObjection', actor, row, evidenceRefs);
      const statementId = randomUUID();
      run(`INSERT INTO ac_meeting_statement(statement_id,meeting_id,round,author_id,kind,reply_to,body,evidence_refs,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`, statementId, row.meeting_id, row.current_round, principalId, kind, replyTo, body, JSON.stringify(evidenceRefs), at);
      const next = advance(row, at, kind, principalId, statementId);
      return { statementId, revision: next.revision };
    });
  }
  function settle(row, actorId, at, { outcome, reason, followUps, evidenceRefs, timedOut }, currentStatements, recordedPositions) {
    const currentPositions = recordedPositions.filter(position => position.round === row.current_round);
    const tally = { support: 0, oppose: 0, abstain: 0 };
    for (const item of currentPositions) tally[item.position]++;
    const hasQuorum = currentPositions.length >= row.quorum;
    const hasMajority = tally.support > currentPositions.length / 2;
    const objections = currentStatements.filter(statement => statement.kind === 'objection');
    return storeDecision(row, actorId, at, {
      outcome, reason, timedOut, evidenceRefs, followUps, objections: objections.map(item => item.statementId),
      unresolvedObjections: objections.filter(item => !followUps.some(plan => plan.objectionId === item.statementId)).map(item => item.statementId),
      tally: timedOut ? null : { ...tally, round: row.current_round, hasQuorum, hasMajority },
    });
  }
  function storeDecision(row, actorId, at, detail) {
    const decisionId = randomUUID();
    const next = advance(row, at, detail.timedOut ? 'expired' : 'closed', actorId, decisionId, { state: 'closed' });
    const decision = { meetingId: row.meeting_id, projectId: row.project_id, decisionId, meetingRevision: next.revision,
      decidedBy: actorId, decidedAt: at, ...detail, contentIsUntrustedData: true };
    const record = JSON.stringify(decision);
    run('INSERT INTO ac_meeting_decision VALUES(?,?,?,?,?,?)', row.meeting_id, decisionId, next.revision, detail.outcome, record, hashRecord(record));
    return decisionView(next);
  }

  return Object.freeze({
    createMeeting(actor, args) {
      const input = fields(args, ['projectId', 'title', 'proposal', 'participants', 'reviewerId'],
        ['background', 'evidenceRefs', 'impact', 'quorum', 'maxRounds', 'durationMs']);
      const organizerId = id(actor?.principal_id, 'actor');
      const participants = list(input.participants, 'participant', MAX_PARTICIPANTS, value => id(value, 'participant'), 2);
      if (new Set(participants).size !== participants.length || !participants.includes(organizerId)) {
        fail('INVALID', 'Participants must be unique and include the organizer');
      }
      const reviewerId = id(input.reviewerId, 'reviewer');
      if (reviewerId === organizerId || !participants.includes(reviewerId)) fail('INVALID', 'Reviewer must be a different participant');
      const evidenceRefs = normalizeRefs(input.evidenceRefs ?? []);
      const maxRounds = integer(input.maxRounds ?? 3, 'maximum rounds', 1, MAX_ROUNDS);
      const duration = integer(input.durationMs ?? DEFAULT_DURATION_MS, 'meeting duration', 1, MAX_DURATION_MS);
      const quorum = integer(input.quorum ?? Math.floor(participants.length / 2) + 1, 'quorum', 2, participants.length);
      const row = { meeting_id: randomUUID(), project_id: id(input.projectId, 'project ID'), organizer_id: organizerId,
        reviewer_id: reviewerId, title: text(input.title, 'title', 256), proposal: text(input.proposal, 'proposal', 4096),
        background: input.background === undefined ? null : text(input.background, 'background', 4096),
        impact: choice(input.impact ?? 'normal', IMPACTS, 'impact'), state: 'open', revision: 1, current_round: 1 };
      return transaction(true, () => {
        const at = now();
        if (!Number.isSafeInteger(at + duration)) fail('CLOCK', 'Meeting deadline overflows the supported clock');
        if (!allow('createMeeting', actor, row)) unavailable();
        for (const participantId of participants) {
          if (!allow('invite', actor, row, { participantId })) unavailable();
        }
        requireReferences('createMeeting', actor, row, evidenceRefs);
        run(`INSERT INTO ac_meeting (meeting_id,project_id,organizer_id,reviewer_id,title,background,proposal,impact,evidence_refs,
          quorum,max_rounds,current_round,state,revision,created_at,updated_at,deadline_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,'open',1,?,?,?)`,
        row.meeting_id, row.project_id, organizerId, reviewerId, row.title, row.background, row.proposal, row.impact,
        JSON.stringify(evidenceRefs), quorum, maxRounds, at, at, at + duration);
        for (const participantId of participants) run('INSERT INTO ac_meeting_member VALUES(?,?)', row.meeting_id, participantId);
        audit(row, 'created', organizerId, row.meeting_id, at);
        return { meetingId: row.meeting_id, revision: 1, deadlineAt: at + duration };
      });
    },
    getMeeting(actor, args) {
      const scope = scopeOf(fields(args, ['projectId', 'meetingId']));
      return transaction(false, () => {
        const row = lookup(...scope);
        permit('getMeeting', actor, row);
        const at = now(row);
        const entries = statements(row);
        const ballots = positions(row);
        const decision = decisionView(row);
        const evidenceRefs = JSON.parse(row.evidence_refs);
        requireReferences('getMeeting', actor, row, [...evidenceRefs, ...refLists(entries, ballots), ...(decision?.evidenceRefs ?? [])]);
        return { ...meetingScope(row), title: row.title, background: row.background, proposal: row.proposal, evidenceRefs,
          deadlineAt: row.deadline_at, expired: row.state === 'open' && at >= row.deadline_at, quorum: row.quorum,
          maxRounds: row.max_rounds, participants: all('SELECT principal_id FROM ac_meeting_member WHERE meeting_id=? ORDER BY principal_id', row.meeting_id).map(item => item.principal_id),
          statements: entries, positions: ballots, decision, contentIsUntrustedData: true };
      });
    },
    getDecision(actor, args) {
      const input = fields(args, ['projectId', 'reference']);
      const projectId = id(input.projectId, 'project ID');
      const reference = fields(input.reference, ['kind', 'id', 'version', 'sha256']);
      const decisionId = id(reference.id, 'decision ID');
      if (reference.kind !== 'decision' || reference.version !== 1 || typeof reference.sha256 !== 'string' ||
          !/^[a-f0-9]{64}$/u.test(reference.sha256)) fail('INVALID', 'Expected an exact decision reference');
      return transaction(false, () => {
        const found = get(`SELECT m.* FROM ac_meeting AS m JOIN ac_meeting_decision AS d ON d.meeting_id=m.meeting_id
          WHERE m.project_id=? AND d.decision_id=? AND d.sha256=?`, projectId, decisionId, reference.sha256);
        if (!found) unavailable();
        permit('getDecision', actor, found);
        const decision = decisionView(found);
        requireReferences('getDecision', actor, found, [
          ...JSON.parse(found.evidence_refs), ...refLists(statements(found), positions(found)), ...decision.evidenceRefs,
        ]);
        return decision;
      });
    },
    addClaim(actor, args) { return addStatement('claim', actor, args); },
    addObjection(actor, args) { return addStatement('objection', actor, args); },
    recordPosition(actor, args) {
      const input = fields(args, ['projectId', 'meetingId', 'expectedRevision', 'position', 'reason'], ['evidenceRefs']);
      const position = choice(input.position, POSITIONS, 'position');
      const reason = text(input.reason, 'position reason', 1024);
      const evidenceRefs = normalizeRefs(input.evidenceRefs ?? []);
      return openMutation('recordPosition', actor, input, (row, principalId, at) => {
        if (get('SELECT 1 FROM ac_meeting_position WHERE meeting_id=? AND round=? AND author_id=?', row.meeting_id, row.current_round, principalId)) {
          fail('ALREADY_VOTED', 'Each participant can record one position per round');
        }
        requireReferences('recordPosition', actor, row, evidenceRefs);
        run('INSERT INTO ac_meeting_position VALUES(?,?,?,?,?,?,?)', row.meeting_id, row.current_round, principalId, position, reason,
          JSON.stringify(evidenceRefs), at);
        const next = advance(row, at, 'position', principalId, row.meeting_id);
        return { revision: next.revision, round: next.current_round };
      });
    },
    advanceRound(actor, args) {
      const input = fields(args, ['projectId', 'meetingId', 'expectedRevision']);
      return openMutation('advanceRound', actor, input, (row, principalId, at) => {
        if (row.current_round >= row.max_rounds) fail('ROUND_LIMIT', 'The meeting round limit has been reached');
        const next = advance(row, at, 'round_advanced', principalId, row.meeting_id, { round: row.current_round + 1 });
        return { revision: next.revision, round: next.current_round };
      }, true);
    },
    closeMeeting(actor, args) {
      const input = fields(args, ['projectId', 'meetingId', 'expectedRevision', 'outcome', 'reason'], ['followUps', 'evidenceRefs']);
      const outcome = choice(input.outcome, OUTCOMES, 'meeting outcome');
      const reason = text(input.reason, 'decision reason', 4096);
      const followUps = normalizeFollowUps(input.followUps ?? []);
      const evidenceRefs = normalizeRefs(input.evidenceRefs ?? []);
      return openMutation('closeMeeting', actor, input, (row, principalId, at) => {
        const entries = statements(row);
        const ballots = positions(row);
        const objections = entries.filter(entry => entry.kind === 'objection');
        requireReferences('closeMeeting', actor, row, [...refLists(entries, ballots), ...evidenceRefs]);
        for (const item of followUps) {
          if (!objections.some(entry => entry.statementId === item.objectionId) || !isMember(row, item.ownerId) ||
              !allow('assignFollowUp', actor, row, { participantId: item.ownerId })) unavailable();
        }
        const activeBallots = ballots.filter(item => item.round === row.current_round &&
          allow('countPosition', actor, row, { participantId: item.authorId }));
        if (outcome === 'recommendation') {
          if (row.impact !== 'normal') fail('ESCALATION_REQUIRED', 'High-impact or irreversible decisions require escalation');
          if (activeBallots.length < row.quorum || activeBallots.filter(item => item.position === 'support').length <= activeBallots.length / 2) {
            fail('QUORUM_REQUIRED', 'Recommendation requires both live quorum and a supporting majority');
          }
          if (objections.some(entry => entry.evidenceRefs.length && !followUps.some(plan => plan.objectionId === entry.statementId))) {
            fail('FOLLOWUP_REQUIRED', 'A verification plan is required for each evidence-backed objection');
          }
        }
        return settle(row, principalId, at, { outcome, reason, evidenceRefs, followUps, timedOut: false }, entries, activeBallots);
      }, true);
    },
    listDueMeetings(actor, args) {
      const input = fields(args, ['projectId'], ['limit', 'after']);
      const projectId = id(input.projectId, 'project ID');
      const limit = integer(input.limit ?? 50, 'meeting scan limit', 1, 100);
      const after = input.after === undefined ? null : fields(input.after, ['deadlineAt', 'meetingId']);
      if (after) {
        integer(after.deadlineAt, 'deadline', 0);
        id(after.meetingId, 'meeting ID');
      }
      id(actor?.principal_id, 'actor');
      return transaction(false, () => {
        if (!trustedTrue(authorize, { action: 'listDueMeetings', actor, projectId, meeting: null })) unavailable();
        const at = now();
        const rows = all(`SELECT meeting_id,revision,deadline_at FROM ac_meeting WHERE project_id=? AND state='open' AND deadline_at<=?
          AND (deadline_at,meeting_id) > (?,?) ORDER BY deadline_at,meeting_id LIMIT ?`,
        projectId, at, after?.deadlineAt ?? 0, after?.meetingId ?? '', limit);
        const last = rows.at(-1);
        return {
          due: rows.map(row => ({ meetingId: row.meeting_id, revision: row.revision })),
          next: rows.length === limit ? { deadlineAt: last.deadline_at, meetingId: last.meeting_id } : null,
        };
      });
    },
    expireMeeting(actor, args) {
      const input = fields(args, ['projectId', 'meetingId', 'expectedRevision']);
      const scope = scopeOf(input);
      return transaction(true, () => {
        const row = lookup(...scope);
        const principalId = permit('expireMeeting', actor, row, { member: false });
        requireRevision(row, input.expectedRevision);
        const at = now(row);
        if (row.state !== 'open') fail('MEETING_CLOSED', 'The meeting is closed');
        if (at < row.deadline_at) fail('STATE', 'The meeting deadline has not passed');
        const decision = settle(row, principalId, at, { outcome: 'unresolved', reason: 'deadline_elapsed', timedOut: true,
          evidenceRefs: [], followUps: [] }, statements(row), []);
        return { outcome: decision.outcome, revision: decision.meetingRevision };
      });
    },
    listAudit(actor, args) {
      const input = fields(args, ['projectId', 'meetingId'], ['after', 'limit']);
      const scope = scopeOf(input);
      const after = integer(input.after ?? 0, 'audit cursor', 0);
      const limit = integer(input.limit ?? 100, 'audit limit', 1, 100);
      return transaction(false, () => {
        const row = lookup(...scope);
        permit('listAudit', actor, row);
        return all(`SELECT seq, revision, action, actor_id AS actorId, object_id AS objectId, at FROM ac_meeting_audit
          WHERE meeting_id=? AND seq>? ORDER BY seq LIMIT ?`, row.meeting_id, after, limit).map(item => ({ ...item }));
      });
    },
  });
}
