// #8539 — weekly quota cycle history: end-of-week %, unused %, and pace.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  applyReading,
  attachWeekHistory,
  buildWeekHistoryView,
  selectWeeklyReadings,
  _weekHistoryInternals,
} from '../src/usage-week-history.js';

const HOUR = 60 * 60 * 1000;
const WEEK = 7 * 24 * HOUR;
const RESET_1 = Date.UTC(2026, 10, 10, 23, 0, 0); // Tue 6 PM ET
const RESET_2 = RESET_1 + WEEK;

function claudeQuota({ pct, resetsAt, readAt, status = 'ok' }) {
  return {
    claude: {
      status,
      lastUpdated: readAt,
      sevenDay: { usedPct: pct, resetsAt: Math.floor(resetsAt / 1000) }, // provider sends seconds
    },
    codex: { status: 'error', session: { connected: false } },
    antigravity: { status: 'not_configured' },
  };
}

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-week-history-'));
  _weekHistoryInternals.resetCache();
  try {
    return fn(join(dir, 'usage-week-history.json'));
  } finally {
    _weekHistoryInternals.resetCache();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('closes the week at the last reading before reset and reports unused %', () => withTmp((path) => {
  attachWeekHistory(claudeQuota({ pct: 88, resetsAt: RESET_1, readAt: RESET_1 - 5 * HOUR }), { path, now: RESET_1 - 5 * HOUR });
  attachWeekHistory(claudeQuota({ pct: 92, resetsAt: RESET_1, readAt: RESET_1 - 60 * 60 * 1000 }), { path, now: RESET_1 - HOUR });
  attachWeekHistory(claudeQuota({ pct: 94, resetsAt: RESET_1, readAt: RESET_1 - 20 * 60 * 1000 }), { path, now: RESET_1 - 20 * 60 * 1000 });
  // First reading of the new week.
  const q = attachWeekHistory(claudeQuota({ pct: 1, resetsAt: RESET_2, readAt: RESET_1 + 2 * HOUR }), { path, now: RESET_1 + 2 * HOUR });

  const claude = q.weekHistory.claude;
  assert.equal(claude.past.length, 1);
  const week = claude.past[0];
  assert.equal(week.finalPct, 94);
  assert.equal(week.unusedPct, 6);
  assert.equal(week.peakPct, 94);
  assert.equal(week.resetsAt, RESET_1);
  assert.equal(week.lastReadBeforeResetMs, 20 * 60 * 1000);
  assert.equal(claude.current.usedPct, 1);

  const stored = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(stored.providers.claude.cycles[0].finalPct, 94);
}));

test('a repeated cached reading does not advance or rewrite the cycle', () => {
  const r = { pct: 50, resetsAt: RESET_1, readAt: RESET_1 - 10 * HOUR };
  const first = applyReading(null, r);
  const again = applyReading(first.record, { ...r, pct: 51 });
  assert.equal(again.changed, false);
  assert.equal(again.record.current.lastPct, 50);
});

test('a post-reset reading that still names the old reset is ignored', () => {
  const open = applyReading(null, { pct: 90, resetsAt: RESET_1, readAt: RESET_1 - HOUR }).record;
  const echo = applyReading(open, { pct: 3, resetsAt: RESET_1, readAt: RESET_1 + HOUR });
  assert.equal(echo.changed, false);
  assert.equal(echo.record.current.lastPct, 90);
});

test('small resetsAt drift stays in the same cycle', () => {
  const open = applyReading(null, { pct: 40, resetsAt: RESET_1, readAt: RESET_1 - 3 * 24 * HOUR }).record;
  const next = applyReading(open, { pct: 45, resetsAt: RESET_1 + 30 * 60 * 1000, readAt: RESET_1 - 2 * 24 * HOUR });
  assert.equal(next.record.cycles.length, 0);
  assert.equal(next.record.current.lastPct, 45);
});

test('a window that reset with no new reading yet shows as a finished week', () => {
  const rec = applyReading(null, { pct: 70, resetsAt: RESET_1, readAt: RESET_1 - 2 * HOUR }).record;
  const view = buildWeekHistoryView({ providers: { codex: rec } }, { now: RESET_1 + HOUR });
  assert.equal(view.codex.current, null);
  assert.equal(view.codex.past[0].finalPct, 70);
  assert.equal(view.codex.past[0].unusedPct, 30);
});

test('pace projects end-of-week % and room per day', () => {
  // 3.5 days into the week at 40% → on pace for 80%.
  const now = RESET_1 - 3.5 * 24 * HOUR;
  const rec = applyReading(null, { pct: 40, resetsAt: RESET_1, readAt: now }).record;
  const view = buildWeekHistoryView({ providers: { claude: rec } }, { now });
  assert.equal(view.claude.current.elapsedPct, 50);
  assert.equal(view.claude.current.projectedPct, 80);
  assert.equal(view.claude.current.roomPerDayPct, 17); // 60% over 3.5 days
});

test('disconnected or errored providers never record readings', () => {
  const readings = selectWeeklyReadings({
    claude: { status: 'error', lastUpdated: RESET_1 - HOUR, sevenDay: { usedPct: 50, resetsAt: RESET_1 } },
    codex: { status: 'ok', session: { connected: false }, lastUpdated: RESET_1 - HOUR, weekly: { usedPct: 10, resetsAt: RESET_1 } },
  });
  assert.deepEqual(readings, {});
});

test('codex and antigravity weekly windows are read; agy uses its most constrained group', () => {
  const readAt = RESET_1 - HOUR;
  const readings = selectWeeklyReadings({
    codex: { status: 'ok', session: { connected: true }, lastUpdated: readAt, weekly: { usedPct: 70, resetsAt: RESET_1 / 1000 } },
    antigravity: {
      status: 'ok',
      lastUpdated: readAt,
      groups: {
        gemini: { weekly: { usedPct: 12, resetsAt: RESET_1 / 1000 } },
        neon: { weekly: { usedPct: 40, resetsAt: RESET_1 / 1000 } },
        // #8554 — Claude & GPT usage never counts toward the Antigravity recap.
        claude_gpt: { weekly: { usedPct: 90, resetsAt: RESET_1 / 1000 } },
      },
    },
  });
  assert.equal(readings.codex.pct, 70);
  assert.equal(readings.codex.resetsAt, RESET_1);
  assert.equal(readings.antigravity.pct, 40);
});

test('keeps at most 12 closed weeks', () => {
  let rec = null;
  for (let i = 0; i < 15; i += 1) {
    const reset = RESET_1 + i * WEEK;
    rec = applyReading(rec, { pct: 50 + i, resetsAt: reset, readAt: reset - HOUR }).record;
  }
  assert.equal(rec.cycles.length, 12);
  assert.equal(rec.cycles[0].finalPct, 63);
});

test('grok records its billing period and paces over the real window length', () => {
  const start = RESET_1 - 30 * 24 * HOUR;
  const now = start + 15 * 24 * HOUR; // halfway through a 30-day period
  const readings = selectWeeklyReadings({
    grok: { status: 'ok', lastUpdated: now, weekly: { usedPct: 40, resetsAt: RESET_1 / 1000, startsAt: start / 1000 } },
  });
  assert.equal(readings.grok.startsAt, start);
  const rec = applyReading(null, readings.grok).record;
  const view = buildWeekHistoryView({ providers: { grok: rec } }, { now });
  assert.equal(view.grok.label, 'Grok');
  assert.equal(view.grok.current.windowDays, 30);
  assert.equal(view.grok.current.elapsedPct, 50);
  assert.equal(view.grok.current.projectedPct, 80);
});

test('grok with expired auth or no weekly window records nothing', () => {
  const readAt = RESET_1 - HOUR;
  assert.deepEqual(selectWeeklyReadings({
    grok: { status: 'stale', authExpired: true, lastUpdated: readAt, weekly: { usedPct: 10, resetsAt: RESET_1 / 1000 } },
  }), {});
  assert.deepEqual(selectWeeklyReadings({ grok: { status: 'auth_expired', weekly: null } }), {});
});

test('a provider without a period start falls back to a 7-day window', () => {
  const rec = applyReading(null, { pct: 40, resetsAt: RESET_1, readAt: RESET_1 - 3.5 * 24 * HOUR, startsAt: null }).record;
  const view = buildWeekHistoryView({ providers: { claude: rec } }, { now: RESET_1 - 3.5 * 24 * HOUR });
  assert.equal(view.claude.current.windowDays, 7);
  assert.equal(view.claude.current.elapsedPct, 50);
});
