// usage-cache.js - shared TTL/in-flight cache state for server-side usage payloads.
// Caches hold non-secret data only: generation inputs must never include raw API keys.

export class CacheState {
  constructor({ generation = () => '', ttl = () => 0 } = {}) {
    this.generation = generation;
    this.ttl = ttl;
    this.caches = new Map();
    this.inFlight = new Map();
    this.versions = new Map();
  }

  static generationOf(parts) {
    return JSON.stringify(parts);
  }

  version(key = '') {
    return this.versions.get(key) || 0;
  }

  get(key = '', at = Date.now()) {
    const entry = this.caches.get(key);
    const generation = this.generation();
    if (!entry || entry.generation !== generation || at - entry.at >= this.ttl()) {
      this.caches.delete(key);
      return null;
    }
    return entry.value;
  }

  put(key, value, generation, at = Date.now()) {
    this.caches.set(key, { at, generation, value });
    return value;
  }

  peek(key = '') {
    return this.caches.get(key) || null;
  }

  load(key, task, { generation = this.generation(), force = false } = {}) {
    const entry = this.peek(key);
    const stale = entry?.generation === generation ? { value: entry.value } : null;
    const cached = force ? null : this.get(key);
    if (cached) return cached;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const version = this.version(key);
    const promise = (async () => {
      const value = await task({ generation, version, stale });
      if (this.version(key) !== version) return value;
      this.put(key, value, generation);
      return value;
    })().finally(() => {
      if (this.inFlight.get(key) === promise) this.inFlight.delete(key);
    });
    this.inFlight.set(key, promise);
    return promise;
  }

  invalidate() {
    this.caches.clear();
    this.inFlight.clear();
    for (const key of this.versions.keys()) this.versions.set(key, this.version(key) + 1);
  }

  reset(key = '', { stale = false, at = 0 } = {}) {
    const entry = this.peek(key);
    this.caches.delete(key);
    this.inFlight.delete(key);
    this.versions.set(key, this.version(key) + 1);
    if (stale && entry?.value) this.put(key, { ...entry.value, stale: true }, this.generation(), at);
  }

  preserveStale(key = '', generation = this.generation(), at = Date.now(), patch = {}) {
    const entry = this.peek(key);
    if (!entry?.value) return null;
    const value = { ...entry.value, ...patch, stale: true };
    return this.put(key, value, generation, at);
  }

  /** Keep a fresh snapshot monotonic within the same generation. Used for usage counters. */
  max(key, value, generation = this.generation(), at = Date.now(), compare) {
    const entry = this.peek(key);
    const current = entry?.value;
    if (!current) return this.put(key, value, generation, at);
    const metric = typeof compare === 'function' ? compare : (v) => v;
    const next = typeof metric(value) === 'number' && metric(value) < metric(current) ? current : value;
    return this.put(key, next, generation, at);
  }
}
