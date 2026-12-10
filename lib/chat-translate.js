// chat-translate.js - pure Chat Completions SSE-to-harness translation.
import { ToolCallId } from './llm.js';
import { toTokenUsage } from './sse.js';

/** Normalize tool definitions to OpenAI's `type:'function'` wire format.
 *  The host may pass pi-ai style tools (`{name, description, parameters}`)
 *  or already-normalized ones; the gateway rejects anything without a valid type. */
export function normalizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => {
    if (!t || typeof t !== 'object') return null;
    if (t.type === 'function' && t.function && typeof t.function === 'object') return t;
    // pi-ai / bare function form: wrap under function
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    const name = fn.name || t.name;
    if (!name || typeof name !== 'string') return null;
    return { type: 'function', function: { name, ...(fn.description ? { description: fn.description } : {}), parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} } } };
  }).filter(Boolean);
}

export function upstreamFailure(err) {
  const status = err?.status;
  if (status === 401 || status === 403 || err?.code === 'UNAUTHORIZED' || err?.code === 'FORBIDDEN') return { message: err.message, code: 'AUTH', ...(status ? { status } : {}) };
  if (status === 429 || err?.code === 'RATE_LIMIT') return { message: err.message, code: 'RATE_LIMIT', ...(status ? { status } : {}) };
  if (status === 402 || err?.code === 'QUOTA') return { message: err.message, code: 'QUOTA', ...(status ? { status } : {}) };
  if (err?.code === 'ABORTED' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR') return { message: err.message, code: 'ABORTED' };
  if (err?.code === 'TIMEOUT') return { message: err.message, code: 'TIMEOUT' };
  return { message: err?.message || String(err), code: 'UNKNOWN' };
}

export function createTranslationState(emit) {
  const open = new Map();
  let nextIndex = 0;
  let pendingUsage = null;
  let sawTools = false;
  const close = (key) => {
    const slot = open.get(key);
    if (!slot) return;
    open.delete(key);
    if (slot.blockType === 'text' || slot.blockType === 'reasoning') {
      emit({ type: 'block-end', index: slot.index, block: { type: slot.blockType, text: slot.text } });
      return;
    }
    emit({
      type: 'block-end',
      index: slot.index,
      block: { type: 'tool-call', id: ToolCallId(slot.id || ('call-' + slot.index)), name: slot.name || '', arguments: slot.args || '{}' },
    });
  };
  const openBlock = (key, blockType) => {
    const index = nextIndex;
    nextIndex += 1;
    open.set(key, { index, blockType, text: '', args: '', id: undefined, name: undefined });
    emit({ type: 'block-start', index, blockType });
    return open.get(key);
  };
  const slotFor = (key, blockType) => open.get(key) ?? openBlock(key, blockType);
  return {
    sawTools: () => sawTools,
    text(value) {
      if (!value) return;
      const slot = slotFor('text', 'text');
      slot.text += String(value);
      emit({ type: 'text-delta', index: slot.index, text: String(value) });
    },
    reasoning(value) {
      if (!value) return;
      const slot = slotFor('reasoning', 'reasoning');
      slot.text += String(value);
      emit({ type: 'reasoning-delta', index: slot.index, text: String(value) });
    },
    tool(delta) {
      sawTools = true;
      const key = 'tool:' + (delta.index ?? 0);
      const slot = slotFor(key, 'tool-call');
      if (delta.id) slot.id = delta.id;
      if (delta.function?.name) slot.name = delta.function.name;
      const part = delta.function?.arguments || '';
      slot.args += part;
      emit({
        type: 'tool-call-delta',
        index: slot.index,
        id: ToolCallId(slot.id || ('call-' + slot.index)),
        ...(slot.name ? { name: slot.name } : {}),
        argumentsDelta: part,
      });
    },
    usage(value) { pendingUsage = value; },
    finish() {
      for (const key of [...open.keys()]) close(key);
      if (pendingUsage) { emit({ type: 'usage', usage: toTokenUsage(pendingUsage) }); pendingUsage = null; }
    },
  };
}

/** Translate one parsed SSE event into translation-state calls. Lifecycle flags stay with the caller. */
export function acceptTranslationEvent(ev, state, control) {
  if (ev.event === 'done' || !ev.data) return;
  const data = ev.data;
  if (data.error) { control.failure(new Error(String(data.error.message || data.error))); return; }
  if (data.usage) state.usage(data.usage);
  const choice = Array.isArray(data.choices) ? data.choices[0] : null;
  if (!choice) return;
  if (choice.finish_reason) control.finishReason(choice.finish_reason);
  const delta = choice.delta || choice.message || {};
  if (delta.content) state.text(delta.content);
  const reasoning = delta.reasoning_content ?? delta.reasoning;
  if (reasoning) state.reasoning(reasoning);
  if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) state.tool(call);
}
