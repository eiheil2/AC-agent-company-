import { createHash, randomUUID } from 'node:crypto';

const MAX_FILES = 64;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_BUNDLE_BYTES = 1024 * 1024;
const MAX_DEPENDENCIES = 32;
const MAX_GRAPH = 128;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.@+:-]{0,127}$/;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9_.+-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/;
const THIRD_PARTY = 'untrusted:third-party';
const REF_FIELDS = ['package_id', 'version', 'manifest_hash'];

function fail(code, message) {
  throw Object.assign(new Error(message), { name: 'SkillError', code });
}

function transaction(db, fn) {
  const nested = db.isTransaction;
  const savepoint = `ac_skills_${randomUUID().replaceAll('-', '')}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

/** Install the skill schema on a caller-owned node:sqlite DatabaseSync connection. */
export function migrateSkills(db) {
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS ac_skill_package (
      owner_id TEXT NOT NULL, scope TEXT NOT NULL, package_id TEXT NOT NULL, version TEXT NOT NULL,
      manifest_hash TEXT PRIMARY KEY NOT NULL, manifest_json TEXT NOT NULL, created_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('quarantined','candidate','published','revoked','deleted')),
      release_hash TEXT, revoked_by_manifest_hash TEXT, revoked_at TEXT, revocation_reason TEXT,
      UNIQUE (owner_id, scope, package_id, version)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_skill_immutable_package
      BEFORE UPDATE OF owner_id, scope, package_id, version, manifest_hash, manifest_json, created_at ON ac_skill_package
      BEGIN SELECT RAISE(ABORT, 'skill package version is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_skill_keep_package_identity
      BEFORE DELETE ON ac_skill_package BEGIN SELECT RAISE(ABORT, 'retain skill package tombstones'); END;
    CREATE TABLE IF NOT EXISTS ac_skill_file (
      manifest_hash TEXT NOT NULL REFERENCES ac_skill_package (manifest_hash),
      path TEXT NOT NULL, content BLOB NOT NULL, PRIMARY KEY (manifest_hash, path)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS ac_skill_immutable_file
      BEFORE UPDATE ON ac_skill_file BEGIN SELECT RAISE(ABORT, 'skill file is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS ac_skill_protect_file_delete
      BEFORE DELETE ON ac_skill_file WHEN
        (SELECT state FROM ac_skill_package WHERE manifest_hash = OLD.manifest_hash) IS NOT 'deleted'
      BEGIN SELECT RAISE(ABORT, 'skill file is protected'); END;
    CREATE TABLE IF NOT EXISTS ac_skill_dependency (
      dependent_hash TEXT NOT NULL REFERENCES ac_skill_package (manifest_hash),
      dependency_hash TEXT NOT NULL REFERENCES ac_skill_package (manifest_hash),
      PRIMARY KEY (dependent_hash, dependency_hash)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_skill_dependents ON ac_skill_dependency (dependency_hash, dependent_hash);
    CREATE TABLE IF NOT EXISTS ac_skill_test_evidence (
      manifest_hash TEXT PRIMARY KEY NOT NULL REFERENCES ac_skill_package (manifest_hash),
      evidence_hash TEXT NOT NULL, evidence_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_skill_review (
      manifest_hash TEXT PRIMARY KEY NOT NULL REFERENCES ac_skill_package (manifest_hash),
      evidence_hash TEXT NOT NULL, review_hash TEXT NOT NULL, review_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_skill_approval (
      manifest_hash TEXT PRIMARY KEY NOT NULL REFERENCES ac_skill_package (manifest_hash),
      review_hash TEXT NOT NULL, approval_hash TEXT NOT NULL, approver_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS ac_skill_binding (
      binding_id TEXT PRIMARY KEY NOT NULL, manifest_hash TEXT NOT NULL REFERENCES ac_skill_package (manifest_hash),
      task_id TEXT NOT NULL, binding_hash TEXT NOT NULL, created_at TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('published','revoked')), revoked_at TEXT, revoked_by_manifest_hash TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS ac_skill_bindings ON ac_skill_binding (manifest_hash, state, task_id);
    CREATE TRIGGER IF NOT EXISTS ac_skill_immutable_binding
      BEFORE UPDATE OF binding_id, manifest_hash, task_id, binding_hash, created_at ON ac_skill_binding
      BEGIN SELECT RAISE(ABORT, 'skill binding is immutable'); END;
  `));
}

function fields(value, allowed, label) {
  if (!value || ![null, Object.prototype].includes(Object.getPrototypeOf(value)) || typeof value !== 'object' ||
      Object.keys(value).some(key => !allowed.includes(key))) {
    fail('INVALID', `Invalid ${label} fields`);
  }
}

function match(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value)) fail('INVALID', `Invalid ${label}`);
  return value;
}

function text(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value)) {
    fail('INVALID', `Invalid ${label}`);
  }
  return value;
}

function actorIdentity(actor) {
  if (actor?.break_glass_id) fail('DENIED', 'Break-glass sessions cannot access skill packages');
  return {
    principal_id: match(actor?.principal_id, TOKEN, 'authenticated principal'),
    task_id: actor.task_id == null ? null : match(actor.task_id, TOKEN, 'authenticated task'),
  };
}

function ref(value) {
  return {
    package_id: match(value?.package_id, TOKEN, 'package id'),
    version: match(value?.version, VERSION, 'exact package version'),
    manifest_hash: match(value?.manifest_hash, HASH, 'manifest hash'),
  };
}

const json = JSON.stringify;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = value => digest(json(value));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function boundedArray(value, max, label) {
  if (!Array.isArray(value) || value.length > max) fail('INVALID', `Invalid or oversized ${label}`);
  return Array.from(value);
}

function portablePath(value) {
  if (typeof value !== 'string' || value.length > 240 || !value.split('/').every(part =>
    /^[A-Za-z0-9_.-]{1,80}$/.test(part) && !part.endsWith('.') &&
    !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part))) {
    fail('INVALID_PATH', 'Expected a portable relative file path');
  }
  return value;
}

function prepareBundle(files, manifest) {
  fields(manifest, ['files'], 'file manifest');
  const declared = new Map();
  for (const entry of boundedArray(manifest.files, MAX_FILES, 'manifest entries')) {
    fields(entry, ['path', 'size', 'sha256', 'encoding'], 'manifest entry');
    const path = portablePath(entry.path);
    if (declared.has(path) || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > MAX_FILE_BYTES ||
        !['utf8', 'bytes'].includes(entry.encoding)) fail('MANIFEST_MISMATCH', 'Invalid or duplicate manifest entry');
    declared.set(path, { path, size: entry.size, sha256: match(entry.sha256, HASH, 'file hash'), encoding: entry.encoding });
  }
  let total = 0;
  const normalized = [];
  const paths = new Set();
  const directories = new Map();
  for (const file of boundedArray(files, MAX_FILES, 'bundle files')) {
    fields(file, ['path', 'content'], 'bundle file');
    const path = portablePath(file.path);
    const lower = path.toLowerCase();
    if (paths.has(lower) || directories.has(lower)) fail('INVALID_PATH', 'Colliding file paths');
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join('/');
      const key = parent.toLowerCase();
      if (paths.has(key) || (directories.has(key) && directories.get(key) !== parent)) fail('INVALID_PATH', 'Colliding directory paths');
      directories.set(key, parent);
    }
    paths.add(lower);
    const utf8 = typeof file.content === 'string';
    if (utf8 && file.content.length > MAX_FILE_BYTES) fail('BUNDLE_TOO_LARGE', 'Skill file exceeds its byte limit');
    if (utf8 ? !file.content.isWellFormed() : !(file.content instanceof Uint8Array)) {
      fail('INVALID', 'File content must be well-formed UTF-8 text or bytes');
    }
    const size = utf8 ? Buffer.byteLength(file.content) : file.content.byteLength;
    total += size;
    if (size > MAX_FILE_BYTES || total > MAX_BUNDLE_BYTES) fail('BUNDLE_TOO_LARGE', 'Skill bundle exceeds byte limits');
    const content = Buffer.from(file.content);
    const metadata = { path, size, sha256: digest(content), encoding: utf8 ? 'utf8' : 'bytes' };
    if (json(metadata) !== json(declared.get(path))) fail('MANIFEST_MISMATCH', 'Bundle does not match the exact file manifest');
    declared.delete(path);
    normalized.push({ metadata, content });
  }
  if (!normalized.length || declared.size) fail('MANIFEST_MISMATCH', 'Provide a nonempty bundle with an exact file manifest');
  return normalized.sort((a, b) => compare(a.metadata.path, b.metadata.path));
}

function packageView(row) {
  return {
    ...ref(row), owner_id: row.owner_id, scope: row.scope, state: row.state,
    release_hash: row.release_hash, created_at: row.created_at, manifest: JSON.parse(row.manifest_json),
  };
}

function permits(callback, value) {
  try {
    const result = callback(value);
    // An async adapter cannot supply authorization to this synchronous service.
    if (result instanceof Promise) result.catch(() => {});
    return result === true;
  } catch {
    return false;
  }
}

/**
 * Synchronous trusted-host service. Every package reference supplies package_id, version,
 * and manifest_hash. Uploads specify files [{path, content}] and manifest.files entries
 * [{path, size, sha256, encoding}], where encoding is 'utf8' or 'bytes'. The service seals
 * those entries plus authenticated ownership, provenance, risk, taint and dependency pins.
 * Pass trusted source metadata to createPackage and use importPackage for external bundles.
 *
 * The optional authorize({action, actor, scope, owner_id, package}) hook must return true
 * for each action it grants: create, read, test, review, approve, publish, dependency, bind,
 * resolve, revoke and delete. Review and approval require scoped grants. Approval is a
 * host-verified administrator grant. Owner operations remain confined to the owner.
 * Without the hook, owners can access only their own agent or current task scope.
 *
 * verifyTestEvidence({package, evidence}) must return true after verifying origin and the
 * exact manifest's passing code/config tests in a sandbox against the approved evaluation
 * set. Evidence contains evidence_ref, report_hash and evaluation_hash. Both hooks must be
 * synchronous and side-effect-free. Release and runtime recheck them. The verifier denies
 * by default.
 */
export function createSkillService(db, options = {}) {
  const { authorize, verifyTestEvidence = () => false, clock = () => new Date().toISOString() } = options;
  if ((authorize !== undefined && typeof authorize !== 'function') || typeof verifyTestEvidence !== 'function' || typeof clock !== 'function') {
    fail('INVALID', 'Skill service hooks must be functions');
  }
  migrateSkills(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const now = () => new Date(clock()).toISOString();
  const sqlPackage = 'SELECT * FROM ac_skill_package WHERE manifest_hash=? AND package_id=? AND version=?';
  const lookup = value => {
    const reference = ref(value);
    return get(sqlPackage, reference.manifest_hash, reference.package_id, reference.version);
  };
  const ordinaryScope = (actor, scope) => scope === `agent:${actor.principal_id}` ||
    (actor.task_id !== null && scope === `task:${actor.task_id}`);
  const policy = (action, actor, target) => authorize && permits(authorize, {
    action, actor: { ...actor }, scope: target.scope, owner_id: target.owner_id,
    package: target.manifest_hash ? ref(target) : null,
  });
  const ownerAllowed = (action, actor, target) => actor.principal_id === target.owner_id &&
    (authorize ? policy(action, actor, target) : ordinaryScope(actor, target.scope));
  function requirePackage(actor, value, action, role = 'owner') {
    const row = lookup(value);
    const allowed = row && row.state !== 'deleted' && (role === 'owner' ? ownerAllowed(action, actor, row) :
      role === 'read' ? (ownerAllowed('read', actor, row) || policy('review', actor, row)) : policy(action, actor, row));
    if (!allowed) fail('UNAVAILABLE', 'Skill package unavailable in the authorized private scope');
    return row;
  }

  function manifestFor(row) {
    const manifest = JSON.parse(row.manifest_json);
    if (digest(row.manifest_json) !== row.manifest_hash || manifest.package_id !== row.package_id || manifest.version !== row.version ||
        manifest.owner_id !== row.owner_id || manifest.scope !== row.scope) fail('INTEGRITY', 'Skill manifest integrity check failed');
    const links = all('SELECT dependency_hash FROM ac_skill_dependency WHERE dependent_hash=? ORDER BY dependency_hash', row.manifest_hash);
    if (json(links.map(link => link.dependency_hash)) !== json(manifest.dependencies.map(link => link.manifest_hash).sort())) {
      fail('INTEGRITY', 'Skill dependency manifest integrity check failed');
    }
    return manifest;
  }

  function readFiles(row, manifest, includeContent = true) {
    const stored = all('SELECT path,content FROM ac_skill_file WHERE manifest_hash=? ORDER BY path', row.manifest_hash);
    if (stored.length !== manifest.files.length) fail('INTEGRITY', 'Skill file manifest is incomplete');
    return stored.map(({ path, content }, i) => {
      const expected = manifest.files[i];
      if (path !== expected.path || content.byteLength !== expected.size || digest(content) !== expected.sha256) {
        fail('INTEGRITY', 'Skill file integrity check failed');
      }
      if (!includeContent) return;
      const data = Buffer.from(content);
      return { ...expected, content: expected.encoding === 'utf8' ? data.toString('utf8') : data };
    });
  }

  function testEvidence(row) {
    const stored = get('SELECT * FROM ac_skill_test_evidence WHERE manifest_hash=?', row.manifest_hash);
    if (!stored) return null;
    const evidence = JSON.parse(stored.evidence_json);
    return hash({ manifest_hash: row.manifest_hash, evidence }) === stored.evidence_hash &&
      permits(verifyTestEvidence, { package: packageView(row), evidence }) ? stored : null;
  }

  function attestations(row, manifest) {
    const evidence = testEvidence(row);
    if (!evidence) return { allowed: false, code: 'TEST_EVIDENCE_REQUIRED' };
    const review = get('SELECT * FROM ac_skill_review WHERE manifest_hash=?', row.manifest_hash);
    const reviewed = review && JSON.parse(review.review_json);
    if (!review || review.evidence_hash !== evidence.evidence_hash || reviewed.decision !== 'approve' ||
        review.review_hash !== hash({ evidence_hash: evidence.evidence_hash, ...reviewed }) ||
        reviewed.actor.principal_id === row.owner_id || !policy('review', reviewed.actor, row)) {
      return { allowed: false, code: 'INDEPENDENT_REVIEW_REQUIRED' };
    }
    let approvalHash = null;
    if (manifest.risk === 'elevated' || manifest.taint.includes(THIRD_PARTY)) {
      const approval = get('SELECT * FROM ac_skill_approval WHERE manifest_hash=?', row.manifest_hash);
      const approver = approval && JSON.parse(approval.approver_json);
      if (!approval || approval.review_hash !== review.review_hash || approver.principal_id === row.owner_id ||
          approval.approval_hash !== hash({ review_hash: review.review_hash, actor: approver }) || !policy('approve', approver, row)) {
        return { allowed: false, code: 'ADMIN_APPROVAL_REQUIRED' };
      }
      approvalHash = approval.approval_hash;
    }
    return { allowed: true, code: 'PASSED', release_hash: hash({
      manifest_hash: row.manifest_hash, evidence_hash: evidence.evidence_hash,
      review_hash: review.review_hash, approval_hash: approvalHash,
    }) };
  }

  function dependencyRows(pins, partition, actor, action = 'dependency') {
    const visited = new Map();
    const visiting = new Set();
    function visit(pin) {
      if (visiting.has(pin.manifest_hash)) fail('DEPENDENCY_UNAVAILABLE', 'Skill dependency cycle detected');
      if (visited.has(pin.manifest_hash)) {
        if (json(ref(visited.get(pin.manifest_hash))) !== json(pin)) fail('DEPENDENCY_UNAVAILABLE', 'Skill dependency pin does not match');
        return;
      }
      if (visited.size + visiting.size >= MAX_GRAPH) fail('DEPENDENCY_UNAVAILABLE', 'Skill dependency graph exceeds its limit');
      const row = lookup(pin);
      if (!row || row.state !== 'published' || row.scope !== partition.scope || row.owner_id !== partition.owner_id ||
          !ownerAllowed(action, actor, row)) {
        fail('DEPENDENCY_UNAVAILABLE', 'Exact published dependency unavailable in the private scope');
      }
      const manifest = manifestFor(row);
      const gate = attestations(row, manifest);
      if (!gate.allowed || gate.release_hash !== row.release_hash) fail('DEPENDENCY_UNAVAILABLE', 'Dependency release is no longer valid');
      readFiles(row, manifest, false);
      visiting.add(pin.manifest_hash);
      for (const dependency of manifest.dependencies) visit(dependency);
      visiting.delete(pin.manifest_hash);
      visited.set(pin.manifest_hash, row);
    }
    for (const pin of pins) visit(pin);
    return [...visited.values()];
  }

  function releaseGate(row, actor, action) {
    if (row.state !== 'candidate' && row.state !== 'quarantined' && row.state !== 'published') {
      return { allowed: false, code: 'PACKAGE_UNAVAILABLE' };
    }
    try {
      const manifest = manifestFor(row);
      readFiles(row, manifest, false);
      const result = attestations(row, manifest);
      if (!result.allowed) return result;
      if (row.state === 'quarantined') return { allowed: false, code: 'PACKAGE_QUARANTINED' };
      if (row.state === 'published' && row.release_hash !== result.release_hash) return { allowed: false, code: 'RELEASE_MISMATCH' };
      dependencyRows(manifest.dependencies, row, actor, action);
      return result;
    } catch (error) {
      if (error.code === 'INTEGRITY' || error.code === 'DEPENDENCY_UNAVAILABLE') return { allowed: false, code: error.code };
      throw error;
    }
  }

  function requireGate(row, actor, action) {
    const gate = releaseGate(row, actor, action);
    if (!gate.allowed) fail(gate.code, `Skill release Gate denied: ${gate.code}`);
    return gate;
  }

  function requireDraft(row) {
    if (!['candidate', 'quarantined'].includes(row.state)) fail('IMMUTABLE', 'Only an unpublished skill candidate can receive release attestations');
  }

  function stage(actor, args) {
    fields(args, ['package_id', 'version', 'scope', 'source', 'risk', 'dependencies', 'files', 'manifest'], 'skill package');
    const packageId = match(args.package_id, TOKEN, 'package id');
    const version = match(args.version, VERSION, 'exact package version');
    const scope = match(args.scope ?? `agent:${actor.principal_id}`, /^(?:agent|task|project|organization|restricted):[A-Za-z0-9][A-Za-z0-9_.@+:-]{0,127}$/, 'private scope');
    const partition = { owner_id: actor.principal_id, scope };
    fields(args.source, ['kind', 'ref'], 'skill provenance');
    if (!['local', 'third_party'].includes(args.source.kind)) fail('INVALID', 'Invalid skill origin');
    const source = { kind: args.source.kind, ref: text(args.source.ref, 512, 'source reference') };
    const requestedRisk = args.risk ?? 'standard';
    if (!['standard', 'elevated'].includes(requestedRisk)) fail('INVALID', 'Invalid skill risk');
    const files = prepareBundle(args.files, args.manifest);
    const dependencies = boundedArray(args.dependencies ?? [], MAX_DEPENDENCIES, 'pinned dependencies').map(pin => {
      fields(pin, REF_FIELDS, 'dependency pin');
      return ref(pin);
    }).sort((a, b) => compare(a.manifest_hash, b.manifest_hash));
    if (new Set(dependencies.map(pin => pin.manifest_hash)).size !== dependencies.length) fail('INVALID', 'Duplicate dependency pins');
    return transaction(db, () => {
      if (!ownerAllowed('create', actor, partition)) fail('DENIED', 'Private skill scope is not authorized');
      if (get('SELECT 1 FROM ac_skill_package WHERE owner_id=? AND scope=? AND package_id=? AND version=?', actor.principal_id, scope, packageId, version)) {
        fail('IMMUTABLE', 'This private skill package version is already reserved');
      }
      const ancestors = dependencyRows(dependencies, partition, actor).map(row => JSON.parse(row.manifest_json));
      const taint = new Set(ancestors.flatMap(manifest => manifest.taint));
      if (source.kind === 'third_party') taint.add(THIRD_PARTY);
      const risk = requestedRisk === 'elevated' || ancestors.some(manifest => manifest.risk === 'elevated') ? 'elevated' : 'standard';
      const manifest = {
        schema: 'ac.skill-package.v1', ...partition, package_id: packageId, version, source, risk,
        taint: [...taint].sort(), dependencies, files: files.map(file => file.metadata),
      };
      const manifestJson = json(manifest);
      const manifestHash = digest(manifestJson);
      run(`INSERT INTO ac_skill_package (owner_id,scope,package_id,version,manifest_hash,manifest_json,created_at,state)
        VALUES (?,?,?,?,?,?,?,?)`, actor.principal_id, scope, packageId, version, manifestHash, manifestJson, now(), taint.size ? 'quarantined' : 'candidate');
      for (const { metadata, content } of files) run('INSERT INTO ac_skill_file VALUES (?,?,?)', manifestHash, metadata.path, content);
      for (const pin of dependencies) run('INSERT INTO ac_skill_dependency VALUES (?,?)', manifestHash, pin.manifest_hash);
      return packageView(lookup({ package_id: packageId, version, manifest_hash: manifestHash }));
    });
  }

  function bindingView(binding, row) {
    return { ...ref(row), binding_id: binding.binding_id, binding_hash: binding.binding_hash, task_id: binding.task_id, state: binding.state };
  }

  function bindingHash(binding, row) {
    return hash({ schema: 'ac.skill-binding.v1', binding_id: binding.binding_id, scope: row.scope,
      owner_id: row.owner_id, task_id: binding.task_id, ...ref(row), release_hash: row.release_hash });
  }

  function requireBinding(actor, args, action) {
    const row = requirePackage(actor, args, action);
    const binding = get('SELECT * FROM ac_skill_binding WHERE binding_id=? AND manifest_hash=? AND binding_hash=? AND task_id=?',
      match(args.binding_id, TOKEN, 'binding id'), row.manifest_hash, match(args.binding_hash, HASH, 'binding hash'), actor.task_id);
    if (!binding || binding.state !== 'published' || bindingHash(binding, row) !== binding.binding_hash) {
      fail('UNAVAILABLE', 'Exact published skill binding unavailable for this task');
    }
    return { binding, row };
  }

  return Object.freeze({
    createPackage(actor, args) { return stage(actorIdentity(actor), args); },

    importPackage(actor, args) {
      fields(args, ['package_id', 'version', 'scope', 'source_ref', 'risk', 'dependencies', 'bundle'], 'skill import envelope');
      if (!args.bundle || typeof args.bundle !== 'object') fail('INVALID', 'A bounded skill bundle is required');
      // Only the authenticated envelope can set identity, provenance, scope, risk, and pins.
      const { bundle, source_ref, ...envelope } = args;
      return stage(actorIdentity(actor), { ...envelope, source: { kind: 'third_party', ref: source_ref },
        files: bundle.files, manifest: bundle.manifest });
    },

    getPackage(actor, args) {
      fields(args, [...REF_FIELDS, 'include_files'], 'skill read');
      const identity = actorIdentity(actor);
      return transaction(db, () => {
        const row = requirePackage(identity, args, 'read', 'read');
        const manifest = manifestFor(row);
        return { ...packageView(row), ...(args.include_files === true ? { files: readFiles(row, manifest) } : {}), content_is_untrusted_data: true };
      });
    },

    recordTestEvidence(actor, args) {
      fields(args, [...REF_FIELDS, 'evidence'], 'test evidence submission');
      fields(args.evidence, ['evidence_ref', 'report_hash', 'evaluation_hash'], 'test evidence');
      const evidence = {
        evidence_ref: text(args.evidence.evidence_ref, 512, 'test evidence reference'),
        report_hash: match(args.evidence.report_hash, HASH, 'test report hash'),
        evaluation_hash: match(args.evidence.evaluation_hash, HASH, 'evaluation set hash'),
      };
      return transaction(db, () => {
        const row = requirePackage(actorIdentity(actor), args, 'test');
        requireDraft(row);
        const manifest = manifestFor(row);
        readFiles(row, manifest, false);
        if (!permits(verifyTestEvidence, { package: packageView(row), evidence: { ...evidence } })) {
          fail('TEST_EVIDENCE_REQUIRED', 'Trusted verification of exact sandbox test evidence is required');
        }
        const evidenceHash = hash({ manifest_hash: row.manifest_hash, evidence });
        const previous = get('SELECT evidence_hash FROM ac_skill_test_evidence WHERE manifest_hash=?', row.manifest_hash);
        if (previous?.evidence_hash !== evidenceHash) {
          run('DELETE FROM ac_skill_approval WHERE manifest_hash=?', row.manifest_hash);
          run('DELETE FROM ac_skill_review WHERE manifest_hash=?', row.manifest_hash);
          run(`INSERT INTO ac_skill_test_evidence VALUES (?,?,?) ON CONFLICT(manifest_hash)
            DO UPDATE SET evidence_hash=excluded.evidence_hash, evidence_json=excluded.evidence_json`, row.manifest_hash, evidenceHash, json(evidence));
          if (manifest.taint.includes(THIRD_PARTY)) run("UPDATE ac_skill_package SET state='quarantined' WHERE manifest_hash=?", row.manifest_hash);
        }
        return { ...ref(row), evidence_hash: evidenceHash };
      });
    },

    reviewPackage(actor, args) {
      fields(args, [...REF_FIELDS, 'evidence_hash', 'decision'], 'technical review');
      const identity = actorIdentity(actor);
      const evidenceHash = match(args.evidence_hash, HASH, 'evidence hash');
      if (!['approve', 'reject'].includes(args.decision)) fail('INVALID', 'Invalid review decision');
      return transaction(db, () => {
        const row = requirePackage(identity, args, 'review', 'trusted');
        requireDraft(row);
        if (identity.principal_id === row.owner_id) fail('SELF_REVIEW', 'Technical review requires an independent principal');
        if (testEvidence(row)?.evidence_hash !== evidenceHash) fail('TEST_EVIDENCE_REQUIRED', 'Review requires exact verified test evidence');
        const manifest = manifestFor(row);
        readFiles(row, manifest, false);
        const review = { actor: identity, decision: args.decision };
        const reviewHash = hash({ evidence_hash: evidenceHash, ...review });
        const prior = get('SELECT review_hash FROM ac_skill_review WHERE manifest_hash=?', row.manifest_hash);
        if (prior?.review_hash !== reviewHash) run('DELETE FROM ac_skill_approval WHERE manifest_hash=?', row.manifest_hash);
        run(`INSERT INTO ac_skill_review VALUES (?,?,?,?) ON CONFLICT(manifest_hash)
          DO UPDATE SET evidence_hash=excluded.evidence_hash, review_hash=excluded.review_hash, review_json=excluded.review_json`, row.manifest_hash, evidenceHash, reviewHash, json(review));
        const state = args.decision === 'reject' && manifest.taint.includes(THIRD_PARTY) ? 'quarantined' : 'candidate';
        run('UPDATE ac_skill_package SET state=? WHERE manifest_hash=?', state, row.manifest_hash);
        return { ...ref(row), review_hash: reviewHash, state };
      });
    },

    approvePackage(actor, args) {
      fields(args, [...REF_FIELDS, 'review_hash'], 'admin approval');
      const identity = actorIdentity(actor);
      const reviewHash = match(args.review_hash, HASH, 'review hash');
      return transaction(db, () => {
        const row = requirePackage(identity, args, 'approve', 'trusted');
        requireDraft(row);
        if (identity.principal_id === row.owner_id) fail('SELF_REVIEW', 'Administrator approval requires an independent principal');
        const review = get('SELECT * FROM ac_skill_review WHERE manifest_hash=?', row.manifest_hash);
        const manifest = manifestFor(row);
        const gate = attestations(row, manifest);
        if (review?.review_hash !== reviewHash || (!gate.allowed && gate.code !== 'ADMIN_APPROVAL_REQUIRED')) {
          fail('INDEPENDENT_REVIEW_REQUIRED', 'Approval requires the exact current independent technical review');
        }
        const approvalHash = hash({ review_hash: reviewHash, actor: identity });
        run(`INSERT INTO ac_skill_approval VALUES (?,?,?,?) ON CONFLICT(manifest_hash)
          DO UPDATE SET review_hash=excluded.review_hash, approval_hash=excluded.approval_hash, approver_json=excluded.approver_json`,
        row.manifest_hash, reviewHash, approvalHash, json(identity));
        return { ...ref(row), approval_hash: approvalHash };
      });
    },

    evaluateReleaseGate(actor, args) {
      fields(args, REF_FIELDS, 'release Gate');
      const identity = actorIdentity(actor);
      return transaction(db, () => releaseGate(requirePackage(identity, args, 'publish'), identity));
    },

    publishPackage(actor, args) {
      fields(args, REF_FIELDS, 'skill publication');
      const identity = actorIdentity(actor);
      return transaction(db, () => {
        const row = requirePackage(identity, args, 'publish');
        const gate = requireGate(row, identity);
        run("UPDATE ac_skill_package SET state='published', release_hash=? WHERE manifest_hash=?", gate.release_hash, row.manifest_hash);
        return packageView({ ...row, state: 'published', release_hash: gate.release_hash });
      });
    },

    createBinding(actor, args) {
      fields(args, [...REF_FIELDS, 'task_id'], 'skill binding');
      const identity = actorIdentity(actor);
      if (!identity.task_id || (args.task_id !== undefined && args.task_id !== identity.task_id)) fail('DENIED', 'Binding requires the authenticated task');
      return transaction(db, () => {
        const row = requirePackage(identity, args, 'bind');
        if (row.state !== 'published') fail('UNAVAILABLE', 'An exact published skill package is required');
        requireGate(row, identity, 'resolve');
        const binding = { binding_id: `skill_binding_${randomUUID()}`, task_id: identity.task_id, state: 'published' };
        binding.binding_hash = bindingHash(binding, row);
        run(`INSERT INTO ac_skill_binding (binding_id,manifest_hash,task_id,binding_hash,state,created_at)
          VALUES (?,?,?,?,?,?)`, binding.binding_id, row.manifest_hash, binding.task_id, binding.binding_hash, binding.state, now());
        return bindingView(binding, row);
      });
    },

    resolveBinding(actor, args) {
      fields(args, [...REF_FIELDS, 'binding_id', 'binding_hash'], 'runtime skill binding');
      return transaction(db, () => {
        const identity = actorIdentity(actor);
        const { binding, row } = requireBinding(identity, args, 'resolve');
        if (row.state !== 'published') fail('UNAVAILABLE', 'Exact published skill package unavailable');
        const manifest = manifestFor(row);
        const gate = attestations(row, manifest);
        if (!gate.allowed || gate.release_hash !== row.release_hash) fail('RELEASE_MISMATCH', 'Package release is no longer valid');
        const dependencies = dependencyRows(manifest.dependencies, row, identity, 'resolve').map(packageView);
        return { binding: bindingView(binding, row), package: packageView(row), dependencies,
          files: readFiles(row, manifest), content_is_untrusted_data: true };
      });
    },

    revokeBinding(actor, args) {
      fields(args, [...REF_FIELDS, 'binding_id', 'binding_hash'], 'skill binding revocation');
      return transaction(db, () => {
        const { binding, row } = requireBinding(actorIdentity(actor), args, 'bind');
        run("UPDATE ac_skill_binding SET state='revoked', revoked_at=? WHERE binding_id=?", now(), binding.binding_id);
        return bindingView({ ...binding, state: 'revoked' }, row);
      });
    },

    revokePackage(actor, args) {
      fields(args, [...REF_FIELDS, 'reason'], 'skill package revocation');
      const reason = text(args.reason, 512, 'revocation reason');
      const dependentTree = `WITH RECURSIVE affected(manifest_hash) AS (
        SELECT ? UNION SELECT d.dependent_hash FROM ac_skill_dependency d JOIN affected a ON d.dependency_hash=a.manifest_hash
      )`;
      return transaction(db, () => {
        const row = requirePackage(actorIdentity(actor), args, 'revoke');
        const affectedTasks = all(`${dependentTree} SELECT DISTINCT task_id FROM ac_skill_binding
          WHERE manifest_hash IN affected ORDER BY task_id`, row.manifest_hash).map(({ task_id }) => task_id);
        const date = now();
        run(`${dependentTree} UPDATE ac_skill_package SET state='revoked', revoked_by_manifest_hash=?, revoked_at=?, revocation_reason=?
          WHERE manifest_hash IN affected AND state NOT IN ('deleted','revoked')`, row.manifest_hash, row.manifest_hash, date, reason);
        run(`${dependentTree} UPDATE ac_skill_binding SET state='revoked', revoked_at=?, revoked_by_manifest_hash=?
          WHERE manifest_hash IN affected AND state='published'`, row.manifest_hash, date, row.manifest_hash);
        return { ...ref(row), state: 'revoked', affected_tasks: affectedTasks };
      });
    },

    deletePackage(actor, args) {
      fields(args, REF_FIELDS, 'skill package deletion');
      return transaction(db, () => {
        const row = requirePackage(actorIdentity(actor), args, 'delete');
        const dependent = get(`SELECT 1 FROM ac_skill_dependency d JOIN ac_skill_package p ON p.manifest_hash=d.dependent_hash
          WHERE d.dependency_hash=? AND p.state<>'deleted' LIMIT 1`, row.manifest_hash);
        const binding = get("SELECT 1 FROM ac_skill_binding WHERE manifest_hash=? AND state='published' LIMIT 1", row.manifest_hash);
        if (row.state === 'published' || dependent || binding) fail('IN_USE', 'Published and referenced skill versions are protected from deletion');
        run("UPDATE ac_skill_package SET state='deleted' WHERE manifest_hash=?", row.manifest_hash);
        run('DELETE FROM ac_skill_file WHERE manifest_hash=?', row.manifest_hash);
        return { ...ref(row), state: 'deleted' };
      });
    },
  });
}
