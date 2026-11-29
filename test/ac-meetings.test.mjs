import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createMeetingService, migrateMeetings } from '../src/ac-meetings.mjs';

const organizer = Object.freeze({ principal_id: 'organizer' });
const reviewer = Object.freeze({ principal_id: 'reviewer' });
const member = Object.freeze({ principal_id: 'member' });
const visitor = Object.freeze({ principal_id: 'visitor' });
const scheduler = Object.freeze({ principal_id: 'scheduler' });
const projectId = 'project-one';
const evidence = Object.freeze({ kind: 'artifact', id: 'report', version: 2, sha256: 'a'.repeat(64) });
const counterEvidence = Object.freeze({ kind: 'evidence', id: 'counterexample', version: 1, sha256: 'b'.repeat(64) });
const agenda = {
  projectId, title: '交接验证', background: '比较两个恢复报告。', proposal: '建议验收前模拟重启。',
  participants: [organizer.principal_id, reviewer.principal_id, member.principal_id], reviewerId: reviewer.principal_id,
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ac-meetings-'));
  const path = join(directory, 'ac.db');
  const dbs = [];
  t.after(() => {
    for (const db of dbs.reverse()) db.close();
    assert.equal(join(directory, '..'), tmpdir());
    assert.ok(directory.startsWith(`${tmpdir()}/ac-meetings-`));
    rmSync(directory, { recursive: true, force: true });
  });
  const clock = { now: 1000 };
  const approved = new Map([[evidence.id, evidence], [counterEvidence.id, counterEvidence]]);
  const active = new Set(agenda.participants);
  const checks = [];
  const hooks = {
    clock: () => clock.now,
    authorize({ action, actor, projectId: actual, participantId }) {
      checks.push(action);
      if (actual !== projectId) return false;
      if (action === 'expireMeeting' || action === 'listDueMeetings') return actor === scheduler;
      return active.has(actor.principal_id) && (participantId === undefined || active.has(participantId));
    },
    verifyReference({ projectId: actual, reference }) {
      const exact = approved.get(reference.id);
      return !!exact && actual === projectId && exact.kind === reference.kind && exact.version === reference.version && exact.sha256 === reference.sha256;
    },
  };
  function open() {
    const db = new DatabaseSync(path);
    dbs.push(db);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=1000');
    return { db, service: createMeetingService(db, hooks) };
  }
  return { ...open(), open, clock, approved, active, checks };
}

function create(service, extra) {
  return service.createMeeting(organizer, { ...agenda, ...extra });
}
function scope(meeting) { return { projectId, meetingId: meeting.meetingId }; }
function write(meeting, expectedRevision = meeting.revision) { return { ...scope(meeting), expectedRevision }; }
function expectDenial(fn) { assert.throws(fn, { code: 'UNAVAILABLE' }); }

function vote(service, actor, meeting, revision, position = 'support') {
  return service.recordPosition(actor, { ...write(meeting, revision), position, reason: 'Review of the stated proposal' });
}

test('live project, participant and reference authorization protects exact IDs', t => {
  const { db, service, active, approved } = fixture(t);
  migrateMeetings(db);
  expectDenial(() => createMeetingWithoutHost(db));
  expectDenial(() => create(service, { projectId: 'project-two' }));
  expectDenial(() => create(service, { participants: [organizer.principal_id, reviewer.principal_id, visitor.principal_id] }));
  assert.throws(() => create(service, { reviewerId: organizer.principal_id }), { code: 'INVALID' });
  expectDenial(() => create(service, { evidenceRefs: [{ ...evidence, version: evidence.version + 1 }] }));
  const meeting = create(service, { evidenceRefs: [evidence] });
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM ac_meeting').get().count, 1);
  assert.deepEqual(service.getMeeting(reviewer, scope(meeting)).evidenceRefs, [evidence]);
  expectDenial(() => service.getMeeting(visitor, scope(meeting)));
  expectDenial(() => service.getMeeting(reviewer, { ...scope(meeting), projectId: 'project-two' }));
  expectDenial(() => service.advanceRound(reviewer, write(meeting)));
  active.delete(reviewer.principal_id);
  expectDenial(() => service.getMeeting(reviewer, scope(meeting)));
  expectDenial(() => service.listAudit(reviewer, scope(meeting)));
  approved.delete(evidence.id);
  expectDenial(() => service.getMeeting(organizer, scope(meeting)));
  expectDenial(() => service.addClaim(organizer, { ...write(meeting), body: 'After revocation' }));
});

function createMeetingWithoutHost(db) {
  return create(createMeetingService(db));
}

test('concurrent revisions reject stale writers and immutable discussion persists across connections', t => {
  const { service, open, db } = fixture(t);
  const second = open().service;
  const meeting = create(service);
  const claim = service.addClaim(organizer, { ...write(meeting), body: 'Restart preserved the task', evidenceRefs: [evidence] });
  assert.throws(() => second.addObjection(reviewer, { ...write(meeting), claimId: claim.statementId, body: 'Stale' }), { code: 'CONFLICT' });
  const objection = second.addObjection(reviewer, { ...write(meeting, claim.revision), claimId: claim.statementId,
    body: 'Only the new lease was checked', evidenceRefs: [counterEvidence] });
  const finalView = service.getMeeting(organizer, scope(meeting));
  assert.equal(finalView.revision, objection.revision);
  assert.deepEqual(finalView.statements.map(item => [item.kind, item.replyTo]), [['claim', null], ['objection', claim.statementId]]);
  assert.equal(finalView.contentIsUntrustedData, true);
  assert.throws(() => db.prepare('UPDATE ac_meeting_statement SET body=? WHERE statement_id=?').run('Rewritten', claim.statementId), /immutable meeting record/);
  assert.throws(() => db.prepare('UPDATE ac_meeting SET evidence_refs=? WHERE meeting_id=?').run('[]', meeting.meetingId), /immutable meeting agenda/);
  assert.throws(() => db.prepare(`INSERT OR REPLACE INTO ac_meeting_statement SELECT * FROM ac_meeting_statement WHERE statement_id=?`).run(claim.statementId), /immutable meeting record/);
  assert.deepEqual(second.listAudit(reviewer, scope(meeting)).map(item => [item.revision, item.action]), [[1, 'created'], [2, 'claim'], [3, 'objection']]);
});

test('a majority preserves evidence-backed objections and never changes task facts or verifies a claim', t => {
  const { service, db, active, approved } = fixture(t);
  db.exec(`CREATE TABLE ac_task(task_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE ac_task_gate(task_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    INSERT INTO ac_task VALUES ('task','waiting_review');
    INSERT INTO ac_task_gate VALUES ('task','pending');`);
  const meeting = create(service);
  const claim = service.addClaim(organizer, { ...write(meeting), body: 'Tests establish recovery', evidenceRefs: [evidence] });
  const objection = service.addObjection(reviewer, { ...write(meeting, claim.revision), claimId: claim.statementId,
    body: 'A counterexample remains open', evidenceRefs: [counterEvidence] });
  const first = vote(service, organizer, meeting, objection.revision);
  assert.throws(() => vote(service, organizer, meeting, first.revision), { code: 'ALREADY_VOTED' });
  const second = vote(service, member, meeting, first.revision);
  const third = vote(service, reviewer, meeting, second.revision, 'oppose');
  const close = { ...write(meeting, third.revision), outcome: 'recommendation', reason: 'Record the majority and continue independent verification' };
  active.delete(member.principal_id);
  assert.throws(() => service.closeMeeting(organizer, close), { code: 'QUORUM_REQUIRED' });
  active.add(member.principal_id);
  assert.throws(() => service.closeMeeting(organizer, close), { code: 'FOLLOWUP_REQUIRED' });
  const decision = service.closeMeeting(organizer, { ...close, followUps: [{ objectionId: objection.statementId,
    ownerId: reviewer.principal_id, verificationPlan: 'Test whether recovery survives a second interruption' }] });
  assert.equal(decision.outcome, 'recommendation');
  assert.deepEqual(decision.tally, { support: 2, oppose: 1, abstain: 0, round: 1, hasQuorum: true, hasMajority: true });
  assert.deepEqual(decision.objections, [objection.statementId]);
  assert.deepEqual(service.getDecision(reviewer, { projectId, reference: decision.reference }), decision);
  expectDenial(() => service.getDecision(visitor, { projectId, reference: decision.reference }));
  expectDenial(() => service.getDecision(reviewer, { projectId, reference: { ...decision.reference, sha256: '0'.repeat(64) } }));
  const archive = service.getMeeting(organizer, scope(meeting));
  assert.equal(archive.statements[0].evidentiaryStatus, 'asserted');
  assert.equal(archive.statements[1].body, 'A counterexample remains open');
  assert.equal(db.prepare('SELECT state FROM ac_task').get().state, 'waiting_review');
  assert.equal(db.prepare('SELECT state FROM ac_task_gate').get().state, 'pending');
  assert.throws(() => db.prepare('DELETE FROM ac_meeting_decision WHERE meeting_id=?').run(meeting.meetingId), /immutable meeting record/);
  approved.delete(counterEvidence.id);
  expectDenial(() => service.getDecision(reviewer, { projectId, reference: decision.reference }));
});

test('only current round votes count and high-impact decisions require escalation', t => {
  const { service } = fixture(t);
  const meeting = create(service, { maxRounds: 2 });
  const first = vote(service, organizer, meeting, 1);
  const second = vote(service, member, meeting, first.revision);
  const round = service.advanceRound(organizer, write(meeting, second.revision));
  assert.equal(round.round, 2);
  assert.throws(() => service.advanceRound(organizer, write(meeting, round.revision)), { code: 'ROUND_LIMIT' });
  assert.throws(() => service.closeMeeting(organizer, { ...write(meeting, round.revision), outcome: 'recommendation', reason: 'old votes' }), { code: 'QUORUM_REQUIRED' });
  const high = create(service, { impact: 'irreversible' });
  const highFirst = vote(service, organizer, high, 1);
  const highSecond = vote(service, member, high, highFirst.revision);
  const close = { ...write(high, highSecond.revision), reason: 'Admin review required' };
  assert.throws(() => service.closeMeeting(organizer, { ...close, outcome: 'recommendation' }), { code: 'ESCALATION_REQUIRED' });
  assert.equal(service.closeMeeting(organizer, { ...close, outcome: 'escalated' }).outcome, 'escalated');
});

test('deadline prevents more writing and a scoped scheduler records unresolved objections', t => {
  const { service, clock } = fixture(t);
  const meeting = create(service, { durationMs: 100 });
  const claim = service.addClaim(organizer, { ...write(meeting), body: 'There is an open test' });
  const objection = service.addObjection(reviewer, { ...write(meeting, claim.revision), claimId: claim.statementId, body: 'Still awaiting data' });
  expectDenial(() => service.expireMeeting(visitor, write(meeting, objection.revision)));
  expectDenial(() => service.listDueMeetings(visitor, { projectId }));
  assert.deepEqual(service.listDueMeetings(scheduler, { projectId }), { due: [], next: null });
  assert.throws(() => service.expireMeeting(scheduler, write(meeting, objection.revision)), { code: 'STATE' });
  clock.now = meeting.deadlineAt;
  const page = service.listDueMeetings(scheduler, { projectId, limit: 1 });
  assert.deepEqual(page.due, [{ meetingId: meeting.meetingId, revision: objection.revision }]);
  assert.deepEqual(service.listDueMeetings(scheduler, { projectId, after: page.next }), { due: [], next: null });
  assert.equal(service.getMeeting(reviewer, scope(meeting)).expired, true);
  assert.throws(() => vote(service, member, meeting, objection.revision), { code: 'MEETING_EXPIRED' });
  assert.deepEqual(service.expireMeeting(scheduler, write(meeting, objection.revision)), {
    outcome: 'unresolved', revision: objection.revision + 1,
  });
  const { decision } = service.getMeeting(organizer, scope(meeting));
  assert.equal(decision.timedOut, true);
  assert.equal(decision.tally, null);
  assert.deepEqual(decision.unresolvedObjections, [objection.statementId]);
  assert.equal(service.listAudit(organizer, scope(meeting)).at(-1).action, 'expired');
});

test('audit errors roll back discussion and malformed or falsely attested inputs fail closed', async t => {
  const { db, service } = fixture(t);
  const meeting = create(service);
  assert.throws(() => service.addClaim(organizer, { ...write(meeting), body: 'unknown field', taskState: 'done' }), { code: 'INVALID' });
  assert.throws(() => service.addClaim(organizer, { ...write(meeting), body: 'raw history', evidenceRefs: [{ ...evidence, kind: 'transcript' }] }), { code: 'INVALID' });
  assert.throws(() => service.addClaim(organizer, { ...write(meeting), body: 'duplicate pins', evidenceRefs: [evidence, evidence] }), { code: 'INVALID' });
  db.exec(`CREATE TRIGGER fail_meeting_audit BEFORE INSERT ON ac_meeting_audit WHEN NEW.action='claim'
    BEGIN SELECT RAISE(ABORT,'audit failure'); END;`);
  assert.throws(() => service.addClaim(organizer, { ...write(meeting), body: 'Needs audit' }), /audit failure/);
  assert.deepEqual(service.getMeeting(organizer, scope(meeting)).statements, []);
  assert.equal(service.getMeeting(organizer, scope(meeting)).revision, 1);
  const deceptive = createMeetingService(db, { authorize: () => Promise.reject(Error('late policy error')) });
  expectDenial(() => create(deceptive));
  const unsigned = createMeetingService(db, { authorize: () => true, verifyReference: () => ({ allowed: true }) });
  expectDenial(() => create(unsigned, { evidenceRefs: [evidence] }));
  await new Promise(resolve => setImmediate(resolve));
});
