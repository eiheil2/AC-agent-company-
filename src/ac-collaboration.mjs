import { createHash, randomUUID } from 'node:crypto';

export class CollaborationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CollaborationError';
    this.code = code;
  }
}
const fail = (code, message) => { throw new CollaborationError(code, message); };
const hidden = () => fail('UNAVAILABLE', 'Collaboration object is unavailable');
const ttl = 30 * 86_400_000;
const quarantine = new Set(['blocked', 'cross_agent_contamination', 'injection', 'injection_suspected', 'malicious',
  'prompt_injection', 'quarantined', 'restricted_security', 'security_sample', 'suspected_injection']);
const json = JSON.stringify;
const parse = JSON.parse;
const hash = obj => createHash('sha256').update(json(obj)).digest('hex');
const newId = kind => `${kind}_${randomUUID()}`;

export function migrateCollaboration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ac_collab_message (id TEXT PRIMARY KEY, project TEXT NOT NULL, expires INTEGER NOT NULL, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ac_collab_subscription (
      id TEXT PRIMARY KEY, project TEXT NOT NULL, task TEXT NOT NULL, owner TEXT NOT NULL, version INTEGER NOT NULL,
      enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), types TEXT NOT NULL, UNIQUE(project,task,owner)
    );
    CREATE INDEX IF NOT EXISTS ac_collab_sub_scope ON ac_collab_subscription(project,task,enabled);
    CREATE TABLE IF NOT EXISTS ac_collab_inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, message TEXT NOT NULL REFERENCES ac_collab_message(id),
      project TEXT NOT NULL, task TEXT NOT NULL, owner TEXT NOT NULL, subscription TEXT REFERENCES ac_collab_subscription(id),
      version INTEGER, delivered INTEGER NOT NULL, acknowledged INTEGER, UNIQUE(message,task,owner)
    );
    CREATE INDEX IF NOT EXISTS ac_collab_inbox_scope ON ac_collab_inbox(owner,task,project,seq);
    CREATE TABLE IF NOT EXISTS ac_collab_delegation (id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ac_collab_result (
      id TEXT PRIMARY KEY, delegation TEXT NOT NULL REFERENCES ac_collab_delegation(id), attempt TEXT NOT NULL,
      body TEXT NOT NULL, UNIQUE(delegation,attempt)
    );
    CREATE TABLE IF NOT EXISTS ac_collab_replay (
      owner TEXT NOT NULL, task TEXT NOT NULL, operation TEXT NOT NULL, key TEXT NOT NULL,
      digest TEXT NOT NULL, object_id TEXT NOT NULL, PRIMARY KEY(owner,task,operation,key)
    );
    CREATE TABLE IF NOT EXISTS ac_collab_audit (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL, owner TEXT NOT NULL,
      task TEXT NOT NULL, project TEXT NOT NULL, object_id TEXT NOT NULL, at INTEGER NOT NULL
    );
  `);
}

function fields(input, required, optional = []) {
  if (!input || typeof input !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(input))) fail('INVALID', 'Expected a plain object');
  const own = Object.getOwnPropertyDescriptors(input);
  for (const key of Reflect.ownKeys(own)) {
    if (![...required, ...optional].includes(key) || !own[key].enumerable || !Object.hasOwn(own[key], 'value')) fail('INVALID', 'Unexpected field or accessor');
  }
  if (required.some(key => !Object.hasOwn(own, key))) fail('INVALID', 'Missing field');
  return Object.assign(Object.create(null), Object.fromEntries(Object.entries(own).map(([key, descriptor]) => [key, descriptor.value])));
}
function list(input, size, normalize) {
  if (!Array.isArray(input) || input.length > size || Object.getPrototypeOf(input) !== Array.prototype || Reflect.ownKeys(input).length !== input.length + 1) fail('INVALID', 'Expected a bounded dense array');
  return Array.from({ length: input.length }, (_, i) => {
    const value = Object.getOwnPropertyDescriptor(input, i);
    if (!value?.enumerable || !Object.hasOwn(value, 'value')) fail('INVALID', 'Unexpected list item');
    return normalize(value.value);
  });
}
function id(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/.test(value)) fail('INVALID', 'Invalid identifier');
  return value;
}
function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID', 'Invalid integer');
  return value;
}
function enumOf(value, bounds) {
  if (!bounds.includes(value)) fail('INVALID', 'Invalid enumerated value');
  return value;
}
function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > max || !value.isWellFormed() || /[\x00-\x08\x0b-\x1f\x7f]/u.test(value)) fail('INVALID', 'Invalid bounded UTF-8 text');
  return value;
}
const sorted = input => [...new Set(input)].sort();
const ids = (input, max) => sorted(list(input, max, id));
const actorOf = value => {
  const { principal_id, task_id } = fields(value, ['principal_id', 'task_id']);
  return { principal_id: id(principal_id), task_id: id(task_id) };
};
const same = (left, right) => left.principal_id === right.principal_id && left.task_id === right.task_id;
const labels = (input = []) => sorted(list(input, 64, label => {
  if (typeof label !== 'string' || !/^[a-z][a-z0-9_:-]{0,63}$/.test(label)) fail('INVALID', 'Invalid taint label');
  return label;
}));
function taint(...sets) {
  const union = sorted(sets.flat());
  if (union.length > 64) fail('TAINT_LIMIT', 'Taint union exceeds the bound');
  return union;
}
function ref(value, kind) {
  const data = fields(value, ['kind', 'id', 'version', 'sha256']);
  if (data.kind !== kind || typeof data.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(data.sha256)) fail('INVALID', 'Expected an exact typed reference');
  return { kind, id: id(data.id), version: integer(data.version, 1), sha256: data.sha256 };
}
const refs = (input, kind) => list(input ?? [], 16, item => ref(item, kind));
const maybeRef = (input, kind) => input === undefined ? null : ref(input, kind);
const refType = (key, kind) => value => ({ [key]: ref(fields(value, [key])[key], kind) });
const payloadSchema = {
  task_help_request: value => ({ topic: enumOf(fields(value, ['topic']).topic, ['requirements', 'implementation', 'testing', 'review', 'recovery', 'other']) }),
  delegation_offer: refType('delegation_ref', 'delegation'),
  meeting_notice: refType('meeting_ref', 'meeting'),
  decision_notice: refType('decision_ref', 'decision'),
  artifact_notice: refType('artifact_ref', 'artifact'),
  review_request(value) {
    const data = fields(value, ['review_ref', 'check']);
    return { review_ref: ref(data.review_ref, 'review'), check: enumOf(data.check, ['implementation', 'security', 'evidence', 'acceptance']) };
  },
  review_result(value) {
    const data = fields(value, ['review_ref', 'decision']);
    return { review_ref: ref(data.review_ref, 'review'), decision: enumOf(data.decision, ['approve', 'request_changes', 'reject']) };
  },
  security_notice(value) {
    const data = fields(value, ['category', 'severity']);
    return { category: enumOf(data.category, ['permission_denied', 'taint_isolated', 'record_revoked', 'external_action_unknown']), severity: enumOf(data.severity, ['info', 'warning', 'critical']) };
  },
};
const messageTypes = Object.keys(payloadSchema);
const directOnly = ['delegation_offer', 'security_notice'];
function messageRequest(value) {
  const data = fields(value, ['project_id', 'task_id', 'message_type', 'payload', 'recipient_scope', 'expires_at', 'idempotency_key'],
    ['artifact_refs', 'memory_refs', 'correlation_id', 'causation_id', 'taint_labels']);
  const type = enumOf(data.message_type, messageTypes);
  const scope = fields(data.recipient_scope, ['kind'], ['recipients']);
  const kind = enumOf(scope.kind, ['direct', 'subscribers']);
  const recipients = kind === 'direct' ? list(scope.recipients, 16, actorOf) : [];
  if ((kind === 'direct' && !recipients.length) || (kind === 'subscribers' && (Object.hasOwn(scope, 'recipients') || directOnly.includes(type))) ||
      new Set(recipients.map(json)).size !== recipients.length) fail('INVALID', 'Invalid recipient scope');
  if (type === 'security_notice' && ['artifact_refs', 'memory_refs', 'taint_labels', 'correlation_id', 'causation_id'].some(key => Object.hasOwn(data, key))) {
    fail('INVALID', 'Security notices admit only redacted categories and severity');
  }
  return {
    schema_version: 1, project_id: id(data.project_id), task_id: id(data.task_id), message_type: type, payload: payloadSchema[type](data.payload),
    recipient_scope: { kind, recipients }, expires_at: integer(data.expires_at, 1), idempotency_key: id(data.idempotency_key),
    artifact_refs: refs(data.artifact_refs, 'artifact'), memory_refs: refs(data.memory_refs, 'memory'), taint_labels: labels(data.taint_labels),
    correlation_id: data.correlation_id === undefined ? null : id(data.correlation_id), causation_id: data.causation_id === undefined ? null : id(data.causation_id),
  };
}
function delegationRequest(value) {
  const data = fields(value, ['project_id', 'child', 'objective', 'acceptance_ref', 'capability_ceiling', 'memory_mode', 'allowed_tool_scopes',
    'dependency_revision', 'required_gates', 'budget', 'deadline', 'idempotency_key'],
    ['non_goals', 'constraints', 'input_artifact_refs', 'authorized_memory_view_ref', 'taint_labels']);
  const mode = enumOf(data.memory_mode, ['normal', 'read_only', 'no_memory', 'isolated']);
  if (mode === 'no_memory' && Object.hasOwn(data, 'authorized_memory_view_ref')) fail('INVALID', 'Memory disabled by delegation mode');
  const budget = fields(data.budget, ['max_tokens', 'max_wall_ms', 'max_cost_micros']);
  return {
    package_version: 1, project_id: id(data.project_id), child: actorOf(data.child), objective: text(data.objective, 4096),
    non_goals: list(data.non_goals ?? [], 12, part => text(part, 512)), constraints: list(data.constraints ?? [], 12, part => text(part, 512)),
    acceptance_ref: ref(data.acceptance_ref, 'acceptance'), input_artifact_refs: refs(data.input_artifact_refs, 'artifact'),
    authorized_memory_view_ref: maybeRef(data.authorized_memory_view_ref, 'memory_view'), capability_ceiling: ids(data.capability_ceiling, 32),
    memory_mode: mode, allowed_tool_scopes: ids(data.allowed_tool_scopes, 32), dependency_revision: integer(data.dependency_revision, 1),
    required_gates: ids(data.required_gates, 16), budget: { max_tokens: integer(budget.max_tokens, 0), max_wall_ms: integer(budget.max_wall_ms, 0), max_cost_micros: integer(budget.max_cost_micros, 0) },
    deadline: integer(data.deadline, 1), idempotency_key: id(data.idempotency_key), taint_labels: labels(data.taint_labels),
  };
}
function resultRequest(value) {
  const data = fields(value, ['delegation_id', 'child_task_revision', 'attempt_id', 'outcome', 'bounded_summary', 'idempotency_key'],
    ['artifact_refs', 'test_evidence_refs', 'unresolved_items', 'action_receipt_refs', 'memory_candidate_refs', 'actual_usage_ref', 'taint_labels']);
  return {
    package_version: 1, delegation_id: id(data.delegation_id), child_task_revision: integer(data.child_task_revision, 1), attempt_id: id(data.attempt_id),
    outcome: enumOf(data.outcome, ['completed', 'failed', 'blocked', 'cancelled', 'partial', 'unknown']), bounded_summary: text(data.bounded_summary, 2048),
    artifact_refs: refs(data.artifact_refs, 'artifact'), test_evidence_refs: refs(data.test_evidence_refs, 'test_evidence'),
    unresolved_items: list(data.unresolved_items ?? [], 8, part => text(part, 256)), action_receipt_refs: refs(data.action_receipt_refs, 'action_receipt'),
    memory_candidate_refs: refs(data.memory_candidate_refs, 'memory_candidate'), actual_usage_ref: maybeRef(data.actual_usage_ref, 'usage'),
    idempotency_key: id(data.idempotency_key), taint_labels: labels(data.taint_labels),
  };
}

const deny = () => false;
const untrusted = ['untrusted_collaboration'];
const canConceal = error => error instanceof CollaborationError && error.code === 'UNAVAILABLE';
const gateInput = value => structuredClone(value);

/** Callers supply the authenticated identity. Hooks perform synchronous, side-effect-free checks. */
export function createCollaborationService(db, options = {}) {
  const { authorize = deny, inspectReference = deny, verifyDelegation = deny, verifyResult = deny, clock = Date.now } = options;
  if ([authorize, inspectReference, verifyDelegation, verifyResult, clock].some(hook => typeof hook !== 'function')) {
    fail('INVALID', 'Collaboration hooks must be functions');
  }
  migrateCollaboration(db);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const now = () => integer(clock(), 0, Number.MAX_SAFE_INTEGER - ttl);
  function transaction(work) {
    const savepoint = `collab_${randomUUID().replaceAll('-', '')}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
      const value = work();
      db.exec(`RELEASE ${savepoint}`);
      return value;
    } catch (error) {
      db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    }
  }
  function policy(action, actor, target) {
    if (authorize(gateInput({ action, actor, target })) !== true) hidden();
  }
  function audit(action, actor, project, object, timestamp) {
    run('INSERT INTO ac_collab_audit(action,owner,task,project,object_id,at) VALUES(?,?,?,?,?,?)', action, actor.principal_id, actor.task_id, project, object, timestamp);
  }
  function replay(actor, operation, request) {
    const row = get('SELECT digest,object_id FROM ac_collab_replay WHERE owner=? AND task=? AND operation=? AND key=?', actor.principal_id, actor.task_id, operation, request.idempotency_key);
    if (row && row.digest !== hash(request)) fail('CONFLICT', 'Idempotency key is already bound to a different request');
    return row?.object_id;
  }
  function remember(actor, operation, request, key) {
    run('INSERT INTO ac_collab_replay VALUES(?,?,?,?,?,?)', actor.principal_id, actor.task_id, operation, request.idempotency_key, hash(request), key);
  }
  function sharedTaint(sender, recipient, ...sets) {
    const union = taint(...sets);
    if (sender.principal_id !== recipient.principal_id && union.some(label => quarantine.has(label))) hidden();
    return union;
  }
  function document(query, key) {
    const row = get(query, key);
    if (!row) hidden();
    return parse(row.body);
  }
  const storedMessage = key => document('SELECT body FROM ac_collab_message WHERE id=?', key);
  const storedDelegation = key => document('SELECT body FROM ac_collab_delegation WHERE id=?', key);
  const storedResult = key => document('SELECT body FROM ac_collab_result WHERE id=?', key);
  const subscription = key => get('SELECT * FROM ac_collab_subscription WHERE id=?', key);
  const inbox = (actor, key) => get('SELECT * FROM ac_collab_inbox WHERE message=? AND owner=? AND task=?', key, actor.principal_id, actor.task_id);
  const description = row => ({ subscription_id: row.id, project_id: row.project, task_id: row.task, owner_id: row.owner,
    version: row.version, enabled: Boolean(row.enabled), message_types: parse(row.types) });
  const scope = item => ({ project_id: item.project_id, task_id: item.task_id ?? item.child_task_id });
  const messageTarget = (message, recipient, labels = message.taint_labels) => ({ ...scope(message), message_id: message.message_id,
    message_type: message.message_type, sender: message.sender, recipient, recipient_kind: message.recipient_scope.kind, taint_labels: labels });
  const delegationTarget = (contract, labels = contract.taint_labels) => ({ ...scope(contract), delegation_id: contract.delegation_id,
    parent: contract.parent, child: contract.child, taint_labels: labels });
  const resultTarget = (contract, packet, labels = packet.taint_labels) => ({ ...delegationTarget(contract, labels), result_id: packet.result_id,
    attempt_id: packet.attempt_id, child_task_revision: packet.child_task_revision });
  const delegationRef = contract => ({ kind: 'delegation', id: contract.delegation_id, version: contract.package_version, sha256: hash(contract) });
  const delegationRefs = contract => [contract.acceptance_ref, ...contract.input_artifact_refs, contract.authorized_memory_view_ref];
  const resultRefs = packet => [...packet.artifact_refs, ...packet.test_evidence_refs, ...packet.action_receipt_refs, ...packet.memory_candidate_refs, packet.actual_usage_ref];
  const messageRefs = message => [...message.artifact_refs, ...message.memory_refs, ...Object.values(message.payload).filter(item => typeof item === 'object')];

  function inspect(actor, action, item, references) {
    return taint(...references.filter(Boolean).map(reference => {
      if (reference.kind === 'delegation') {
        const contract = storedDelegation(reference.id);
        if (json(delegationRef(contract)) !== json(reference) || contract.project_id !== item.project_id || contract.parent_task_id !== item.task_id) hidden();
        return currentDelegation(actor, contract).taint_labels;
      }
      const evidence = inspectReference(gateInput({ actor, action, ...scope(item), ref: reference }));
      if (evidence?.allowed !== true || !Array.isArray(evidence.taint_labels)) hidden();
      return labels(evidence.taint_labels);
    }));
  }
  function attestDelegation(actor, operation, delegation) {
    if (verifyDelegation(gateInput({ actor, operation, delegation })) !== true) hidden();
  }
  function attestResult(actor, operation, delegation, result) {
    if (verifyResult(gateInput({ actor, operation, delegation, result })) !== true) hidden();
  }
  function view(record) {
    const { idempotency_key: _key, ...publicRecord } = record;
    return { ...publicRecord, content_is_untrusted_data: true };
  }
  function currentDelegation(actor, contract) {
    if (!same(actor, contract.parent) && !same(actor, contract.child)) hidden();
    attestDelegation(actor, 'read', contract);
    policy('delegation_read', actor, delegationTarget(contract));
    const observed = sharedTaint(contract.parent, contract.child, contract.taint_labels, inspect(actor, 'delegation_read', contract, delegationRefs(contract)));
    if (json(observed) !== json(contract.taint_labels)) policy('delegation_read', actor, delegationTarget(contract, observed));
    return view({ ...contract, taint_labels: observed, reference: delegationRef(contract) });
  }
  function currentResult(actor, packet) {
    const contract = currentDelegation(actor, storedDelegation(packet.delegation_id));
    attestResult(actor, 'read', contract, packet);
    policy('result_read', actor, resultTarget(contract, packet));
    const observed = sharedTaint(contract.child, contract.parent, contract.taint_labels, packet.taint_labels, inspect(actor, 'result_read', contract, resultRefs(packet)));
    if (json(observed) !== json(packet.taint_labels)) policy('result_read', actor, resultTarget(contract, packet, observed));
    return { project: contract.project_id, packet: view({ ...packet, taint_labels: observed }) };
  }
  function requireSubscription(actor, row, type, version) {
    if (!row?.enabled || row.version !== version || !parse(row.types).includes(type)) hidden();
    policy('subscription_receive', actor, description(row));
  }
  function lineage(actor, message, at, depth) {
    if (message.causation_id === null) return [];
    const cause = storedMessage(message.causation_id);
    if (cause.project_id !== message.project_id || cause.correlation_id !== message.correlation_id) hidden();
    return currentMessage(actor, cause, at, depth + 1).taint_labels;
  }
  function currentMessage(actor, message, at, depth = 0, inboxOnly = false) {
    if (message.expires_at <= at || depth > 8) hidden();
    const entry = inbox(actor, message.message_id);
    if (!same(actor, message.sender) || inboxOnly) {
      if (!entry) hidden();
      if (entry.subscription !== null) requireSubscription(actor, subscription(entry.subscription), message.message_type, entry.version);
    }
    policy('message_read', actor, messageTarget(message, actor));
    const observed = sharedTaint(message.sender, actor, message.taint_labels, inspect(actor, 'message_read', message, messageRefs(message)), lineage(actor, message, at, depth));
    if (json(observed) !== json(message.taint_labels)) policy('message_read', actor, messageTarget(message, actor, observed));
    const { recipient_scope: { kind }, ...body } = message;
    return view({ ...body, recipient_kind: kind, taint_labels: observed, inbox: entry ? {
      inbox_id: entry.id, first_delivered_at: entry.delivered, acknowledged_at: entry.acknowledged,
    } : null });
  }

  return Object.freeze({
    setSubscription(identity, input) {
      const actor = actorOf(identity);
      const data = fields(input, ['project_id', 'expected_version', 'message_types']);
      const project = id(data.project_id);
      const expected = integer(data.expected_version, 0);
      const types = sorted(list(data.message_types, messageTypes.length, type => enumOf(type, messageTypes)));
      if (!types.length || types.some(type => directOnly.includes(type))) fail('INVALID', 'Invalid subscription message types');
      return transaction(() => {
        const old = get('SELECT * FROM ac_collab_subscription WHERE project=? AND task=? AND owner=?', project, actor.task_id, actor.principal_id);
        const row = { id: old?.id ?? newId('subscription'), project, task: actor.task_id, owner: actor.principal_id,
          version: (old?.version ?? 0) + 1, enabled: 1, types: json(types) };
        policy('subscription_write', actor, description(row));
        if ((old?.version ?? 0) !== expected) fail('CONFLICT', 'Subscription version changed');
        run(`INSERT INTO ac_collab_subscription VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE
          SET version=excluded.version, enabled=1, types=excluded.types`, row.id, project, row.task, row.owner, row.version, 1, row.types);
        audit('subscription_set', actor, project, row.id, now());
        return description(row);
      });
    },
    disableSubscription(identity, input) {
      const actor = actorOf(identity);
      const data = fields(input, ['subscription_id', 'expected_version']);
      const key = id(data.subscription_id);
      const expected = integer(data.expected_version, 1);
      return transaction(() => {
        const row = subscription(key);
        if (!row || row.owner !== actor.principal_id || row.task !== actor.task_id) hidden();
        policy('subscription_write', actor, description(row));
        if (row.version !== expected || !row.enabled) fail('CONFLICT', 'Subscription version changed');
        run('UPDATE ac_collab_subscription SET enabled=0,version=version+1 WHERE id=?', key);
        audit('subscription_disabled', actor, row.project, key, now());
        return description(subscription(key));
      });
    },
    sendMessage(identity, input) {
      const actor = actorOf(identity);
      const request = messageRequest(input);
      return transaction(() => {
        const at = now();
        const message = { ...request, sender: actor, message_id: newId('message'), created_at: at };
        policy('message_send', actor, messageTarget(message, null));
        const previous = replay(actor, 'message', request);
        if (previous) return { message_id: previous, created_at: currentMessage(actor, storedMessage(previous), at).created_at };
        integer(message.expires_at, at + 1, at + ttl);
        const direct = message.recipient_scope.kind === 'direct';
        if (message.message_type === 'delegation_offer') {
          const contract = storedDelegation(message.payload.delegation_ref.id);
          const recipients = message.recipient_scope.recipients;
          if (!same(actor, contract.parent) || recipients.length !== 1 || !same(recipients[0], contract.child)) hidden();
        }
        message.taint_labels = taint(untrusted, message.taint_labels, inspect(actor, 'message_send', message, messageRefs(message)), lineage(actor, message, at, 0));
        policy('message_send', actor, messageTarget(message, null));
        let candidates = message.recipient_scope.recipients.map(recipient => ({ recipient, row: null }));
        if (!direct) {
          const rows = db.prepare(`SELECT * FROM ac_collab_subscription WHERE project=? AND task=? AND enabled=1 AND owner<>?
            AND EXISTS(SELECT 1 FROM json_each(types) WHERE value=?) ORDER BY id LIMIT 65`).all(message.project_id, message.task_id, actor.principal_id, message.message_type);
          if (rows.length > 64) fail('RECIPIENT_LIMIT', 'Subscription fanout exceeds the bound');
          candidates = rows.map(row => ({ recipient: { principal_id: row.owner, task_id: row.task }, row }));
        }
        const deliveries = [];
        for (const { recipient, row } of candidates) {
          try {
            if (row) requireSubscription(recipient, row, message.message_type, row.version);
            policy('message_deliver', recipient, messageTarget(message, recipient));
            const observed = sharedTaint(actor, recipient, message.taint_labels, inspect(recipient, 'message_deliver', message, messageRefs(message)), lineage(recipient, message, at, 0));
            policy('message_deliver', recipient, messageTarget(message, recipient, observed));
            deliveries.push({ recipient, row, observed });
          } catch (error) {
            if (direct || !canConceal(error)) throw error;
          }
        }
        message.taint_labels = taint(message.taint_labels, ...deliveries.map(entry => entry.observed));
        policy('message_send', actor, messageTarget(message, null));
        run('INSERT INTO ac_collab_message VALUES(?,?,?,?)', message.message_id, message.project_id, message.expires_at, json(message));
        for (const { recipient, row } of deliveries) {
          sharedTaint(actor, recipient, message.taint_labels);
          policy('message_deliver', recipient, messageTarget(message, recipient));
          run(`INSERT INTO ac_collab_inbox(id,message,project,task,owner,subscription,version,delivered) VALUES(?,?,?,?,?,?,?,?)`,
            newId('inbox'), message.message_id, message.project_id, recipient.task_id, recipient.principal_id, row?.id ?? null, row?.version ?? null, at);
          audit('message_delivered', recipient, message.project_id, message.message_id, at);
        }
        remember(actor, 'message', request, message.message_id);
        audit('message_sent', actor, message.project_id, message.message_id, at);
        return { message_id: message.message_id, created_at: at };
      });
    },
    getMessage(identity, input) {
      const actor = actorOf(identity);
      const key = id(fields(input, ['message_id']).message_id);
      return transaction(() => {
        const at = now();
        const message = currentMessage(actor, storedMessage(key), at);
        audit('message_read', actor, message.project_id, key, at);
        return message;
      });
    },
    listInbox(identity, input) {
      const actor = actorOf(identity);
      const data = fields(input, ['project_id'], ['after_message_id', 'limit']);
      const project = id(data.project_id);
      const limit = integer(data.limit ?? 25, 1, 100);
      return transaction(() => {
        const at = now();
        policy('inbox_list', actor, { project_id: project, task_id: actor.task_id });
        let sequence = 0;
        if (data.after_message_id !== undefined) {
          const after = id(data.after_message_id);
          const cursor = inbox(actor, after);
          if (!cursor || cursor.project !== project) hidden();
          currentMessage(actor, storedMessage(after), at, 0, true);
          sequence = cursor.seq;
        }
        const query = db.prepare(`SELECT m.body FROM ac_collab_inbox i JOIN ac_collab_message m ON m.id=i.message
          WHERE i.owner=? AND i.task=? AND i.project=? AND i.seq>? AND m.expires>? ORDER BY i.seq`);
        const items = [];
        for (const row of query.iterate(actor.principal_id, actor.task_id, project, sequence, at)) {
          try {
            items.push(currentMessage(actor, parse(row.body), at, 0, true));
            if (items.length > limit) break;
          } catch (error) { if (!canConceal(error)) throw error; }
        }
        const next = items.length > limit ? items[limit - 1].message_id : null;
        if (next) items.pop();
        for (const message of items) audit('inbox_item_read', actor, project, message.message_id, at);
        return { items, next_after_message_id: next };
      });
    },
    acknowledge(identity, input) {
      const actor = actorOf(identity);
      const key = id(fields(input, ['message_id']).message_id);
      return transaction(() => {
        const at = now();
        const body = storedMessage(key);
        const message = currentMessage(actor, body, at, 0, true);
        policy('message_acknowledge', actor, messageTarget(body, actor, message.taint_labels));
        if (message.inbox.acknowledged_at === null) {
          run('UPDATE ac_collab_inbox SET acknowledged=? WHERE id=?', at, message.inbox.inbox_id);
          audit('message_acknowledged', actor, message.project_id, key, at);
        }
        return { message_id: key, acknowledged_at: message.inbox.acknowledged_at ?? at };
      });
    },
    createDelegation(identity, input) {
      const actor = actorOf(identity);
      const request = delegationRequest(input);
      if (actor.task_id === request.child.task_id) fail('INVALID', 'Parent and child tasks must differ');
      return transaction(() => {
        const at = now();
        const contract = { ...request, parent: actor, parent_task_id: actor.task_id, child_task_id: request.child.task_id,
          delegation_id: newId('delegation'), created_at: at };
        policy('delegation_create', actor, delegationTarget(contract));
        const previous = replay(actor, 'delegation', request);
        if (previous) return currentDelegation(actor, storedDelegation(previous));
        integer(contract.deadline, at + 1, at + ttl);
        attestDelegation(actor, 'create', contract);
        attestDelegation(contract.child, 'deliver', contract);
        policy('delegation_deliver', contract.child, delegationTarget(contract));
        contract.taint_labels = sharedTaint(actor, contract.child, untrusted, contract.taint_labels,
          inspect(actor, 'delegation_create', contract, delegationRefs(contract)), inspect(contract.child, 'delegation_deliver', contract, delegationRefs(contract)));
        policy('delegation_create', actor, delegationTarget(contract));
        policy('delegation_deliver', contract.child, delegationTarget(contract));
        run('INSERT INTO ac_collab_delegation VALUES(?,?)', contract.delegation_id, json(contract));
        remember(actor, 'delegation', request, contract.delegation_id);
        audit('delegation_created', actor, contract.project_id, contract.delegation_id, at);
        audit('delegation_delivered', contract.child, contract.project_id, contract.delegation_id, at);
        return view({ ...contract, reference: delegationRef(contract) });
      });
    },
    getDelegation(identity, input) {
      const actor = actorOf(identity);
      const key = id(fields(input, ['delegation_id']).delegation_id);
      return transaction(() => {
        const contract = currentDelegation(actor, storedDelegation(key));
        audit('delegation_read', actor, contract.project_id, key, now());
        return contract;
      });
    },
    submitResult(identity, input) {
      const actor = actorOf(identity);
      const request = resultRequest(input);
      return transaction(() => {
        const at = now();
        const stored = storedDelegation(request.delegation_id);
        if (!same(actor, stored.child)) hidden();
        const contract = currentDelegation(actor, stored);
        const packet = { ...request, result_id: newId('result'), child_task_id: actor.task_id, created_at: at };
        policy('result_submit', actor, resultTarget(contract, packet));
        const previous = replay(actor, 'result', request);
        if (previous) return currentResult(actor, storedResult(previous)).packet;
        if (contract.deadline <= at) fail('EXPIRED', 'Delegation deadline has passed');
        if (['read_only', 'no_memory'].includes(contract.memory_mode) && packet.memory_candidate_refs.length) fail('INVALID', 'This mode excludes memory candidates');
        attestResult(actor, 'submit', contract, packet);
        attestResult(contract.parent, 'deliver', contract, packet);
        policy('result_deliver', contract.parent, resultTarget(contract, packet));
        const parent = currentDelegation(contract.parent, stored);
        packet.taint_labels = sharedTaint(actor, contract.parent, untrusted, contract.taint_labels, parent.taint_labels, packet.taint_labels,
          inspect(actor, 'result_submit', contract, resultRefs(packet)), inspect(contract.parent, 'result_deliver', contract, resultRefs(packet)));
        policy('result_submit', actor, resultTarget(contract, packet));
        policy('result_deliver', contract.parent, resultTarget(contract, packet));
        if (get('SELECT 1 FROM ac_collab_result WHERE delegation=? AND attempt=?', packet.delegation_id, packet.attempt_id)) {
          fail('CONFLICT', 'Attempt already has a result for this delegation');
        }
        run('INSERT INTO ac_collab_result VALUES(?,?,?,?)', packet.result_id, packet.delegation_id, packet.attempt_id, json(packet));
        remember(actor, 'result', request, packet.result_id);
        audit('result_submitted', actor, contract.project_id, packet.result_id, at);
        audit('result_delivered', contract.parent, contract.project_id, packet.result_id, at);
        return view(packet);
      });
    },
    listResults(identity, input) {
      const actor = actorOf(identity);
      const data = fields(input, ['delegation_id'], ['after_result_id', 'limit']);
      const key = id(data.delegation_id);
      const limit = integer(data.limit ?? 25, 1, 100);
      return transaction(() => {
        const contract = currentDelegation(actor, storedDelegation(key));
        let sequence = 0;
        if (data.after_result_id !== undefined) {
          const after = id(data.after_result_id);
          const cursor = get('SELECT rowid,body FROM ac_collab_result WHERE delegation=? AND id=?', key, after);
          if (!cursor) hidden();
          currentResult(actor, parse(cursor.body));
          sequence = cursor.rowid;
        }
        const query = db.prepare('SELECT body FROM ac_collab_result WHERE delegation=? AND rowid>? ORDER BY rowid');
        const items = [];
        for (const row of query.iterate(key, sequence)) {
          try {
            items.push(currentResult(actor, parse(row.body)).packet);
            if (items.length > limit) break;
          } catch (error) {
            if (!canConceal(error)) throw error;
          }
        }
        const next = items.length > limit ? items[limit - 1].result_id : null;
        if (next) items.pop();
        const at = now();
        for (const packet of items) audit('result_read', actor, contract.project_id, packet.result_id, at);
        return { items, next_after_result_id: next };
      });
    },
    getResult(identity, input) {
      const actor = actorOf(identity);
      const key = id(fields(input, ['result_id']).result_id);
      return transaction(() => {
        const { project, packet } = currentResult(actor, storedResult(key));
        audit('result_read', actor, project, key, now());
        return packet;
      });
    },
  });
}
