import { createHash, randomUUID } from 'node:crypto';
import { types } from 'node:util';

const FORMAT = 'ac-team-preset-v1';
const IMPORT_TAINT = 'third_party_import';
const MAX_PACKAGE_BYTES = 512 * 1024;
const optionalDefinitionFields = ['teamPrompt', 'defaultSkills', 'ui'];
const requiredDefinitionFields = ['captainRoleId', 'roles'];
const attemptFields = ['attemptId', 'taskId', 'agentId'];
const presetVersionFields = ['presetId', 'version'];

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function object(value, name, required, optional = []) {
  if (!value || typeof value !== 'object' || types.isProxy(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    fail('INVALID', `${name} must be a plain object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if ((!required.includes(key) && !optional.includes(key)) || !descriptor.enumerable
      || !Object.hasOwn(descriptor, 'value') || descriptor.value === undefined) {
      fail('INVALID', `${name} has an unknown or invalid field`);
    }
  }
  if (required.some(key => !Object.hasOwn(value, key))) fail('INVALID', `${name} is missing a required field`);
  // Read only own data properties, including for optional fields.
  return Object.assign(Object.create(null), value);
}

function array(value, name, max, parse, min = 0) {
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype
    || value.length < min || value.length > max || Reflect.ownKeys(value).length !== value.length + 1) {
    fail('INVALID', `${name} must be a bounded, dense array`);
  }
  const result = [];
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('INVALID', `${name} has an invalid item`);
    result.push(parse(descriptor.value, `${name}[${i}]`));
  }
  return result;
}

function id(value, name) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,127}$/.test(value)) {
    fail('INVALID', `${name} must be an identifier`);
  }
  return value;
}

function version(value, name = 'version') {
  if (!Number.isSafeInteger(value) || value < 1) fail('INVALID', `${name} must be a positive safe integer`);
  return value;
}

function text(value, name, maxBytes) {
  if (typeof value !== 'string' || value.length > maxBytes || !value.isWellFormed()
    || !value.trim() || Buffer.byteLength(value) > maxBytes || /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/.test(value)) {
    fail('INVALID', `${name} must be nonempty, bounded UTF-8 text`);
  }
  return value;
}

function ui(value, name) {
  const fields = object(value, name, [], ['label', 'purpose', 'quickHints', 'notes']);
  const result = {};
  for (const [key, limit] of [['label', 256], ['purpose', 2048], ['notes', 4096]]) {
    if (fields[key] !== undefined) result[key] = text(fields[key], `${name}.${key}`, limit);
  }
  if (fields.quickHints !== undefined) {
    result.quickHints = array(fields.quickHints, `${name}.quickHints`, 16, (item, path) => text(item, path, 512));
  }
  return result;
}

function uniqueBy(items, key, name) {
  if (new Set(items.map(item => item[key])).size !== items.length) fail('INVALID', `${name} has duplicate identifiers`);
  return items;
}

function skills(value, name) {
  const refs = array(value, name, 32, (item, path) => {
    const { skillId, version: skillVersion } = object(item, path, ['skillId', 'version']);
    return { skillId: id(skillId, `${path}.skillId`), version: version(skillVersion, `${path}.version`) };
  });
  return uniqueBy(refs, 'skillId', name);
}

function role(value, name) {
  const { roleId, prompt, defaultSkills = [], ui: metadata = {} } = object(
    value, name, ['roleId', 'prompt'], ['defaultSkills', 'ui'],
  );
  return {
    roleId: id(roleId, `${name}.roleId`),
    prompt: text(prompt, `${name}.prompt`, 16 * 1024),
    defaultSkills: skills(defaultSkills, `${name}.defaultSkills`),
    ui: ui(metadata, `${name}.ui`),
  };
}

function roleSkills(teamSkills, roleSkills) {
  const result = new Map(teamSkills.map(ref => [ref.skillId, ref]));
  for (const ref of roleSkills) {
    const prior = result.get(ref.skillId);
    if (prior && prior.version !== ref.version) fail('INVALID', 'team and role select different versions of the same skill');
    result.set(ref.skillId, ref);
  }
  return [...result.values()];
}

function boundedJson(value) {
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > MAX_PACKAGE_BYTES) fail('INVALID', 'preset package exceeds the byte limit');
  return json;
}

function definition({ captainRoleId: captain, roles: members, teamPrompt, defaultSkills: teamSkills = [], ui: metadata = {} }) {
  const captainRoleId = id(captain, 'captainRoleId');
  const roles = uniqueBy(array(members, 'roles', 32, role, 1), 'roleId', 'roles');
  if (!roles.some(item => item.roleId === captainRoleId)) fail('INVALID', 'Captain must reference exactly one configured role');
  const defaultSkills = skills(teamSkills, 'defaultSkills');
  for (const item of roles) roleSkills(defaultSkills, item.defaultSkills);
  return {
    captainRoleId,
    roles,
    ...(teamPrompt === undefined ? {} : { teamPrompt: text(teamPrompt, 'teamPrompt', 16 * 1024) }),
    defaultSkills,
    ui: ui(metadata, 'ui'),
  };
}

function presetSelector(value, exact = false) {
  const fields = exact
    ? object(value, 'preset selector', presetVersionFields)
    : object(value, 'preset selector', ['presetId'], ['version']);
  return {
    presetId: id(fields.presetId, 'presetId'),
    version: fields.version === undefined ? undefined : version(fields.version),
  };
}

function attempt(fields) {
  return Object.fromEntries(attemptFields.map(key => [key, id(fields[key], key)]));
}

function localRoute(value) {
  const { runtimeId, provider, model, channel, adapterVersion } = object(
    value, 'route', ['runtimeId', 'provider', 'model'], ['channel', 'adapterVersion'],
  );
  // Model slugs may contain a namespace; the route accepts identifiers rather than URLs or execution settings.
  if (typeof model !== 'string' || model.length > 192
    || !model.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9_.:@-]*$/.test(part))) {
    fail('INVALID', 'route.model must be a model identifier');
  }
  return {
    runtimeId: id(runtimeId, 'route.runtimeId'), provider: id(provider, 'route.provider'), model,
    ...(channel === undefined ? {} : { channel: id(channel, 'route.channel') }),
    ...(adapterVersion === undefined ? {} : { adapterVersion: id(adapterVersion, 'route.adapterVersion') }),
  };
}

function portablePackage(preset) {
  const payload = { format: FORMAT, preset };
  const contentHash = createHash('sha256').update(boundedJson(payload)).digest('hex');
  const result = { ...payload, contentHash };
  boundedJson(result);
  return result;
}

function validatePackage(value) {
  const fields = object(value, 'preset package', ['format', 'preset', 'contentHash']);
  if (fields.format !== FORMAT) fail('UNSUPPORTED', 'unsupported preset package format');
  const source = object(fields.preset, 'portable preset', [
    ...presetVersionFields, ...requiredDefinitionFields, 'taintLabels',
  ], optionalDefinitionFields);
  const taintLabels = array(source.taintLabels, 'taintLabels', 1, label => {
    if (label !== IMPORT_TAINT) fail('INVALID', 'unsupported preset taint label');
    return label;
  });
  const normalized = portablePackage({
    presetId: id(source.presetId, 'presetId'), version: version(source.version),
    ...definition(source), taintLabels,
  });
  if (typeof fields.contentHash !== 'string' || normalized.contentHash !== fields.contentHash) {
    fail('INTEGRITY', 'preset package content hash mismatch');
  }
  return normalized;
}

let savepointNumber = 0;
function atomic(db, operation) {
  const nested = db.isTransaction;
  const savepoint = `ac_presets_${++savepointNumber}`;
  db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
    return result;
  } catch (error) {
    db.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : 'ROLLBACK');
    throw error;
  }
}

/** Install the preset schema in the caller's synchronous SQLite database. */
export function migratePresets(db) {
  atomic(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ac_preset_imports (
        import_id TEXT PRIMARY KEY,
        importer_id TEXT NOT NULL,
        package_json TEXT NOT NULL CHECK (json_valid(package_json)),
        state TEXT NOT NULL CHECK (state IN ('staged', 'approved', 'rejected', 'adopted', 'revoked')),
        staged_at TEXT NOT NULL,
        reviewer_id TEXT CHECK (reviewer_id IS NULL OR reviewer_id <> importer_id),
        review_decision TEXT CHECK (review_decision IN ('approve', 'reject')),
        review_reason TEXT,
        reviewed_at TEXT,
        adopted_preset_id TEXT UNIQUE,
        adopted_at TEXT,
        revoked_by TEXT,
        revoke_reason TEXT,
        revoked_at TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ac_team_preset_versions (
        preset_id TEXT NOT NULL,
        version INTEGER NOT NULL CHECK (version > 0),
        definition_json TEXT NOT NULL CHECK (json_valid(definition_json)),
        import_id TEXT UNIQUE REFERENCES ac_preset_imports(import_id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (preset_id, version)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ac_preset_local_routes (
        preset_id TEXT NOT NULL,
        preset_version INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        route_json TEXT NOT NULL CHECK (json_valid(route_json)),
        PRIMARY KEY (preset_id, preset_version, role_id),
        FOREIGN KEY (preset_id, preset_version) REFERENCES ac_team_preset_versions(preset_id, version)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS ac_agent_instance_records (
        attempt_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        preset_id TEXT NOT NULL,
        preset_version INTEGER NOT NULL,
        role_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        created_at TEXT NOT NULL,
        FOREIGN KEY (preset_id, preset_version) REFERENCES ac_team_preset_versions(preset_id, version)
      ) STRICT;

      CREATE TRIGGER IF NOT EXISTS ac_team_preset_versions_no_replace
      BEFORE INSERT ON ac_team_preset_versions
      WHEN EXISTS (SELECT 1 FROM ac_team_preset_versions
        WHERE preset_id = NEW.preset_id AND version = NEW.version
           OR NEW.import_id IS NOT NULL AND import_id = NEW.import_id)
      BEGIN SELECT RAISE(ABORT, 'team preset versions are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ac_team_preset_versions_no_update
      BEFORE UPDATE ON ac_team_preset_versions
      BEGIN SELECT RAISE(ABORT, 'team preset versions are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ac_team_preset_versions_no_delete
      BEFORE DELETE ON ac_team_preset_versions
      BEGIN SELECT RAISE(ABORT, 'team preset versions are immutable'); END;

      CREATE TRIGGER IF NOT EXISTS ac_agent_instance_records_no_replace
      BEFORE INSERT ON ac_agent_instance_records
      WHEN EXISTS (SELECT 1 FROM ac_agent_instance_records WHERE attempt_id = NEW.attempt_id)
      BEGIN SELECT RAISE(ABORT, 'agent instance records are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ac_agent_instance_records_no_update
      BEFORE UPDATE ON ac_agent_instance_records
      BEGIN SELECT RAISE(ABORT, 'agent instance records are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS ac_agent_instance_records_no_delete
      BEFORE DELETE ON ac_agent_instance_records
      BEGIN SELECT RAISE(ABORT, 'agent instance records are immutable'); END;
    `);
  });
}

function freezeRecord(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeRecord(child);
    Object.freeze(value);
  }
  return value;
}

const now = () => new Date().toISOString();
const taints = importId => importId === null ? [] : [IMPORT_TAINT];

/**
 * Local control-plane service. The caller supplies authenticated actor IDs and enforces
 * management and historical-read permissions. verifyAttempt must synchronously attest
 * the exact task, attempt and assigned agent. This service never dispatches a runtime.
 */
export function createPresetService(db, options = {}) {
  const { verifyAttempt = () => false } = object(options, 'preset service options', [], ['verifyAttempt']);
  if (typeof verifyAttempt !== 'function' || types.isAsyncFunction(verifyAttempt)) {
    fail('INVALID', 'verifyAttempt must be a synchronous function');
  }
  migratePresets(db);

  const latest = db.prepare('SELECT * FROM ac_team_preset_versions WHERE preset_id = ? ORDER BY version DESC LIMIT 1');
  const exact = db.prepare('SELECT * FROM ac_team_preset_versions WHERE preset_id = ? AND version = ?');
  const findImport = db.prepare('SELECT * FROM ac_preset_imports WHERE import_id = ?');
  const findInstance = db.prepare('SELECT * FROM ac_agent_instance_records WHERE attempt_id = ?');
  const insertPreset = db.prepare(`INSERT INTO ac_team_preset_versions
    (preset_id, version, definition_json, import_id, created_at) VALUES (?, ?, ?, ?, ?)`);

  function lookup({ presetId, version: selected }) {
    const row = selected === undefined ? latest.get(presetId) : exact.get(presetId, selected);
    if (!row) fail('NOT_FOUND', 'preset version not found');
    return row;
  }

  function requireImport(importId) {
    const row = findImport.get(importId);
    if (!row) fail('NOT_FOUND', 'preset import not found');
    return row;
  }

  function requireUsable(row) {
    if (row.import_id !== null && findImport.get(row.import_id)?.state !== 'adopted') {
      fail('DENIED', 'preset import lineage is unavailable for use');
    }
    return row;
  }

  function presetView(row) {
    return {
      presetId: row.preset_id, version: row.version, ...JSON.parse(row.definition_json),
      importId: row.import_id, taintLabels: taints(row.import_id), createdAt: row.created_at,
    };
  }

  function importView(row) {
    return {
      importId: row.import_id, importerId: row.importer_id, package: JSON.parse(row.package_json),
      state: row.state, taintLabels: [IMPORT_TAINT], stagedAt: row.staged_at,
      review: row.reviewer_id === null ? null : {
        reviewerId: row.reviewer_id, decision: row.review_decision, reason: row.review_reason, reviewedAt: row.reviewed_at,
      },
      adoption: row.adopted_preset_id === null ? null : { presetId: row.adopted_preset_id, adoptedAt: row.adopted_at },
      revocation: row.revoked_by === null ? null : { actorId: row.revoked_by, reason: row.revoke_reason, revokedAt: row.revoked_at },
    };
  }

  function insertVersion(presetId, number, config, importId = null) {
    // Validate the aggregate size as well as the individual fields, including the export envelope.
    portablePackage({ presetId, version: number, ...config, taintLabels: taints(importId) });
    insertPreset.run(presetId, number, JSON.stringify(config), importId, now());
    return presetView(exact.get(presetId, number));
  }

  function attest(binding) {
    let result;
    try {
      result = verifyAttempt(Object.freeze({ ...binding }));
    } catch {
      fail('DENIED', 'task attempt verification failed');
    }
    if (types.isPromise(result)) {
      // A mistakenly asynchronous verifier cannot authorize a synchronous operation.
      Promise.prototype.catch.call(result, () => {});
    }
    if (result !== true) fail('DENIED', 'task attempt is not verified');
  }

  function instanceView(row) {
    return freezeRecord({
      attemptId: row.attempt_id, taskId: row.task_id, agentId: row.agent_id,
      presetId: row.preset_id, version: row.preset_version, roleId: row.role_id,
      ...JSON.parse(row.snapshot_json), createdAt: row.created_at,
    });
  }

  function requireInstance(attemptId) {
    const row = findInstance.get(attemptId);
    if (!row) fail('NOT_FOUND', 'agent instance not found');
    return row;
  }

  return Object.freeze({
    createPreset(input) {
      const fields = object(input, 'new preset', ['presetId', ...requiredDefinitionFields], optionalDefinitionFields);
      const presetId = id(fields.presetId, 'presetId');
      const config = definition(fields);
      return atomic(db, () => {
        if (latest.get(presetId)) fail('CONFLICT', 'preset already exists');
        return insertVersion(presetId, 1, config);
      });
    },

    revisePreset(input) {
      const fields = object(input, 'preset revision', ['presetId', 'expectedVersion', ...requiredDefinitionFields], optionalDefinitionFields);
      const presetId = id(fields.presetId, 'presetId');
      const expected = version(fields.expectedVersion, 'expectedVersion');
      const config = definition(fields);
      return atomic(db, () => {
        const prior = lookup({ presetId });
        if (prior.version !== expected) fail('CONFLICT', 'preset version changed');
        if (prior.import_id !== null) fail('DENIED', 'imported presets require a newly reviewed package');
        return insertVersion(presetId, version(expected + 1), config);
      });
    },

    getPreset(input) {
      return presetView(requireUsable(lookup(presetSelector(input))));
    },

    listPresets() {
      return db.prepare(`SELECT p.* FROM ac_team_preset_versions p
        LEFT JOIN ac_preset_imports i ON p.import_id = i.import_id
        WHERE p.version = (SELECT MAX(v.version) FROM ac_team_preset_versions v WHERE v.preset_id = p.preset_id)
          AND (p.import_id IS NULL OR i.state = 'adopted') ORDER BY p.preset_id`).all().map(presetView);
    },

    exportPreset(input) {
      const row = requireUsable(lookup(presetSelector(input)));
      const fields = JSON.parse(row.definition_json);
      // Rebuild the allowlisted portable schema without routes, credentials, tasks or memory references.
      return portablePackage({
        presetId: row.preset_id, version: row.version, ...definition(fields), taintLabels: taints(row.import_id),
      });
    },

    stageImport(input) {
      const fields = object(input, 'stage import', ['package', 'importerId']);
      const importerId = id(fields.importerId, 'importerId');
      const pkg = validatePackage(fields.package);
      // Every import is tainted, even when its original portable declaration was clean.
      portablePackage({ ...pkg.preset, taintLabels: [IMPORT_TAINT] });
      const importId = randomUUID();
      db.prepare(`INSERT INTO ac_preset_imports (import_id, importer_id, package_json, state, staged_at)
        VALUES (?, ?, ?, 'staged', ?)`).run(importId, importerId, JSON.stringify(pkg), now());
      return importView(requireImport(importId));
    },

    getImport(input) {
      const { importId } = object(input, 'import selector', ['importId']);
      return importView(requireImport(id(importId, 'importId')));
    },

    reviewImport(input) {
      const fields = object(input, 'review import', ['importId', 'reviewerId', 'decision', 'reason']);
      const importId = id(fields.importId, 'importId');
      const reviewerId = id(fields.reviewerId, 'reviewerId');
      const reason = text(fields.reason, 'reason', 2048);
      if (fields.decision !== 'approve' && fields.decision !== 'reject') fail('INVALID', 'invalid import review decision');
      return atomic(db, () => {
        const row = requireImport(importId);
        if (row.state !== 'staged') fail('CONFLICT', 'import has already left staging');
        if (row.importer_id === reviewerId) fail('DENIED', 'import review requires a different principal');
        const state = fields.decision === 'approve' ? 'approved' : 'rejected';
        db.prepare(`UPDATE ac_preset_imports SET state = ?, reviewer_id = ?, review_decision = ?,
          review_reason = ?, reviewed_at = ? WHERE import_id = ?`).run(state, reviewerId, fields.decision, reason, now(), importId);
        return importView(requireImport(importId));
      });
    },

    adoptImport(input) {
      const fields = object(input, 'adopt import', ['importId', 'presetId']);
      const importId = id(fields.importId, 'importId');
      const presetId = id(fields.presetId, 'presetId');
      return atomic(db, () => {
        const row = requireImport(importId);
        if (row.state !== 'approved') fail('DENIED', 'import requires independent approval before adoption');
        if (latest.get(presetId)) fail('CONFLICT', 'destination preset already exists');
        const { preset } = validatePackage(JSON.parse(row.package_json));
        const adopted = insertVersion(presetId, 1, definition(preset), importId);
        db.prepare(`UPDATE ac_preset_imports SET state = 'adopted', adopted_preset_id = ?, adopted_at = ?
          WHERE import_id = ?`).run(presetId, now(), importId);
        return adopted;
      });
    },

    revokeImport(input) {
      const fields = object(input, 'revoke import', ['importId', 'actorId', 'reason']);
      const importId = id(fields.importId, 'importId');
      const actorId = id(fields.actorId, 'actorId');
      const reason = text(fields.reason, 'reason', 2048);
      return atomic(db, () => {
        const row = requireImport(importId);
        if (row.state === 'revoked' || row.state === 'rejected') fail('CONFLICT', 'import is already unavailable');
        db.prepare(`UPDATE ac_preset_imports SET state = 'revoked', revoked_by = ?, revoke_reason = ?, revoked_at = ?
          WHERE import_id = ?`).run(actorId, reason, now(), importId);
        return importView(requireImport(importId));
      });
    },

    bindLocalRoute(input) {
      const fields = object(input, 'local route binding', [...presetVersionFields, 'roleId', 'route']);
      const presetId = id(fields.presetId, 'presetId');
      const selected = version(fields.version);
      const roleId = id(fields.roleId, 'roleId');
      const route = localRoute(fields.route);
      return atomic(db, () => {
        const config = presetView(requireUsable(lookup({ presetId, version: selected })));
        if (!config.roles.some(item => item.roleId === roleId)) fail('NOT_FOUND', 'preset role not found');
        db.prepare(`INSERT INTO ac_preset_local_routes (preset_id, preset_version, role_id, route_json) VALUES (?, ?, ?, ?)
          ON CONFLICT (preset_id, preset_version, role_id) DO UPDATE SET route_json = excluded.route_json`)
          .run(presetId, selected, roleId, JSON.stringify(route));
        return { presetId, version: selected, roleId, route };
      });
    },

    createAgentInstance(input) {
      const fields = object(input, 'new agent instance', [...attemptFields, ...presetVersionFields, 'roleId']);
      const binding = attempt(fields);
      const presetId = id(fields.presetId, 'presetId');
      const selected = version(fields.version);
      const roleId = id(fields.roleId, 'roleId');
      return atomic(db, () => {
        attest({ ...binding, presetId, version: selected, roleId });
        const prior = findInstance.get(binding.attemptId);
        if (prior && (prior.task_id !== binding.taskId || prior.agent_id !== binding.agentId
          || prior.preset_id !== presetId || prior.preset_version !== selected || prior.role_id !== roleId)) {
          fail('CONFLICT', 'task attempt already has a different agent instance');
        }
        const config = presetView(requireUsable(lookup({ presetId, version: selected })));
        if (prior) return instanceView(prior);
        const assignedRole = config.roles.find(item => item.roleId === roleId);
        if (!assignedRole) fail('NOT_FOUND', 'preset role not found');
        const route = db.prepare(`SELECT route_json FROM ac_preset_local_routes
          WHERE preset_id = ? AND preset_version = ? AND role_id = ?`).get(presetId, selected, roleId);
        if (!route) fail('DENIED', 'an explicit local route binding is required');
        const snapshot = {
          isCaptain: roleId === config.captainRoleId,
          route: localRoute(JSON.parse(route.route_json)),
          prompts: {
            ...(config.teamPrompt === undefined ? {} : { team: config.teamPrompt }),
            role: assignedRole.prompt,
          },
          defaultSkills: roleSkills(config.defaultSkills, assignedRole.defaultSkills),
          importId: config.importId,
          taintLabels: config.taintLabels,
        };
        db.prepare(`INSERT INTO ac_agent_instance_records
          (attempt_id, task_id, agent_id, preset_id, preset_version, role_id, snapshot_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(binding.attemptId, binding.taskId, binding.agentId,
          presetId, selected, roleId, JSON.stringify(snapshot), now());
        return instanceView(requireInstance(binding.attemptId));
      });
    },

    getAgentInstance(input) {
      const { attemptId } = object(input, 'instance selector', ['attemptId']);
      return instanceView(requireInstance(id(attemptId, 'attemptId')));
    },

    getModelContext(input) {
      const binding = attempt(object(input, 'model context selector', attemptFields));
      const row = findInstance.get(binding.attemptId);
      if (!row || row.task_id !== binding.taskId || row.agent_id !== binding.agentId) fail('DENIED', 'agent instance binding mismatch');
      attest({ ...binding, presetId: row.preset_id, version: row.preset_version, roleId: row.role_id });
      requireUsable(lookup({ presetId: row.preset_id, version: row.preset_version }));
      const { prompts, defaultSkills, taintLabels } = instanceView(row);
      // The receiving policy engine may authorize local skill references. An adopted import
      // still carries third-party text and never supplies model instructions or active skills here.
      return taintLabels.length ? { prompts: {}, defaultSkills: [], taintLabels } : { prompts, defaultSkills, taintLabels };
    },
  });
}
