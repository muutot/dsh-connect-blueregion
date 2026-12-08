// quota.js - proactive daily/weekly/monthly Credit guard for the account pool.
import { toNumber } from './util.js';

const WINDOWS = ['today', 'week', 'month'];
const LIMIT_KEY = { today: 'daily', week: 'weekly', month: 'monthly' };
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

export class QuotaGuard {
  constructor({ gateway, pool, limits = {}, cacheMs = 5 * 60_000, logger } = {}) {
    this.gateway = gateway;
    this.pool = pool;
    const src = limits || {};
    this.limits = {
      daily: toNumber(src.daily ?? src.dailyCreditLimit),
      weekly: toNumber(src.weekly ?? src.weeklyCreditLimit),
      monthly: toNumber(src.monthly ?? src.monthlyCreditLimit),
    };
    this.cacheMs = Math.max(0, toNumber(cacheMs, 5 * 60_000));
    this.logger = logger || console;
    this.cache = new Map();
  }

  limitFor(account, window) {
    const own = account?.limits?.[LIMIT_KEY[window]];
    if (own !== undefined && own !== null && Number(own) > 0) return Number(own);
    return toNumber(this.limits[LIMIT_KEY[window]], 0);
  }

  async creditFor(account, window, { force = false } = {}) {
    const key = account.id + ":" + window;
    const cached = this.cache.get(key);
    if (!force && cached && Date.now() - cached.at < this.cacheMs) return cached.credit;
    try {
      const body = await this.gateway.getJson('/v1/usage/by-model', { apiKey: account.apiKey, params: { window } });
      const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.rows) ? body.rows : Array.isArray(body) ? body : [];
      let credit = 0;
      let seen = false;
      for (const row of rows) {
        if (row?.credit === null || row?.credit === undefined) continue;
        const n = Number(row.credit);
        if (Number.isFinite(n)) { credit += n; seen = true; }
      }
      const value = seen ? credit : null;
      this.cache.set(key, { at: Date.now(), credit: value });
      return value;
    } catch (err) {
      // A failed quota query must not block the key; reactive 402/429 still applies.
      this.cache.set(key, { at: Date.now(), credit: null });
      return null;
    }
  }

  async check(account, { force = false } = {}) {
    // A blocked window that just rolled over must not reuse its pre-reset cache.
    if (account?.quotaUntil > 0 && account.quotaUntil <= Date.now()) this.invalidate(account.id);
    const active = WINDOWS.map((window) => ({ window, limit: this.limitFor(account, window) })).filter((x) => x.limit > 0);
    if (!active.length) return null;
    const credits = await Promise.all(active.map((x) => this.creditFor(account, x.window, { force })));
    for (let i = 0; i < active.length; i += 1) {
      const { window, limit } = active[i];
      const credit = credits[i];
      if (credit !== null && credit >= limit) return { window, limit, credit, until: windowResetMs(window) };
    }
    return null;
  }

  /** Mark the key quota-exhausted until the window rolls over; returns the hit. */
  async apply(account, { force = false } = {}) {
    const hit = await this.check(account, { force });
    if (hit) {
      this.pool.markQuotaExhausted(account, hit.window, hit.until, hit.credit);
      this.logger.warn?.("[blueregion] " + account.id + " " + hit.window + " Credit " + hit.credit.toFixed(2) + " 已达限额 " + hit.limit + "，自动切换下一个 Key");
    }
    return hit;
  }

  invalidate(accountId) {
    for (const key of [...this.cache.keys()]) if (key.startsWith(accountId + ":")) this.cache.delete(key);
  }
}

export { WINDOWS, LIMIT_KEY };
