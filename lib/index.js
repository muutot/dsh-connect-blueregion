// index.js - DSH bundle entry for dsh-connect-blueregion.
import { AccountPool, defaultKeysFile } from './pool.js';
import { ModelStore, defaultModelsFile } from './models.js';
import { GatewayClient } from './gateway.js';
import { BlueregionAdapter } from './adapter.js';
import { QuotaGuard } from './quota.js';
import { aggregateUsage, buildUsageReport } from './usage.js';
import { toNumber } from './util.js';
import { mountUsageRoutes } from './http-router.js';
import { CacheState } from './usage-cache.js';
import { registerCommands } from './dsh-commands.js';
import { RetryScheduler } from './retry-scheduler.js';
import { Config, name, PROVIDER, defaults, configValue, readConfigValue } from './config.js';

const inject = ['llm'];

function apply(ctx, config) {
  const logger = ctx.logger ?? console;
  const value = (key) => readConfigValue(config, key);
  const provider = String(value('provider'));
  const displayName = String(value('displayName'));
  const settingsNs = String(value('settingsNs')) || ctx.fiber?.entry?.options?.id || name;
  const usagePath = String(value('usagePath')).replace(/\/+$/, '') || '/blueregion';
  const pool = new AccountPool({
    file: String(value('keysFile')) || defaultKeysFile(),
    configKeys: value('apiKeys'),
    rotation: String(value('rotation')),
    logger,
  });
  const modelStore = new ModelStore({
    file: defaultModelsFile(),
    mode: String(value('modelMode')),
    visibleModels: value('visibleModels'),
    hiddenModels: value('hiddenModels'),
    logger,
  });
  const gateway = new GatewayClient({ baseUrl: value('baseUrl'), timeoutMs: toNumber(value('requestTimeoutMs'), 60000) });
  const limits = {
    dailyCreditLimit: toNumber(value('dailyCreditLimit')),
    weeklyCreditLimit: toNumber(value('weeklyCreditLimit')),
    monthlyCreditLimit: toNumber(value('monthlyCreditLimit')),
  };
  const quotaGuard = new QuotaGuard({
    gateway, pool, limits, logger,
    cacheMs: Math.max(0.2, toNumber(value('usageCacheMinutes'), 5)) * 60_000,
  });
  const adapter = new BlueregionAdapter({
    gateway, pool, logger, displayName, quotaGuard, modelStore,
    defaultContextWindow: toNumber(value('defaultContextWindow'), 131072),
    catalogTtlMs: Math.max(1, toNumber(value('catalogTtlMinutes'), 60)) * 60_000,
  });
  const accountVersion = () => pool.accounts.map((a) => [a.id, a.enabled ? 1 : 0, a.quotaUntil || 0, a.quotaWindow || '', a.limits?.daily || 0, a.limits?.weekly || 0, a.limits?.monthly || 0, a.order || 0]).sort((a, b) => a[7] - b[7]);
  const summaryGeneration = () => CacheState.generationOf(['summary', accountVersion(), [limits.dailyCreditLimit, limits.weeklyCreditLimit, limits.monthlyCreditLimit]]);
  const panelDataGeneration = () => CacheState.generationOf(['panel', accountVersion(), [limits.dailyCreditLimit, limits.weeklyCreditLimit, limits.monthlyCreditLimit], value('modelMode')]);
  const anchorRetry = new RetryScheduler({ logger });
  const summaryCache = new CacheState({ generation: summaryGeneration, ttl: () => Math.max(0, toNumber(value('usageCacheMinutes'), 5)) * 60_000 });
  const panelDataCache = new CacheState({ generation: panelDataGeneration, ttl: () => Math.max(1, toNumber(value('panelDataCacheMinutes'), 2)) * 60_000 });
  const invalidateSummary = () => {
    summaryCache.reset('', { stale: true, at: 0 });
    panelDataCache.invalidate();
  };
  const forceSummaryRefresh = () => summaryCache.load('', buildSummary, { force: true });
  const effectiveLimit = (key) => {
    const global = toNumber(limits[key + 'CreditLimit']);
    if (global > 0) return global;
    let sum = 0;
    for (const account of pool.accounts) if (account.enabled) sum += toNumber(account.limits?.[key]);
    return sum;
  };
  const buildSummary = async ({ generation, stale, version }) => {
    const now = Date.now();
    const day = await aggregateUsage(gateway, pool, 'today');
    if (summaryCache.version('') !== version) return stale?.value || null;
    const [week, month] = await Promise.all([
      buildUsageReport(gateway, pool, 'week', { now, dayReport: day, scheduler: anchorRetry }),
      buildUsageReport(gateway, pool, 'month', { now, dayReport: day, scheduler: anchorRetry }),
    ]);
    if (summaryCache.version('') !== version) return stale?.value || null;
    const complete = day.totals.creditComplete && week.totals.creditComplete && month.totals.creditComplete;
    if (!complete) {
      if (stale?.value) return summaryCache.preserveStale('', generation, now, { checkedAt: now });
      return summaryCache.get('') || {
        daily: { credit: null, limit: effectiveLimit('daily'), complete: false },
        weekly: { credit: null, limit: effectiveLimit('weekly'), complete: false },
        monthly: { credit: null, limit: effectiveLimit('monthly'), complete: false },
        reports: { daily: reportView(day), weekly: reportView(week), monthly: reportView(month) },
        generatedAt: now,
        stale: true,
      };
    }
    const reportView = (report) => ({
      window: report.window,
      generatedAt: report.generatedAt,
      totals: report.totals,
      accounts: report.accounts,
      models: report.models,
      available: report.available,
      failed: report.failed,
      ...(report.stale ? { stale: true } : {}),
    });
    const next = {
      daily: { credit: day.totals.credit, limit: effectiveLimit('daily'), complete: true },
      weekly: { credit: week.totals.credit, limit: effectiveLimit('weekly'), complete: true },
      monthly: { credit: month.totals.credit, limit: effectiveLimit('monthly'), complete: true },
      reports: { daily: reportView(day), weekly: reportView(week), monthly: reportView(month) },
      generatedAt: now,
      stale: false,
    };
    return summaryCache.put('', pool.applySummaryFloor(next, now), generation, now);
  };
  const getSummary = () => summaryCache.load('', buildSummary);

  if (!registerCommands(ctx, { logger, pool, quotaGuard, adapter, gateway, provider, limits, invalidateSummary })) logger.warn?.('[blueregion] 未找到 commands 服务，斜杠命令不可用；账号池仍可由 /blueregion/* HTTP 路由管理');

  ctx.llm.registerConfigurableProviders([{ provider, displayName, settingsNs, settingsPath: [] }]);
  const adapterRegistration = ctx.llm.registerAdapter([provider], adapter);
  // Model visibility/mode changes must notify the host to re-run discovery,
  // otherwise the chat model picker keeps showing the stale list until restart.
  const notifyModelsChanged = () => { if (adapterRegistration && typeof adapterRegistration.replace === 'function') adapterRegistration.replace([provider]); };
  if (typeof ctx.llm.registerModelDiscovery === 'function') {
    try {
      ctx.llm.registerModelDiscovery(settingsNs, async () => {
        const models = await adapter.listModels(provider);
        return models.map((m) => ({ id: m.id, name: m.name }));
      });
    } catch (err) { logger.debug?.('[blueregion] registerModelDiscovery 跳过：' + (err?.message ?? err)); }
  }

  if (value('mountUsageEndpoint')) {
    const allowOrigins = Array.isArray(value('allowBrowserOrigins')) ? value('allowBrowserOrigins') : [];
    mountUsageRoutes(ctx, {
      logger, gateway, pool, adapter, modelStore, quotaGuard, summaryCache, panelDataCache,
      getSummary, forceSummaryRefresh, invalidateSummary, panelDataGeneration, anchorRetry,
      provider, limits, usagePath, allowOrigins, value, notifyModelsChanged,
    });
  }
  logger.info?.('[blueregion] provider=' + provider + ' 网关=' + gateway.root + ' 账号池=' + pool.status().total + ' 把 Key');
  return { pool, gateway, adapter, provider, name };
}

export { isAllowedOrigin } from './http-router.js';
export { Config, apply, inject, name, PROVIDER, defaults };
export default { name, inject, Config, apply };