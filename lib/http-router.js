// http-router.js - DSH web route table for the BlueRegionUsage panel and API.
import { readFileSync as readPanelFile } from 'node:fs';
import { buildUsageReport } from './usage.js';
import { toNumber } from './util.js';

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    const fail = (err) => { if (settled) return; settled = true; reject(err); };
    const done = (value) => { if (settled) return; settled = true; resolve(value); };
    req.on('data', (chunk) => {
      if (settled) return;
      raw += chunk;
      if (raw.length > limit) { fail(new Error('请求体过大')); req.destroy(); }
    });
    req.on('end', () => {
      if (settled) return;
      if (!raw) return done({});
      try { done(JSON.parse(raw)); } catch (err) { fail(err); }
    });
    req.on('error', fail);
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

export function createHttpHandler(deps) {
  const {
    gateway, pool, adapter, modelStore, quotaGuard, summaryCache, panelDataCache,
    getSummary, forceSummaryRefresh, invalidateSummary, panelDataGeneration, anchorRetry,
    provider, limits, usagePath, allowOrigins, value, logger, notifyModelsChanged,
  } = deps;

  const clampPanelSeries = (accountId, series, payload, bucketOf) => {
    if (!payload || !Array.isArray(payload.data) || !pool.clampSeriesCredit) return payload;
    return { ...payload, data: pool.clampSeriesCredit(accountId, series, payload.data, bucketOf) };
  };

  const buildPanelData = async (w, accountId) => {
    const first = accountId
      ? pool.accounts.find((a) => a.enabled && a.id === accountId)
      : pool.accounts.find((a) => a.enabled);
    if (accountId && !first) throw new Error('account not found');
    const scopedPool = first ? { accounts: [first] } : pool;
    const report = await buildUsageReport(gateway, scopedPool, w, { scheduler: anchorRetry });
    const opts = first ? { apiKey: first.apiKey } : {};
    const soft = (path, params) => gateway.getJson(path, { ...opts, params }).catch(() => null);
    const [providers, daily, dailyCredit, hourly, hourlyCredit, performance, summaryRaw, byModelMonth] = await Promise.all([
      soft('/v1/usage/by-provider', { window: w }),
      soft('/v1/usage/daily', { days: 14 }),
      soft('/v1/usage/daily-credit', { days: 14 }),
      soft('/v1/usage/hourly'),
      soft('/v1/usage/hourly-credit'),
      soft('/v1/usage/performance', { hours: w === 'today' ? 24 : (w === 'week' ? 168 : 720), group_by: 'model' }),
      soft('/v1/usage/summary', { window: w }),
      w === 'month' ? null : soft('/v1/usage/by-model', { window: 'month' }),
    ]);
    // Gateway daily/hourly rows lack total_tokens; derive it so charts can use one key.
    const withTotal = (obj) => {
      if (!obj || !Array.isArray(obj.data)) return obj;
      return { ...obj, data: obj.data.map((r) => ({ ...r, total_tokens: Number(r.total_tokens) || (Number(r.req_tokens) || 0) + (Number(r.rsp_tokens) || 0) })) };
    };
    return {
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
      providers,
      daily: withTotal(clampPanelSeries(first?.id, 'daily', daily, (row) => row?.date)),
      dailyCredit: withTotal(clampPanelSeries(first?.id, 'dailyCredit', dailyCredit, (row) => row?.date)),
      hourly: withTotal(clampPanelSeries(first?.id, 'hourly', hourly, (row) => row?.ts)),
      hourlyCredit: withTotal(clampPanelSeries(first?.id, 'hourlyCredit', hourlyCredit, (row) => row?.ts)),
      performance,
      summaryRaw,
      byModelMonth: clampPanelSeries(first?.id, 'byModelMonth:' + w, byModelMonth?.data, (row) => row?.model),
      catalog: modelStore.list(),
      limits,
    };
  };

  const panelData = (window, accountId) => {
    const w = ['today', 'week', 'month'].includes(window) ? window : 'today';
    const cacheKey = w + '#' + String(accountId || '');
    return panelDataCache.load(cacheKey, () => buildPanelData(w, accountId), { generation: panelDataGeneration() + '#' + String(accountId || '') });
  };

  return async (req, res) => {
    try {
      const origin = req.headers?.origin;
      if (!isAllowedOrigin(origin, req.headers?.['x-forwarded-host'] || req.headers?.host, allowOrigins)) { json(res, 403, { error: 'origin not allowed' }); return; }
      const url = new URL(req.url || '/', 'http://localhost');
      const path = url.pathname.slice(usagePath.length) || '/';
      if (path === '/summary' && req.method === 'GET') { json(res, 200, await getSummary()); return; }
      if (path === '/summary/refresh' && req.method === 'POST') { json(res, 200, await forceSummaryRefresh()); return; }
      if (path === '/panel-data' && req.method === 'GET') { json(res, 200, await panelData(url.searchParams.get('window') || 'today', url.searchParams.get('account') || '')); return; }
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
        panelDataCache.invalidate();
        json(res, 200, { mode });
        return;
      }
      // Serve the repository's original BlueRegionUsage panel locally.
      // config.js is generated from the plugin's account pool so no second login is needed.
      if (path === '/gateway' && req.method === 'GET') {
        const accountId = url.searchParams.get('account') || '';
        const apiPath = url.searchParams.get('path') || '';
        const allowed = ['/v1/models', '/v1/usage/summary', '/v1/usage/daily', '/v1/usage/daily-credit', '/v1/usage/hourly', '/v1/usage/hourly-credit', '/v1/usage/by-model', '/v1/usage/by-provider', '/v1/usage/performance'];
        if (!allowed.includes(apiPath)) { json(res, 400, { error: 'path not allowed' }); return; }
        const account = accountId
          ? pool.accounts.find((a) => a.enabled && a.id === accountId)
          : pool.accounts.find((a) => a.enabled);
        if (!account) { json(res, accountId ? 404 : 400, { error: accountId ? 'account not found' : 'no enabled account' }); return; }
        const params = {};
        for (const [k, v] of url.searchParams.entries()) if (!['account', 'path'].includes(k)) params[k] = v;
        const body = await gateway.getJson(apiPath, { apiKey: account.apiKey, params });
        json(res, 200, body);
        return;
      }
      if (path === '/panel/config.js' && req.method === 'GET') {
        const wantedId = url.searchParams.get('account');
        const first = wantedId
          ? pool.accounts.find((a) => a.enabled && a.id === wantedId)
          : pool.accounts.find((a) => a.enabled);
        if (wantedId && !first) { json(res, 404, { error: 'account not found' }); return; }
        const injected = {
          gatewayBaseUrl: gateway.root,
          proxy: true,
          accountId: first ? first.id : '',
          trendDays: 14, theme: 'auto', numberStyle: 'wan',
          panelDataCacheMinutes: Math.max(1, toNumber(value('panelDataCacheMinutes'), 2)),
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
              const m = await gateway.getJson('/v1/models', { apiKey: realKey, signal: AbortSignal.timeout(3000) });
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
}

export function mountUsageRoutes(ctx, deps) {
  ctx.effect(() => {
    const webServer = typeof ctx.get === 'function' ? ctx.get('webServer', false) : undefined;
    if (!webServer || typeof webServer.register !== 'function') {
      deps.logger.warn?.('[blueregion] 未找到 webServer 服务，用量 HTTP 路由未挂载');
      return () => {};
    }
    const handler = createHttpHandler(deps);
    const dispose = webServer.register({ kind: 'prefix', path: deps.usagePath, handler });
    deps.logger.info?.('[blueregion] 用量/账号池路由已挂载：' + deps.usagePath + '/usage, ' + deps.usagePath + '/pool');
    return dispose;
  });
}
