/**
 * 本地缓存层（localStorage）
 * ===============================================================
 * 目的：网关 403（Key 因超量被临时封禁）等异常时，面板仍能展示
 * 最近一次成功获取的数据，并标注快照时间；切账号时按 Key 隔离，
 * 直接读该 Key 的快照实现秒开，不串数据。
 *
 * 结构（按 网关 + API Key 隔离）：
 *   catalog 模型目录、consumer 消费者 ID、usage 各端点快照 { <key>: {at,data} }
 *
 * 读写均容错：localStorage 不可用/内容损坏时静默返回 null。
 */
(function () {
  'use strict';

  var STORE_KEY = 'blueregion-usage.snapshot.v1';            // 旧版共享缓存（无 apiKey 时用）
  var STORE_KEY_BY_ACCOUNT = 'blueregion-usage.snapshot.v2'; // 新版按 Key 隔离
  var MAX_AGE_DAYS = 30;

  function storeKey(gatewayBaseUrl, apiKey) {
    // apiKey 参与 key 名即可隔离；不用明文入内容，仅做键名哈希摘要避免过长/泄漏
    if (!apiKey) return STORE_KEY;
    var h = 0, s = String(apiKey);
    for (var i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
    return STORE_KEY_BY_ACCOUNT + '.' + (h >>> 0).toString(36) + '.' + s.slice(-4);
  }

  function readStore(gatewayBaseUrl, apiKey) {
    try {
      var raw = window.localStorage.getItem(storeKey(gatewayBaseUrl, apiKey));
      if (!raw) return null;
      var obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object' || obj.gatewayBaseUrl !== gatewayBaseUrl) return null;
      return obj;
    } catch (e) { return null; }
  }

  function updateStore(gatewayBaseUrl, apiKey, mutator) {
    try {
      var store = readStore(gatewayBaseUrl, apiKey) || {
        gatewayBaseUrl: gatewayBaseUrl, catalog: null, consumer: '', usage: {}
      };
      mutator(store);
      window.localStorage.setItem(storeKey(gatewayBaseUrl, apiKey), JSON.stringify(store));
    } catch (e) { /* silent */ }
  }

  function saveCatalog(gatewayBaseUrl, apiKey, models) {
    updateStore(gatewayBaseUrl, apiKey, function (s) { s.catalog = { models: models, at: Date.now() }; });
  }
  function readCatalog(gatewayBaseUrl, apiKey) {
    var s = readStore(gatewayBaseUrl, apiKey);
    var c = s && s.catalog;
    return c ? { models: c.models, syncedAt: c.at } : null;
  }
  function saveConsumer(gatewayBaseUrl, apiKey, consumer) {
    if (!consumer) return;
    updateStore(gatewayBaseUrl, apiKey, function (s) { s.consumer = consumer; });
  }
  function readConsumer(gatewayBaseUrl, apiKey) {
    var s = readStore(gatewayBaseUrl, apiKey);
    return (s && s.consumer) || '';
  }
  function saveUsage(gatewayBaseUrl, apiKey, period, endpoint, data) {
    updateStore(gatewayBaseUrl, apiKey, function (s) {
      s.usage = s.usage || {};
      s.usage[period + ':' + endpoint] = { at: Date.now(), data: data };
    });
  }
  function readUsage(gatewayBaseUrl, apiKey, period, endpoint, maxAgeMs) {
    var s = readStore(gatewayBaseUrl, apiKey);
    var snap = s && s.usage && s.usage[period + ':' + endpoint];
    if (!snap) return null;
    var age = Date.now() - snap.at;
    if (age > MAX_AGE_DAYS * 86400 * 1000) return null;
    if (typeof maxAgeMs === 'number' && age > maxAgeMs) return null;
    return { data: snap.data, at: snap.at };
  }
  function clear(gatewayBaseUrl, apiKey) {
    try { window.localStorage.removeItem(storeKey(gatewayBaseUrl, apiKey)); } catch (e) { /* ignore */ }
  }

  window.BRU = window.BRU || {};
  window.BRU.cache = {
    saveCatalog: saveCatalog, readCatalog: readCatalog,
    saveConsumer: saveConsumer, readConsumer: readConsumer,
    saveUsage: saveUsage, readUsage: readUsage, clear: clear,
    MAX_AGE_DAYS: MAX_AGE_DAYS
  };
})();
