import { randomUUID } from 'node:crypto';
import { hash } from './core.mjs';

const kinds = new Set(['prompt', 'model_route', 'memory_policy', 'tool_policy', 'code', 'ui']);
const permissible = new Set(['pass', 'fail']);
const bounded = (value, name, max = 512) => {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max) fail('INVALID_RELEASE', `Invalid ${name}`);
  return value;
};
const digest = (value, name) => {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) fail('INVALID_RELEASE', `Invalid ${name}`);
  return value;
};
function fail(code, message) { throw Object.assign(new Error(message), { code }); }

/** Project configuration promotion. Evaluation artifacts and production application are owned by the host. */
export function createReleaseService(db, { authorize = () => false, verify = () => false, clock = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_release_proposal (
      proposal_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, kind TEXT NOT NULL, channel TEXT NOT NULL,
      author_id TEXT NOT NULL, body TEXT NOT NULL, digest TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_release_head (
      project_id TEXT NOT NULL, kind TEXT NOT NULL, channel TEXT NOT NULL, config_hash TEXT NOT NULL, generation INTEGER NOT NULL,
      PRIMARY KEY(project_id,kind,channel)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_release_event (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id TEXT NOT NULL REFERENCES ac_release_proposal(proposal_id),
      revision INTEGER NOT NULL, event TEXT NOT NULL, actor_id TEXT NOT NULL, at INTEGER NOT NULL, details TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS ac_release_event_revision ON ac_release_event(proposal_id,revision);
    CREATE TRIGGER IF NOT EXISTS ac_release_event_update BEFORE UPDATE ON ac_release_event
      BEGIN SELECT RAISE(ABORT,'release events are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_release_event_delete BEFORE DELETE ON ac_release_event
      BEGIN SELECT RAISE(ABORT,'release events are immutable'); END;
  `);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const target = ({ projectId, kind, channel }) => [projectId, kind, channel];
  function body(row) {
    if (!row) fail('UNAVAILABLE', 'Release is unavailable');
    const value = JSON.parse(row.body);
    if (hash(value) !== row.digest || value.projectId !== row.project_id || value.taskId !== row.task_id ||
        value.kind !== row.kind || value.channel !== row.channel) fail('INTEGRITY', 'Release proposal hash does not match');
    return Object.freeze({ ...value, proposalId: row.proposal_id, proposalHash: row.digest,
      revision: row.revision, state: row.state, authorId: row.author_id });
  }
  const lookup = proposalId => body(get('SELECT * FROM ac_release_proposal WHERE proposal_id=?', bounded(proposalId, 'proposal ID', 128)));
  const head = scope => get('SELECT config_hash,generation FROM ac_release_head WHERE project_id=? AND kind=? AND channel=?', ...target(scope));
  const allow = (action, actor, record) => {
    const id = bounded(actor?.principal_id, 'principal', 128);
    if (authorize({ action, actor, projectId: record.projectId, taskId: record.taskId, proposal: record }) !== true) fail('UNAVAILABLE', 'Release operation is unavailable');
    return id;
  };
  const attest = (action, actor, proposal, evidence) => {
    if (verify({ action, actor, proposal, evidence }) !== true) fail('UNVERIFIED', 'Release evidence is unavailable or stale');
  };
  function transaction(fn) {
    if (db.isTransaction) fail('STATE', 'Release operation requires a committed baseline');
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  function event(proposalId, revision, action, actorId, details) {
    const at = clock();
    if (!Number.isSafeInteger(at) || at < 0) fail('INVALID_CLOCK', 'Release clock is unavailable');
    run('INSERT INTO ac_release_event(proposal_id,revision,event,actor_id,at,details) VALUES(?,?,?,?,?,?)',
      proposalId, revision, action, actorId, at, JSON.stringify(details));
  }
  function recorded(proposalId, action) {
    const row = get('SELECT actor_id,details FROM ac_release_event WHERE proposal_id=? AND event=? ORDER BY revision DESC LIMIT 1', proposalId, action);
    if (!row) fail('UNVERIFIED', 'A prior release decision is unavailable');
    return { actorId: row.actor_id, ...JSON.parse(row.details) };
  }
  function record(action, actor, input, expectedState, nextState, build) {
    return transaction(() => {
      const proposal = lookup(input.proposalId);
      const actorId = allow(action, actor, proposal);
      if (proposal.revision !== input.expectedRevision) fail('CONFLICT', 'Release revision changed');
      if (proposal.state !== expectedState) fail('STATE', 'Release is not at the required stage');
      const detail = build(proposal, actorId);
      run('UPDATE ac_release_proposal SET state=?,revision=revision+1 WHERE proposal_id=?', nextState, proposal.proposalId);
      event(proposal.proposalId, proposal.revision + 1, action, actorId, detail);
      return lookup(proposal.proposalId);
    });
  }
  const evidenceRef = value => bounded(value, 'evidence reference');
  const independent = (proposal, id) => { if (proposal.authorId === id) fail('INDEPENDENCE', 'Proposal author cannot review or promote it'); };
  const checkHead = (proposal, configHash, generation) => {
    const live = head(proposal);
    if (!live || live.config_hash !== configHash || (generation !== undefined && live.generation !== generation)) fail('STALE', 'Release baseline changed');
    return live;
  };

  return Object.freeze({
    registerBaseline(actor, input) {
      return transaction(() => {
        const configHash = digest(input.configHash, 'configuration hash');
        const scope = { projectId: bounded(input.projectId, 'project ID', 128), taskId: bounded(input.taskId, 'task ID', 128),
          kind: input.kind, channel: bounded(input.channel, 'channel', 128) };
        if (!kinds.has(scope.kind)) fail('INVALID_RELEASE', 'Invalid release kind');
        allow('registerBaseline', actor, scope);
        attest('baseline', actor, scope, { configHash, evidenceRef: evidenceRef(input.evidenceRef) });
        if (head(scope)) fail('CONFLICT', 'Release baseline is already registered');
        run('INSERT INTO ac_release_head VALUES(?,?,?,?,1)', ...target(scope), configHash);
        return { configHash, generation: 1 };
      });
    },
    propose(actor, input) {
      const value = {
        projectId: bounded(input.projectId, 'project ID', 128), taskId: bounded(input.taskId, 'task ID', 128),
        kind: input.kind, channel: bounded(input.channel, 'channel', 128), baselineHash: digest(input.baselineHash, 'baseline hash'),
        proposalConfigHash: digest(input.proposalConfigHash, 'candidate hash'), evaluationSetHash: digest(input.evaluationSetHash, 'evaluation set hash'),
        changeRef: bounded(input.changeRef, 'change reference'), migrationRef: bounded(input.migrationRef, 'migration reference'),
        hypothesis: bounded(input.hypothesis, 'hypothesis', 2048),
      };
      if (!kinds.has(value.kind) || value.baselineHash === value.proposalConfigHash) fail('INVALID_RELEASE', 'Invalid change proposal');
      return transaction(() => {
        const actorId = allow('propose', actor, value);
        const { generation } = checkHead(value, value.baselineHash);
        value.baselineGeneration = generation;
        const proposalId = randomUUID();
        run('INSERT INTO ac_release_proposal VALUES(?,?,?,?,?,?,?,?,1,?)', proposalId, ...[value.projectId, value.taskId, value.kind, value.channel],
          actorId, JSON.stringify(value), hash(value), 'candidate');
        event(proposalId, 1, 'propose', actorId, {});
        return lookup(proposalId);
      });
    },
    getProposal(actor, { proposalId }) {
      const proposal = lookup(proposalId);
      allow('getProposal', actor, proposal);
      return proposal;
    },
    submitEvaluation(actor, input) {
      return record('submitEvaluation', actor, input, 'candidate', 'evaluated', proposal => {
        if (!permissible.has(input.outcome)) fail('INVALID_RELEASE', 'Invalid evaluation outcome');
        const report = { evidenceRef: evidenceRef(input.evidenceRef), outcome: input.outcome,
          evaluationSetHash: digest(input.evaluationSetHash, 'evaluation set hash') };
        if (report.evaluationSetHash !== proposal.evaluationSetHash) fail('CONFLICT', 'Evaluation set changed');
        attest('isolated_evaluation', actor, proposal, report);
        return report;
      });
    },
    review(actor, input) {
      return record('review', actor, input, 'evaluated', 'reviewed', (proposal, actorId) => {
        independent(proposal, actorId);
        const report = recorded(proposal.proposalId, 'submitEvaluation');
        if (report.actorId === actorId || report.outcome !== 'pass') fail('UNVERIFIED', 'Independent review requires an attested passing evaluation');
        attest('isolated_evaluation', actor, proposal, report);
        const review = { evidenceRef: evidenceRef(input.evidenceRef) };
        attest('independent_review', actor, proposal, review);
        return review;
      });
    },
    startCanary(actor, input) {
      return record('startCanary', actor, input, 'reviewed', 'canary', (proposal, actorId) => {
        independent(proposal, actorId);
        checkHead(proposal, proposal.baselineHash, proposal.baselineGeneration);
        const evaluation = recorded(proposal.proposalId, 'submitEvaluation');
        const review = recorded(proposal.proposalId, 'review');
        attest('isolated_evaluation', actor, proposal, evaluation);
        attest('independent_review', actor, proposal, review);
        if (!Number.isSafeInteger(input.exposurePercent) || input.exposurePercent < 1 || input.exposurePercent > 20) {
          fail('INVALID_RELEASE', 'Initial exposure must use a bounded percentage');
        }
        const canary = { exposurePercent: input.exposurePercent, evidenceRef: evidenceRef(input.evidenceRef) };
        attest('administrator_canary', actor, proposal, canary);
        return canary;
      });
    },
    publish(actor, input) {
      return record('publish', actor, input, 'canary', 'published', (proposal, actorId) => {
        independent(proposal, actorId);
        checkHead(proposal, proposal.baselineHash, proposal.baselineGeneration);
        for (const [stage, action] of [['isolated_evaluation', 'submitEvaluation'], ['independent_review', 'review'], ['administrator_canary', 'startCanary']]) {
          attest(stage, actor, proposal, recorded(proposal.proposalId, action));
        }
        const evidence = { evidenceRef: evidenceRef(input.evidenceRef) };
        attest('canary_comparison', actor, proposal, evidence);
        run('UPDATE ac_release_head SET config_hash=?,generation=generation+1 WHERE project_id=? AND kind=? AND channel=?',
          proposal.proposalConfigHash, ...target(proposal));
        return { ...evidence, generation: proposal.baselineGeneration + 1 };
      });
    },
    rollback(actor, input) {
      return record('rollback', actor, input, 'published', 'rolled_back', (proposal, actorId) => {
        independent(proposal, actorId);
        checkHead(proposal, proposal.proposalConfigHash, proposal.baselineGeneration + 1);
        const proof = { evidenceRef: evidenceRef(input.evidenceRef), reason: bounded(input.reason, 'reason') };
        attest('administrator_rollback', actor, proposal, proof);
        run('UPDATE ac_release_head SET config_hash=?,generation=generation+1 WHERE project_id=? AND kind=? AND channel=?',
          proposal.baselineHash, ...target(proposal));
        return { ...proof, generation: proposal.baselineGeneration + 2 };
      });
    },
    forCanary(actor, input) {
      const proposal = lookup(input.proposalId);
      allow('forCanary', actor, proposal);
      const unit = bounded(input.unit, 'canary unit', 128);
      const live = head(proposal);
      if (!live) fail('STATE', 'Release baseline is unavailable');
      const baseline = { configHash: live.config_hash, generation: live.generation, canary: false };
      if (proposal.state !== 'canary' || live.config_hash !== proposal.baselineHash || live.generation !== proposal.baselineGeneration) return baseline;
      const canary = recorded(proposal.proposalId, 'startCanary');
      attest('isolated_evaluation', actor, proposal, recorded(proposal.proposalId, 'submitEvaluation'));
      attest('independent_review', actor, proposal, recorded(proposal.proposalId, 'review'));
      attest('administrator_canary', actor, proposal, canary);
      attest('canary_exposure', actor, proposal, { ...canary, unit });
      const bucket = Number.parseInt(hash([proposal.proposalHash, unit]).slice(0, 8), 16) / 2 ** 32;
      return bucket * 100 < canary.exposurePercent ? { ...baseline, configHash: proposal.proposalConfigHash, canary: true } : baseline;
    },
    current(actor, scope) {
      allow('current', actor, scope);
      const row = head(scope);
      return row ? { configHash: row.config_hash, generation: row.generation } : null;
    },
  });
}
