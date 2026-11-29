import { fail, hash } from './core.mjs';

function budgetInt(value, field, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) {
    fail('ERR_CONTEXT_BUDGET_UNAVAILABLE', `A trusted integer ${field} is required`);
  }
  return value;
}

function freezeJson(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
  if (typeof value !== 'object' || ancestors.has(value)
      || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)) {
    fail('ERR_CONTEXT_REQUEST_INVALID', 'The final model request must be lossless JSON');
  }
  ancestors.add(value);
  for (const item of Object.values(value)) freezeJson(item, ancestors);
  ancestors.delete(value);
  return Object.freeze(value);
}

function checkToolPairs(messages) {
  const seen = new Set();
  const pending = new Set();
  for (const message of messages) {
    if (message.role === 'tool') {
      if (message.content.some(block => block?.type === 'tool-call') || message.source?.kind !== 'tool' || !pending.delete(message.source.callId)) {
        fail('ERR_CONTEXT_TOOL_PAIR_INVALID', 'Tool result has no pending call in the final request');
      }
    } else {
      if (pending.size) fail('ERR_CONTEXT_TOOL_PAIR_INVALID', 'Tool results must precede the next message');
      for (const block of message.content) {
        if (block?.type !== 'tool-call') continue;
        if (message.role !== 'assistant' || typeof block.id !== 'string' || !block.id || seen.has(block.id)) {
          fail('ERR_CONTEXT_TOOL_PAIR_INVALID', 'Tool call identity is missing or duplicated');
        }
        seen.add(block.id);
        pending.add(block.id);
      }
    }
  }
  if (pending.size) fail('ERR_CONTEXT_TOOL_PAIR_INVALID', 'The final request contains an unresolved tool call');
}

/** Called by a trusted Host immediately before invoking a model on a checkpoint view. */
export function dispatchCheckedContext({ request, measure, pins, groups, revalidate, dispatch, signal }) {
  signal?.throwIfAborted();
  if (typeof measure !== 'function' || typeof dispatch !== 'function' || typeof revalidate !== 'function') {
    fail('ERR_CONTEXT_BUDGET_UNAVAILABLE', 'Trusted model measurement, authorization and dispatch are required');
  }
  const outbound = freezeJson(structuredClone(request));
  if (!outbound?.provider || !outbound.model || !Array.isArray(outbound.messages) || !Array.isArray(outbound.tools)
      || outbound.messages.some(message => !message || !Array.isArray(message.content))) {
    fail('ERR_CONTEXT_REQUEST_INVALID', 'The final model request must include its route, messages and tool definitions');
  }
  checkToolPairs(outbound.messages);
  for (const group of groups) {
    if (group?.group_state !== 'complete' || group.pending_approvals?.length || group.pending_tool_intents?.length
        || group.unresolved_actions?.length || group.unresolved_side_effects?.length
        || (group.approval_state && !['approved', 'not_required'].includes(group.approval_state))
        || (group.side_effect_state && !['settled', 'none'].includes(group.side_effect_state))) {
      fail('ERR_CONTEXT_TOOL_PAIR_INVALID', 'The checkpoint has an unresolved tool group or action');
    }
  }
  const messagesById = new Map();
  for (const message of outbound.messages) {
    if (message.id === undefined) continue;
    if (messagesById.has(message.id)) fail('ERR_CONTEXT_REQUEST_INVALID', 'Duplicate message identity');
    messagesById.set(message.id, message);
  }
  for (const pin of pins) {
    const message = messagesById.get(pin?.message_id);
    if (!message || typeof pin.message_hash !== 'string' || pin.message_hash !== hash(message)) {
      fail('ERR_CONTEXT_PIN_CHANGED', 'A pinned message is missing or has changed');
    }
  }
  const budget = measure(outbound);
  const input = budgetInt(budget?.input_tokens, 'serialized input token count');
  const limit = budgetInt(budget?.context_window, 'context window', 1);
  const output = budgetInt(outbound.maxTokens, 'request output limit', 1);
  const reserve = budgetInt(budget?.safety_tokens, 'safety reserve');
  if (input > limit - output - reserve) {
    fail('ERR_CONTEXT_BUDGET_EXCEEDED', 'The final model request and output reserve exceed the context window');
  }
  if (revalidate() !== true) fail('DENIED', 'Context authorization was not confirmed at dispatch');
  signal?.throwIfAborted();
  return dispatch(outbound, signal);
}
