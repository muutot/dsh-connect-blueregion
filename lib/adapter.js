// adapter.js - OpenAI-compatible LlmAdapter with API-key pool rotation.
import { LlmAdapter, LlmError, ToolCallId } from './llm.js';
import { createSseParser, toTokenUsage, finishReasonFor } from './sse.js';
import { toOpenAiMessages } from './messages.js';
import { toNumber } from './util.js';

const CATALOG_TTL_MS = 60 * 60 * 1000;

/** Normalize tool definitions to OpenAI's `type:'function'` wire format.
 *  The host may pass pi-ai style tools (`{name, description, parameters}`)
 *  or already-normalized ones; the gateway rejects anything without a valid type. */
function normalizeTools(tools) {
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
  if (err?.code === 'ABORTED') return { message: err.message, code: 'ABORTED' };
  if (err?.code === 'TIMEOUT') return { message: err.message, code: 'TIMEOUT' };
  return { message: err?.message || String(err), code: 'UNKNOWN' };
}

function createTranslationState(emit) {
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
    for (const other of [...open.keys()]) if (other !== key) close(other);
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

async function* readBody(body) {
  if (!body) return;
  const decoder = new TextDecoder();
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
    yield decoder.decode();
    return;
  }
  for await (const chunk of body) yield decoder.decode(chunk, { stream: true });
}

export class BlueregionAdapter extends LlmAdapter {
  constructor({ gateway, pool, logger, displayName = '蓝区火山网关', catalogTtlMs = CATALOG_TTL_MS, quotaGuard, modelStore, defaultContextWindow = 131072 } = {}) {
    super();
    this.gateway = gateway;
    this.pool = pool;
    this.quotaGuard = quotaGuard;
    this.modelStore = modelStore;
    this.defaultContextWindow = defaultContextWindow;
    this.logger = logger || console;
    this.displayName = displayName;
    this.catalogTtlMs = catalogTtlMs;
    this.catalogs = new Map();
    this.loading = null;
  }

  providerInfo(provider) { return { id: provider, name: this.displayName }; }
  providerRetryPolicy() { return undefined; }

  invalidateCatalog() { this.catalogs.clear(); }

  /** Before each key is used: drop it when a daily/weekly/monthly limit is reached. */
  keyBefore() {
    if (!this.quotaGuard) return undefined;
    return async (account) => (await this.quotaGuard.apply(account)) ? 'skip' : null;
  }

  async listModels(provider) {
    const cached = this.catalogs.get(provider);
    if (cached?.models?.length && Date.now() - cached.at < this.catalogTtlMs) return cached.models;
    if (this.loading) return this.loading;
    this.loading = (async () => {
      const { result } = await this.gateway.withKey(this.pool, (key) => this.gateway.models({ apiKey: key }), { label: 'models', before: this.keyBefore() });
      const rows = Array.isArray(result?.data) ? result.data : [];
      if (this.modelStore) this.modelStore.sync(rows);
      const visible = rows.filter((r) => r && (r.id || r.name) && (!this.modelStore || this.modelStore.isVisible(String(r.id || r.name))));
      const models = visible.map((r) => {
        const id = String(r.id || r.name);
        const rawCredit = r.credit === null || r.credit === undefined ? (this.modelStore?.creditOf(id) ?? null) : toNumber(r.credit);
        const credit = rawCredit === null ? null : rawCredit;
        const name = String(r.name || id) + (credit === null ? '' : ' · ' + credit + 'x');
        const caps = this.modelStore ? this.modelStore.capabilitiesOf(id) : { supportsImages: false, efforts: [] };
        const supportsImages = Boolean(caps.supportsImages || r.vision || r.supports_vision);
        const efforts = Array.isArray(caps.efforts) ? caps.efforts.filter((e) => ['minimal','low','medium','high','xhigh','max'].includes(e)) : [];
        return {
          provider,
          id,
          name,
          ...(credit === null ? {} : { description: 'Credit ' + credit + 'x' }),
          ...(!credit && r.description ? { description: String(r.description) } : {}),
          supportsImages,
          inputModalities: supportsImages ? ['text', 'image'] : ['text'],
          ...(efforts.length ? { reasoning: { supportedEfforts: efforts, canDisableThinking: false } } : {}),
          raw: { ...r, credit },
        };
      });
      this.catalogs.set(provider, { models, at: Date.now() });
      return models;
    })().finally(() => { this.loading = null; });
    return this.loading;
  }

  async entryFor(provider, requested, signal) {
    const models = await this.listModels(provider);
    const want = String(requested || '').trim().toLowerCase();
    const entry = !want || want === 'auto' || want === 'default' ? models[0]
      : models.find((m) => m.id.toLowerCase() === want) || models.find((m) => String(m.raw?.name || '').toLowerCase() === want) || models.find((m) => m.name.toLowerCase().includes(want));
    if (!entry) throw new LlmError('blueregion: 模型 ' + requested + ' 不在目录中；可用 /blueregion-models 查看', 'MODEL_NOT_FOUND');
    if (signal?.aborted) throw new LlmError('blueregion: 请求已取消', 'ABORTED');
    return entry;
  }

  async resolveModel(provider, model, signal) {
    const entry = await this.entryFor(provider, model, signal);
    // The gateway catalog has no context field, but the host refuses model
    // switches (context compaction) until resolveModel declares a capacity.
    const ctx = toNumber(entry.raw?.context_length || entry.raw?.context_window_tokens)
      || toNumber(this.modelStore?.contextWindowOf?.(entry.id))
      || this.defaultContextWindow;
    return {
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.inputModalities,
      ...(entry.description ? { description: entry.description } : {}),
      ...(ctx > 0 ? { context: { contextWindow: ctx } } : {}),
    };
  }

  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal);
    return { model: resolved, stream: (options) => this.streamPrepared(options, provider, model) };
  }

  async *stream(options) {
    for await (const chunk of this.streamPrepared(options, options.provider, options.model)) yield chunk;
  }

  async *streamPrepared(options, provider, requested) {
    const entry = await this.entryFor(provider, requested, options.signal);
    const messages = toOpenAiMessages(options.messages ?? [], options.system);
    const tools = normalizeTools(options.tools);
    const body = {
      model: entry.id,
      messages,
      stream: true,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
      ...(tools.length ? { tools, tool_choice: options.toolChoice ?? 'auto' } : {}),
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
    };
    let response;
    try {
      const outcome = await this.gateway.withKey(this.pool, (key) => this.gateway.chat(body, { apiKey: key, signal: options.signal }), { label: 'chat', before: this.keyBefore() });
      response = outcome.result;
    } catch (err) {
      const failure = upstreamFailure(err);
      yield { type: 'finish', reason: failure.code === 'ABORTED' ? { kind: 'aborted', failure } : { kind: 'error', failure } };
      return;
    }
    const emitted = [];
    const parser = createSseParser();
    const state = createTranslationState((chunk) => emitted.push(chunk));
    let finishRaw = 'stop';
    let failed = null;
    const accept = (ev) => {
      if (ev.event === 'done' || !ev.data) return;
      const data = ev.data;
      if (data.error) { failed = new LlmError(String(data.error.message || data.error), 'UPSTREAM_ERROR'); return; }
      if (data.usage) state.usage(data.usage);
      const choice = Array.isArray(data.choices) ? data.choices[0] : null;
      if (!choice) return;
      if (choice.finish_reason) finishRaw = choice.finish_reason;
      const delta = choice.delta || choice.message || {};
      if (delta.content) state.text(delta.content);
      const reasoning = delta.reasoning_content ?? delta.reasoning;
      if (reasoning) state.reasoning(reasoning);
      if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) state.tool(call);
    };
    try {
      for await (const raw of readBody(response.body)) for (const ev of parser.push(raw)) accept(ev);
      for (const ev of parser.flush()) accept(ev);
      state.finish();
    } catch (err) {
      state.finish();
      failed = err;
    }
    yield* emitted;
    if (failed) {
      yield { type: 'finish', reason: { kind: 'error', failure: upstreamFailure(failed) } };
      return;
    }
    let reason = finishReasonFor(finishRaw);
    if (reason.kind === 'stop' && state.sawTools()) reason = { kind: 'tool-calls' };
    yield { type: 'finish', reason };
  }
}
