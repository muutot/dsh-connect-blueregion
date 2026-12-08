// index.js - DSH bundle entry for dsh-connect-blueregion.
import { loadModule } from './llm.js';
import { readFileSync as readPanelFile } from 'node:fs';
import { AccountPool, defaultKeysFile } from './pool.js';
import { ModelStore, defaultModelsFile } from './models.js';
import { GatewayClient } from './gateway.js';
import { BlueregionAdapter } from './adapter.js';
import { QuotaGuard } from './quota.js';
import { aggregateUsage, formatUsage } from './usage.js';
import { commandArgs, maskKey, toNumber } from './util.js';

const DEFAULT_BASE_URL = 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1';
const name = 'dsh-connect-blueregion';
const PROVIDER = 'blueregion';
const inject = ['llm'];

let z = null;
try { z = (await loadModule('@deepseek-ai/schemastery')).default; } catch { z = null; }

const defaults = {
  baseUrl: DEFAULT_BASE_URL,
  provider: PROVIDER,
  displayName: '蓝区火山网关',
  settingsNs: 'blueregion',
  rotation: 'round-robin',
  modelMode: 'all',
  defaultContextWindow: 131072,
  visibleModels: [],
  hiddenModels: [],
  apiKeys: [],
  keysFile: '',
  catalogTtlMinutes: 60,
  requestTimeoutMs: 60000,
  usageCacheMinutes: 5,
  dailyCreditLimit: 0,
  weeklyCreditLimit: 0,
  monthlyCreditLimit: 0,
  mountUsageEndpoint: true,
  usagePath: '/blueregion',
  allowBrowserOrigins: [],
};

const fallbackSchema = (d) => ({
  '~standard': {
    version: 1,
    vendor: name,
    validate(value) {
      const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
      return { value: { ...d, ...input } };
    },
  },
  default: () => d,
  toJSON: () => ({ type: 'object', properties: {}, default: d }),
});

const Config = z ? z.object({
  baseUrl: z.string().default(DEFAULT_BASE_URL),
  provider: z.string().default(PROVIDER),
  displayName: z.string().default('蓝区火山网关'),
  settingsNs: z.string().default('blueregion'),
  rotation: z.string().default('round-robin'),
  modelMode: z.string().default('all'),
  defaultContextWindow: z.number().default(131072),
  visibleModels: z.array(z.string()).default([]),
  hiddenModels: z.array(z.string()).default([]),
  apiKeys: z.array(z.string()).default([]),
  keysFile: z.string().default(''),
  catalogTtlMinutes: z.number().default(60),
  requestTimeoutMs: z.number().default(60000),
  usageCacheMinutes: z.number().default(5),
  dailyCreditLimit: z.number().default(0),
  weeklyCreditLimit: z.number().default(0),
  monthlyCreditLimit: z.number().default(0),
  mountUsageEndpoint: z.boolean().default(true),
  usagePath: z.string().default('/blueregion'),
  allowBrowserOrigins: z.array(z.string()).default([]),
}) : fallbackSchema(defaults);

function configValue(config, key, fallback) {
  const holder = config?.[key];
  const value = holder && typeof holder.get === 'function' ? holder.get() : holder;
  return value === undefined || value === null || value === '' ? fallback : value;
}

const ok = (text) => ({ kind: 'success', text });
const fail = (text) => ({ kind: 'error', text });

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) { reject(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

// Same-origin POST from the DSH settings page carries Origin too; only cross-origin is blocked.
export function isAllowedOrigin(origin, host, allowOrigins = []) {
  if (!origin) return true;
  if (Array.isArray(allowOrigins) && allowOrigins.includes(origin)) return true;
  try { return new URL(origin).host === String(host || ''); } catch { return false; }
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

function apply(ctx, config) {
  const logger = ctx.logger ?? console;
  const value = (key) => configValue(config, key, defaults[key]);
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
  let summaryCache = { at: 0, value: null, generation: '' };
  const panelDataCache = new Map();
  const panelDataGeneration = () => [pool.accounts.map((a) => a.id + ':' + (a.enabled ? 1 : 0) + ':' + (a.apiKey || '')).join('|'), JSON.stringify(limits), JSON.stringify(value('modelMode'))].join('#');
  const summaryGeneration = () => [pool.accounts.map((a) => a.id + ':' + (a.enabled ? 1 : 0) + ':' + (a.apiKey || '')).join('|'), JSON.stringify(limits)].join('#');
  const invalidateSummary = () => { summaryCache = { at: 0, value: null, generation: '' }; panelDataCache.clear(); };
  const effectiveLimit = (key) => {
    const global = toNumber(limits[key + 'CreditLimit']);
    if (global > 0) return global;
    let sum = 0;
    for (const account of pool.accounts) if (account.enabled) sum += toNumber(account.limits?.[key]);
    return sum;
  };
  const getSummary = async () => {
    const ttl = Math.max(0, toNumber(value('usageCacheMinutes'), 5)) * 60_000;
    const generation = summaryGeneration();
    if (summaryCache.value && summaryCache.generation === generation && Date.now() - summaryCache.at < ttl) return summaryCache.value;
    const [day, month] = await Promise.all([
      aggregateUsage(gateway, pool, 'today'),
      aggregateUsage(gateway, pool, 'month'),
    ]);
    summaryCache = {
      at: Date.now(),
      generation,
      value: {
        daily: { credit: day.totals.credit ?? 0, limit: effectiveLimit('daily') },
        monthly: { credit: month.totals.credit ?? 0, limit: effectiveLimit('monthly') },
        generatedAt: Date.now(),
      },
    };
    return summaryCache.value;
  };

  const commands = typeof ctx.get === 'function' ? ctx.get('commands', false) : undefined;
  if (commands && typeof commands.register === 'function') {
    ctx.effect(() => {
      const registrations = [
        commands.register({
          name: 'blueregion-add',
          description: '添加 API Key 到蓝区账号池：/blueregion-add <key> [备注]',
          recordInput: false,
          async handler(input) {
            const args = commandArgs(input);
            if (!args.length) return fail('用法：/blueregion-add <apiKey> [备注]');
            const row = pool.add(args[0], args.slice(1).join(' '));
          invalidateSummary();
            return ok('已加入账号池：' + maskKey(row.apiKey) + '（' + row.id + '），共 ' + pool.status().total + ' 把 Key，文件 ' + pool.file);
          },
        }),
        commands.register({
          name: 'blueregion-remove',
          description: '从账号池移除 API Key：/blueregion-remove <id或key>',
          recordInput: false,
          async handler(input) {
            const args = commandArgs(input);
            if (!args.length) return fail('用法：/blueregion-remove <id或key>，先用 /blueregion-pool 查看 id');
            const done = pool.remove(args[0]);
        if (done) { quotaGuard.invalidate(args[0]); invalidateSummary(); }
        return done ? ok('已移除：' + args[0]) : fail('账号池里没有：' + args[0]);
          },
        }),
        commands.register({
          name: 'blueregion-pool',
          description: '查看蓝区 API Key 账号池状态（Key 脱敏）',
          async handler() {
            const s = pool.status();
            const lines = ['蓝区账号池：' + s.enabled + '/' + s.total + ' 可用 · 轮换 ' + s.rotation, '文件：' + s.file];
            for (const a of s.accounts) {
              const state = a.quotaMs > 0 ? '限额(' + a.quotaWindow + ')' : a.coolingMs > 0 ? '冷却 ' + Math.ceil(a.coolingMs / 1000) + 's' : '就绪';
              lines.push('  ' + a.id + '  ' + a.key + (a.label ? '  ' + a.label : '') + '  ' + state + '  [' + a.source + ']');
            }
            return ok(lines.join('\n'));
          },
        }),
        commands.register({
          name: 'blueregion-usage',
          description: '查询账号池用量汇总：/blueregion-usage [today|week|month]',
          async handler(input) {
            const args = commandArgs(input);
            const window = ['today', 'week', 'month'].includes(args[0]) ? args[0] : 'today';
            try {
              const report = await aggregateUsage(gateway, pool, window);
              return ok(formatUsage(report, limits));
            } catch (err) {
              return fail('用量查询失败：' + (err?.message || err));
            }
          },
        }),
        commands.register({
          name: 'blueregion-models',
          description: '列出蓝区网关当前可用模型',
          async handler() {
            try {
              const models = await adapter.listModels(provider);
              return ok(models.length ? models.map((m) => '· ' + m.id + '  ' + m.name).join('\n') : '网关未返回模型');
            } catch (err) {
              return fail('模型目录获取失败：' + (err?.message || err));
            }
          },
        }),
        commands.register({
          name: 'blueregion-quota',
          description: '检查每把 Key 的日/周/月 Credit 限额与自动切换状态',
          async handler() {
            const lines = ['蓝区配额守卫（全局默认 日' + limits.dailyCreditLimit + ' / 周' + limits.weeklyCreditLimit + ' / 月' + limits.monthlyCreditLimit + '）'];
            for (const account of pool.accounts.filter((a) => a.enabled)) {
              const hit = await quotaGuard.check(account);
              const own = account.limits || {};
              lines.push('  ' + account.id + '  日' + (own.daily || limits.dailyCreditLimit || '--') + ' 周' + (own.weekly || limits.weeklyCreditLimit || '--') + ' 月' + (own.monthly || limits.monthlyCreditLimit || '--') + (hit ? '  ✗ ' + hit.window + ' 已用 ' + hit.credit.toFixed(2) : '  ✓ 未超限'));
            }
            return ok(lines.join('\n'));
          },
        }),
      ];
      return () => { for (const dispose of registrations) try { dispose(); } catch {} };
    });
  } else {
    logger.warn?.('[blueregion] 未找到 commands 服务，斜杠命令不可用；账号池仍可由 /blueregion/* HTTP 路由管理');
  }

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
    ctx.effect(() => {
      const webServer = typeof ctx.get === 'function' ? ctx.get('webServer', false) : undefined;
      if (!webServer || typeof webServer.register !== 'function') {
        logger.warn?.('[blueregion] 未找到 webServer 服务，用量 HTTP 路由未挂载');
        return () => {};
      }
      const handler = async (req, res) => {
        try {
          const origin = req.headers?.origin;
          if (!isAllowedOrigin(origin, req.headers?.['x-forwarded-host'] || req.headers?.host, allowOrigins)) { json(res, 403, { error: 'origin not allowed' }); return; }
          const url = new URL(req.url || '/', 'http://localhost');
          const path = url.pathname.slice(usagePath.length) || '/';
  const panelData = async (window) => {
    const w = ['today', 'week', 'month'].includes(window) ? window : 'today';
    const generation = panelDataGeneration();
    const ttl = Math.max(1, toNumber(value('panelDataCacheMinutes'), 2)) * 60_000;
    const cached = panelDataCache.get(w);
    if (cached && cached.generation === generation && Date.now() - cached.at < ttl) return cached.value;
    const report = await aggregateUsage(gateway, pool, w);
    const first = pool.accounts.find((a) => a.enabled);
    const opts = first ? { apiKey: first.apiKey } : {};
    const soft = (path, params) => gateway.getJson(path, { ...opts, params }).catch(() => null);
    const [providers, daily, dailyCredit, hourly, hourlyCredit, performance, summaryRaw] = await Promise.all([
      soft('/v1/usage/by-provider', { window: w }),
      soft('/v1/usage/daily', { days: 14 }),
      soft('/v1/usage/daily-credit', { days: 14 }),
      soft('/v1/usage/hourly'),
      soft('/v1/usage/hourly-credit'),
      soft('/v1/usage/performance', { hours: w === 'today' ? 24 : (w === 'week' ? 168 : 720), group_by: 'model' }),
      soft('/v1/usage/summary', { window: w }),
    ]);
    // Gateway daily/hourly rows lack total_tokens; derive it so charts can use one key.
    const withTotal = (obj) => {
      if (!obj || !Array.isArray(obj.data)) return obj;
      return { ...obj, data: obj.data.map((r) => ({ ...r, total_tokens: Number(r.total_tokens) || (Number(r.req_tokens) || 0) + (Number(r.rsp_tokens) || 0) })) };
    };
    const value = {
      window: w,
      generatedAt: Date.now(),
      totals: report.totals,
      accounts: report.accounts,
      models: report.models,
      breakdown: report.accounts.reduce((acc, a) => {
        if (!a.ok) return acc;
        for (const m of a.usage.models || []) if (m.creditBreakdown) acc[m.model] = m.creditBreakdown;
        return acc;
      }, {}),
      providers, daily: withTotal(daily), dailyCredit: withTotal(dailyCredit), hourly: withTotal(hourly), hourlyCredit: withTotal(hourlyCredit), performance, summaryRaw,
      catalog: modelStore.list(),
      limits,
    };
    panelDataCache.set(w, { at: Date.now(), generation, value });
    return value;
  };
          if (path === '/summary' && req.method === 'GET') { json(res, 200, await getSummary()); return; }
          if (path === '/summary/refresh' && req.method === 'POST') { invalidateSummary(); json(res, 200, await getSummary()); return; }
          if (path === '/panel-data' && req.method === 'GET') { json(res, 200, await panelData(url.searchParams.get('window') || 'today')); return; }
          if (path === '/model-settings' && req.method === 'GET') { json(res, 200, { mode: modelStore.state.mode, defaultContextWindow: toNumber(value('defaultContextWindow'), 131072), models: modelStore.list() }); return; }
          if (path === '/model-context-window/batch' && req.method === 'POST') {
            const body = await readBody(req);
            const count = modelStore.setContextWindows(body?.ids, body?.contextWindow);
            adapter.invalidateCatalog();
            json(res, 200, { updated: count, contextWindow: toNumber(body?.contextWindow) });
            return;
          }
          if (path === '/model-context-window' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.id) { json(res, 400, { error: 'id required' }); return; }
            json(res, 200, { id: body.id, contextWindow: modelStore.setContextWindow(body.id, body.contextWindow) });
            return;
          }
          if (path === '/model-capabilities' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.id) { json(res, 400, { error: 'id required' }); return; }
            const caps = modelStore.setCapabilities(body.id, { supportsImages: body.supportsImages, efforts: body.efforts });
            adapter.invalidateCatalog();
            notifyModelsChanged();
            json(res, 200, { id: body.id, capabilities: caps });
            return;
          }
          if (path === '/model-visibility' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.id) { json(res, 400, { error: 'id required' }); return; }
            const visible = modelStore.setVisible(body.id, body.visible !== false);
            adapter.invalidateCatalog();
            notifyModelsChanged();
            json(res, 200, { id: body.id, visible });
            return;
          }
          if (path === '/model-mode' && req.method === 'POST') {
            const body = await readBody(req);
            const mode = modelStore.setMode(body.mode);
            adapter.invalidateCatalog();
            notifyModelsChanged();
            json(res, 200, { mode });
            return;
          }
          // Serve the repository's original BlueRegionUsage panel locally.
          // config.js is generated from the plugin's account pool so no second login is needed.
          if (path === '/panel/config.js' && req.method === 'GET') {
            const wantedId = url.searchParams.get('account');
            const first = pool.accounts.find((a) => a.enabled && (!wantedId || a.id === wantedId)) || pool.accounts.find((a) => a.enabled);
            const injected = {
              gatewayBaseUrl: gateway.root,
              apiKey: first ? first.apiKey : '',
              trendDays: 14, theme: 'auto', numberStyle: 'wan',
              // Global config wins; otherwise use the first enabled key's limits
              // set in the DSH settings page (daily/weekly/monthly).
              dailyCreditLimit: toNumber(limits.dailyCreditLimit) || toNumber(first?.limits?.daily) || null,
              weeklyCreditLimit: toNumber(limits.weeklyCreditLimit) || toNumber(first?.limits?.weekly) || null,
              monthlyCreditLimit: toNumber(limits.monthlyCreditLimit) || toNumber(first?.limits?.monthly) || null,
            };
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end('window.APP_CONFIG = ' + JSON.stringify(injected) + ';\n');
            return;
          }
          if (path === '/panel/accounts' && req.method === 'GET') {
            const enabled = pool.status().accounts.filter((a) => a.enabled);
            // Each key's display name is the gateway consumer id (e.g. api-key-d30078152),
            // not the masked secret. Fetch concurrently with a short timeout; fall back to id.
            // status() returns publicView with a MASKED key and no apiKey field — use the raw pool entry.
            const withConsumer = await Promise.all(enabled.map(async (a) => {
              const raw = pool.accounts.find((x) => x.id === a.id);
              const realKey = raw && raw.apiKey;
              // Persistent cache: store resolved consumer id in the account label so it survives
              // restarts and never needs a gateway round-trip on subsequent panel loads.
              let consumer = String(a.label || '');
              if (!consumer.startsWith('api-key-')) {
                try {
                  const ctl = new AbortController();
                  const timer = setTimeout(() => ctl.abort(), 3000);
                  const m = await gateway.getJson('/v1/models', { apiKey: realKey, signal: ctl.signal });
                  clearTimeout(timer);
                  const got = String(m?.consumer || '');
                  if (got.startsWith('api-key-')) {
                    consumer = got;
                    const row = pool.accounts.find((x) => x.id === a.id);
                    if (row) { row.label = got; pool.save(); }
                  }
                } catch (_) { /* keep cached/fallback */ }
              }
              return { id: a.id, label: consumer, key: a.key, consumer, limits: a.limits };
            }));
            json(res, 200, { accounts: withConsumer });
            return;
          }
          if (path === '/panel' || path === '/panel/' || path === '/panel/index.html') {
            let html = readPanelFile(new URL('../panel/index.html', import.meta.url), 'utf8');
            const accountId = url.searchParams.get('account') || '';
            // The iframe URL carries ?account=..., but config.js has its own src;
            // forward the id explicitly or every switch silently keeps using key #1.
            html = html.replace('src="config.js?v=', 'src="config.js?account=' + encodeURIComponent(accountId) + '&v=');
            html = html.replace('<script src="config.js', '<script>try{localStorage.removeItem(\'blueregion-usage.config.v1\')}catch(e){}</script><script src="config.js');
            // DSH copy: suppress the two static hint bars, the panel is embedded here.
            html = html.replace('</head>', '<style>#upgrade-notice,.header-tip{display:none!important}.chart-tall{flex:none!important;height:300px!important;min-height:300px!important}</style></head>');
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
            return;
          }
          const panelAsset = path.match(/^\/panel\/(js\/[A-Za-z0-9._-]+\.js|css\/[A-Za-z0-9._-]+\.css)$/);
          if (panelAsset && req.method === 'GET') {
            const body = readPanelFile(new URL('../panel/' + panelAsset[1], import.meta.url));
            res.writeHead(200, { 'Content-Type': panelAsset[1].endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8' });
            res.end(body);
            return;
          }
          if (path === '/pool' && req.method === 'GET') { json(res, 200, pool.status()); return; }
          if (path === '/pool' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.apiKey) { json(res, 400, { error: 'apiKey required' }); return; }
            const row = pool.add(body.apiKey, body.label);
            invalidateSummary();
            json(res, 200, pool.publicView(row));
            return;
          }
          if (path === '/pool/limits' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.id) { json(res, 400, { error: 'id required' }); return; }
            const done = pool.setLimits(body.id, body);
            if (done) quotaGuard.invalidate(body.id);
            invalidateSummary();
            json(res, 200, { ok: done });
            return;
          }
          if (path === '/pool/enable' && req.method === 'POST') {
            const body = await readBody(req);
            if (!body?.id) { json(res, 400, { error: 'id required' }); return; }
            const done = pool.setEnabled(body.id, body.enabled !== false);
            if (done) quotaGuard.invalidate(body.id);
            invalidateSummary();
            json(res, 200, { ok: done });
            return;
          }
          if (path === '/pool' && req.method === 'DELETE') {
            const id = url.searchParams.get('id');
            const done = id ? pool.remove(id) : false;
            if (done) quotaGuard.invalidate(id);
            invalidateSummary();
            json(res, 200, { removed: done });
            return;
          }
          if (path === '/usage' && req.method === 'GET') {
            json(res, 200, await aggregateUsage(gateway, pool, url.searchParams.get('window') || 'today'));
            return;
          }
          if (path === '/models' && req.method === 'GET') {
            json(res, 200, { models: await adapter.listModels(provider) });
            return;
          }
          if (path === '/health' && req.method === 'GET') {
            json(res, 200, { ok: true, provider, baseUrl: gateway.root, rotation: pool.rotation, keys: pool.status().total, limits });
            return;
          }
          json(res, 404, { error: 'not found' });
        } catch (err) {
          json(res, 500, { error: err?.message || String(err) });
        }
      };
      const dispose = webServer.register({ kind: 'prefix', path: usagePath, handler });
      logger.info?.('[blueregion] 用量/账号池路由已挂载：' + usagePath + '/usage, ' + usagePath + '/pool');
      return dispose;
    });
  }

  logger.info?.('[blueregion] provider=' + provider + ' 网关=' + gateway.root + ' 账号池=' + pool.status().total + ' 把 Key');
  return { pool, gateway, adapter, provider, name };
}

export { Config, apply, inject, name, PROVIDER, defaults };
export default { name, inject, Config, apply };
