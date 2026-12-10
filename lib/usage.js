// usage.js - per-key usage query + aggregation (reuses BlueRegionUsage /v1/usage/*).
import { maskKey, toNumber, abbrev } from './util.js';

const WINDOWS = new Set(['today', 'week', 'month']);

function normalizeWindow(w) { return WINDOWS.has(w) ? w : 'today'; }

function finite(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function cloneUsage(usage) {
  return { ...usage, models: Array.isArray(usage.models) ? usage.models.map((m) => ({ ...m })) : [] };
}

function projectUsageFromAnchor(anchorWindow, anchorToday, currentToday) {
  if (!anchorWindow || !anchorToday || !currentToday) return null;
  const out = cloneUsage(anchorWindow);
  const keys = ['totalTokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'requestCount'];
  for (const key of keys) {
    const base = Number(anchorWindow[key]) || 0;
    const oldDay = Number(anchorToday[key]) || 0;
    const newDay = Number(currentToday[key]) || 0;
    out[key] = Math.max(base, base - oldDay + newDay);
  }
  if (Number.isFinite(anchorWindow.credit) && Number.isFinite(anchorToday.credit) && Number.isFinite(currentToday.credit)) {
    out.credit = Math.max(anchorWindow.credit, anchorWindow.credit - anchorToday.credit + currentToday.credit);
  } else {
    out.credit = null;
  }
  out.generatedAt = Date.now();
  out.projected = true;
  return out;
}

function usageFromHighWater(highWater) {
  if (!highWater || !Number.isFinite(highWater.credit)) return null;
  return {
    totalTokens: Number.isFinite(highWater.totalTokens) ? highWater.totalTokens : 0,
    inputTokens: Number.isFinite(highWater.inputTokens) ? highWater.inputTokens : 0,
    outputTokens: Number.isFinite(highWater.outputTokens) ? highWater.outputTokens : 0,
    cachedTokens: Number.isFinite(highWater.cachedTokens) ? highWater.cachedTokens : 0,
    cacheHitRate: null,
    requestCount: Number.isFinite(highWater.requestCount) ? highWater.requestCount : 0,
    credit: highWater.credit,
    creditRows: 1,
    models: [],
  };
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
export function aggregateUsageFromAnchors(pool, window, currentTodayReport, now = Date.now()) {
  const w = normalizeWindow(window);
  if (w === 'today') return currentTodayReport;
  const currentByAccount = new Map((currentTodayReport.accounts || []).map((r) => [r.id, r]));
  const results = (pool.accounts.filter((a) => a.enabled)).map((account) => {
    const current = currentByAccount.get(account.id);
    const anchor = typeof pool.usageAnchorFor === 'function' ? pool.usageAnchorFor(account, w, now) : null;
    if (!anchor || !current?.ok || !current.usage) {
      return { id: account.id, label: account.label, key: maskKey(account.apiKey), ok: false, error: { code: 'NO_ANCHOR', message: 'no same-window usage anchor' }, fallback: false };
    }
    const usage = projectUsageFromAnchor(anchor.window, anchor.today, current.usage);
    if (!usage) return { id: account.id, label: account.label, key: maskKey(account.apiKey), ok: false, error: { code: 'BAD_ANCHOR', message: 'invalid usage anchor' } };
    return { id: account.id, label: account.label, key: maskKey(account.apiKey), ok: true, usage, projected: true, rawCreditComplete: usage.credit !== null };
  });
  const ok = results.filter((r) => r.ok);
  const totals = { totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, requestCount: 0, credit: 0, creditComplete: ok.length > 0 && ok.every((r) => r.rawCreditComplete !== false) };
  const modelMap = new Map();
  for (const row of ok) {
    const u = row.usage;
    totals.totalTokens += u.totalTokens || 0;
    totals.inputTokens += u.inputTokens || 0;
    totals.outputTokens += u.outputTokens || 0;
    totals.cachedTokens += u.cachedTokens || 0;
    totals.requestCount += u.requestCount || 0;
    if (u.credit !== null && u.credit !== undefined) totals.credit += u.credit; else totals.creditComplete = false;
    for (const m of u.models || []) {
      const prev = modelMap.get(m.model) || { model: m.model, totalTokens: 0, requestCount: 0, credit: 0, hasCredit: true };
      prev.totalTokens += m.totalTokens || 0;
      prev.requestCount += m.requestCount || 0;
      if (m.credit === null || m.credit === undefined) prev.hasCredit = false; else prev.credit += m.credit;
      modelMap.set(m.model, prev);
    }
  }
  if (!totals.creditComplete) totals.credit = null;
  return { window: w, generatedAt: Date.now(), accounts: results, totals, models: [...modelMap.values()].sort((a,b)=>b.totalTokens-a.totalTokens).map((m)=>({ ...m, credit: m.hasCredit ? m.credit : null, hasCredit: undefined })), available: ok.length, failed: results.length - ok.length, projected: true };
}

function isCompleteUsageReport(report, accounts) {
  if (!report || report.failed > 0) return false;
  const byId = new Map((report.accounts || []).map((row) => [row.id, row]));
  return accounts.every((account) => {
    const row = byId.get(account.id);
    return Boolean(row?.ok && row.usage);
  });
}

export async function buildUsageReport(gateway, pool, window, { now = Date.now(), dayReport = null, options = {}, scheduler = null } = {}) {
  const w = normalizeWindow(window);
  const day = dayReport || await aggregateUsage(gateway, pool, 'today', options);
  if (w === 'today') return day;
  const accounts = pool.accounts.filter((a) => a.enabled);
  const dayByAccount = new Map((day.accounts || []).map((row) => [row.id, row]));
  let needFull = false;
  for (const account of accounts) {
    const current = dayByAccount.get(account.id);
    const anchor = typeof pool.usageAnchorFor === 'function' ? pool.usageAnchorFor(account, w, now) : null;
    if (!anchor || !current?.ok || !current.usage) { needFull = true; break; }
  }
  const captureAnchors = (report, daySource = day) => {
    if (typeof pool.captureUsageAnchor !== 'function' || !report) return;
    for (const row of daySource.accounts || []) {
      const account = pool.accounts.find((a) => a.id === row.id);
      if (!account || !row.ok || !row.usage) continue;
      const target = (report.accounts || []).find((r) => r.id === row.id);
      if (target?.ok && target.usage) pool.captureUsageAnchor(account, w, target.usage, row.usage, Date.now());
    }
  };
  const scheduleRebuild = (reason) => {
    if (!scheduler) return;
    const key = 'anchor:' + w + ':' + accounts.map((a) => a.id).join(',');
    scheduler.request(key, async () => {
      const retryDay = await aggregateUsage(gateway, pool, 'today', options);
      if (!isCompleteUsageReport(retryDay, accounts)) throw new Error('today retry incomplete');
      const retryReport = await aggregateUsage(gateway, pool, w, options);
      if (!isCompleteUsageReport(retryReport, accounts)) throw new Error('period retry incomplete');
      captureAnchors(retryReport, retryDay);
      return retryReport;
    }).catch(() => null);
  };
  if (!needFull) {
    const report = aggregateUsageFromAnchors(pool, w, day, now);
    return report;
  }
  try {
    const report = await aggregateUsage(gateway, pool, w, options);
    if (isCompleteUsageReport(report, accounts)) {
      captureAnchors(report, day);
      return report;
    }
    scheduleRebuild('incomplete');
    const fallback = aggregateUsageFromAnchors(pool, w, day, now);
    return { ...fallback, stale: true, retryScheduled: Boolean(scheduler), error: { message: 'period rebuild incomplete' } };
  } catch (err) {
    scheduleRebuild(err?.message || String(err));
    const report = aggregateUsageFromAnchors(pool, w, day, now);
    return { ...report, stale: true, retryScheduled: Boolean(scheduler), error: { message: err?.message || String(err) } };
  }
}

export async function aggregateUsage(gateway, pool, window, options = {}) {
  const now = Date.now();
  const w = normalizeWindow(window);
  const accounts = pool.accounts.filter((a) => a.enabled);
  const results = await Promise.all(accounts.map(async (account) => {
    try {
      const usage = await fetchUsageForAccount(gateway, account, w, options);
      const raw = {
        credit: usage.credit,
        totalTokens: usage.totalTokens,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cachedTokens: usage.cachedTokens,
        requestCount: usage.requestCount,
      };
      const highWater = typeof pool.observeUsage === 'function' ? pool.observeUsage(account, w, raw, now) : null;
      const useHighWater = highWater && highWater.resetAt === (typeof pool.highWaterFor === 'function' ? pool.highWaterFor(account, w, now)?.resetAt : null);
      if (useHighWater) {
        const scaledCredit = raw.credit > 0 && Number.isFinite(highWater.credit) ? highWater.credit / raw.credit : 1;
        const scaledTokens = raw.totalTokens > 0 && Number.isFinite(highWater.totalTokens) ? highWater.totalTokens / raw.totalTokens : 1;
        const scaledRequests = raw.requestCount > 0 && Number.isFinite(highWater.requestCount) ? highWater.requestCount / raw.requestCount : 1;
        usage.credit = Number.isFinite(highWater.credit) ? highWater.credit : usage.credit;
        usage.totalTokens = Number.isFinite(highWater.totalTokens) ? highWater.totalTokens : usage.totalTokens;
        usage.inputTokens = Number.isFinite(highWater.inputTokens) ? highWater.inputTokens : usage.inputTokens;
        usage.outputTokens = Number.isFinite(highWater.outputTokens) ? highWater.outputTokens : usage.outputTokens;
        usage.cachedTokens = Number.isFinite(highWater.cachedTokens) ? highWater.cachedTokens : usage.cachedTokens;
        usage.requestCount = Number.isFinite(highWater.requestCount) ? highWater.requestCount : usage.requestCount;
        if (Array.isArray(usage.models)) {
          for (const model of usage.models) {
            model.credit = Number.isFinite(model.credit) ? model.credit * scaledCredit : model.credit;
            model.totalTokens *= scaledTokens;
            model.requestCount *= scaledRequests;
          }
        }
      }
      return { id: account.id, label: account.label, key: maskKey(account.apiKey), ok: true, usage, rawCreditComplete: raw.credit !== null };
    } catch (err) {
      const highWater = typeof pool.highWaterFor === 'function' ? pool.highWaterFor(account, w, now) : null;
      const fallbackUsage = usageFromHighWater(highWater);
      return {
        id: account.id, label: account.label, key: maskKey(account.apiKey), ok: false,
        ...(fallbackUsage ? { usage: fallbackUsage, fallback: true, rawCreditComplete: true } : {}),
        error: { code: err?.code || 'ERROR', message: err?.message || String(err), status: err?.status ?? null },
      };
    }
  }));
  const ok = results.filter((r) => r.ok);
  const counted = results.filter((r) => r.ok || r.fallback);
  const totals = {
    totalTokens: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, requestCount: 0,
    credit: 0, creditComplete: counted.length > 0,
  };
  const modelMap = new Map();
  for (const row of counted) {
    const u = row.usage;
    totals.totalTokens += u.totalTokens;
    totals.inputTokens += u.inputTokens;
    totals.outputTokens += u.outputTokens;
    totals.cachedTokens += u.cachedTokens;
    totals.requestCount += u.requestCount;
    if (row.rawCreditComplete === false || u.credit === null) totals.creditComplete = false;
    if (u.credit !== null) totals.credit += u.credit;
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
