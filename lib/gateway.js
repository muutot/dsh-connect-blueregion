// gateway.js - authenticated HTTP client for the BlueRegion gateway.
import { gatewayRoot, openAiBase } from './util.js';

export class GatewayError extends Error {
  constructor(code, message, status = null, retryAfterMs = undefined) {
    super(message);
    this.name = 'GatewayError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

function retryAfterMsOf(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const until = Date.parse(raw);
  return Number.isFinite(until) ? Math.max(0, until - Date.now()) : undefined;
}

export class GatewayClient {
  constructor({ baseUrl, timeoutMs = 60000, fetchImpl = globalThis.fetch } = {}) {
    this.baseUrl = gatewayRoot(baseUrl);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl;
  }
  get root() { return this.baseUrl; }
  get chatBase() { return openAiBase(this.baseUrl); }
  headers(apiKey, extra = {}) {
    return { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json', ...extra };
  }
  async request(path, { apiKey, method = 'GET', body, params, signal, headers } = {}) {
    let url;
    try {
      url = new URL(this.baseUrl + path);
      if (params) for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    } catch (err) {
      throw new GatewayError('BAD_URL', '网关地址非法：' + (err?.message ?? err));
    }
    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => timeoutCtrl.abort(), this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutCtrl.signal]) : timeoutCtrl.signal;
    let resp;
    try {
      resp = await this.fetchImpl(url.toString(), {
        method,
        headers: this.headers(apiKey, headers),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: combined,
      });
    } catch (err) {
      const externalAborted = !!signal?.aborted;
      const timeoutAborted = !!timeoutCtrl.signal.aborted;
      clearTimeout(timer);
      if (signal?.aborted || (combined.aborted && !timeoutCtrl.signal.aborted)) throw new GatewayError('ABORTED', '请求已取消');
      if (timeoutCtrl.signal.aborted) throw new GatewayError('TIMEOUT', '请求超时');
      throw new GatewayError('NETWORK', '网络失败：' + (err?.message ?? err));
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(timer);
    };
    resp.__blueregionCleanup = cleanup;
    if (!resp.ok) {
      cleanup();
      const retryAfterMs = retryAfterMsOf(resp.headers);
      const status = resp.status;
      const code = status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 429 ? 'RATE_LIMIT' : status === 402 ? 'QUOTA' : status >= 500 ? 'PROVIDER_ERROR' : 'HTTP';
      let detail = '';
      try {
        const text = await resp.text();
        const parsed = text ? JSON.parse(text) : null;
        detail = String(parsed?.error?.message || parsed?.message || '').slice(0, 300);
      } catch {}
      throw new GatewayError(code, detail || ('网关返回 HTTP ' + status), status, retryAfterMs);
    }
    return resp;
  }
  async getJson(path, options) {
    const resp = await this.request(path, options);
    try {
      const text = await resp.text();
      let body;
      try { body = text ? JSON.parse(text) : null; } catch { body = null; }
      if (!body || typeof body !== 'object') throw new GatewayError('BAD_RESPONSE', '响应不是合法 JSON');
      return body;
    } finally {
      resp.__blueregionCleanup?.();
    }
  }
  async chat(body, { apiKey, signal } = {}) {
    return this.request('/v1/chat/completions', { apiKey, method: 'POST', body, signal });
  }
  async models({ apiKey, signal } = {}) {
    return this.getJson('/v1/models', { apiKey, signal });
  }
  async withKey(pool, task, { attempts, label = 'request', before } = {}) {
    const total = pool.status().total;
    const max = Math.max(1, Math.min(attempts || total || 1, total || 1));
    const tried = [];
    let lastError;
    let attemptsLeft = max;
    while (attemptsLeft > 0) {
      let account;
      try { account = pool.pick(tried); } catch { break; }
      tried.push(account.id);
      try {
        if (before && (await before(account)) === 'skip') continue;
        const result = await task(account.apiKey, account);
        pool.reportSuccess(account);
        return { result, account };
      } catch (err) {
        lastError = err;
        const retryable = ['UNAUTHORIZED', 'FORBIDDEN', 'RATE_LIMIT', 'QUOTA', 'PROVIDER_ERROR'].includes(err?.code);
        if (retryable) {
          attemptsLeft -= 1;
          pool.reportFailure(account, err.status, err.retryAfterMs);
          pool.logger.warn?.('[blueregion] ' + label + ' 使用 ' + account.id + ' 失败（' + err.code + '），切换到下一个 Key');
        } else {
          attemptsLeft = 0;
        }
      }
    }
    if (lastError) throw lastError;
    throw new GatewayError('NO_KEY', '账号池没有可用 Key');
  }
}