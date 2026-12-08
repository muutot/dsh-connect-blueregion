// pool.js - API-key account pool: persistent store, rotation, failure cooldown.
// Keys live in a 0600 JSON file under DSH_HOME, never in cordis.patch.yml logs.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { keyId, maskKey, toNumber } from './util.js';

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

export class AccountPool {
  constructor({ file = defaultKeysFile(), configKeys = [], rotation = 'round-robin', logger } = {}) {
    this.file = file;
    this.rotation = String(rotation || 'round-robin');
    this.logger = logger || console;
    this.cursor = 0;
    this.accounts = [];
    this.load();
    this.mergeConfigKeys(configKeys);
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      const rows = Array.isArray(parsed?.accounts) ? parsed.accounts : [];
      this.accounts = rows
        .map((row) => this.normalizeRow(row))
        .filter(Boolean);
    } catch (err) {
      if (err?.code !== 'ENOENT') this.logger.warn?.(`[blueregion] 账号池读取失败（${err?.message ?? err}），按空池处理`);
      this.accounts = [];
    }
  }

  normalizeRow(row) {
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
    };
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
        id: keyId(apiKey),
        label: `config#${i + 1}`,
        apiKey,
        enabled: true,
        ephemeral: true,
        cooldownUntil: 0,
        quotaUntil: 0,
        quotaWindow: '',
        quotaCredit: 0,
        limits: { daily: 0, weekly: 0, monthly: 0 },
        failures: 0,
        useCount: 0,
        lastUsed: 0,
      });
    });
  }

  save() {
    const payload = {
      version: 1,
      updatedAt: Date.now(),
      accounts: this.accounts.filter((a) => !a.ephemeral),
    };
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    return this.file;
  }

  add(apiKey, label = '') {
    const key = normalizeKey(apiKey);
    if (!key) throw new Error('API Key 太短或为空');
    const id = keyId(key);
    const existing = this.accounts.find((a) => a.apiKey === key);
    if (existing) {
      if (existing.ephemeral) {
        existing.ephemeral = false;
        this.save();
      }
      return existing;
    }
    const account = {
      id, label: String(label || ''), apiKey: key, enabled: true, ephemeral: false,
      cooldownUntil: 0, quotaUntil: 0, quotaWindow: '', quotaCredit: 0,
      limits: { daily: 0, weekly: 0, monthly: 0 }, failures: 0, useCount: 0, lastUsed: 0,
    };
    this.accounts.push(account);
    this.save();
    return account;
  }

  remove(idOrKey) {
    const needle = String(idOrKey || '');
    const idx = this.accounts.findIndex((a) => a.id === needle || a.apiKey === needle || a.id.startsWith(needle));
    if (idx < 0) return false;
    const [removed] = this.accounts.splice(idx, 1);
    if (!removed.ephemeral) this.save();
    return true;
  }

  setEnabled(id, enabled) {
    const account = this.accounts.find((a) => a.id === id || a.id.startsWith(String(id)));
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
    const account = candidates[this.cursor % candidates.length];
    this.cursor += 1;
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
    const account = this.accounts.find((a) => a.id === id || a.id.startsWith(String(id)));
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
