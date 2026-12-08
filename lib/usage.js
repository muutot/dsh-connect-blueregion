// usage.js - per-key usage query + aggregation (reuses BlueRegionUsage /v1/usage/*).
import { maskKey, toNumber, abbrev } from './util.js';

const WINDOWS = new Set(['today', 'week', 'month']);

function normalizeWindow(w) { return WINDOWS.has(w) ? w : 'today'; }

function finite(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function normalizeUsage(summary, byModel) {
  const rows = Array.isArray(byModel?.data) ? byModel.data : Array.isArray(byModel?.rows) ? byModel.rows : Array.isArray(byModel) ? byModel : [];
  const models = rows.filter((r) => r && typeof r === 'object').map((r) => ({
    model: String(r.model || r.name || r.id || ''),
    totalTokens: finite(r.total_tokens ?? r.totalTokens),
    inputTokens: finite(r.req_tokens ?? r.inputTokens),
    cachedTokens: finite(r.cached_tokens ?? r.cachedTokens),
    outputTokens: finite(r.rsp_tokens ?? r.outputTokens),
    requestCount: finite(r.request_count ?? r.requestCount),
    credit: r.credit === null || r.credit === undefined ? null : finite(r.credit),
    creditBreakdown: r.credit_breakdown && typeof r.credit_breakdown === 'object' ? {
      input: finite(r.credit_breakdown.input),
      cached: finite(r.credit_breakdown.cached),
      output: finite(r.credit_breakdown.output),
    } : null,
  })).sort((a, b) => b.totalTokens - a.totalTokens);
  let credit = 0;
  let creditRows = 0;
  for (const row of models) if (row.credit !== null) { credit += row.credit; creditRows += 1; }
  // Gateway wraps the numbers under `data` (summary.data.{req_tokens,...}).
  const sum = summary?.data && typeof summary.data === 'object' ? summary.data : summary;
  const hit = sum?.cache_hit_rate ?? sum?.cacheHitRate;
  return {
    totalTokens: finite(sum?.total_tokens ?? sum?.totalTokens),
    inputTokens: finite(sum?.req_tokens ?? sum?.inputTokens),
    outputTokens: finite(sum?.rsp_tokens ?? sum?.outputTokens),
    cachedTokens: finite(sum?.cached_tokens ?? sum?.cachedTokens),
    cacheHitRate: hit === null || hit === undefined ? null : finite(hit),
    requestCount: finite(sum?.request_count ?? sum?.requestCount),
    credit: creditRows ? credit : null,
    creditRows,
    models,
  };
}

/** Read one account's own usage; never rotate here — usage is per-key by design. */
export async function fetchUsageForAccount(gateway, account, window, { signal, includeDaily = false } = {}) {
  const w = normalizeWindow(window);
  const opts = { apiKey: account.apiKey, signal };
  const [summary, byModel] = await Promise.all([
    gateway.getJson('/v1/usage/summary', { ...opts, params: { window: w } }),
    gateway.getJson('/v1/usage/by-model', { ...opts, params: { window: w } }),
  ]);
  const usage = normalizeUsage(summary, byModel);
  if (includeDaily) {
    try {
      usage.dailyCredit = await gateway.getJson('/v1/usage/daily-credit', { ...opts, params: { days: 14 } });
    } catch (err) {
      if (err?.status !== 404) usage.dailyCreditError = err?.message || String(err);
    }
  }
  return usage;
}

/** Aggregate usage across every enabled key, keeping per-key attribution. */
export async function aggregateUsage(gateway, pool, window, options = {}) {
  const w = normalizeWindow(window);
  const accounts = pool.accounts.filter((a) => a.enabled);
  const results = [];
  for (const account of accounts) {
    try {
      const usage = await fetchUsageForAccount(gateway, account, w, options);
      results.push({ id: account.id, label: account.label, key: maskKey(account.apiKey), ok: true, usage });
    } catch (err) {
      results.push({
        id: account.id, label: account.label, key: maskKey(account.apiKey), ok: false,
        error: { code: err?.code || 'ERROR', message: err?.message || String(err), status: err?.status ?? null },
      });
    }
  }
  const ok = results.filter((r) => r.ok);
  const totals = {
    totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, requestCount: 0,
    credit: 0, creditComplete: ok.length > 0,
  };
  const modelMap = new Map();
  for (const row of ok) {
    const u = row.usage;
    totals.totalTokens += u.totalTokens;
    totals.inputTokens += u.inputTokens;
    totals.outputTokens += u.outputTokens;
    totals.cachedTokens += u.cachedTokens;
    totals.requestCount += u.requestCount;
    if (u.credit === null) totals.creditComplete = false; else totals.credit += u.credit;
    for (const m of u.models) {
      const prev = modelMap.get(m.model) || { model: m.model, totalTokens: 0, requestCount: 0, credit: 0, hasCredit: true };
      prev.totalTokens += m.totalTokens;
      prev.requestCount += m.requestCount;
      if (m.credit === null) prev.hasCredit = false; else prev.credit += m.credit;
      modelMap.set(m.model, prev);
    }
  }
  if (!totals.creditComplete) totals.credit = null;
  return {
    window: w,
    generatedAt: Date.now(),
    accounts: results,
    totals,
    models: [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens).map((m) => ({ ...m, credit: m.hasCredit ? m.credit : null, hasCredit: undefined })),
    available: ok.length,
    failed: results.length - ok.length,
  };
}

function bar(value, limit, width = 12) {
  if (!limit || !Number.isFinite(value)) return '--';
  const filled = Math.max(0, Math.min(width, Math.round((value / limit) * width)));
  return '█'.repeat(filled) + '░'.repeat(width - filled) + ' ' + ((value / limit) * 100).toFixed(0) + '%';
}

export function formatUsage(report, limits = {}) {
  const t = report.totals;
  const lines = [
    '蓝区火山网关用量 · ' + report.window + '（账号池 ' + report.available + '/' + report.accounts.length + ' 可用）',
    abbrev(t.totalTokens) + ' tokens · 请求 ' + t.requestCount + ' · 缓存 ' + t.cachedTokens + ' tokens',
  ];
  if (t.credit !== null) {
    lines.push('Credit ' + t.credit.toFixed(2));
    for (const [label, key] of [['日', 'daily'], ['周', 'weekly'], ['月', 'monthly']]) {
      const limit = toNumber(limits[key + 'CreditLimit']);
      if (limit > 0 && report.window === (key === 'daily' ? 'today' : key)) lines.push('  ' + label + ' ' + bar(t.credit, limit));
    }
  } else {
    lines.push('Credit --（服务端未下发行级 credit）');
  }
  lines.push('');
  for (const row of report.accounts) {
    lines.push((row.ok ? '✓ ' : '✗ ') + row.key + (row.label ? ' ' + row.label : '') + (row.ok
      ? '  ' + abbrev(row.usage.totalTokens) + ' tokens' + (row.usage.credit !== null ? ' / ' + row.usage.credit.toFixed(2) + ' credit' : '')
      : '  ' + row.error.code + ': ' + row.error.message));
  }
  if (report.models.length) {
    lines.push('');
    lines.push('Top 模型：');
    for (const m of report.models.slice(0, 5)) lines.push('  · ' + m.model + '  ' + abbrev(m.totalTokens));
  }
  return lines.join('\n');
}
