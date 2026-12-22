// Tests for the compact completion-log size cap — the systemic fix for the
// unbounded COMPLETION_LOG.md growth that made /queue/all re-parse 3,100+ rows
// per poll and froze the dashboard. The compact log is a derived artifact; full
// history stays in COMPLETION_LOG.archive.md, so trimming the active index is
// lossless.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { renderCompactLog, enforceCompactIndexCap, COMPACT_LOG_MAX_ROWS } from '../src/completion-markdown.js';

const testDir = join(tmpdir(), `orbit-compact-cap-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.on('exit', () => { try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ } });

const COMPACT_HEADER =
  '<!-- Orbit Compact Log — one line per entry, newest first -->\n' +
  '<!-- Full notes: COMPLETION_LOG.archive.md -->\n' +
  '<!-- Format: | #N | status | description | commit | date | -->\n\n';

// ── Test 1 — the authoritative writer caps fresh output ───────────────────────
test('renderCompactLog emits at most COMPACT_LOG_MAX_ROWS newest rows', () => {
  const entries = [];
  for (let n = 4000; n > 0; n--) {  // newest-first: 4000 → 1
    entries.push({ number: String(n), description: `entry ${n}`, status: '✅ Shipped', commit: 'abc1234', date: '2026-06-11', source: 'orbit-prompt' });
  }
  const out = renderCompactLog(entries);
  const rows = out.split('\n').filter(l => /^\|\s*#/.test(l));
  assert.equal(rows.length, COMPACT_LOG_MAX_ROWS, 'emits exactly the cap, not all 4000');
  assert.match(rows[0], /#4000\b/, 'newest entry retained at top');
  assert.match(rows[rows.length - 1], new RegExp(`#${4000 - COMPACT_LOG_MAX_ROWS + 1}\\b`), 'oldest retained row is the cap-th newest');
});

// ── Test 2 — in-place trim of an already-bloated log ──────────────────────────
test('enforceCompactIndexCap trims an over-cap log in place, keeping the newest rows verbatim', () => {
  const p = join(testDir, 'COMPLETION_LOG.md');
  let body = '';
  for (let n = 3000; n > 0; n--) body += `| #${n} | ✅ | entry ${n} | abc1234 | 2026-06-11 |\n`;
  writeFileSync(p, COMPACT_HEADER + body, 'utf8');

  const res = enforceCompactIndexCap(p, { maxRows: 500, keepRows: 500 });
  assert.equal(res.trimmed, true);
  assert.equal(res.before, 3000);
  assert.equal(res.after, 500);

  const after = readFileSync(p, 'utf8');
  const rows = after.split('\n').filter(l => /^\|\s*#/.test(l));
  assert.equal(rows.length, 500, 'file now holds exactly 500 rows');
  assert.match(rows[0], /#3000\b/, 'newest row preserved');
  assert.match(rows[499], /#2501\b/, 'kept the newest 500, dropped the rest');
  assert.ok(after.startsWith('<!-- Orbit Compact Log'), 'canonical header rebuilt');
});

// ── Test 3 — no-op when under the cap ─────────────────────────────────────────
test('enforceCompactIndexCap leaves an under-cap log untouched', () => {
  const p = join(testDir, 'small.md');
  let body = '';
  for (let n = 50; n > 0; n--) body += `| #${n} | ✅ | e${n} | c1234567 | 2026-06-11 |\n`;
  writeFileSync(p, COMPACT_HEADER + body, 'utf8');
  const before = readFileSync(p, 'utf8');

  const res = enforceCompactIndexCap(p, { maxRows: 500, keepRows: 500 });
  assert.equal(res.trimmed, false);
  assert.equal(res.reason, 'under-cap');
  assert.equal(readFileSync(p, 'utf8'), before, 'file content unchanged');
});

// ── Test 4 — refuses to touch legacy full-notes logs ──────────────────────────
test('enforceCompactIndexCap refuses non-compact (full-notes) logs', () => {
  const p = join(testDir, 'full.md');
  writeFileSync(p, '## PROMPT #1 — x\n**Status:** ✅ Shipped\n**Notes:** detailed notes here\n', 'utf8');
  const res = enforceCompactIndexCap(p, { maxRows: 0, keepRows: 0 });
  assert.equal(res.trimmed, false);
  assert.equal(res.reason, 'not-compact');
});

// ── Test 5 — absent file is a safe no-op ──────────────────────────────────────
test('enforceCompactIndexCap on a missing file is a safe no-op', () => {
  const res = enforceCompactIndexCap(join(testDir, 'does-not-exist.md'));
  assert.equal(res.trimmed, false);
  assert.equal(res.reason, 'absent');
});
