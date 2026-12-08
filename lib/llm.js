// llm.js - resilient access to the DSH runtime LLM package.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const DSH_HOME = process.env.DSH_HOME || path.join(homedir(), '.dsh');

function fallbackRoots() {
  const hosts = [
    DSH_HOME,
    path.join(DSH_HOME, '..', 'app', 'resources', 'app.asar', 'dsh'),
    path.join(DSH_HOME, '..', '..', 'app', 'resources', 'app.asar', 'dsh'),
    path.join(homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies'),
  ];
  const roots = [];
  for (const host of hosts) {
    roots.push(path.join(host, 'node_modules'));
    roots.push(path.join(host, 'node_modules', '@deepseek-ai'));
  }
  let dir = path.dirname(new URL(import.meta.url).pathname);
  for (let i = 0; i < 5; i += 1) { roots.push(path.join(dir, 'node_modules')); dir = path.dirname(dir); }
  return roots;
}

async function resolveEntry(name) {
  try { return pathToFileURL(require.resolve(name)).href; } catch {}
  for (const root of fallbackRoots()) {
    try {
      const manifest = path.join(root, name, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const rel = (typeof pkg.exports === 'object' && (pkg.exports?.['.']?.default || pkg.exports?.['.'])) || pkg.module || pkg.main || 'lib/index.js';
      const entry = path.join(root, name, typeof rel === 'string' ? rel : 'lib/index.js');
      if (fs.existsSync(entry)) return pathToFileURL(entry).href;
    } catch {}
  }
  return null;
}

export async function loadModule(name) {
  try { return await import(name); }
  catch (err) {
    if (err?.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    const href = await resolveEntry(name);
    if (href) return import(href);
    throw err;
  }
}

// Test seam: plain Node cannot read DSH's asar-packed runtime; smoke tests set this.
const llm = process.env.BLUEREGION_TEST_STUB === '1'
  ? { LlmAdapter: class {}, LlmError: class extends Error {}, ToolCallId: (id) => id }
  : await loadModule('@deepseek-ai/dsh-llm');
export const { LlmAdapter, LlmError, ToolCallId } = llm;
