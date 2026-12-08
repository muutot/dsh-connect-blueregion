// smoke.mjs - mock-gateway tests; run with: npm test
process.env.BLUEREGION_TEST_STUB = '1';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import vm from 'node:vm';
import { gatewayRoot, openAiBase, maskKey } from '../lib/util.js';
import { AccountPool } from '../lib/pool.js';
import { QuotaGuard, windowResetMs } from '../lib/quota.js';
import { ModelStore } from '../lib/models.js';
import { normalizeUsage } from '../lib/usage.js';
import { GatewayClient } from '../lib/gateway.js';
import { createSseParser, toTokenUsage } from '../lib/sse.js';
import { aggregateUsage } from '../lib/usage.js';

const server = http.createServer((req, res) => {
  const key = (req.headers.authorization || '').replace(/^Bearer /, '');
  const url = new URL(req.url, 'http://localhost');
  const send = (status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  if (key === 'api-key-bad') return send(401, { error: { message: 'invalid api key' } });
  if (url.pathname === '/v1/models') {
    if (key === 'api-key-limit') return send(429, { error: { message: 'rate limited' } }, { 'Retry-After': '1' });
    return send(200, { object: 'list', data: [
      { id: 'glm-5.3', name: 'GLM 5.3', credit: 2.5 },
      { id: 'kimi-k2', name: 'Kimi K2', vision: true, credit: 0.5 },
    ] });
  }
  if (url.pathname === '/v1/usage/summary') {
    const value = key === 'api-key-a' ? 100 : 50;
    return send(200, { total_tokens: value, req_tokens: value, rsp_tokens: 0, cached_tokens: 0, cache_hit_rate: 0.5, request_count: key === 'api-key-a' ? 2 : 1 });
  }
  if (url.pathname === '/v1/usage/by-model') {
    const credit = key === 'api-key-quota' ? 999 : (key === 'api-key-a' ? 1.5 : 0.5);
    return send(200, { data: [{ model: 'glm-5.3', total_tokens: key === 'api-key-a' ? 100 : 50, request_count: 1, credit }] });
  }
  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frames = [
      { choices: [{ index: 0, delta: { content: '你' } }] },
      { choices: [{ index: 0, delta: { content: '好' } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '{"x":' } }] } }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
    ];
    for (const frame of frames) res.write('data: ' + JSON.stringify(frame) + '\n\n');
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }
  return send(404, { error: 'not found' });
});

let base;
test.before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});
test.after(async () => { await new Promise((resolve) => server.close(resolve)); });

function tempFile() { return path.join(mkdtempSync(path.join(os.tmpdir(), 'blueregion-')), 'accounts.json'); }

test('URL normalisation and key masking', () => {
  assert.equal(gatewayRoot(base + '/v1'), base);
  assert.equal(openAiBase(base), base + '/v1');
  assert.equal(openAiBase(base + '/v1/'), base + '/v1');
  assert.match(maskKey('api-key-abcdef123456'), /^api-key-.*••••/);
});

test('account pool persists, rotates and cools down keys', () => {
  const file = tempFile();
  const pool = new AccountPool({ file, rotation: 'round-robin' });
  pool.add('api-key-a', 'A');
  pool.add('api-key-b', 'B');
  pool.add('api-key-a');
  assert.equal(pool.status().total, 2);
  assert.ok(statSync(file).size > 0);
  assert.notEqual(pool.pick().apiKey, pool.pick().apiKey);
  const bad = pool.pick();
  pool.reportFailure(bad, 401);
  assert.ok(pool.publicView(bad).coolingMs > 0);
  assert.equal(new AccountPool({ file }).status().total, 2);
  assert.equal(pool.remove('api-key-a'), true);
  assert.equal(new AccountPool({ file }).status().total, 1);
});

test('gateway rotates off a rejected key', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const bad = pool.add('api-key-bad', 'bad');
  pool.add('api-key-a', 'good');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const { result } = await gateway.withKey(pool, (key) => gateway.models({ apiKey: key }), { label: 'models' });
  assert.equal(result.data.length, 2);
  assert.ok(pool.publicView(bad).coolingMs > 0);
});

test('SSE parser handles split frames and [DONE]', () => {
  const parser = createSseParser();
  const events = [
    ...parser.push('data: {"a":1}\n\ndata: {"a":'),
    ...parser.push('2}\n\ndata: [DONE]\n\n'),
  ];
  assert.equal(events.length, 3);
  assert.equal(events[0].data.a, 1);
  assert.equal(events[1].data.a, 2);
  assert.equal(events[2].event, 'done');
  assert.deepEqual(toTokenUsage({ prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 }), { inputTokens: 12, outputTokens: 3, totalTokens: 15 });
});

test('usage aggregation keeps per-key attribution and tolerates a bad key', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  pool.add('api-key-bad', 'bad');
  pool.add('api-key-b', 'B');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const report = await aggregateUsage(gateway, pool, 'today');
  assert.equal(report.available, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.totals.totalTokens, 150);
  assert.equal(report.totals.credit, 2);
  assert.equal(report.accounts[1].ok, false);
});

test('adapter streams text, tool calls, usage and finish', async () => {
  const { BlueregionAdapter } = await import('../lib/adapter.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const adapter = new BlueregionAdapter({ gateway, pool });
  const models = await adapter.listModels('blueregion');
  assert.equal(models.length, 2);
  const chunks = [];
  for await (const chunk of adapter.stream({ provider: 'blueregion', model: 'glm-5.3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) chunks.push(chunk);
  assert.equal(chunks.filter((c) => c.type === 'text-delta').length, 2);
  assert.ok(chunks.some((c) => c.type === 'tool-call-delta'));
  assert.ok(chunks.some((c) => c.type === 'usage' && c.usage.outputTokens === 5));
  assert.equal(chunks.at(-1).type, 'finish');
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
});

test('pool enable/disable persists', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-a', 'A');
  pool.add('api-key-b', 'B');
  assert.equal(pool.setEnabled(a.id, false), true);
  assert.equal(new AccountPool({ file }).status().enabled, 1);
  pool.setEnabled(a.id, true);
  assert.equal(new AccountPool({ file }).status().enabled, 2);
});

test('settings page registers the DSH settings.section slot', async () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const calls = [];
  const sandbox = {
    window: { __ModuleLoader__: { load: (mod) => { loaded = mod; } } },
    console: { warn() {} },
    encodeURIComponent,
    MutationObserver: undefined,
    document: undefined,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, text: async () => '{}' }; },
  };
  vm.runInNewContext(src, sandbox);
  assert.ok(loaded, 'module loader was called');
  const React = { createElement: (...args) => ({ args }), useState: (v) => [v, () => {}], useEffect: () => {} };
  const mod = loaded.factory((name) => { assert.equal(name, 'react'); return React; });
  assert.equal(typeof mod.apply, 'function');
  assert.equal(mod.inject.length, 1);
  assert.equal(mod.inject[0], 'slots');
  const slots = {};
  const ctx = {
    slots: {
      inject: (name, register) => { slots[name] = register(); return () => {}; },
      register: (meta, component) => { slots[meta.name + '#' + (meta.key || meta.id || '')] = { meta, component }; return { meta, component }; },
    },
    effect: (fn) => { fn(); return () => {}; },
  };
  mod.apply(ctx);
  const section = slots['settings.section'];
  assert.equal(section.meta.id, 'blueregion');
  assert.equal(section.meta.label, '蓝区');
  assert.equal(section.meta.name, 'settings.section');
  assert.equal(slots['conversation.input.right'].meta.id, 'blueregion-composer-usage');
  assert.equal(slots['sidebar.panellist'].meta.name, 'sidebar.panellist');
  assert.equal(slots['main'].meta.key, 'blueregion');
  const tree = mod.__test.BlueregionSection();
  assert.equal(tree.args.length, 4);
  const tabs = tree.args[2].args[2].map((b) => String(b.args?.[2] || ''));
  assert.deepEqual(Array.from(tabs), ['账号池', '模型', '用量', '网关', '看板']);
  assert.equal(mod.__test.abbrev(12345), '1.2万');
  await mod.__test.api('/pool');
  assert.equal(calls[0].url, '/blueregion/pool');
});

test('sidebar panel serves the repository original panel locally', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, console: { warn() {} }, encodeURIComponent, MutationObserver: undefined, document: undefined, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  vm.runInNewContext(src, sandbox);
  const React = { createElement: (...args) => ({ args }), useState: () => [null, () => {}], useEffect: () => {} };
  const mod = loaded.factory(() => React);
  const page = mod.__test.PanelPage();
  assert.equal(page.args[0], 'iframe');
  assert.equal(page.args[1].src, '/blueregion/panel/index.html');
  const icon = mod.__test.PanelIcon();
  assert.equal(icon.args[0], 'svg');
  assert.equal(icon.args[1].viewBox, '0 0 16 16');
  assert.equal(icon.args[1].stroke, 'currentColor');

  assert.ok(src.includes('/blueregion/panel/index.html'));
});


test('summary numbers are read from gateway data wrapper', () => {
  const u = normalizeUsage({ data: { req_tokens: 100, rsp_tokens: 20, cached_tokens: 50, total_tokens: 120, request_count: 7, cache_hit_rate: 0.5 } }, { data: [{ model: 'm', total_tokens: 120, credit: 1 }] });
  assert.equal(u.totalTokens, 120);
  assert.equal(u.inputTokens, 100);
  assert.equal(u.requestCount, 7);
  assert.equal(u.cacheHitRate, 0.5);
});

test('model visibility store filters catalog and remembers credit', () => {
  const file = tempFile();
  const store = new ModelStore({ file });
  store.sync([{ id: 'm1', name: 'Model 1', credit: 1.2 }, { id: 'm2', name: 'Model 2', credit: 0.5 }]);
  assert.equal(store.isVisible('m1'), true);
  assert.equal(store.setVisible('m2', false), false);
  assert.equal(new ModelStore({ file }).isVisible('m2'), false);
  assert.equal(store.creditOf('m1'), 1.2);
  store.setMode('whitelist');
  store.setVisible('m1', true);
  assert.equal(store.isVisible('m2'), false);
  assert.equal(new ModelStore({ file }).state.mode, 'whitelist');
});

test('adapter catalog filters hidden models and shows credit', async () => {
  const { BlueregionAdapter } = await import('../lib/adapter.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  const store = new ModelStore({ file: tempFile() });
  store.setVisible('kimi-k2', false);
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const adapter = new BlueregionAdapter({ gateway, pool, modelStore: store });
  const models = await adapter.listModels('blueregion');
  assert.equal(models.length, 1);
  assert.equal(models[0].id, 'glm-5.3');
  assert.match(models[0].name, /2\.5x/);
  assert.equal(models[0].description, 'Credit 2.5x');
  const resolved = await adapter.resolveModel('blueregion', 'glm-5.3');
  assert.equal(resolved.context.contextWindow, 131072);
  store.setContextWindow('glm-5.3', 262144);
  adapter.invalidateCatalog();
  const withOverride = await adapter.resolveModel('blueregion', 'glm-5.3');
  assert.equal(withOverride.context.contextWindow, 262144);
  assert.equal(new ModelStore({ file: store.file }).contextWindowOf('glm-5.3'), 262144);
});

test('batch context window applies to all or selected models', () => {
  const file = tempFile();
  const store = new ModelStore({ file });
  store.sync([{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }]);
  assert.equal(store.setContextWindows(undefined, 524288), 2);
  assert.equal(store.contextWindowOf('m1'), 524288);
  assert.equal(store.contextWindowOf('m2'), 524288);
  assert.equal(store.setContextWindows(['m1'], 1048576), 1);
  assert.equal(store.contextWindowOf('m1'), 1048576);
  assert.equal(store.contextWindowOf('m2'), 524288);
  assert.equal(new ModelStore({ file }).contextWindowOf('m1'), 1048576);
});

test('apply-to-all loops the single route and keeps one checkbox per model', async () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const calls = [];
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, console: { warn() {} }, encodeURIComponent, MutationObserver: undefined, document: undefined,
    fetch: async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, text: async () => '{}' }; } };
  vm.runInNewContext(src, sandbox);
  const sample = { mode: 'all', defaultContextWindow: 131072, models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] };
  const React = { createElement: (tag, props, ...children) => ({ tag, props, children }), useState: (v) => [v === null ? sample : v, () => {}], useEffect: () => {} };
  const mod = loaded.factory(() => React);
  const nodes = [];
  const walk = (node) => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (!node || typeof node !== 'object') return;
    nodes.push(node);
    for (const child of node.children || []) walk(child);
    if (node.props && node.props.children) walk(node.props.children);
  };
  walk(mod.__test.ModelCard());
  // 2 checkboxes per model now: visibility + image support
  assert.equal(nodes.filter((n) => n.tag === 'input' && n.props.type === 'checkbox').length, 4);
  const all = nodes.find((n) => n.tag === 'button' && String(n.children?.[0] || '').includes('应用到全部'));
  assert.ok(all);
  await all.props.onClick();
  const writes = calls.filter((c) => c.url === '/blueregion/model-context-window' && c.init?.method === 'POST');
  assert.equal(writes.length, 2);
  assert.match(writes[0].init.body, /"contextWindow":131072/);
});



test('composer chip shows daily/monthly credit only for this provider', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, console: { warn() {} }, encodeURIComponent, MutationObserver: undefined, document: undefined, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  vm.runInNewContext(src, sandbox);
  const sample = { daily: { credit: 3.2, limit: 100 }, monthly: { credit: 15, limit: 1000 } };
  const React = { createElement: (tag, props, ...children) => ({ tag, props, children }), useState: () => [sample, () => {}], useEffect: () => {} };
  const mod = loaded.factory(() => React);
  const chip = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'other' } }) });
  assert.equal(chip, null);
  const own = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) });
  assert.ok(own);
  assert.equal(own.children[0].tag, 'button');
  assert.match(own.children[1].children[0], /日 3\.2\/100 · 月 15\/1000/);
});

test('mode buttons keep readable text in light themes', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, console: { warn() {} }, encodeURIComponent, MutationObserver: undefined, document: undefined, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  vm.runInNewContext(src, sandbox);
  const React = { createElement: (tag, props, ...children) => ({ tag, props, children }), useState: (v) => [v === null ? { mode: 'all', models: [] } : v, () => {}], useEffect: () => {} };
  const mod = loaded.factory(() => React);
  const buttons = [];
  const walk = (node) => {
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (!node || typeof node !== 'object') return;
    if (node.tag === 'button') buttons.push(node);
    for (const child of node.children || []) walk(child);
    if (node.props && node.props.children) walk(node.props.children);
  };
  walk(mod.__test.ModelCard());
  const active = buttons.find((b) => String(b.children?.[0] || '').includes('全部模型'));
  const inactive = buttons.find((b) => String(b.children?.[0] || '').includes('仅勾选的'));
  assert.ok(active && inactive);
  assert.equal(active.props.style.color, '#ffffff');
  assert.match(String(active.children[0]), /^✓ /);
  assert.notEqual(inactive.props.style.color, '#ffffff');
  assert.ok(buttons.some((b) => String(b.children?.[0] || '').includes('应用到全部')));
  assert.ok(buttons.some((b) => String(b.children?.[0] || '') === '256k'));
});



test('settings routes allow same-origin POST but block cross-site', async () => {
  const { isAllowedOrigin } = await import('../lib/index.js');
  assert.equal(isAllowedOrigin(null, '127.0.0.1:57510', []), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:57510', '127.0.0.1:57510', []), true);
  assert.equal(isAllowedOrigin('https://evil.example', '127.0.0.1:57510', []), false);
  assert.equal(isAllowedOrigin('https://evil.example', '127.0.0.1:57510', ['https://evil.example']), true);
});

test('quota windows roll over in UTC+8', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const day = windowResetMs('today', now) - now;
  const week = windowResetMs('week', now) - now;
  const month = windowResetMs('month', now) - now;
  assert.ok(day > 0 && day <= 24 * 3600e3);
  assert.ok(week > 0 && week <= 7 * 24 * 3600e3);
  assert.ok(month > 0 && month <= 31 * 24 * 3600e3);
});

test('quota guard marks an exhausted key and pool rotates', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const guard = new QuotaGuard({ gateway, pool, limits: { daily: 1, weekly: 0, monthly: 0 }, cacheMs: 0 });
  const hit = await guard.apply(q);
  assert.ok(hit);
  assert.equal(hit.window, 'today');
  assert.ok(pool.publicView(q).quotaMs > 0);
  assert.equal(pool.pick().apiKey, 'api-key-a');
});

test('adapter switches away from a quota-exhausted key', async () => {
  const { BlueregionAdapter } = await import('../lib/adapter.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  const good = pool.add('api-key-a', 'A');
  pool.setLimits(good.id, { daily: 1000, weekly: 0, monthly: 0 });
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const guard = new QuotaGuard({ gateway, pool, limits: { daily: 1, weekly: 0, monthly: 0 }, cacheMs: 0 });
  const adapter = new BlueregionAdapter({ gateway, pool, quotaGuard: guard });
  const models = await adapter.listModels('blueregion');
  assert.equal(models.length, 2);
  assert.ok(q.quotaUntil > Date.now());
  assert.equal(q.useCount, 0);
  assert.equal(pool.accounts.find((a) => a.apiKey === 'api-key-a').useCount, 1);
});

test('per-key limits override global defaults', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  assert.equal(pool.setLimits(q.id, { daily: 1000, weekly: 0, monthly: 0 }), true);
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const guard = new QuotaGuard({ gateway, pool, limits: { daily: 1 }, cacheMs: 0 });
  assert.equal(await guard.apply(q), null);
  assert.equal(q.quotaUntil, 0);
});

test('all keys quota-blocked fails explicitly', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const guard = new QuotaGuard({ gateway, pool, limits: { daily: 1 }, cacheMs: 0 });
  await guard.apply(q);
  assert.throws(() => pool.pick(), /限额/);
});

test('production-shaped config keys enable the quota guard', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const guard = new QuotaGuard({ gateway, pool, limits: { dailyCreditLimit: 1, weeklyCreditLimit: 0, monthlyCreditLimit: 0 }, cacheMs: 0 });
  const hit = await guard.apply(q);
  assert.ok(hit);
  assert.equal(hit.limit, 1);
});




test('toOpenAiMessages preserves DSH input_image blocks', async () => {
  const { toOpenAiMessages } = await import('../lib/messages.js');
  const tiny = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';
  const out = toOpenAiMessages([{ role: 'user', content: [
    { type: 'input_text', text: 'what is this' },
    { type: 'input_image', detail: 'auto', image_url: 'data:image/png;base64,' + tiny },
  ] }]);
  assert.equal(out.length, 1);
  assert.equal(out[0].content[0].type, 'text');
  assert.equal(out[0].content[1].type, 'image_url');
  assert.match(out[0].content[1].image_url.url, /^data:image\/png;base64,iVBOR/);
  assert.equal(out[0].content[1].image_url.detail, 'auto');
});

test('toOpenAiMessages resolves DSH attachmentId into data URL', async () => {
  const { toOpenAiMessages } = await import('../lib/messages.js');
  const out = toOpenAiMessages([{ role: 'user', content: [
    { type: 'image', attachment: { attachmentId: 'sha256:d7a9e3afc94a90ef0d2603a529244d4afda0ba21aa1195a037b7e5eab243306b', mediaType: 'image/png', bytes: 37452, name: 'image.png' } },
    { type: 'text', text: 'can you see it' },
  ] }]);
  const img = out[0].content.find((p) => p.type === 'image_url');
  assert.ok(img, 'image part preserved');
  assert.match(img.image_url.url, /^data:image\/png;base64,/);
});
