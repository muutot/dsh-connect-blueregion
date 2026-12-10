// adapter.js - OpenAI-compatible LlmAdapter with API-key pool rotation.
import { LlmAdapter, LlmError } from './llm.js';
import { createSseParser, finishReasonFor } from './sse.js';
import { normalizeTools, upstreamFailure, createTranslationState, acceptTranslationEvent } from './chat-translate.js';
import { toOpenAiMessages } from './messages.js';
import { toNumber } from './util.js';

export { upstreamFailure };

const CATALOG_TTL_MS = 60 * 60 * 1000;

async function* readBody(body, state = {}) {
  if (!body) return;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const decode = (value) => decoder.decode(typeof value === 'string' ? encoder.encode(value) : value, { stream: true });
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    state.reader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        yield decode(value);
      }
      yield decoder.decode();
    } finally {
      state.reader = null;
    }
    return;
  }
  for await (const chunk of body) yield decode(chunk);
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
    const queue = [];
    const bodyState = {};
    let wake = null;
    let done = false;
    let reading = false;
    const enqueue = (chunk) => {
      queue.push(chunk);
      if (wake) { const resolve = wake; wake = null; resolve(); }
    };
    const readAll = async () => {
      if (reading) return;
      reading = true;
      try {
        for await (const raw of readBody(response.body, bodyState)) {
          if (options.signal?.aborted) { failed = new LlmError('blueregion: 请求已取消', 'ABORTED'); break; }
          for (const ev of parser.push(raw)) accept(ev);
        }
        if (!options.signal?.aborted) for (const ev of parser.flush()) accept(ev);
      } catch (err) {
        failed = err;
      } finally {
        try { bodyState.reader?.cancel?.(); } catch {}
        response.__blueregionCleanup?.();
        state.finish();
        done = true;
        if (wake) { const resolve = wake; wake = null; resolve(); }
      }
    };
    const take = async () => {
      for (;;) {
        if (queue.length) return queue.shift();
        if (done) return null;
        if (!reading) readAll();
        await new Promise((resolve) => { wake = resolve; });
      }
    };
    const parser = createSseParser();
    const state = createTranslationState(enqueue);
    let finishRaw = 'stop';
    let failed = null;
    const accept = (ev) => acceptTranslationEvent(ev, state, {
      failure: (err) => { failed = err; },
      finishReason: (raw) => { finishRaw = raw; },
    });
    try {
      for (;;) {
        const chunk = await take();
        if (!chunk) break;
        yield chunk;
      }
    } finally {
      if (!done) {
        done = true;
        try { bodyState.reader?.cancel?.(); } catch {}
        response.__blueregionCleanup?.();
        if (wake) { const resolve = wake; wake = null; resolve(); }
      }
    }
    if (failed) {
      yield { type: 'finish', reason: { kind: 'error', failure: upstreamFailure(failed) } };
      return;
    }
    let reason = finishReasonFor(finishRaw);
    if (reason.kind === 'stop' && state.sawTools()) reason = { kind: 'tool-calls' };
    yield { type: 'finish', reason };
  }
}
