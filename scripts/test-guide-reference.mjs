// test-guide-reference.mjs (#4694) — QA stress test for the Guide → Reference
// browser data pipeline. Runs the parser against the latest live registry and asserts
// the round-trip, skip semantics, MCP handling, search, and Full .md resolve.
//
// Run: node scripts/test-guide-reference.mjs
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { parseReferenceRegistry, getReferenceRegistry } from '../src/guide-reference.js';
import { resolveKnownOrbitDoc } from '../src/apollo/setup-docs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const V4 = join(__dirname, '..', 'context', 'core', 'orbit-reference-v5.md');

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`); }
}

const raw = await readFile(V4, 'utf8');
const data = parseReferenceRegistry(raw);

console.log('\n(a) Parser round-trip against the latest live registry');
// reconciled cleanly extracted, no trailing underscore
check('reconciled extracted', /\w/.test(data.reconciled), `got "${data.reconciled}"`);
check('reconciled has no trailing underscore', !/_$/.test(data.reconciled), `got "${data.reconciled}"`);
check('reconciled has no leading/trailing whitespace', data.reconciled === data.reconciled.trim());

// Independently compute expected categories: every `## ` heading between
// (exclusive of How-to-use / Reconciliation) and the Architecture stop, that
// has >=1 `### ` entry carrying a Condensed line.
const lines = raw.split(/\r?\n/);
const expected = new Map(); // label -> condensed entry count
let curLabel = null;
let curName = null;
let curHasCond = false;
let stopped = false;
function closeEntry() {
  if (curLabel && curName && curHasCond) {
    expected.set(curLabel, (expected.get(curLabel) || 0) + 1);
  }
  curName = null; curHasCond = false;
}
for (const line of lines) {
  if (stopped) break;
  if (line.startsWith('## ')) {
    closeEntry();
    const h = line.slice(3).trim();
    if (h.startsWith('Architecture')) { stopped = true; break; }
    if (h.startsWith('How to use this document') || h.startsWith('Reconciliation process')) { curLabel = null; continue; }
    curLabel = h;
    if (!expected.has(curLabel)) { /* seed lazily on first condensed entry */ }
    continue;
  }
  if (line.startsWith('### ')) { closeEntry(); curName = line.slice(4).trim(); curHasCond = false; continue; }
  if (curName && /^\s*-\s*\*\*Condensed:\*\*/.test(line)) curHasCond = true;
}
closeEntry();

const parsedLabels = new Set(data.categories.map((c) => c.label));
const expectedLabels = new Set(expected.keys());
check('rail category set matches expected (>=1 Condensed entry each)',
  parsedLabels.size === expectedLabels.size && [...expectedLabels].every((l) => parsedLabels.has(l)),
  `parsed=${[...parsedLabels].length} expected=${[...expectedLabels].length}`);
check('every parsed category has >=1 item', data.categories.every((c) => c.items.length >= 1));
let countsMatch = true;
for (const c of data.categories) {
  if (c.items.length !== expected.get(c.label)) {
    countsMatch = false;
    console.log(`      count mismatch: ${c.label} parsed=${c.items.length} expected=${expected.get(c.label)}`);
  }
}
check('per-category counts match', countsMatch);
check('total == sum of per-category counts', data.total === data.categories.reduce((n, c) => n + c.items.length, 0));
console.log(`      (${data.categories.length} categories, ${data.total} entries)`);

console.log('\n(b) Skip semantics — parenthetical suffixes and post-Notes excluded');
const banned = ['Architecture', 'Tier 2 specs needed', 'Notes', 'How to use', 'Reconciliation process',
  'Landing / Waitlist']; // Landing has no Condensed entries -> must not appear
for (const b of banned) {
  check(`no category starting "${b}"`, !data.categories.some((c) => c.label.startsWith(b)));
}
// Post-Notes entries must not leak in as items (seeded but excluded by position).
const postNotesNames = ['Spend Gate', 'Tripwire Alert', 'Intelligence Toggles',
  'Orbit AI Engine — Independent Low/High Tier Model Pickers', 'Project Database tab'];
const allItemNames = data.categories.flatMap((c) => c.items.map((i) => i.name));
for (const n of postNotesNames) {
  check(`post-Notes entry excluded: "${n}"`, !allItemNames.some((x) => x.startsWith(n.split(' —')[0].split(' (')[0])) || !allItemNames.includes(n));
}
// Kept category with a parenthetical suffix still matched (e.g. Coordinator Mode ...).
check('parenthetical-suffixed category kept (Coordinator Mode ...)',
  data.categories.some((c) => c.label.startsWith('Coordinator Mode')));

console.log('\n(c) Search across all four fields + highlight + empty state');
function matches(item, q) {
  const ql = q.trim().toLowerCase();
  if (!ql) return true;
  return (item.name + ' ' + item.summary + ' ' + item.where + ' ' + (item.mcp || '')).toLowerCase().includes(ql);
}
const flat = data.categories.flatMap((c) => c.items);
// name
check('search matches on name', flat.some((i) => matches(i, i.name.slice(0, 5))));
// summary
const withSummary = flat.find((i) => i.summary);
check('search matches on summary', withSummary && matches(withSummary, withSummary.summary.split(' ')[0]));
// where
const withWhere = flat.find((i) => i.where);
check('search matches on where (location)', withWhere && matches(withWhere, withWhere.where.split(' ')[0]));
// mcp tool name
const withMcp = flat.find((i) => i.mcp);
check('search matches on MCP tool name', withMcp && matches(withMcp, withMcp.mcp.split(/[ ,]/)[0]));
// "Settings" location search returns results (matches designed empty-state hint)
check('location search "Settings" returns matches', flat.some((i) => matches(i, 'Settings')));
// no-results
const nonsense = 'zzqqxx-no-such-feature';
check('no-results query returns zero matches', !flat.some((i) => matches(i, nonsense)));
// highlight helper (mirrors browser _guideRefHighlight)
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function highlight(text, q) {
  const t = String(text || '');
  if (!q) return esc(t);
  const i = t.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(t);
  return esc(t.slice(0, i)) + '<mark>' + esc(t.slice(i, i + q.length)) + '</mark>' + esc(t.slice(i + q.length));
}
check('highlight wraps match in <mark>', highlight('Prompt Queue', 'queue').includes('<mark>Queue</mark>'));
check('highlight escapes html', highlight('<script>', '') === '&lt;script&gt;');

console.log('\n(d) MCP none omitted, multi-tool preserved');
// Every emitted mcp is non-"none" (none -> omitted)
check('no item carries a bare "none" mcp', flat.every((i) => (i.mcp || '').toLowerCase() !== 'none'));
// An entry whose v4 MCP tool is "none" must have empty mcp (e.g. Auto Validation).
const autoVal = flat.find((i) => i.name === 'Auto Validation');
check('MCP "none" entry (Auto Validation) has empty mcp', autoVal && !autoVal.mcp);
// A multi-tool entry keeps all names (e.g. Prompt Queue).
const pq = flat.find((i) => i.name === 'Prompt Queue');
check('multi-tool entry keeps all names (Prompt Queue)',
  pq && pq.mcp.includes('orbit_queue_prompt') && pq.mcp.includes('orbit_queue_list') && pq.mcp.includes('orbit_cancel_prompt'));
check('mcp field has no backticks', flat.every((i) => !(i.mcp || '').includes('`')));

console.log('\n(e) Full .md button resolves');
const resolved = resolveKnownOrbitDoc('orbit-reference.md');
check('resolveKnownOrbitDoc("orbit-reference.md") ok', resolved.ok === true, JSON.stringify(resolved));

console.log('\n(f) Cached read (getReferenceRegistry) returns rawMarkdown + parse');
const live = await getReferenceRegistry();
check('live registry total matches parse', live.total === data.total);
check('live registry includes rawMarkdown', typeof live.rawMarkdown === 'string' && live.rawMarkdown.length > 1000);
check('live registry cached returns same object', (await getReferenceRegistry()) === live);

console.log(`\n${fail === 0 ? 'PASS' : 'FAIL'} — ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);
