// pool.js - API-key account pool: persistent store, rotation, failure cooldown.
// Keys live in a 0600 JSON file under DSH_HOME, never in cordis.patch.yml logs.
import { mkdirSync, readFileSync, writeFileSync, renameSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { keyId, maskKey, toNumber } from './util.js';
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // gateway usage windows are UTC+8 calendar days

/** Next window reset instant in UTC+8 (day 00:00 / Monday 00:00 / 1st 00:00). */
export function windowResetMs(window, now = Date.now()) {
  const local = new Date(now + TZ_OFFSET_MS);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  const wd = local.getUTCDay();
  if (window === 'week') {
    const untilMonday = (wd + 6) % 7;
    return Date.UTC(y, m, d + 7 - untilMonday) - TZ_OFFSET_MS;
  }
  if (window === 'month') return Date.UTC(y, m + 1, 1) - TZ_OFFSET_MS;
  return Date.UTC(y, m, d + 1) - TZ_OFFSET_MS;
}

const USAGE_WINDOWS = new Set(['today', 'week', 'month']);
const USAGE_METRICS = ['credit', 'totalTokens', 'inputTokens', 'outputTokens', 'cachedTokens', 'requestCount'];
const SUMMARY_WINDOW_BY_KEY = { daily: 'today', weekly: 'week', monthly: 'month' };

function emptySummaryFloor() { return { daily: null, weekly: null, monthly: null }; }

function normalizeSeriesFloor(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [accountId, seriesMap] of Object.entries(raw)) {
    if (!seriesMap || typeof seriesMap !== 'object') continue;
    out[accountId] = {};
    for (const [series, buckets] of Object.entries(seriesMap)) {
      if (!buckets || typeof buckets !== 'object') continue;
      out[accountId][series] = {};
      for (const [bucket, value] of Object.entries(buckets)) {
        const n = Number(value);
        if (Number.isFinite(n)) out[accountId][series][bucket] = n;
      }
    }
  }
  return out;
}

function normalizeSummaryFloor(raw) {
  const result = emptySummaryFloor();
  if (!raw || typeof raw !== 'object') return result;
  for (const key of Object.keys(SUMMARY_WINDOW_BY_KEY)) {
    const row = raw[key];
    if (!row || typeof row !== 'object') continue;
    const resetAt = toNumber(row.resetAt);
    const credit = Number(row.credit);
    if (!resetAt || !Number.isFinite(credit)) continue;
    result[key] = { resetAt, credit, updatedAt: toNumber(row.updatedAt) };
  }
  return result;
}

function emptyUsageHighWater() { return { today: null, week: null, month: null }; }

function normalizeUsageHighWater(raw) {
  const result = emptyUsageHighWater();
  if (!raw || typeof raw !== 'object') return result;
  for (const window of USAGE_WINDOWS) {
    const row = raw[window];
    if (!row || typeof row !== 'object') continue;
    const resetAt = toNumber(row.resetAt);
    if (!resetAt) continue;
    const entry = { resetAt, updatedAt: toNumber(row.updatedAt) };
    for (const metric of USAGE_METRICS) {
      const value = Number(row[metric]);
      if (Number.isFinite(value)) entry[metric] = value;
    }
    result[window] = entry;
  }
  return result;
}

function finiteMetric(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function normalizeUsageSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const snapshot = { at: toNumber(raw.at), resetAt: toNumber(raw.resetAt), dayResetAt: toNumber(raw.dayResetAt) };
  for (const metric of USAGE_METRICS) {
    if (raw[metric] === null || raw[metric] === undefined) continue;
    const value = finiteMetric(raw[metric]);
    if (value !== null) snapshot[metric] = value;
  }
  if (raw.credit === null || raw.credit === undefined) snapshot.credit = null;
  else {
    const credit = finiteMetric(raw.credit);
    if (credit !== null) snapshot.credit = credit;
  }
  return snapshot.resetAt && snapshot.dayResetAt ? snapshot : null;
}

function normalizeUsageAnchors(raw) {
  const result = { today: null, week: null, month: null };
  if (!raw || typeof raw !== 'object') return result;
  for (const window of USAGE_WINDOWS) result[window] = normalizeUsageSnapshot(raw[window]);
  return result;
}

function mergeUsageHighWater(...sources) {
  const result = emptyUsageHighWater();
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    for (const window of USAGE_WINDOWS) {
      const row = source[window];
      if (!row || typeof row !== 'object') continue;
      const resetAt = toNumber(row.resetAt);
      if (!resetAt) continue;
      const current = result[window];
      if (!current || resetAt > current.resetAt) {
        const next = { resetAt, updatedAt: toNumber(row.updatedAt) };
        for (const metric of USAGE_METRICS) {
          const value = finiteMetric(row[metric]);
          if (value !== null) next[metric] = value;
        }
        result[window] = next;
        continue;
      }
      if (resetAt < current.resetAt) continue;
      current.updatedAt = Math.max(current.updatedAt, toNumber(row.updatedAt));
      for (const metric of USAGE_METRICS) {
        const value = finiteMetric(row[metric]);
        if (value === null) continue;
        if (current[metric] === undefined || value > current[metric]) current[metric] = value;
      }
    }
  }
  return result;
}

export function defaultKeysFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'blueregion', 'accounts.json');
}

/** Cooldown after a rejected key. 401/403 = bad key; 429 = rate limited; 402 = out of credit. */
export function cooldownFor(status) {
  if (status === 401 || status === 403) return 10 * 60_000;
  if (status === 429) return 30_000;
  if (status === 402) return 60 * 60_000;
  if (typeof status === 'number' && status >= 500) return 5_000;
  return 15_000;
}

function normalizeKey(value) {
  const s = String(value ?? '').trim();
  return s.length >= 6 ? s : '';
}

function normalizeAccount(row, i = 0) {
  const apiKey = normalizeKey(row?.apiKey);
  if (!apiKey) return null;
  return {
    id: typeof row.id === 'string' && row.id ? row.id : keyId(apiKey),
    label: typeof row.label === 'string' ? row.label : '',
    apiKey,
    enabled: row?.enabled !== false,
    ephemeral: row?.ephemeral === true,
    cooldownUntil: toNumber(row?.cooldownUntil),
    quotaUntil: toNumber(row?.quotaUntil),
    quotaWindow: typeof row?.quotaWindow === 'string' ? row.quotaWindow : '',
    quotaCredit: toNumber(row?.quotaCredit),
    limits: row?.limits && typeof row.limits === 'object' ? {
      daily: toNumber(row.limits.daily),
      weekly: toNumber(row.limits.weekly),
      monthly: toNumber(row.limits.monthly),
    } : { daily: 0, weekly: 0, monthly: 0 },
    failures: toNumber(row?.failures),
    useCount: toNumber(row?.useCount),
    lastUsed: toNumber(row?.lastUsed),
    order: Number.isFinite(row?.order) ? row.order : i,
    usageHighWater: normalizeUsageHighWater(row?.usageHighWater),
    usageAnchors: normalizeUsageAnchors(row?.usageAnchors),
  };
}

export class AccountPool {
  constructor({ file = defaultKeysFile(), configKeys = [], rotation = 'round-robin', logger } = {}) {
    this.file = file;
    this.rotation = String(rotation || 'round-robin');
    this.logger = logger || console;
    this.cursor = 0;
    this.accounts = [];
    this.removedKeys = new Set();
    this.summaryFloor = emptySummaryFloor();
    this.seriesFloor = {};
    this.load();
    this.mergeConfigKeys(configKeys);
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      const rows = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      this.accounts = rows.map(normalizeAccount).filter(Boolean);
      this.summaryFloor = normalizeSummaryFloor(parsed?.summaryFloor);
      this.seriesFloor = normalizeSeriesFloor(parsed?.seriesFloor);
    } catch (err) {
      if (err?.code !== 'ENOENT') this.logger.warn?.(`[blueregion] 账号池读取失败（${err?.message ?? err}），按空池处理`);
      this.accounts = [];
    }
  }

  /** Config-level keys are usable but never persisted into the account file. */
  mergeConfigKeys(configKeys) {
    const list = Array.isArray(configKeys) ? configKeys : [];
    const seen = new Set(this.accounts.map((a) => a.apiKey));
    list.forEach((value, i) => {
      const apiKey = normalizeKey(value);
      if (!apiKey || seen.has(apiKey)) return;
      seen.add(apiKey);
      this.accounts.push({
        id: keyId(apiKey), label: `config#${i + 1}`, apiKey, enabled: true, ephemeral: true,
        cooldownUntil: 0, quotaUntil: 0, quotaWindow: '', quotaCredit: 0,
        limits: { daily: 0, weekly: 0, monthly: 0 }, failures: 0, useCount: 0, lastUsed: 0,
        order: this.nextOrder(), usageHighWater: emptyUsageHighWater(), usageAnchors: { today: null, week: null, month: null },
      });
    });
  }

  withFileLock(fn) {
    mkdirSync(dirname(this.file), { recursive: true });
    const lock = this.file + '.lock';
    const deadline = Date.now() + 5000;
    let fd = null;
    while (Date.now() < deadline) {
      try { fd = openSync(lock, 'wx', 0o600); break; }
      catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        try {
          if (Date.now() - statSync(lock).mtimeMs > 15_000) unlinkSync(lock);
        } catch {}
        const start = Date.now();
        while (Date.now() - start < 1) { /* short synchronous backoff for sync save contract */ }
      }
    }
    if (fd === null) { this.logger.warn?.('[blueregion] 账号池文件锁等待超时，跳过持久化'); return null; }
    try { return fn(); }
    finally { closeSync(fd); try { unlinkSync(lock); } catch {} }
  }

  save() {
    return this.withFileLock(() => {
      let prior = [];
      try {
        const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
        if (Array.isArray(parsed?.accounts)) prior = parsed.accounts;
      } catch {}
      const priorByKey = new Map(prior.filter((r) => r?.apiKey).map((r) => [r.apiKey, r]));
      const currentKeys = new Set(this.accounts.filter((a) => !a.ephemeral).map((a) => a.apiKey));
      const rows = this.accounts.filter((a) => !a.ephemeral).map((a) => {
        const old = priorByKey.get(a.apiKey) || {};
        return {
          id: a.id, label: a.label, apiKey: a.apiKey, enabled: a.enabled,
          cooldownUntil: toNumber(a.cooldownUntil),
          quotaUntil: toNumber(a.quotaUntil),
          quotaWindow: a.quotaWindow || '',
          quotaCredit: toNumber(a.quotaCredit),
          limits: a.limits, failures: toNumber(a.failures),
          useCount: Math.max(toNumber(a.useCount), toNumber(old.useCount)),
          lastUsed: Math.max(toNumber(a.lastUsed), toNumber(old.lastUsed)),
          order: a.order,
          usageHighWater: mergeUsageHighWater(a.usageHighWater, old.usageHighWater),
          usageAnchors: a.usageAnchors || normalizeUsageAnchors(old.usageAnchors),
        };
      });
      for (const oldRow of prior) {
        if (!oldRow?.apiKey || currentKeys.has(oldRow.apiKey) || this.removedKeys.has(oldRow.apiKey)) continue;
        rows.push({ ...oldRow, order: Number.isFinite(oldRow.order) ? oldRow.order : rows.length });
      }
      const payload = { version: 1, updatedAt: Date.now(), accounts: rows, summaryFloor: this.summaryFloor || emptySummaryFloor(), seriesFloor: this.seriesFloor || {} };
      const tmp = `${this.file}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
      writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, this.file);
      return this.file;
    });
  }



  captureUsageAnchor(account, window, windowUsage, todayUsage, now = Date.now()) {
    if (!account || !USAGE_WINDOWS.has(window)) return null;
    if (!windowUsage || !todayUsage) return null;
    const snapshot = (usage) => ({
      at: now,
      resetAt: windowResetMs(window, now),
      dayResetAt: windowResetMs('today', now),
      credit: Number.isFinite(usage.credit) ? usage.credit : (usage.credit === null ? null : undefined),
      totalTokens: finiteMetric(usage.totalTokens) ?? 0,
      inputTokens: finiteMetric(usage.inputTokens) ?? 0,
      outputTokens: finiteMetric(usage.outputTokens) ?? 0,
      cachedTokens: finiteMetric(usage.cachedTokens) ?? 0,
      requestCount: finiteMetric(usage.requestCount) ?? 0,
    });
    const anchors = account.usageAnchors || (account.usageAnchors = { today: null, week: null, month: null });
    anchors[window] = { window: snapshot(windowUsage), today: snapshot(todayUsage) };
    if (!account.ephemeral) this.save();
    return anchors[window];
  }

  usageAnchorFor(account, window, now = Date.now()) {
    const anchor = account?.usageAnchors?.[window];
    if (!anchor?.window || !anchor?.today) return null;
    if (anchor.window.resetAt !== windowResetMs(window, now)) return null;
    if (anchor.window.dayResetAt !== windowResetMs('today', now)) return null;
    return anchor;
  }


  observeSummaryFloor(summary, now = Date.now()) {
    const next = emptySummaryFloor();
    let changed = false;
    for (const [key, window] of Object.entries(SUMMARY_WINDOW_BY_KEY)) {
      const resetAt = windowResetMs(window, now);
      const prev = this.summaryFloor?.[key];
      const prevCredit = prev?.resetAt === resetAt && Number.isFinite(prev.credit) ? prev.credit : null;
      const value = Number(summary?.[key]?.credit);
      const currentCredit = Number.isFinite(value) ? value : null;
      const credit = currentCredit === null ? prevCredit : (prevCredit === null ? currentCredit : Math.max(prevCredit, currentCredit));
      if (credit !== null) next[key] = { resetAt, credit, updatedAt: now };
      if ((prev?.resetAt || 0) !== (next[key]?.resetAt || 0) || prev?.credit !== next[key]?.credit) changed = true;
    }
    this.summaryFloor = next;
    if (changed) this.save();
    return next;
  }

  applySummaryFloor(summary, now = Date.now()) {
    const floor = this.observeSummaryFloor(summary, now);
    let clamped = false;
    for (const key of Object.keys(SUMMARY_WINDOW_BY_KEY)) {
      const row = floor[key];
      const item = summary?.[key];
      if (!row || !item) continue;
      const value = Number(item.credit);
      if (Number.isFinite(value) && value >= row.credit) continue;
      item.credit = row.credit;
      item.complete = true;
      clamped = true;
    }
    if (clamped && summary) summary.stale = true;
    return summary;
  }

  /** Panel series Credit floor: bucket-keyed high-water (date, ts, model:window, etc). */
  clampSeriesCredit(accountId, series, rows, bucketOf) {
    if (!accountId || !series || !Array.isArray(rows) || typeof bucketOf !== 'function') return rows;
    const accounts = this.seriesFloor || (this.seriesFloor = {});
    const seriesMap = accounts[accountId] || (accounts[accountId] = {});
    const buckets = seriesMap[series] || (seriesMap[series] = {});
    let changed = false;
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const bucket = bucketOf(row);
      if (bucket === null || bucket === undefined || bucket === '') continue;
      const key = String(bucket);
      const value = Number(row.credit);
      if (Number.isFinite(value) && (!Number.isFinite(buckets[key]) || value > buckets[key])) {
        buckets[key] = value;
        changed = true;
      }
      if (Number.isFinite(buckets[key]) && (!Number.isFinite(value) || value < buckets[key])) {
        row.credit = buckets[key];
        row.clamped = true;
      }
    }
    if (changed) this.save();
    return rows;
  }

  /** Same resetAt: keep only greater finite metrics; a new baseline may go down. */
  observeUsage(account, window, metrics, now = Date.now()) {
    if (!account || !USAGE_WINDOWS.has(window)) return null;
    const resetAt = windowResetMs(window, now);
    const highWaters = account.usageHighWater || (account.usageHighWater = emptyUsageHighWater());
    const current = highWaters[window];
    if (current && current.resetAt === resetAt) {
      let changed = false;
      const next = { ...current };
      for (const [key, value] of Object.entries(metrics || {})) {
        const n = finiteMetric(value);
        if (n === null || !USAGE_METRICS.includes(key)) continue;
        if (next[key] === undefined || n > next[key]) { next[key] = n; changed = true; }
      }
      if (changed) {
        next.updatedAt = now;
        highWaters[window] = next;
        if (!account.ephemeral) this.save();
      }
      return next;
    }
    const next = { resetAt, updatedAt: now };
    for (const [key, value] of Object.entries(metrics || {})) {
      const n = finiteMetric(value);
      if (n !== null && USAGE_METRICS.includes(key)) next[key] = n;
    }
    highWaters[window] = next;
    if (!account.ephemeral) this.save();
    return next;
  }

  highWaterFor(account, window, now = Date.now()) {
    const row = account?.usageHighWater?.[window];
    if (!row) return null;
    return row.resetAt === windowResetMs(window, now) ? row : null;
  }

  find(idOrKey) {
    const needle = String(idOrKey || '');
    if (!needle) return null;
    return this.accounts.find((a) => a.id === needle || a.apiKey === needle) || null;
  }

  nextOrder() {
    return this.accounts.reduce((max, a) => Math.max(max, toNumber(a.order)), -1) + 1;
  }

  add(apiKey, label = '') {
    const key = normalizeKey(apiKey);
    if (!key) throw new Error('API Key 太短或为空');
    const existing = this.accounts.find((a) => a.apiKey === key);
    if (existing) {
      if (existing.ephemeral) {
        existing.ephemeral = false;
        this.save();
      }
      return existing;
    }
    const account = {
      id: keyId(key), label: String(label || ''), apiKey: key, enabled: true, ephemeral: false,
      cooldownUntil: 0, quotaUntil: 0, quotaWindow: '', quotaCredit: 0,
      limits: { daily: 0, weekly: 0, monthly: 0 }, failures: 0, useCount: 0, lastUsed: 0,
      order: this.nextOrder(), usageHighWater: emptyUsageHighWater(), usageAnchors: { today: null, week: null, month: null },
    };
    this.accounts.push(account);
    this.save();
    return account;
  }

  remove(idOrKey) {
    const account = this.find(idOrKey);
    if (!account) return false;
    this.accounts.splice(this.accounts.indexOf(account), 1);
    this.removedKeys.add(account.apiKey);
    if (!account.ephemeral) this.save();
    return true;
  }

  setEnabled(id, enabled) {
    const account = this.find(id);
    if (!account) return false;
    account.enabled = Boolean(enabled);
    if (!account.ephemeral) this.save();
    return true;
  }

  /** Pick the next usable key; cooling keys are a last resort, never a hard outage. */
  pick(excludeIds = []) {
    const now = Date.now();
    const excluded = new Set(excludeIds);
    const enabled = this.accounts.filter((a) => a.enabled && !excluded.has(a.id) && a.quotaUntil <= now);
    if (!enabled.length) {
      const quotaBlocked = this.accounts.some((a) => a.enabled && !excluded.has(a.id) && a.quotaUntil > now);
      throw new Error(quotaBlocked ? '所有 Key 都已达到日/周/月限额' : '账号池为空或没有启用的 Key；用 /blueregion-add <key> 添加');
    }
    const ready = enabled.filter((a) => a.cooldownUntil <= now);
    const candidates = ready.length ? ready : enabled;
    if (!ready.length) {
      this.logger.warn?.('[blueregion] 所有 Key 都在冷却中，按冷却结束时间排序继续尝试');
    }
    if (this.rotation === 'random') return candidates[Math.floor(Math.random() * candidates.length)];
    if (this.rotation === 'least-used') {
      return [...candidates].sort((a, b) => a.useCount - b.useCount || a.lastUsed - b.lastUsed)[0];
    }
    const ordered = [...candidates].sort((a, b) => a.order - b.order);
    let idx = ordered.findIndex((a) => a.order >= this.cursor);
    if (idx < 0) idx = 0;
    const account = ordered[idx];
    this.cursor = account.order + 1;
    return account;
  }

  reportSuccess(account) {
    if (!account) return;
    account.failures = 0;
    account.cooldownUntil = 0;
    account.useCount += 1;
    account.lastUsed = Date.now();
    if (!account.ephemeral) this.save();
  }

  reportFailure(account, status, retryAfterMs) {
    if (!account) return;
    account.failures += 1;
    const base = cooldownFor(status);
    account.cooldownUntil = Date.now() + (Number.isFinite(retryAfterMs) ? Math.max(base, retryAfterMs) : base);
    if (!account.ephemeral) this.save();
  }

  markQuotaExhausted(account, window, until, credit = 0) {
    if (!account) return;
    account.quotaUntil = Math.max(account.quotaUntil || 0, toNumber(until));
    account.quotaWindow = String(window || '');
    account.quotaCredit = toNumber(credit);
    if (!account.ephemeral) this.save();
  }

  setLimits(id, limits) {
    const account = this.find(id);
    if (!account) return false;
    account.limits = {
      daily: toNumber(limits?.daily),
      weekly: toNumber(limits?.weekly),
      monthly: toNumber(limits?.monthly),
    };
    if (!account.ephemeral) this.save();
    return true;
  }

  publicView(account) {
    return {
      id: account.id,
      limits: account.limits || { daily: 0, weekly: 0, monthly: 0 },
      quotaWindow: account.quotaWindow || '',
      quotaMs: Math.max(0, (account.quotaUntil || 0) - Date.now()),
      quotaCredit: account.quotaCredit || 0,
      label: account.label,
      key: maskKey(account.apiKey),
      enabled: account.enabled,
      source: account.ephemeral ? 'config' : 'file',
      coolingMs: Math.max(0, account.cooldownUntil - Date.now()),
      failures: account.failures,
      useCount: account.useCount,
      lastUsed: account.lastUsed || null,
    };
  }

  status() {
    return {
      file: this.file,
      rotation: this.rotation,
      total: this.accounts.length,
      enabled: this.accounts.filter((a) => a.enabled).length,
      accounts: this.accounts.map((a) => this.publicView(a)),
    };
  }
}
