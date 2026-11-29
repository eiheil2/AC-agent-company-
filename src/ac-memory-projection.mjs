import { types } from 'node:util';
import { hash, id, MemoryError, stable } from './core.mjs';

const FORMAT = 'ac-memory-projection-v1';
const KINDS = new Set(['topic', 'profile', 'navigation']);
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/u;
const DIGEST = /^[a-f0-9]{64}$/u;
const SCOPE = /^(?:task|agent|project|organization|restricted):[^\s*\u0000-\u001f\u007f]+$/u;
const ACCESS_ERRORS = new Set(['DENIED', 'NOT_FOUND', 'SOURCE_STALE', 'SOURCE_CYCLE', 'NEEDS_REVALIDATION']);
const MAX_SOURCES = 32;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function unavailable() {
  fail('PROJECTION_UNAVAILABLE', 'Memory projection is unavailable');
}

function requireShape(value, required, optional = []) {
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto !== null && proto !== Object.prototype) fail('INVALID_PROJECTION', 'Expected a projection object');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const allowed = new Set([...required, ...optional]);
  if (Reflect.ownKeys(descriptors).some(key => !allowed.has(key) || !Object.hasOwn(descriptors[key], 'value')) ||
      required.some(key => !Object.hasOwn(descriptors, key))) {
    fail('INVALID_PROJECTION', 'Unexpected or missing projection fields');
  }
}

function requireIdentifier(value) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) fail('INVALID_PROJECTION', 'Invalid projection identifier');
}

function requireDigest(value) {
  if (typeof value !== 'string' || !DIGEST.test(value)) fail('INVALID_PROJECTION', 'Expected an exact SHA-256 digest');
}

function requireKind(kind) {
  if (!KINDS.has(kind)) fail('INVALID_PROJECTION', 'Unknown memory projection kind');
}

function requireScope(scope) {
  if (typeof scope !== 'string' || Buffer.byteLength(scope) > 200 || !SCOPE.test(scope)) {
    fail('INVALID_PROJECTION', 'Expected an exact memory scope');
  }
}

function parseGenerationInput({ generator, sources }) {
  requireShape(generator, ['id', 'version']);
  requireIdentifier(generator.id);
  requireIdentifier(generator.version);
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) {
    fail('INVALID_PROJECTION', `Select between 1 and ${MAX_SOURCES} sources`);
  }
  const normalized = [];
  const seen = new Set();
  for (let i = 0; i < sources.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(sources, i);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('INVALID_PROJECTION', 'Invalid source list');
    const ref = descriptor.value;
    requireShape(ref, ['memoryId', 'revision', 'contentHash']);
    requireIdentifier(ref.memoryId);
    requireDigest(ref.contentHash);
    if (!Number.isSafeInteger(ref.revision) || ref.revision < 1 || seen.has(ref.memoryId)) {
      fail('INVALID_PROJECTION', 'Provide one exact positive revision per source');
    }
    seen.add(ref.memoryId);
    normalized.push({ memoryId: ref.memoryId, revision: ref.revision, contentHash: ref.contentHash });
  }
  normalized.sort((a, b) => (a.memoryId < b.memoryId ? -1 : 1));
  return { generator: { id: generator.id, version: generator.version }, sources: normalized };
}

export function migrateMemoryProjections(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.ac_memory_projection (
      projection_id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('topic','profile','navigation')),
      scope TEXT NOT NULL,
      created_by TEXT NOT NULL,
      creator_task_id TEXT NOT NULL,
      generated_at TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json)),
      superseded_at TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS main.ac_memory_projection_list
      ON ac_memory_projection(scope,kind,generated_at DESC,projection_id) WHERE superseded_at IS NULL;
    CREATE TRIGGER IF NOT EXISTS main.ac_memory_projection_immutable
      BEFORE UPDATE OF projection_id,kind,scope,created_by,creator_task_id,generated_at,fingerprint,snapshot_json
      ON ac_memory_projection
      BEGIN SELECT RAISE(ABORT,'immutable memory projection generation'); END;
  `);
}

/**
 * Trusted MemoryStore host API. `authorize` receives {action, actor, scope, kind,
 * projectionId, fingerprint} and must synchronously return true. Export requires
 * an independent `export` authorization after the current `read` checks.
 */
export function createMemoryProjectionService(store, { authorize = () => false } = {}) {
  if (typeof authorize !== 'function' || types.isAsyncFunction(authorize)) {
    fail('INVALID_PROJECTION', 'Projection authorization must be synchronous');
  }
  const { db } = store;
  store.transaction(() => migrateMemoryProjections(db));
  const rowById = db.prepare('SELECT * FROM main.ac_memory_projection WHERE projection_id=?');
  const rowBySourceId = db.prepare(`SELECT state,scope,acl_epoch,visibility,owner_agent_id,acl,
    head_revision,head_revision_id,needs_revalidation FROM main.memory_record WHERE memory_id=?`);
  const epochByName = db.prepare('SELECT value FROM main.meta WHERE key=?');
  const insert = db.prepare(`INSERT INTO main.ac_memory_projection
    (projection_id,kind,scope,created_by,creator_task_id,generated_at,fingerprint,snapshot_json)
    VALUES(?,?,?,?,?,?,?,?)`);

  function checkActor(actor) {
    if (!actor || typeof actor.principal_id !== 'string' || !actor.principal_id ||
        typeof actor.task_id !== 'string' || !actor.task_id || actor.break_glass_id) unavailable();
  }

  function permits(action, actor, target) {
    const decision = authorize({
      action, actor, scope: target.scope, kind: target.kind,
      projectionId: target.projection_id ?? null, fingerprint: target.fingerprint ?? null,
    });
    if (types.isPromise(decision)) Promise.prototype.catch.call(decision, () => {});
    return decision === true;
  }

  function canonicalPolicy(action, actor, scope) {
    try {
      store.policy(actor, action, scope);
      return true;
    } catch (error) {
      if (error instanceof MemoryError && ACCESS_ERRORS.has(error.code)) return false;
      throw error;
    }
  }

  function currentEpochs() {
    const policyEpoch = store.epoch();
    const restoreEpoch = Number(epochByName.get('restore_epoch')?.value);
    if (!Number.isSafeInteger(policyEpoch) || policyEpoch < 1 || !Number.isSafeInteger(restoreEpoch) || restoreEpoch < 1) {
      fail('PROJECTION_INTEGRITY', 'Memory security epochs are unavailable');
    }
    return { policyEpoch, restoreEpoch };
  }

  function currentSource(actor, memoryId, scope) {
    const row = rowBySourceId.get(memoryId);
    if (!row || row.scope !== scope || row.state !== 'active' || row.needs_revalidation !== 0) return null;
    try {
      // Reading the current record exercises temporal validity and upstream permissions.
      const memory = store.get(actor, { memory_id: memoryId });
      if (memory.revision_state !== 'published' || memory.revision !== row.head_revision ||
          memory.revision_id !== row.head_revision_id) return null;
      requireDigest(memory.content_hash);
      const recordedFromMs = Date.parse(memory.recorded_from);
      if (!Number.isSafeInteger(recordedFromMs) || !Number.isSafeInteger(row.acl_epoch)) {
        fail('PROJECTION_INTEGRITY', 'Memory source metadata is invalid');
      }
      const inherited = store.verifySources(actor, memory.source_refs, new Set([memoryId]));
      const taint = [...new Set([...memory.taint, ...memory.effective_taint, ...inherited.taint])].sort();
      return {
        memoryId, revision: memory.revision, contentHash: memory.content_hash, revisionId: memory.revision_id,
        policyFingerprint: hash({ scope, epoch: row.acl_epoch, owner: row.owner_agent_id, visibility: row.visibility, acl: row.acl }),
        taint, recordedFromMs,
      };
    } catch (error) {
      if (error instanceof MemoryError && ACCESS_ERRORS.has(error.code)) return null;
      throw error;
    }
  }

  function snapshot(row) {
    let body;
    try { body = JSON.parse(row.snapshot_json); }
    catch { fail('PROJECTION_INTEGRITY', 'Stored memory projection is invalid'); }
    if (body?.format !== FORMAT || hash(body) !== row.fingerprint || body.projectionId !== row.projection_id ||
        body.kind !== row.kind || body.scope !== row.scope || body.generatedAt !== row.generated_at ||
        body.creatorTaskId !== row.creator_task_id || body.createdBy !== row.created_by ||
        !Array.isArray(body.sources) || body.sources.length === 0 || body.sources.length > MAX_SOURCES) {
      fail('PROJECTION_INTEGRITY', 'Memory projection fingerprint mismatch');
    }
    return body;
  }

  function freshness(actor, row, body) {
    if (row.superseded_at !== null) return 'superseded';
    for (const source of body.sources) {
      const current = currentSource(actor, source.memoryId, row.scope);
      if (!current) return 'source_unavailable';
      if (current.revision !== source.revision || current.contentHash !== source.contentHash ||
          current.revisionId !== source.revisionId) return 'source_version_changed';
      if (current.policyFingerprint !== source.policyFingerprint) return 'source_policy_changed';
      if (stable(current.taint) !== stable(source.taint)) return 'source_taint_changed';
      if (current.recordedFromMs !== source.recordedFromMs) return 'source_metadata_changed';
    }
    const epochs = currentEpochs();
    if (epochs.restoreEpoch !== body.restoreEpoch) return 'restore_epoch_changed';
    if (epochs.policyEpoch !== body.policyEpoch) return 'policy_epoch_changed';
    return 'fresh';
  }

  function projectionView(row, body) {
    return {
      projectionId: row.projection_id, kind: row.kind, scope: row.scope, generator: body.generator,
      generatedAt: row.generated_at, freshness: 'fresh', fingerprint: row.fingerprint,
      policyEpoch: body.policyEpoch, coverage: body.coverage, taint: body.taint,
      sources: body.sources.map(({ memoryId, revision, contentHash }) => ({ memoryId, revision, contentHash })),
      projection: true, usage: 'retrieval_only', content_is_untrusted_data: true,
    };
  }

  function find(actor, projectionId, action = 'read', ownerOnly = false) {
    const row = rowById.get(projectionId);
    if (!row || (ownerOnly && (row.created_by !== actor.principal_id || row.creator_task_id !== actor.task_id)) ||
        !permits(action, actor, row) || !canonicalPolicy('read', actor, row.scope)) unavailable();
    return row;
  }

  function capture(actor, { kind, scope }, input) {
    if (!canonicalPolicy('write', actor, scope)) unavailable();
    const sources = input.sources.map(ref => {
      const current = currentSource(actor, ref.memoryId, scope);
      if (!current || current.revision !== ref.revision || current.contentHash !== ref.contentHash) unavailable();
      return current;
    });
    const body = {
      format: FORMAT, projectionId: id('projection'), kind, scope, createdBy: actor.principal_id,
      creatorTaskId: actor.task_id, generatedAt: store.now(), generator: input.generator,
      ...currentEpochs(), sources,
      coverage: {
        basis: 'exact_selection', sourceVersions: sources.length,
        coveredThroughMs: Math.max(...sources.map(source => source.recordedFromMs)),
      },
      taint: [...new Set(sources.flatMap(source => source.taint))].sort(),
    };
    const fingerprint = hash(body);
    insert.run(body.projectionId, kind, scope, body.createdBy, body.creatorTaskId, body.generatedAt, fingerprint, stable(body));
    store.audit(actor, 'projection.generated', body.projectionId, 'Created a derived memory projection', { fingerprint });
    return projectionView(rowById.get(body.projectionId), body);
  }

  return Object.freeze({
    createProjection(actor, input) {
      checkActor(actor);
      requireShape(input, ['kind', 'scope', 'generator', 'sources']);
      requireKind(input.kind);
      requireScope(input.scope);
      const { kind, scope } = input;
      const generation = parseGenerationInput(input);
      return store.transaction(() => {
        if (!permits('create', actor, { kind, scope }) || !canonicalPolicy('read', actor, scope)) unavailable();
        return capture(actor, { kind, scope }, generation);
      });
    },

    rebuildProjection(actor, input) {
      checkActor(actor);
      requireShape(input, ['projectionId', 'expectedFingerprint', 'generator', 'sources']);
      requireIdentifier(input.projectionId);
      requireDigest(input.expectedFingerprint);
      const generation = parseGenerationInput(input);
      return store.transaction(() => {
        const prior = find(actor, input.projectionId, 'rebuild', true);
        snapshot(prior);
        if (prior.superseded_at !== null || prior.fingerprint !== input.expectedFingerprint) {
          fail('PROJECTION_CONFLICT', 'Projection generation changed');
        }
        const next = capture(actor, prior, generation);
        db.prepare(`UPDATE main.ac_memory_projection SET superseded_at=? WHERE projection_id=? AND superseded_at IS NULL`)
          .run(store.now(), prior.projection_id);
        store.audit(actor, 'projection.superseded', prior.projection_id, 'Superseded a derived memory projection', {});
        return next;
      });
    },

    getProjection(actor, input) {
      checkActor(actor);
      requireShape(input, ['projectionId']);
      requireIdentifier(input.projectionId);
      return store.transaction(() => {
        const row = find(actor, input.projectionId);
        const body = snapshot(row);
        if (freshness(actor, row, body) !== 'fresh') unavailable();
        store.audit(actor, 'projection.read', row.projection_id, 'Read a current derived memory projection', {});
        return projectionView(row, body);
      });
    },

    listProjections(actor, input) {
      checkActor(actor);
      requireShape(input, ['kind', 'scope'], ['limit']);
      requireKind(input.kind);
      requireScope(input.scope);
      const { kind, scope, limit = 20 } = input;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('INVALID_PROJECTION', 'Invalid projection list limit');
      return store.transaction(() => {
        if (!permits('list', actor, { kind, scope }) || !canonicalPolicy('read', actor, scope)) unavailable();
        const results = [];
        const rows = db.prepare(`SELECT * FROM main.ac_memory_projection WHERE scope=? AND kind=? AND superseded_at IS NULL
          ORDER BY generated_at DESC,projection_id`).iterate(scope, kind);
        for (const row of rows) {
          if (!permits('read', actor, row)) continue;
          const body = snapshot(row);
          if (freshness(actor, row, body) !== 'fresh') continue;
          store.audit(actor, 'projection.read', row.projection_id, 'Listed a current derived memory projection', {});
          results.push(projectionView(row, body));
          if (results.length >= limit) break;
        }
        return results;
      });
    },

    inspectFreshness(actor, input) {
      checkActor(actor);
      requireShape(input, ['projectionId']);
      requireIdentifier(input.projectionId);
      return store.transaction(() => {
        const row = find(actor, input.projectionId, 'inspect_freshness', true);
        const body = snapshot(row);
        const state = freshness(actor, row, body);
        store.audit(actor, 'projection.freshness_checked', row.projection_id, 'Checked derived memory projection freshness', { state });
        return { projectionId: row.projection_id, status: state === 'fresh' ? 'fresh' : 'stale', reason: state === 'fresh' ? null : state };
      });
    },

    exportManifest(actor, input) {
      checkActor(actor);
      requireShape(input, ['projectionId', 'expectedFingerprint']);
      requireIdentifier(input.projectionId);
      requireDigest(input.expectedFingerprint);
      return store.transaction(() => {
        const row = find(actor, input.projectionId);
        if (row.fingerprint !== input.expectedFingerprint || !permits('export', actor, row) ||
            !canonicalPolicy('export', actor, row.scope)) unavailable();
        const body = snapshot(row);
        if (freshness(actor, row, body) !== 'fresh') unavailable();
        const manifest = { format: `${FORMAT}-manifest`, ...projectionView(row, body) };
        const manifestHash = hash(manifest);
        store.audit(actor, 'projection.manifest_exported', row.projection_id, 'Exported a current derived memory reference manifest', { manifestHash });
        return { ...manifest, manifestHash };
      });
    },
  });
}
