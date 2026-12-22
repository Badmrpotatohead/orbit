// guide-reference.js (#4694) — parses the canonical registry into the
// structured data the in-app
// Guide → Reference browser renders. This is the ONLY source: there is no
// second hand-maintained registry. The parse is cached by file mtime so the
// 60KB file is never re-read/re-parsed per request.
//
// Skip semantics (matched by startsWith / position, never exact equality, so
// parenthetical heading suffixes still match):
//   - Category = each `## ` heading, EXCEPT "How to use this document" and
//     "Reconciliation process", and EVERYTHING from the "Architecture" heading
//     onward (Architecture, Tier 2 specs needed, Notes, and any post-Notes
//     section).
//   - Entry = each `### ` heading inside a kept category. Only entries that
//     carry a `- **Condensed:**` line are included (intentional curation).

import { readFile, stat } from 'node:fs/promises';
import { ORBIT_REFERENCE_DOC_PATH } from './apollo/setup-docs.js';

const SKIP_CATEGORY_PREFIXES = ['How to use this document', 'Reconciliation process'];
const STOP_AT_PREFIX = 'Architecture';

function slugify(label) {
  return String(label)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'category';
}

// Clean an MCP-tool field value: strip markdown backticks, trim, and map the
// literal "none" to an empty string (omitted — never render a chip). Multi-tool
// lists are preserved intact so search can match individual tool names.
function cleanMcp(rawValue) {
  const v = String(rawValue || '').replace(/`/g, '').trim();
  if (!v || v.toLowerCase() === 'none') return '';
  return v;
}

/**
 * Parse the raw registry markdown into { reconciled, categories, total }.
 * Pure function — no I/O — so it is directly unit-testable.
 */
export function parseReferenceRegistry(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);

  // reconciled: substring after "Last reconciled:", trimmed, trailing underscore stripped.
  let reconciled = '';
  for (const line of lines) {
    const idx = line.indexOf('Last reconciled:');
    if (idx >= 0) {
      reconciled = line.slice(idx + 'Last reconciled:'.length).replace(/_+\s*$/, '').trim();
      break;
    }
  }

  const categories = [];
  const usedIds = new Set();
  let current = null; // { id, label, items }
  let entry = null;   // { name, where, mcp, summary }
  let stopped = false;

  function flushEntry() {
    if (entry && current && entry.summary) {
      current.items.push({
        name: entry.name,
        where: entry.where,
        mcp: entry.mcp,
        summary: entry.summary,
      });
    }
    entry = null;
  }
  function flushCategory() {
    flushEntry();
    if (current && current.items.length) categories.push(current);
    current = null;
  }
  function uniqueId(label) {
    let base = slugify(label);
    let id = base;
    let n = 2;
    while (usedIds.has(id)) id = `${base}-${n++}`;
    usedIds.add(id);
    return id;
  }

  for (const line of lines) {
    if (stopped) break;

    if (line.startsWith('## ')) {
      const heading = line.slice(3).trim();
      // Stop at Architecture and everything after it.
      if (heading.startsWith(STOP_AT_PREFIX)) {
        flushCategory();
        stopped = true;
        break;
      }
      flushCategory();
      if (SKIP_CATEGORY_PREFIXES.some((p) => heading.startsWith(p))) {
        current = null;
        continue;
      }
      current = { id: uniqueId(heading), label: heading, items: [] };
      continue;
    }

    if (line.startsWith('### ')) {
      flushEntry();
      if (!current) { entry = null; continue; }
      entry = { name: line.slice(4).trim(), where: '', mcp: '', summary: '' };
      continue;
    }

    if (!entry || !current) continue;

    const where = line.match(/^\s*-\s*\*\*UI location:\*\*\s*(.*)$/);
    if (where) { entry.where = where[1].trim(); continue; }
    const mcp = line.match(/^\s*-\s*\*\*MCP tool:\*\*\s*(.*)$/);
    if (mcp) { entry.mcp = cleanMcp(mcp[1]); continue; }
    const cond = line.match(/^\s*-\s*\*\*Condensed:\*\*\s*(.*)$/);
    if (cond) { entry.summary = cond[1].trim(); continue; }
  }

  // If the file lacked an Architecture heading, flush whatever remains.
  if (!stopped) flushCategory();

  const total = categories.reduce((n, c) => n + c.items.length, 0);
  return { reconciled, categories, total };
}

// ── Cached read of the live registry, keyed by mtime so edits invalidate. ──
let _cache = null; // { mtimeMs, size, data }

export async function getReferenceRegistry({ refresh = false } = {}) {
  const st = await stat(ORBIT_REFERENCE_DOC_PATH);
  if (!refresh && _cache && _cache.mtimeMs === st.mtimeMs && _cache.size === st.size) {
    return _cache.data;
  }
  const raw = await readFile(ORBIT_REFERENCE_DOC_PATH, 'utf8');
  const parsed = parseReferenceRegistry(raw);
  const data = {
    reconciled: parsed.reconciled,
    categories: parsed.categories,
    total: parsed.total,
    rawMarkdown: raw,
    filename: 'orbit-reference.md',
  };
  _cache = { mtimeMs: st.mtimeMs, size: st.size, data };
  return data;
}

// Test/hot-reload hook.
export function _clearReferenceRegistryCache() { _cache = null; }
