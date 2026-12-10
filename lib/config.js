// config.js - single source of truth for BlueRegion's JavaScript config contract.
import { loadModule } from './llm.js';

export const DEFAULT_BASE_URL = 'https://st8tp3ajl0df3n8b8l8qu.apigateway-cn-beijing.volceapi.com/v1';
export const name = 'dsh-connect-blueregion';
export const PROVIDER = 'blueregion';

export const defaults = {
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
  panelDataCacheMinutes: 2,
  dailyCreditLimit: 0,
  weeklyCreditLimit: 0,
  monthlyCreditLimit: 0,
  mountUsageEndpoint: true,
  usagePath: '/blueregion',
  allowBrowserOrigins: [],
};

export function fallbackSchema(d) {
  return {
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
  };
}

let z = null;
try { z = (await loadModule('@deepseek-ai/schemastery')).default; } catch { z = null; }

function fieldSchema(value) {
  if (Array.isArray(value)) return z.array(z.string()).default(value);
  if (typeof value === 'number') return z.number().default(value);
  if (typeof value === 'boolean') return z.boolean().default(value);
  return z.string().default(value);
}

export const Config = z
  ? z.object(Object.fromEntries(Object.entries(defaults).map(([key, value]) => [key, fieldSchema(value)])))
  : fallbackSchema(defaults);

export function configValue(config, key, fallback) {
  const holder = config?.[key];
  const value = holder && typeof holder.get === 'function' ? holder.get() : holder;
  return value === undefined || value === null || value === '' ? fallback : value;
}

export function readConfigValue(config, key) {
  return configValue(config, key, defaults[key]);
}
