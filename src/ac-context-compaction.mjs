import { hash } from './core.mjs';

const error = (code, message) => Object.assign(new Error(message), { code });
const requireFn = (fn, field) => {
  if (typeof fn !== 'function') throw error('INVALID_COMPACTION', `${field} must be a trusted hook`);
};
const count = (measure, messages) => {
  const result = measure(messages);
  if (!Number.isSafeInteger(result) || result < 0) throw error('CONTEXT_BUDGET_UNAVAILABLE', 'Measured token count is unavailable');
  return result;
};

function exactMessageIndex(messages) {
  if (!Array.isArray(messages) || messages.length > 512) throw error('INVALID_COMPACTION', 'Expected bounded context messages');
  const byId = new Map();
  for (const message of messages) {
    if (!message || typeof message.id !== 'string' || !message.id || byId.has(message.id)) {
      throw error('INVALID_COMPACTION', 'Message identities must be unique');
    }
    byId.set(message.id, hash(message));
  }
  return byId;
}

function preserve(messages, required) {
  const after = exactMessageIndex(messages);
  const expected = [...required.entries()];
  let position = 0;
  for (const id of after.keys()) {
    if (!required.has(id)) continue;
    const entry = expected[position++];
    if (entry?.[0] !== id || entry[1] !== after.get(id)) throw error('CONTEXT_PROTECTED_CHANGED', 'A protected message was changed or moved');
  }
  if (position !== required.size) throw error('CONTEXT_PROTECTED_CHANGED', 'A protected message was omitted');
}

/** Prepare a new context candidate. The caller owns its active reference and the final checked send. */
export async function prepareCompactedContext({ store, actor, checkpointId, checkpointFields, messages, protectedMessageIds = [],
  budgetTokens, measure, attestInput, planCleanup, compress, verifySummary, signal }) {
  requireFn(measure, 'measure');
  requireFn(attestInput, 'attestInput');
  requireFn(planCleanup, 'planCleanup');
  if (!Number.isSafeInteger(budgetTokens) || budgetTokens <= 0 || !Array.isArray(protectedMessageIds)) {
    throw error('INVALID_COMPACTION', 'A measured budget and protected message IDs are required');
  }
  signal?.throwIfAborted();
  const input = structuredClone(messages);
  const originals = exactMessageIndex(input);
  const before = store.rebuildCanonicalContext(actor, { context_checkpoint_id: checkpointId });
  const checkInput = checkpoint => checkpoint.execution_verified === true && checkpoint.context_hash &&
    attestInput({ actor, checkpointId, checkpointHash: checkpoint.context_hash, messages: structuredClone(input) }) === true;
  if (!checkInput(before)) throw error('CHECKPOINT_UNVERIFIED', 'Input context checkpoint is not verified');
  const pinned = new Set([...(checkpointFields.pinned_items ?? []).map(item => item.message_id), ...protectedMessageIds]);
  if ([...pinned].some(id => !originals.has(id))) throw error('CONTEXT_PROTECTED_CHANGED', 'Pinned message is absent from input');
  const required = new Map([...originals].filter(([id]) => pinned.has(id)));
  const initialTokens = count(measure, input);
  function recheckInput() {
    const current = store.rebuildCanonicalContext(actor, { context_checkpoint_id: checkpointId });
    if (current.context_hash !== before.context_hash || !checkInput(current)) {
      throw error('CHECKPOINT_STALE', 'Input checkpoint changed before materialization');
    }
  }
  const fallback = () => {
    recheckInput();
    return { status: 'fallback', checkpointId, checkpointHash: before.context_hash, messages: structuredClone(input), tokens: initialTokens, sendEligible: false };
  };
  if (initialTokens <= budgetTokens) return { ...fallback(), status: 'within_budget' };
  const cleanup = planCleanup({ messages: structuredClone(input), budgetTokens });
  if (!cleanup || !Array.isArray(cleanup.messages) || !Array.isArray(cleanup.omitted)) throw error('INVALID_COMPACTION', 'Cleanup plan is invalid');
  const cleaned = structuredClone(cleanup.messages);
  const cleanedIndex = exactMessageIndex(cleaned);
  preserve(cleaned, new Map([...originals].filter(([id]) => cleanedIndex.has(id))));
  if ([...cleanedIndex.keys()].some(id => !originals.has(id))) throw error('INVALID_COMPACTION', 'Cleanup cannot add messages');
  preserve(cleaned, required);
  const remaining = count(measure, cleaned);
  let output = cleaned;
  let phase = 'post_cleanup';
  let provenance = [];
  if (remaining > budgetTokens) {
    if (typeof compress !== 'function' || typeof verifySummary !== 'function') return fallback();
    signal?.throwIfAborted();
    try {
      const generated = await compress({ messages: structuredClone(cleaned), budgetTokens, signal });
      signal?.throwIfAborted();
      if (!generated?.modelVersion || typeof generated.modelVersion !== 'string' || generated.modelVersion.length > 128 ||
          verifySummary({ input: structuredClone(cleaned), output: generated.messages, checkpointHash: before.context_hash }) !== true) return fallback();
      output = structuredClone(generated.messages);
      preserve(output, required);
      for (const message of output) {
        const priorHash = originals.get(message.id);
        if (priorHash ? priorHash !== hash(message) : message.role !== 'user' || message.content_is_untrusted_data !== true ||
          !Array.isArray(message.content) || message.content.some(item => item?.type !== 'text' || typeof item.text !== 'string')) {
          return fallback();
        }
      }
      if (count(measure, output) > budgetTokens) return fallback();
      phase = 'post_compact';
      provenance = [{ source_checkpoint_id: checkpointId, source_hash: before.context_hash,
        generator: generated.modelVersion, output_hash: hash(output) }];
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      return { ...fallback(), failure: cause?.code ?? 'COMPACTION_FAILED' };
    }
  }
  signal?.throwIfAborted();
  recheckInput();
  const context = store.createCanonicalContextCheckpoint(actor, {
    ...checkpointFields,
    checkpoint_kind: phase,
    parent_context_checkpoint_id: checkpointId,
    retained_items: output.map(message => ({ message_id: message.id, message_hash: hash(message) })),
    omitted_or_masked_items: cleanup.omitted,
    summary_provenance: provenance,
    taint: [...new Set([...(checkpointFields.taint ?? []), ...(phase === 'post_compact' ? ['untrusted:model-summary'] : [])])],
  });
  const verified = store.rebuildCanonicalContext(actor, { context_checkpoint_id: context.context_checkpoint_id });
  if (verified.context_hash !== context.context_hash || verified.execution_verified !== true) {
    throw error('CHECKPOINT_UNVERIFIED', 'Output context could not be verified');
  }
  return { status: phase, checkpointId: context.context_checkpoint_id, checkpointHash: context.context_hash,
    messages: output, tokens: count(measure, output), sendEligible: false };
}
