// ============================================================
// Orbit Glossary — runtime loader (Subtask A)
// ============================================================
//
// Loads the pre-built `data/glossary.json` produced by build-data.js
// and constructs the singleton matcher. The matcher is built once
// per process and cached.
//
// Subtasks B and C consume this module:
//   import { getGlossary, getMatcher } from './loader.js';
//
// In tests we expose `resetGlossaryCache()` so each test can build
// a fresh matcher from custom fixture data.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMatcher } from './matcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_PATH = path.join(__dirname, 'data', 'glossary.json');

let cachedData = null;
let cachedMatcher = null;
let cachedDataPath = DEFAULT_DATA_PATH;

/**
 * Load the glossary data file synchronously. Cached after first call.
 * Uses sync I/O because the data ships with the app (small, local) and
 * downstream consumers want a synchronous singleton.
 */
export function getGlossary({ dataPath = DEFAULT_DATA_PATH } = {}) {
  if (cachedData && cachedDataPath === dataPath) return cachedData;
  const raw = fs.readFileSync(dataPath, 'utf8');
  const parsed = JSON.parse(raw);
  cachedData = parsed;
  cachedDataPath = dataPath;
  cachedMatcher = null; // matcher must rebuild for the new data
  return parsed;
}

/**
 * Get (and lazily build) the singleton GlossaryMatcher. The index is
 * built exactly once per process unless `resetGlossaryCache` is called.
 */
export function getMatcher(opts = {}) {
  if (cachedMatcher) return cachedMatcher;
  const data = getGlossary(opts);
  cachedMatcher = buildMatcher(data.entries || [], opts);
  return cachedMatcher;
}

/**
 * Build a matcher directly from an in-memory entries list. Used by
 * tests and by callers that load entries from a non-default source.
 * Does NOT mutate the singleton cache.
 */
export function buildMatcherFromEntries(entries, opts = {}) {
  return buildMatcher(entries, opts);
}

export function resetGlossaryCache() {
  cachedData = null;
  cachedMatcher = null;
  cachedDataPath = DEFAULT_DATA_PATH;
}

export { DEFAULT_DATA_PATH };
