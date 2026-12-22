import assert from 'node:assert/strict';
import test from 'node:test';

import {
  _parseCodexStatusReset,
  _parseCodexStatusSnapshot,
  _stripCodexStatusPtyText,
} from '../src/server.js';

// #7183 — Codex's newer boxed `/status` panel can render a secondary
// `gpt-reserve Weekly limit:` row for an unused reserve pool ahead of the
// true primary `Weekly limit:` row. The parser must anchor to the start of
// each line so the reserve row (and any other prefixed variant) can never be
// mistaken for the primary limit.
const BOXED_STATUS_WITH_RESERVE = `
╭─────────────────────────────────────────────────────────────────────────────────────────╮
│  >_ OpenAI Codex (v0.137.0)                                                             │
│                                                                                         │
│  5h limit:                    [███████████████████░] 96% left (resets 15:30)            │
│  gpt-reserve Weekly limit:     [████████████████████] 100% left (resets 16:00)          │
│  Weekly limit:                [████░░░░░░░░░░░░░░░░] 18% left (resets 20:51 on 10 Jun)  │
│  GPT-5.3-Codex-Spark limit:                                                             │
│  5h limit:                    [████████████████████] 100% left (resets 15:47)           │
│  Weekly limit:                [████████████████████] 100% left (resets 10:47 on 14 Jun) │
╰─────────────────────────────────────────────────────────────────────────────────────────╯
`;

const NOW_MS = new Date(2026, 5, 9, 10, 0, 0).getTime(); // 2026-06-09 10:00 local

test('primary Weekly limit is extracted even when a gpt-reserve Weekly limit row appears first', () => {
  const parsed = _parseCodexStatusSnapshot(BOXED_STATUS_WITH_RESERVE, NOW_MS);
  assert.ok(parsed);
  assert.equal(parsed.connected, true);

  // 18% left -> 82% used, NOT the reserve row's 100% left -> 0% used.
  assert.equal(parsed.weekly.usedPct, 82);
  const weeklyReset = new Date(parsed.weekly.resetsAt * 1000);
  assert.equal(weeklyReset.getHours(), 20);
  assert.equal(weeklyReset.getMinutes(), 51);
  assert.equal(weeklyReset.getDate(), 10);
  assert.equal(weeklyReset.getMonth(), 5); // June

  assert.equal(parsed.fiveHour.usedPct, 4);
  const fiveHourReset = new Date(parsed.fiveHour.resetsAt * 1000);
  assert.equal(fiveHourReset.getHours(), 15);
  assert.equal(fiveHourReset.getMinutes(), 30);
});

test('gpt-reserve Weekly limit row never matches as the primary weekly limit on its own', () => {
  const reserveOnly = `
│  gpt-reserve Weekly limit:     [████████████████████] 100% left (resets 16:00)          │
│  Weekly limit:                [████░░░░░░░░░░░░░░░░] 18% left (resets 20:51 on 10 Jun)  │
`;
  const parsed = _parseCodexStatusSnapshot(reserveOnly, NOW_MS);
  assert.ok(parsed);
  assert.equal(parsed.weekly.usedPct, 82);
});

test('rows after a GPT-5.3-Codex-Spark limit section are ignored (regression)', () => {
  const parsed = _parseCodexStatusSnapshot(BOXED_STATUS_WITH_RESERVE, NOW_MS);
  // The Spark section's own 100%-left rows must not leak through as primary values.
  assert.notEqual(parsed.weekly.usedPct, 0);
  assert.notEqual(parsed.fiveHour.usedPct, 0);
});

test('legacy single-tier plain-text Codex status (no box, no reserve) still parses (regression)', () => {
  const legacy = `
Model: gpt-5.5 (reasoning medium)
5h limit: 96% left (resets 15:30)
Weekly limit: 18% left (resets 20:51 on 10 Jun)
`;
  const parsed = _parseCodexStatusSnapshot(legacy, NOW_MS);
  assert.ok(parsed);
  assert.equal(parsed.fiveHour.usedPct, 4);
  assert.equal(parsed.weekly.usedPct, 82);
});

test('a frame with only 5h limit data returns weekly as null', () => {
  const fiveHourOnly = `
5h limit: 96% left (resets 15:30)
`;
  const parsed = _parseCodexStatusSnapshot(fiveHourOnly, NOW_MS);
  assert.ok(parsed);
  assert.equal(parsed.fiveHour.usedPct, 4);
  assert.equal(parsed.weekly, null);
});

test('a frame with no recognizable limit lines returns null', () => {
  assert.equal(_parseCodexStatusSnapshot('no limits here', NOW_MS), null);
  assert.equal(_parseCodexStatusSnapshot('', NOW_MS), null);
});

test('_stripCodexStatusPtyText removes ANSI escapes and control bytes but preserves box glyphs', () => {
  const raw = '\x1b[32m│  5h limit:\x1b[0m 96% left (resets 15:30)\x07';
  const clean = _stripCodexStatusPtyText(raw);
  assert.equal(clean, '│  5h limit: 96% left (resets 15:30)');
});

test('_parseCodexStatusReset rolls a date-less reset time to tomorrow if it already passed today', () => {
  const past = _parseCodexStatusReset('05:00', NOW_MS); // NOW_MS is 10:00 same day
  const rolled = new Date(past * 1000);
  assert.equal(rolled.getDate(), 10); // rolled forward one day
  assert.equal(rolled.getHours(), 5);
});
