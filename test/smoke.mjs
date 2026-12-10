// smoke.mjs - mock-gateway tests; run with: npm test
process.env.BLUEREGION_TEST_STUB = '1';
process.env.DSH_HOME ||= 'B:\\Software\\AI\\DSH\\home';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import vm from 'node:vm';
import { gatewayRoot, openAiBase, maskKey } from '../lib/util.js';
import { AccountPool } from '../lib/pool.js';
import { QuotaGuard, windowResetMs } from '../lib/quota.js';
import { ModelStore } from '../lib/models.js';
import { normalizeUsage } from '../lib/usage.js';
import { GatewayClient } from '../lib/gateway.js';
import { createSseParser, toTokenUsage } from '../lib/sse.js';
import { aggregateUsage, aggregateUsageFromAnchors } from '../lib/usage.js';
import { RetryScheduler, retryDelay, ANCHOR_RETRY_DELAYS } from '../lib/retry-scheduler.js';

const { acceptTranslationEvent, createTranslationState, normalizeTools, upstreamFailure } = await import('../lib/chat-translate.js');
import { registerCommands } from '../lib/dsh-commands.js';
import { createHttpHandler, mountUsageRoutes } from '../lib/http-router.js';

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

test('failed account uses its same-window high-water in aggregate totals', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const good = pool.add('api-key-a', 'A');
  const bad = pool.add('api-key-bad', 'bad');
  const now = Date.now();
  pool.observeUsage(bad, 'today', { credit: 7, totalTokens: 70, requestCount: 3 }, now);
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const report = await aggregateUsage(gateway, pool, 'today');
  assert.equal(report.available, 1);
  assert.equal(report.failed, 1);
  const badRow = report.accounts.find((r) => r.id === bad.id);
  assert.equal(badRow.ok, false);
  assert.equal(badRow.fallback, true);
  assert.equal(badRow.usage.credit, 7);
  assert.equal(report.totals.credit, 8.5, 'good 1.5 + failed-account high-water 7');
  assert.equal(report.totals.totalTokens, 170, 'good 100 + failed-account high-water 70');
  assert.ok(good);
});

test('per-account high-water ignores lower same-window metrics and accepts higher ones', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-a', 'A');
  const now = Date.parse('2026-12-07T10:00:00Z');
  pool.observeUsage(a, 'today', { credit: 10, totalTokens: 100, requestCount: 2 }, now);
  const lower = pool.observeUsage(a, 'today', { credit: 6, totalTokens: 60, requestCount: 1 }, now + 1000);
  assert.equal(lower.credit, 10);
  assert.equal(lower.totalTokens, 100);
  assert.equal(lower.requestCount, 2);
  const equal = pool.observeUsage(a, 'today', { credit: 10 }, now + 2000);
  assert.equal(equal.credit, 10);
  const higher = pool.observeUsage(a, 'today', { credit: 12, totalTokens: 130 }, now + 3000);
  assert.equal(higher.credit, 12);
  assert.equal(higher.totalTokens, 130);
  assert.equal(pool.highWaterFor(a, 'week', now), null, 'windows stay independent');
  assert.equal(pool.highWaterFor(a, 'month', now), null, 'windows stay independent');
});

test('per-account high-water isolates accounts and accepts a lower baseline at reset', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-a', 'A');
  const b = pool.add('api-key-b', 'B');
  const now = Date.parse('2026-12-07T10:00:00Z');
  pool.observeUsage(a, 'today', { credit: 12 }, now);
  const bLower = pool.observeUsage(b, 'today', { credit: 1 }, now);
  assert.equal(bLower.credit, 1);
  assert.equal(pool.highWaterFor(a, 'today', now).credit, 12);
  const futureNow = windowResetMs('today', now) + 60_000;
  const reset = pool.observeUsage(a, 'today', { credit: 3 }, futureNow);
  assert.equal(reset.credit, 3);
  assert.equal(pool.highWaterFor(a, 'today', now), null, 'old window is no longer active');
  assert.equal(pool.highWaterFor(a, 'today', futureNow).credit, 3);
});

test('persisted usage high-water survives a new AccountPool', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-a', 'A');
  const now = Date.now();
  pool.observeUsage(a, 'today', { credit: 9, totalTokens: 90 }, now);
  pool.observeUsage(a, 'month', { credit: 30 }, now);
  const saved = JSON.parse(readFileSync(file, 'utf8')).accounts.find((r) => r.apiKey === a.apiKey);
  assert.equal(saved.usageHighWater.today.credit, 9);
  assert.equal(saved.usageHighWater.month.credit, 30);
  const restored = new AccountPool({ file });
  const row = restored.find(a.id);
  assert.equal(restored.highWaterFor(row, 'today', now).credit, 9);
  assert.equal(restored.highWaterFor(row, 'month', now).credit, 30);
});

test('aggregateUsage applies per-account high-water before aggregating', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-a', 'A');
  const b = pool.add('api-key-b', 'B');
  const now = Date.now();
  pool.observeUsage(a, 'today', { credit: 5, totalTokens: 50 }, now);
  const gateway = {
    getJson: async (path, opts) => {
      const credit = opts.apiKey === a.apiKey ? 1 : 4;
      const tokens = opts.apiKey === a.apiKey ? 10 : 40;
      if (path === '/v1/usage/by-model') return { data: [{ model: 'm', total_tokens: tokens, request_count: 1, credit }] };
      return { data: { total_tokens: tokens, req_tokens: tokens, rsp_tokens: 0, request_count: 1 } };
    },
  };
  const report = await aggregateUsage(gateway, pool, 'today');
  assert.equal(report.available, 2);
  assert.equal(report.totals.credit, 9, 'A high-water 5 + B raw 4');
  assert.equal(report.totals.totalTokens, 90, 'A high-water 50 + B raw 40');
  assert.equal(report.accounts.find((r) => r.id === a.id).usage.credit, 5);
  assert.equal(report.accounts.find((r) => r.id === b.id).usage.credit, 4);
});

test('quota guard shares the same per-account high-water credit', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const q = pool.add('api-key-quota', 'Q');
  let credit = 3;
  const gateway = { getJson: async () => ({ data: [{ model: 'm', credit }] }) };
  const guard = new QuotaGuard({ gateway, pool, limits: { daily: 10 }, cacheMs: 0 });
  assert.equal(await guard.creditFor(q, 'today'), 3);
  credit = 1;
  assert.equal(await guard.creditFor(q, 'today'), 3);
  assert.equal(pool.highWaterFor(q, 'today').credit, 3);
});

test('chat translation merges interleaved tool deltas into one logical call', () => {
  const chunks = [];
  const state = createTranslationState((chunk) => chunks.push(chunk));
  acceptTranslationEvent({ event: 'message', data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'f', arguments: '{"x":' } }] } }] } }, state, {});
  acceptTranslationEvent({ event: 'message', data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] } }, state, {});
  state.finish();
  const calls = chunks.filter((c) => c.type === 'tool-call-delta');
  assert.equal(calls.length, 2);
  assert.equal(new Set(calls.map((c) => c.index)).size, 1);
  assert.equal(calls[0].id, 'call_1');
  assert.equal(calls.map((c) => c.argumentsDelta).join(''), '{"x":1}');
  assert.deepEqual(chunks.at(-1), { type: 'block-end', index: calls[0].index, block: { type: 'tool-call', id: 'call_1', name: 'f', arguments: '{"x":1}' } });
  assert.equal(state.sawTools(), true);
});

test('chat translation closes reasoning and text blocks before usage', () => {
  const chunks = [];
  const state = createTranslationState((chunk) => chunks.push(chunk));
  acceptTranslationEvent({ event: 'message', data: { choices: [{ delta: { reasoning: 'thinking' } }] } }, state, {});
  acceptTranslationEvent({ event: 'message', data: { choices: [{ delta: { content: 'answer' } }] } }, state, {});
  state.usage({ prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 });
  state.finish();
  assert.deepEqual(chunks.filter((c) => c.type === 'block-start').map((c) => c.blockType), ['reasoning', 'text']);
  assert.deepEqual(chunks.filter((c) => c.type === 'block-end').map((c) => c.block), [
    { type: 'reasoning', text: 'thinking' },
    { type: 'text', text: 'answer' },
  ]);
  assert.equal(chunks[1].type, 'reasoning-delta');
  assert.equal(chunks[3].type, 'text-delta');
  assert.deepEqual(chunks.at(-1), { type: 'usage', usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } });
  assert.equal(state.sawTools(), false);
});

test('chat translation reports SSE failures and maps upstream errors', () => {
  let failure = null;
  acceptTranslationEvent({ event: 'message', data: { error: { message: 'upstream broke' } } }, {}, { failure: (err) => { failure = err; } });
  assert.match(failure.message, /upstream broke/);
  assert.deepEqual(upstreamFailure({ status: 401, message: 'bad key' }), { message: 'bad key', code: 'AUTH', status: 401 });
  assert.deepEqual(upstreamFailure({ code: 'RATE_LIMIT', message: 'slow down' }), { message: 'slow down', code: 'RATE_LIMIT' });
  assert.deepEqual(upstreamFailure({ code: 'QUOTA', message: 'empty' }), { message: 'empty', code: 'QUOTA' });
  assert.deepEqual(upstreamFailure({ name: 'AbortError', message: 'bye' }), { message: 'bye', code: 'ABORTED' });
  assert.deepEqual(upstreamFailure({ code: 'TIMEOUT', message: 'late' }), { message: 'late', code: 'TIMEOUT' });
  assert.deepEqual(upstreamFailure(new Error('mystery')), { message: 'mystery', code: 'UNKNOWN' });
});

test('chat translation normalizes bare and OpenAI tool definitions', () => {
  const tools = normalizeTools([{ name: 'bare', description: 'desc', parameters: { type: 'object' } }, { type: 'function', function: { name: 'already', parameters: {} } }, null]);
  assert.deepEqual(tools, [
    { type: 'function', function: { name: 'bare', description: 'desc', parameters: { type: 'object' } } },
    { type: 'function', function: { name: 'already', parameters: {} } },
  ]);
  assert.deepEqual(normalizeTools(undefined), []);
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



test('composer chip shows only configured daily/weekly/monthly limits for this provider', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let loaded = null;
  const sandbox = { window: { __ModuleLoader__: { load: (m) => { loaded = m; } } }, console: { warn() {} }, encodeURIComponent, MutationObserver: undefined, document: undefined, fetch: async () => ({ ok: true, status: 200, text: async () => '{}' }) };
  vm.runInNewContext(src, sandbox);
  let sample = { daily: { credit: 3.2, limit: 100 }, weekly: { credit: 8, limit: 200 }, monthly: { credit: 15, limit: 1000 } };
  const React = { createElement: (tag, props, ...children) => ({ tag, props, children }), useState: () => [sample, () => {}], useEffect: () => {} };
  const mod = loaded.factory(() => React);
  const other = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'other' } }) });
  assert.equal(other, null);
  const own = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) });
  assert.ok(own);
  assert.equal(own.children[0].tag, 'button');
  assert.match(own.children[1].children[0], /日 3\.2\/100 · 周 8\/200 · 月 15\/1000/);
  sample = { daily: { credit: 3.2, limit: 100 }, weekly: { credit: 8, limit: 0 }, monthly: { credit: 15, limit: 0 } };
  const dailyOnly = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) });
  assert.ok(dailyOnly);
  assert.equal(dailyOnly.children[1].children[0], '日 3.2/100');
  sample = { daily: { credit: 3.2, limit: 0 }, weekly: { credit: 8, limit: 200 }, monthly: { credit: 15, limit: 0 } };
  const weeklyOnly = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) });
  assert.equal(weeklyOnly.children[1].children[0], '周 8/200');
  sample = { daily: { credit: 3.2, limit: 0 }, weekly: { credit: 8, limit: 0 }, monthly: { credit: 15, limit: 0 } };
  assert.equal(mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) }), null);
  sample = { stale: true, daily: { credit: 3.2, limit: 100 }, weekly: { credit: 8, limit: 0 }, monthly: { credit: 15, limit: 0 } };
  const stale = mod.__test.ComposerChip({ useProjection: () => ({ next: { provider: 'blueregion' } }) });
  assert.equal(stale.children[1].children[0], '~ 日 3.2/100');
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
test('SSE parser accepts CRLF frames and joined multiline data', () => {
  const p = createSseParser();
  assert.deepEqual(p.push('event: ping\r\ndata: {"a":1}\r\n\r\n'), [{ event: 'ping', data: { a: 1 } }]);
  const q = createSseParser();
  assert.deepEqual(q.push('data: {"a":\r\ndata: 1}\r\n\r\n'), [{ event: 'message', data: { a: 1 } }]);
  assert.deepEqual(q.push(': ping\r\n\r\n'), []);
});

test('toOpenAiMessages preserves block order around tool results', async () => {
  const { toOpenAiMessages } = await import('../lib/messages.js');
  const out = toOpenAiMessages([{ role: 'user', content: [
    { type: 'text', text: 'before' },
    { type: 'tool-result', toolCallId: 'c1', content: 'ok' },
    { type: 'text', text: 'after' },
  ] }]);
  assert.deepEqual(out.map((m) => m.role), ['user', 'tool', 'user']);
  assert.equal(out[0].content[0].text, 'before');
  assert.equal(out[2].content[0].text, 'after');
});

test('adapter tool-call deltas stay in one logical call', async () => {
  const { BlueregionAdapter } = await import('../lib/adapter.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  const adapter = new BlueregionAdapter({ gateway, pool });
  const chunks = [];
  for await (const chunk of adapter.stream({ provider: 'blueregion', model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })) chunks.push(chunk);
  const calls = chunks.filter((c) => c.type === 'tool-call-delta');
  assert.equal(calls.length, 2);
  assert.ok(calls.some((c) => c.argumentsDelta === '{"x":'));
  assert.ok(calls.some((c) => c.argumentsDelta === '1}'));
});

test('pool ids are exact and round-robin order stays stable when excluding', () => {
  const file = tempFile();
  const pool = new AccountPool({ file, rotation: 'round-robin' });
  const a = pool.add('api-key-aaa', 'A');
  const b = pool.add('api-key-bbb', 'B');
  const c = pool.add('api-key-ccc', 'C');
  assert.equal(pool.remove(a.id.slice(0, 6)), false);
  assert.equal(pool.setEnabled(b.id.slice(0, 6), false), false);
  assert.equal(pool.setLimits(c.id.slice(0, 6), { daily: 1 }), false);
  const picked = [pool.pick([a.id]).id, pool.pick([]).id, pool.pick([]).id];
  assert.equal(new Set(picked).size, 3);
  assert.ok(picked.includes(a.id) && picked.includes(b.id) && picked.includes(c.id));
});

test('ModelStore persisted state wins over config seed', () => {
  const file = tempFile();
  const first = new ModelStore({ file, mode: 'whitelist', visibleModels: ['m1'] });
  assert.equal(first.state.mode, 'whitelist');
  first.setMode('all');
  const reopened = new ModelStore({ file, mode: 'whitelist', visibleModels: ['m1'] });
  assert.equal(reopened.state.mode, 'all');
  assert.equal(reopened.isVisible('m1'), true);
});

test('panel config proxy mode validates without an API key', () => {
  const src = readFileSync(new URL('../panel/js/config.js', import.meta.url), 'utf8');
  const sandbox = { URL, window: { localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, APP_CONFIG: { proxy: true, gatewayBaseUrl: 'https://example.test', accountId: 'ak-1' } } };
  vm.runInNewContext(src, sandbox);
  const cfg = sandbox.window.BRU.config.load();
  const v = sandbox.window.BRU.config.validate(cfg);
  assert.equal(v.ok, true);
  assert.equal(cfg.proxy, true);
  assert.equal(cfg.accountId, 'ak-1');
  assert.equal(cfg.apiKey, undefined);
});

test('adapter emits first token before stream closes (DSH TPS compatibility)', async () => {
  const { BlueregionAdapter } = await import('../lib/adapter.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  let closedAt = 0;
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/v1/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'glm-5.3', name: 'GLM' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const stream = new ReadableStream({
      start(ctrl) {
        ctrl.enqueue('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }) + '\n\n');
        setTimeout(() => {
          ctrl.enqueue('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }) + '\n\n');
          ctrl.enqueue('data: [DONE]\n\n');
          closedAt = Date.now();
          ctrl.close();
        }, 120);
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000, fetchImpl });
  const adapter = new BlueregionAdapter({ gateway, pool });
  const chunks = [];
  let firstTokenAt = 0;
  for await (const chunk of adapter.stream({ provider: 'blueregion', model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })) {
    chunks.push(chunk);
    if (!firstTokenAt && chunk.type === 'text-delta') firstTokenAt = Date.now();
  }
  assert.ok(firstTokenAt > 0, 'first text delta observed');
  assert.ok(closedAt > firstTokenAt, 'first token must arrive before the body closes');
  assert.equal(chunks[0].type, 'block-start');
  assert.equal(chunks[1].type, 'text-delta');
  const usageIndex = chunks.findIndex((c) => c.type === 'usage');
  assert.ok(usageIndex > 1, 'usage must not precede the first token delta');
  assert.equal(chunks.at(-1).type, 'finish');
});

test('round-robin rotates correctly after deleting a middle key', () => {
  const file = tempFile();
  const pool = new AccountPool({ file, rotation: 'round-robin' });
  const a = pool.add('api-key-aaa', 'A');
  const b = pool.add('api-key-bbb', 'B');
  const c = pool.add('api-key-ccc', 'C');
  pool.remove(b.id);
  assert.deepEqual(pool.accounts.map((x) => x.order), [0, 2]);
  const picked = [pool.pick().id, pool.pick().id, pool.pick().id, pool.pick().id];
  assert.deepEqual(picked, [a.id, c.id, a.id, c.id]);
});

test('gateway clears timeout on fetch failure', async () => {
  let cleared = 0;
  const originalClear = globalThis.clearTimeout;
  globalThis.clearTimeout = (id) => { cleared += 1; return originalClear(id); };
  try {
    const gateway = new GatewayClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 60000, fetchImpl: async () => { throw new Error('boom'); } });
    await assert.rejects(() => gateway.getJson('/v1/models', { apiKey: 'api-key-a' }));
    assert.ok(cleared > 0, 'timeout timer must be cleared on fetch failure');
  } finally {
    globalThis.clearTimeout = originalClear;
  }
});

test('toOpenAiMessages keeps top-level tool role as tool', async () => {
  const { toOpenAiMessages } = await import('../lib/messages.js');
  const out = toOpenAiMessages([{ role: 'tool', tool_call_id: 'c1', content: 'done' }]);
  assert.deepEqual(out, [{ role: 'tool', tool_call_id: 'c1', content: 'done' }]);
});

test('ModelStore treats empty persisted object as fresh config', () => {
  const file = tempFile();
  writeFileSync(file, '{}');
  const store = new ModelStore({ file, mode: 'whitelist', visibleModels: ['m1'] });
  assert.equal(store.state.mode, 'whitelist');
  assert.equal(store.isVisible('m1'), true);
});

test('account order stays unique after delete and re-add', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const a = pool.add('api-key-aaa', 'A');
  const b = pool.add('api-key-bbb', 'B');
  const c = pool.add('api-key-ccc', 'C');
  pool.remove(b.id);
  const d = pool.add('api-key-ddd', 'D');
  assert.deepEqual(pool.accounts.map((x) => x.order), [0, 2, 3]);
  const picked = [pool.pick().id, pool.pick().id, pool.pick().id, pool.pick().id];
  assert.ok(picked.includes(c.id) && picked.includes(d.id));
  assert.ok(a.id && d.id);
});

test('dashboard uses cached panel-data route with backend-only scheduling', () => {
  const appSrc = readFileSync(new URL('../panel/js/app.js', import.meta.url), 'utf8');
  const fetchAll = appSrc.slice(appSrc.indexOf('function fetchAll'), appSrc.indexOf('function extractTtft'));
  assert.match(fetchAll, /API\.panelData\(p\.window, state\.cfg && state\.cfg\.accountId\)/);
  assert.doesNotMatch(fetchAll, /return fetchDirect\(\)/);
  assert.match(fetchAll, /panel-data unavailable/);
  const routerSrc = readFileSync(new URL('../lib/http-router.js', import.meta.url), 'utf8');
  assert.match(routerSrc, /panelDataCache\.load\(cacheKey,/);
  assert.match(routerSrc, /clampPanelSeries/);
  assert.match(routerSrc, /buildUsageReport/);
  const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(indexSrc, /new CacheState\(\{ generation: panelDataGeneration/);
});

test('shared CacheState coalesces loads and guards stale refreshes', async () => {
  const { CacheState } = await import('../lib/usage-cache.js');
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const cache = new CacheState({ generation: () => 'g1', ttl: () => 60_000 });
  const task = async () => { calls += 1; await gate; return { value: calls }; };
  const first = cache.load('k', task);
  const second = cache.load('k', task);
  assert.strictEqual(first, second);
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await first, { value: 1 });
  assert.equal(cache.get('k'), await second);
  cache.put('k', { value: 9 }, 'g1');
  assert.equal(cache.preserveStale('k', 'g1', Date.now(), { checkedAt: 1 }).stale, true);
  assert.equal(cache.get('k').value, 9);
  assert.equal(cache.get('k').checkedAt, 1);
  const version = cache.version('k');
  cache.reset('k');
  assert.equal(cache.version('k'), version + 1);
  assert.equal(cache.get('k'), null);
});

test('summary route never puts raw api keys in cache keys or generations', async () => {
  const { CacheState } = await import('../lib/usage-cache.js');
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  pool.add('api-key-b', 'B');
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect: (fn) => { fn(); return () => {}; },
    get: () => ({ register() { return () => {}; } }),
    llm: { registerConfigurableProviders() {}, registerAdapter: () => ({ replace() {} }) },
  };
  const app = await import('../lib/index.js');
  app.apply(ctx, {
    keysFile: file,
    apiKeys: [],
    baseUrl: base,
    mountUsageEndpoint: true,
    allowBrowserOrigins: ['*'],
    usageCacheMinutes: 5,
    panelDataCacheMinutes: 2,
    dailyCreditLimit: 0,
    weeklyCreditLimit: 0,
    monthlyCreditLimit: 0,
    modelMode: 'all',
  });
  const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  const body = indexSrc.slice(indexSrc.indexOf('const accountVersion'), indexSrc.indexOf('const invalidateSummary'));
  assert.doesNotMatch(body, /apiKey/);
  assert.match(body, /CacheState\.generationOf/);
  assert.ok(!CacheState.generationOf(['summary', pool.accounts.map((a) => a.id)]).includes('api-key-a'));
});

test('retry schedule uses 3s, 9s, 30s, 2min, then fixed 10min and resets after success', async () => {
  assert.deepEqual(ANCHOR_RETRY_DELAYS, [3000, 9000, 30000, 120000, 600000]);
  assert.equal(retryDelay(0), 3000);
  assert.equal(retryDelay(4), 600000);
  assert.equal(retryDelay(9), 600000);
  const delays = [];
  const scheduler = new RetryScheduler({ sleep: async (ms) => { delays.push(ms); } });
  let failures = 2;
  const result = await scheduler.request('anchor:week', async () => {
    if (failures-- > 0) throw new Error('temporary');
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.deepEqual(delays, [3000, 9000]);
  assert.equal(scheduler.pending.size, 0);
});

test('summary floor prevents large regression after backend drops a value', () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const now = Date.now();
  const high = { daily: { credit: 10 }, weekly: { credit: 50 }, monthly: { credit: 200 }, generatedAt: now, stale: false };
  pool.applySummaryFloor(high, now);
  const low = { daily: { credit: 9 }, weekly: { credit: 45 }, monthly: { credit: 180 }, generatedAt: now + 1000, stale: false };
  pool.applySummaryFloor(low, now + 1000);
  assert.equal(low.daily.credit, 10);
  assert.equal(low.weekly.credit, 50);
  assert.equal(low.monthly.credit, 200);
  assert.equal(low.stale, true, 'clamped values are marked stale');
  const reopened = new AccountPool({ file });
  const later = { daily: { credit: 1 }, weekly: { credit: 1 }, monthly: { credit: 1 }, generatedAt: now + 2000, stale: false };
  reopened.applySummaryFloor(later, now + 2000);
  assert.equal(later.daily.credit, 10);
  assert.equal(later.weekly.credit, 50);
  assert.equal(later.monthly.credit, 200);
});

test('summary derives week/month from today increment without full week/month requests', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  const account = pool.add('api-key-a', 'A');
  const now = Date.now();
  const anchorWeek = { credit: 100, totalTokens: 1000, inputTokens: 900, outputTokens: 100, cachedTokens: 800, requestCount: 10 };
  const anchorMonth = { credit: 300, totalTokens: 3000, inputTokens: 2700, outputTokens: 300, cachedTokens: 2400, requestCount: 30 };
  const anchorToday = { credit: 2, totalTokens: 20, inputTokens: 18, outputTokens: 2, cachedTokens: 16, requestCount: 1 };
  pool.captureUsageAnchor(account, 'week', anchorWeek, anchorToday, now);
  pool.captureUsageAnchor(account, 'month', anchorMonth, anchorToday, now);
  const currentToday = {
    totals: { ...anchorToday, creditComplete: true },
    accounts: [{ id: account.id, ok: true, usage: { ...anchorToday, credit: 2, models: [] } }],
  };
  const week = aggregateUsageFromAnchors(pool, 'week', currentToday, now);
  const month = aggregateUsageFromAnchors(pool, 'month', currentToday, now);
  assert.equal(week.projected, true);
  assert.equal(week.totals.credit, 100);
  assert.equal(month.totals.credit, 300);
  currentToday.accounts[0].usage.totalTokens = 30;
  currentToday.accounts[0].usage.inputTokens = 28;
  currentToday.accounts[0].usage.outputTokens = 2;
  currentToday.accounts[0].usage.cachedTokens = 24;
  currentToday.accounts[0].usage.requestCount = 2;
  currentToday.accounts[0].usage.credit = 5;
  const week2 = aggregateUsageFromAnchors(pool, 'week', currentToday, now);
  const month2 = aggregateUsageFromAnchors(pool, 'month', currentToday, now);
  assert.equal(week2.totals.credit, 103, 'week base 100 - old day 2 + new day 5');
  assert.equal(month2.totals.credit, 303, 'month base 300 - old day 2 + new day 5');
  assert.equal(week2.totals.totalTokens, 1010);
  assert.equal(month2.totals.totalTokens, 3010);
});

test('summary credits do not decrease within the same day/week/month', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  let credit = 1.5;
  gateway.getJson = async function (path) {
    if (path === '/v1/usage/by-model') return { data: [{ model: 'm', total_tokens: 10, credit }] };
    if (path === '/v1/usage/summary') return { data: { total_tokens: 10, req_tokens: 5, rsp_tokens: 5 } };
    return {};
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect: (fn) => { fn(); return () => {}; },
    get: (service) => service === 'webServer'
      ? { register({ handler }) { ctx.handler = handler; return () => {}; } }
      : { register() { return () => {}; } },
    llm: { registerConfigurableProviders() {}, registerAdapter: () => ({ replace() {} }) },
  };
  const app = await import('../lib/index.js');
  const plugin = app.apply(ctx, {
    keysFile: file, apiKeys: [], baseUrl: base, mountUsageEndpoint: true,
    allowBrowserOrigins: ['*'], usageCacheMinutes: 0, panelDataCacheMinutes: 2,
    dailyCreditLimit: 0, weeklyCreditLimit: 0, monthlyCreditLimit: 0, modelMode: 'all',
  });
  const realGetJson = GatewayClient.prototype.getJson;
  plugin.gateway.getJson = function (path, opts) {
    if (String(path).startsWith('/v1/usage/')) return gateway.getJson(path, opts);
    return realGetJson.call(this, path, opts);
  };
  const call = (method, path) => new Promise((resolve, reject) => {
    const res = {
      writeHead(status) { this.status = status; },
      end(text) { resolve({ status: this.status, body: JSON.parse(text) }); },
    };
    Promise.resolve(ctx.handler({ method, url: path, headers: {} }, res)).catch(reject);
  });
  const first = await call('GET', '/blueregion/summary');
  assert.equal(first.body.daily.credit, 1.5);
  assert.equal(first.body.weekly.credit, 1.5);
  assert.equal(first.body.monthly.credit, 1.5);
  credit = 0.8;
  const refreshed = await call('POST', '/blueregion/summary/refresh');
  assert.equal(refreshed.body.stale, false, 'a lower backend value must not be treated as incomplete');
  assert.equal(refreshed.body.daily.credit, 1.5);
  assert.equal(refreshed.body.weekly.credit, 1.5);
  assert.equal(refreshed.body.monthly.credit, 1.5);
  credit = 2.25;
  const raised = await call('POST', '/blueregion/summary/refresh');
  assert.equal(raised.body.daily.credit, 2.25);
  assert.equal(raised.body.weekly.credit, 2.25);
  assert.equal(raised.body.monthly.credit, 2.25);
  const indexSrc = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.doesNotMatch(indexSrc, /summaryCache\.max\(|summaryMetric/, 'summary must rely on per-account high-water, not pool-level protection');
});

test('stale summary snapshot survives an incomplete /summary/refresh', async () => {
  const file = tempFile();
  const pool = new AccountPool({ file });
  pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000 });
  let byModelCalls = 0;
  let complete = true;
  gateway.getJson = async function (path, opts) {
    if (path === '/v1/usage/by-model') {
      byModelCalls += 1;
      return { data: [{ model: 'm', total_tokens: 10, credit: complete ? 1.5 : null }] };
    }
    return { data: { total_tokens: 10, req_tokens: 5, rsp_tokens: 5 } };
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    effect: (fn) => { fn(); return () => {}; },
    get: (service) => service === 'webServer'
      ? { register({ handler }) { ctx.handler = handler; return () => {}; } }
      : { register() { return () => {}; } },
    llm: { registerConfigurableProviders() {}, registerAdapter: () => ({ replace() {} }) },
  };
  const app = await import('../lib/index.js');
  const plugin = app.apply(ctx, {
    keysFile: file, apiKeys: [], baseUrl: base, mountUsageEndpoint: true,
    allowBrowserOrigins: ['*'], usageCacheMinutes: 5, panelDataCacheMinutes: 2,
    dailyCreditLimit: 0, weeklyCreditLimit: 0, monthlyCreditLimit: 0, modelMode: 'all',
  });
  const realGetJson = GatewayClient.prototype.getJson;
  plugin.gateway.getJson = function (path, opts) {
    if (String(path).startsWith('/v1/usage/')) return gateway.getJson(path, opts);
    return realGetJson.call(this, path, opts);
  };
  const call = (method, path) => new Promise((resolve, reject) => {
    const res = {
      writeHead(status) { this.status = status; },
      end(text) { resolve({ status: this.status, body: JSON.parse(text) }); },
    };
    Promise.resolve(ctx.handler({ method, url: path, headers: {} }, res)).catch(reject);
  });
  const first = await call('GET', '/blueregion/summary');
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.stale, false);
  assert.equal(byModelCalls, 3); // today + week + month
  assert.equal(first.body.daily.credit, 1.5);
  assert.equal(first.body.weekly.credit, 1.5);
  complete = false;
  const refreshed = await call('POST', '/blueregion/summary/refresh');
  assert.equal(refreshed.body.stale, true);
  assert.equal(refreshed.body.daily.credit, 1.5);
  assert.ok(refreshed.body.generatedAt === first.body.generatedAt);
  assert.ok(refreshed.body.checkedAt >= first.body.generatedAt);
});


test('config defaults have one source of truth across config module and index', async () => {
  const configModule = await import('../lib/config.js');
  const app = await import('../lib/index.js');
  const configDefaults = configModule.defaults;
  assert.strictEqual(app.defaults, configDefaults);
  assert.strictEqual(app.Config, configModule.Config);
  assert.equal(configDefaults.baseUrl, 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1');
  assert.equal(configDefaults.provider, 'blueregion');
  assert.equal(configDefaults.defaultContextWindow, 131072);
  assert.equal(configDefaults.panelDataCacheMinutes, 2);
  assert.deepEqual(
    Object.entries(configDefaults).filter(([key]) => /limit/i.test(key)).map(([key]) => key),
    ['dailyCreditLimit', 'weeklyCreditLimit', 'monthlyCreditLimit'],
  );
});

test('configValue resolves holders, plain values and empty fallbacks', async () => {
  const { configValue } = await import('../lib/config.js');
  assert.equal(configValue({ baseUrl: { get: () => 'https://holder.example' } }, 'baseUrl', 'fallback'), 'https://holder.example');
  assert.equal(configValue({ baseUrl: 'https://plain.example' }, 'baseUrl', 'fallback'), 'https://plain.example');
  assert.equal(configValue({}, 'baseUrl', 'fallback'), 'fallback');
  assert.equal(configValue({ baseUrl: undefined }, 'baseUrl', 'fallback'), 'fallback');
  assert.equal(configValue({ baseUrl: null }, 'baseUrl', 'fallback'), 'fallback');
  assert.equal(configValue({ baseUrl: '' }, 'baseUrl', 'fallback'), 'fallback');
  assert.equal(configValue(null, 'baseUrl', 'fallback'), 'fallback');
});

test('Config exposes expected default fields with and without Schemastery', async () => {
  const { Config, defaults, fallbackSchema } = await import('../lib/config.js');
  const expected = {
    baseUrl: defaults.baseUrl,
    provider: 'blueregion',
    defaultContextWindow: 131072,
    panelDataCacheMinutes: 2,
    dailyCreditLimit: 0,
    weeklyCreditLimit: 0,
    monthlyCreditLimit: 0,
  };
  const standard = Config['~standard'];
  assert.ok(standard, 'Config exposes the standard-schema interface');
  assert.equal(standard.version, 1);
  const resolved = standard.validate({}).value;
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(resolved[key], value);
  assert.deepEqual(standard.validate({ baseUrl: 'https://override.example' }).value.baseUrl, 'https://override.example');
  const fallback = fallbackSchema(defaults);
  assert.deepEqual(fallback.default(), defaults);
  assert.equal(fallback['~standard'].vendor, 'dsh-connect-blueregion');
  assert.deepEqual(fallback['~standard'].validate(null).value, defaults);
});

test('dsh commands register metadata and dispose through the commands service', () => {
  const handlers = {};
  const disposed = [];
  const registrationRequests = [];
  const commands = {
    register(command) {
      registrationRequests.push(command);
      handlers[command.name] = command.handler;
      return () => disposed.push(command.name);
    },
  };
  const ctx = {
    get: (name, optional) => {
      assert.equal(name, 'commands');
      assert.equal(optional, false);
      return commands;
    },
    effect: (fn) => {
      const disposer = fn();
      assert.equal(typeof disposer, 'function');
      return disposer;
    },
  };
  const deps = {
    logger: { warn() {} },
    pool: {}, quotaGuard: {}, adapter: {}, gateway: {}, provider: 'blueregion', limits: {},
    invalidateSummary() {},
  };
  const dispose = registerCommands(ctx, deps);
  assert.deepEqual(registrationRequests.map((c) => c.name), [
    'blueregion-add', 'blueregion-remove', 'blueregion-pool',
    'blueregion-usage', 'blueregion-models', 'blueregion-quota',
  ]);
  assert.equal(registrationRequests[0].description, '添加 API Key 到蓝区账号池：/blueregion-add <key> [备注]');
  assert.equal(registrationRequests[0].recordInput, false);
  assert.equal(registrationRequests[1].recordInput, false);
  dispose();
  assert.equal(disposed.length, 6);
});

test('dsh add/remove command handlers mutate pool and invalidate caches', async () => {
  const handlers = {};
  const invalidations = [];
  const quotaInvalidations = [];
  const added = [];
  const removed = [];
  const ctx = {
    get: () => ({ register: (command) => { handlers[command.name] = command.handler; return () => {}; } }),
    effect: (fn) => fn(),
  };
  const deps = {
    logger: { warn() {} },
    pool: {
      file: '/tmp/accounts.json',
      accounts: [],
      add(key, label) { added.push([key, label]); return { id: 'ak-1', apiKey: key }; },
      remove(id) { removed.push(id); return id === 'ak-1'; },
      status: () => ({ total: 1 }),
    },
    quotaGuard: { invalidate: (id) => { if (id) quotaInvalidations.push(id); } },
    adapter: { listModels: () => [] }, provider: 'blueregion', limits: {},
    invalidateSummary: () => invalidations.push('summary'),
  };
  registerCommands(ctx, deps);
  const empty = await handlers['blueregion-add']('');
  assert.deepEqual(empty, { kind: 'error', text: '用法：/blueregion-add <apiKey> [备注]' });
  assert.deepEqual(added, []);
  const addedResult = await handlers['blueregion-add']('api-key-abcdef123456 备注');
  assert.equal(addedResult.kind, 'success');
  assert.match(addedResult.text, /^已加入账号池：api-key-.*••••56（ak-1），共 1 把 Key，文件 \/tmp\/accounts\.json$/);
  assert.deepEqual(added, [['api-key-abcdef123456', '备注']]);
  assert.deepEqual(invalidations, ['summary']);
  const missing = await handlers['blueregion-remove']('nope');
  assert.deepEqual(missing, { kind: 'error', text: '账号池里没有：nope' });
  const removedResult = await handlers['blueregion-remove']('ak-1');
  assert.deepEqual(removedResult, { kind: 'success', text: '已移除：ak-1' });
  assert.deepEqual(removed, ['nope', 'ak-1']);
  assert.deepEqual(quotaInvalidations, ['ak-1']);
  assert.deepEqual(invalidations, ['summary', 'summary']);
});

test('dsh usage command formats gateway data through aggregateUsage', async () => {
  const handlers = {};
  const ctx = {
    get: () => ({ register: (command) => { handlers[command.name] = command.handler; return () => {}; } }),
    effect: (fn) => fn(),
  };
  const file = tempFile();
  const pool = new AccountPool({ file });
  const row = pool.add('api-key-a', 'A');
  const gateway = new GatewayClient({ baseUrl: base, timeoutMs: 3000, fetchImpl: (url, init) => {
    if (String(url).includes('/v1/usage/summary')) return Promise.resolve(new Response(JSON.stringify({ total_tokens: 100, req_tokens: 100, rsp_tokens: 0, request_count: 2 }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    if (String(url).includes('/v1/usage/by-model')) return Promise.resolve(new Response(JSON.stringify({ data: [{ model: 'm', total_tokens: 100, request_count: 2, credit: 2 }] }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    return Promise.reject(new Error('unexpected url ' + url));
  } });
  registerCommands(ctx, {
    logger: { warn() {} }, pool, quotaGuard: {}, adapter: { listModels: () => [] }, gateway,
    provider: 'blueregion', limits: { dailyCreditLimit: 100, weeklyCreditLimit: 0, monthlyCreditLimit: 0 },
    invalidateSummary() {},
  });
  const result = await handlers['blueregion-usage']('-- today');
  assert.equal(result.kind, 'success', result.text);
  assert.match(result.text, /^蓝区火山网关用量 · today（账号池 1\/1 可用）/);
  assert.match(result.text, /✓ api••••-a A  100 tokens \/ 2\.00 credit/);
  assert.match(result.text, /Credit 2\.00/);
});

test('missing commands service warns and yields no registrations', () => {
  const result = registerCommands(
    { get: (name, optional) => { assert.equal(name, 'commands'); assert.equal(optional, false); return null; }, effect: () => { throw new Error('effect must not run'); } },
    { logger: { warn() {} } },
  );
  assert.equal(result, null);
});

test('apply warns when commands service is unavailable', async () => {
  const warnings = [];
  const ctx = {
    logger: { info() {}, warn: (m) => warnings.push(m), debug() {} },
    effect: (fn) => fn(),
    get: (service) => service === 'webServer' ? { register() { return () => {}; } } : null,
    llm: { registerConfigurableProviders() {}, registerAdapter: () => ({ replace() {} }) },
  };
  const app = await import('../lib/index.js');
  app.apply(ctx, { keysFile: tempFile(), apiKeys: [], baseUrl: base, mountUsageEndpoint: false, modelMode: 'all' });
  assert.ok(warnings.includes('[blueregion] 未找到 commands 服务，斜杠命令不可用；账号池仍可由 /blueregion/* HTTP 路由管理'));
});


test('panel-data dedup is scoped to window and account', async () => {
  const { CacheState } = await import('../lib/usage-cache.js');
  const cache = new CacheState({ generation: () => 'g1', ttl: () => 60_000 });
  const seen = [];
  const task = async (key, accountId) => { seen.push(key + ':' + accountId); return { key: accountId }; };
  const a = cache.load('today#a', () => task('today#a', 'a'));
  const b = cache.load('today#a', () => task('today#a', 'a'));
  const c = cache.load('today#b', () => task('today#b', 'b'));
  const d = cache.load('month#a', () => task('month#a', 'a'));
  assert.strictEqual(a, b);
  await Promise.all([a, c, d]);
  assert.deepEqual(seen, ['today#a:a', 'today#b:b', 'month#a:a']);
  assert.equal(cache.get('week#a'), null);
});


test('mountUsageRoutes warns and no-ops when webServer is missing', () => {
  const warnings = [];
  const registrations = [];
  const ctx = {
    get: (service, optional) => { assert.equal(service, 'webServer'); assert.equal(optional, false); return null; },
    effect: (fn) => fn(),
  };
  const deps = {
    logger: { warn: (message) => warnings.push(message) },
    usagePath: '/blueregion',
  };
  mountUsageRoutes(ctx, deps);
  assert.deepEqual(registrations, []);
  assert.ok(warnings.includes('[blueregion] 未找到 webServer 服务，用量 HTTP 路由未挂载'));
});

test('createHttpHandler serves /health and enforces Origin through the registered route', async () => {
  const registrations = [];
  const ctx = {
    get: (service, optional) => {
      assert.equal(service, 'webServer');
      assert.equal(optional, false);
      return {
        register: (request) => { registrations.push(request); return () => {}; },
      };
    },
    effect: (fn) => fn(),
  };
  const pool = {
    rotation: 'round-robin',
    accounts: [],
    status: () => ({ total: 0, accounts: [] }),
  };
  mountUsageRoutes(ctx, {
    logger: { warn() {}, info() {} },
    usagePath: '/blueregion',
    allowOrigins: [],
    gateway: { root: 'https://gateway.example' },
    pool,
    limits: { dailyCreditLimit: 0, weeklyCreditLimit: 0, monthlyCreditLimit: 0 },
    provider: 'blueregion',
    value: () => undefined,
  });
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].kind, 'prefix');
  assert.equal(registrations[0].path, '/blueregion');
  const handler = registrations[0].handler;
  const call = (url, headers) => new Promise((resolve, reject) => {
    const res = {
      writeHead(status, payload) { this.status = status; this.headers = payload; },
      end(text) { resolve({ status: this.status, headers: this.headers, body: JSON.parse(text) }); },
    };
    Promise.resolve(handler({ method: 'GET', url, headers }, res)).catch(reject);
  });
  const health = await call('/blueregion/health', {});
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, {
    ok: true,
    provider: 'blueregion',
    baseUrl: 'https://gateway.example',
    rotation: 'round-robin',
    keys: 0,
    limits: { dailyCreditLimit: 0, weeklyCreditLimit: 0, monthlyCreditLimit: 0 },
  });
  const blocked = await call('/blueregion/health', { origin: 'https://evil.example', host: '127.0.0.1:57510' });
  assert.equal(blocked.status, 403);
  assert.deepEqual(blocked.body, { error: 'origin not allowed' });
});