// models.js - catalog visibility (all / whitelist) + remembered per-model credit.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { toNumber } from './util.js';

export function defaultModelsFile() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'blueregion', 'models.json');
}

export class ModelStore {
  constructor({ file = defaultModelsFile(), mode = 'all', visibleModels = [], hiddenModels = [], logger } = {}) {
    this.file = file;
    this.logger = logger || console;
    this.state = { mode: 'all', visible: [], hidden: [], credits: {}, contextWindows: {}, rows: {} };
    this.load();
    if (this.state.hasPersisted) return;
    this.state.mode = mode === 'whitelist' ? 'whitelist' : 'all';
    if (Array.isArray(visibleModels) && visibleModels.length) this.state.visible = visibleModels.map(String);
    if (Array.isArray(hiddenModels) && hiddenModels.length) this.state.hidden = hiddenModels.map(String);
  }

  load() {
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object' && (parsed.version !== undefined || parsed.mode !== undefined || parsed.rows !== undefined || parsed.visible !== undefined || parsed.hidden !== undefined)) {
        this.state = {
          hasPersisted: true,
          mode: parsed.mode === 'whitelist' ? 'whitelist' : 'all',
          visible: Array.isArray(parsed.visible) ? parsed.visible.map(String) : [],
          hidden: Array.isArray(parsed.hidden) ? parsed.hidden.map(String) : [],
          credits: parsed.credits && typeof parsed.credits === 'object' ? parsed.credits : {},
          contextWindows: parsed.contextWindows && typeof parsed.contextWindows === 'object' ? parsed.contextWindows : {},
          rows: parsed.rows && typeof parsed.rows === 'object' ? parsed.rows : {},
        };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') this.logger.warn?.('[blueregion] 模型配置读取失败：' + (err?.message ?? err));
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, JSON.stringify({ version: 1, updatedAt: Date.now(), ...this.state }, null, 2) + '\n', { mode: 0o600 });
    return this.file;
  }

  /** Keep catalog rows and their credit coefficient across refreshes. */
  sync(rows) {
    let changed = false;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row?.id) continue;
      const id = String(row.id);
      const credit = row.credit === null || row.credit === undefined ? null : toNumber(row.credit);
      const prev = this.state.rows[id];
      if (!prev || prev.name !== String(row.name || id) || prev.credit !== credit) {
        this.state.rows[id] = Object.assign({}, prev, { id, name: String(row.name || id), credit });
        changed = true;
      }
      if (credit !== null && this.state.credits[id] !== credit) { this.state.credits[id] = credit; changed = true; }
    }
    if (changed) this.save();
  }

  isVisible(id) {
    return this.state.mode === 'whitelist' ? this.state.visible.includes(String(id)) : !this.state.hidden.includes(String(id));
  }

  setMode(mode) {
    this.state.mode = mode === 'whitelist' ? 'whitelist' : 'all';
    this.save();
    return this.state.mode;
  }

  setVisible(id, visible) {
    const key = String(id);
    const list = this.state.mode === 'whitelist' ? this.state.visible : this.state.hidden;
    const idx = list.indexOf(key);
    const want = this.state.mode === 'whitelist' ? Boolean(visible) : !visible;
    if (want && idx < 0) list.push(key);
    if (!want && idx >= 0) list.splice(idx, 1);
    this.save();
    return this.isVisible(key);
  }

  creditOf(id) {
    const value = this.state.credits[String(id)];
    return value === undefined || value === null ? null : toNumber(value);
  }

  contextWindowOf(id) { return toNumber(this.state.contextWindows[String(id)]); }

  setContextWindow(id, value) {
    const key = String(id);
    const n = toNumber(value);
    if (n > 0) this.state.contextWindows[key] = n;
    else delete this.state.contextWindows[key];
    this.save();
    return this.contextWindowOf(key);
  }

  /** Batch-set context capacity for the given ids, or every known model. */
  setContextWindows(ids, value) {
    const n = toNumber(value);
    const targets = Array.isArray(ids) && ids.length ? ids.map(String) : Object.keys(this.state.rows);
    for (const id of targets) {
      if (n > 0) this.state.contextWindows[id] = n;
      else delete this.state.contextWindows[id];
    }
    this.save();
    return targets.length;
  }

  /** Per-model UI capabilities: image input + reasoning efforts. Stored on the row so sync() keeps them. */
  setCapabilities(id, caps) {
    const key = String(id || '');
    if (!key || !this.state.rows[key]) return null;
    const next = Object.assign({}, this.state.rows[key]);
    if (caps && Object.prototype.hasOwnProperty.call(caps, 'supportsImages')) next.supportsImages = Boolean(caps.supportsImages);
    if (caps && Object.prototype.hasOwnProperty.call(caps, 'efforts')) {
      next.efforts = Array.isArray(caps.efforts) ? caps.efforts.map(String) : [];
    }
    this.state.rows[key] = next;
    this.save();
    return { supportsImages: Boolean(next.supportsImages), efforts: Array.isArray(next.efforts) ? next.efforts : [] };
  }

  capabilitiesOf(id) {
    const row = this.state.rows[String(id)];
    return row ? { supportsImages: Boolean(row.supportsImages), efforts: Array.isArray(row.efforts) ? row.efforts : [] } : { supportsImages: false, efforts: [] };
  }

  list() {
    return Object.values(this.state.rows).map((row) => ({
      id: row.id,
      name: row.name || row.id,
      credit: row.credit === null || row.credit === undefined ? this.creditOf(row.id) : toNumber(row.credit),
      visible: this.isVisible(row.id),
      contextWindow: this.contextWindowOf(row.id) || null,
      supportsImages: Boolean(row.supportsImages),
      efforts: Array.isArray(row.efforts) ? row.efforts : [],
    })).sort((a, b) => (a.credit ?? Number.POSITIVE_INFINITY) - (b.credit ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
  }
}
