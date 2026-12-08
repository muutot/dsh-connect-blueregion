// util.js - small, dependency-free helpers shared by the pool, adapter and usage client.
import { createHash } from 'node:crypto';

/** Accept both the gateway root and the OpenAI-compatible /v1 URL. */
export function gatewayRoot(input) {
  const raw = String(input || '').trim().replace(/\/+$/, '');
  return raw.replace(/\/v\d+(?:\.\d+)?$/i, '');
}

/** OpenAI-compatible base: the gateway root plus /v1, exactly once. */
export function openAiBase(input) {
  return gatewayRoot(input) + '/v1';
}

/** Stable, short, non-reversible id for an API key (never stores the key in the id). */
export function keyId(apiKey) {
  return 'ak-' + createHash('sha256').update(String(apiKey)).digest('hex').slice(0, 10);
}

/** api-key-t006abcd56 -> api-key-t006••••56 */
export function maskKey(apiKey) {
  const s = String(apiKey || '');
  if (s.length <= 13) return s ? s.slice(0, 3) + '••••' + s.slice(-2) : '';
  return s.slice(0, 11) + '••••' + s.slice(-2);
}

export function toNumber(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function abbrev(value) {
  const n = toNumber(value);
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(1) + '亿';
  if (abs >= 1e4) return (n / 1e4).toFixed(1) + '万';
  if (abs >= 1e3) return (n / 1e3).toFixed(1) + 'K';
  return String(Math.round(n));
}

/** Command arguments may arrive as a string, {args}, {input} or a raw array. */
export function commandArgs(input) {
  if (typeof input === 'string') return input.trim().split(/\s+/).filter(Boolean);
  if (Array.isArray(input)) return input.map(String).filter(Boolean);
  if (!input || typeof input !== 'object') return [];
  for (const key of ['args', 'input', 'text', 'query', 'value']) {
    const v = input[key];
    if (typeof v === 'string' && v.trim()) return v.trim().split(/\s+/).filter(Boolean);
    if (Array.isArray(v)) return v.map(String).filter(Boolean);
  }
  return [];
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, Math.max(0, ms));
    if (signal) {
      if (signal.aborted) { clearTimeout(timer); reject(new Error('aborted')); return; }
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('aborted')); }, { once: true });
    }
  });
}
