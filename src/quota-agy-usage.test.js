import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { parseAgyUsageSnapshot, stripAgyUsageText, _agyUsageInternals } from './quota-agy-usage.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(__dirname, 'fixtures', 'agy-usage-capture.txt'), 'utf8');

// A fixed clock so resetsAt is deterministic across the suite.
const NOW = Date.UTC(2026, 5, 14, 6, 0, 0); // 2026-06-14T06:00:00Z

test('strips ANSI / box-drawing and keeps the Account email un-merged from the group header', () => {
  const clean = stripAgyUsageText(FIXTURE);
  assert.match(clean, /Account: orbit@sivants\.local/);
  // The header is painted via a cursor move on the same byte run as the email;
  // after stripping it must NOT have merged into "orbit@sivants.localGEMINI".
  assert.doesNotMatch(clean, /gmail\.comGEMINI/);
  assert.match(clean, /GEMINI MODELS/);
  assert.match(clean, /CLAUDE AND GPT MODELS/);
});

test('parses the GEMINI MODELS group (weekly + five hour) from the real fixture', () => {
  const snap = parseAgyUsageSnapshot(FIXTURE, NOW);
  assert.ok(snap, 'snapshot should parse');
  const g = snap.groups.gemini;
  assert.ok(g, 'gemini group present');

  // Weekly: bar reads 60.37% remaining → 40% used; "Refreshes in 4d 17h 36m".
  assert.equal(g.weekly.remainingPct, 60);
  assert.equal(g.weekly.usedPct, 40);
  assert.equal(g.weekly.resetsInText, 'Refreshes in 4d 17h 36m');
  const weeklySec = (113 * 3600 + 36 * 60);
  assert.equal(g.weekly.resetsAt, Math.floor((NOW + weeklySec * 1000) / 1000));

  // Five Hour: bar reads 45.98% remaining → 54% used; "Refreshes in 36m" (no hours).
  assert.equal(g.fiveHour.remainingPct, 46);
  assert.equal(g.fiveHour.usedPct, 54);
  assert.equal(g.fiveHour.resetsInText, 'Refreshes in 36m');
  const fiveSec = 36 * 60;
  assert.equal(g.fiveHour.resetsAt, Math.floor((NOW + fiveSec * 1000) / 1000));
});

test('the CLAUDE AND GPT MODELS group is recognized but never reaches the Antigravity groups (#8554)', () => {
  assert.match(stripAgyUsageText(FIXTURE), /CLAUDE AND GPT MODELS/);
  const snap = parseAgyUsageSnapshot(FIXTURE, NOW);
  assert.equal(snap.groups.claude_gpt, undefined);
  assert.deepEqual(Object.keys(snap.groups), ['gemini']);
});

test('parses the live agy 1.5.13 panel, including the "GEMINI 4 ARGON" header and its weekly-only limit', () => {
  const live = readFileSync(join(__dirname, 'fixtures', 'agy-usage-capture-cli-1.5.13.txt'), 'utf8');
  const snap = parseAgyUsageSnapshot(live, NOW);
  assert.deepEqual(Object.keys(snap.groups), ['gemini', 'argon']);
  assert.equal(snap.groups.argon.label, 'Argon Models');
  assert.equal(snap.groups.argon.weekly.usedPct, 0);
  assert.equal(snap.groups.argon.fiveHour, null);
  assert.equal(snap.account, 'orbit@sivants.local');
});

test('extracts the account email and a usage-cli source', () => {
  const snap = parseAgyUsageSnapshot(FIXTURE, NOW);
  assert.equal(snap.account, 'orbit@sivants.local');
  assert.equal(snap.source, 'usage-cli');
  assert.equal(snap.lastUpdated, NOW);
});

test('refresh-time re-parse is stable (idempotent) and re-anchors resetsAt to the new clock', () => {
  const first = parseAgyUsageSnapshot(FIXTURE, NOW);
  const LATER = NOW + 90 * 1000; // 90s later — a subsequent manual refresh
  const second = parseAgyUsageSnapshot(FIXTURE, LATER);

  // Percentages are stable across refreshes.
  assert.equal(second.groups.gemini.weekly.usedPct, first.groups.gemini.weekly.usedPct);
  assert.equal(second.groups.gemini.fiveHour.usedPct, first.groups.gemini.fiveHour.usedPct);
  // resetsAt advances by exactly the clock delta (window is relative to "now").
  assert.equal(
    second.groups.gemini.weekly.resetsAt - first.groups.gemini.weekly.resetsAt,
    90,
  );
});

test('the "Quota available" branch returns 0% used with no reset', () => {
  const block = _agyUsageInternals.parseAgyLimitBlock('Weekly Limit 100.00% Quota available', NOW);
  assert.equal(block.usedPct, 0);
  assert.equal(block.remainingPct, 100);
  assert.equal(block.resetsAt, null);
});

test('returns null on garbage with no parseable group', () => {
  assert.equal(parseAgyUsageSnapshot('just some noise\nno panel here', NOW), null);
  assert.equal(parseAgyUsageSnapshot('', NOW), null);
});

test('duration formatting variations', () => {
  // under 24 hours (23h 59m)
  const block23 = _agyUsageInternals.parseAgyLimitBlock('Weekly Limit 40% remaining · Refreshes in 23h 59m', NOW);
  assert.equal(block23.resetsInText, 'Refreshes in 23h 59m');

  // exactly 24 hours (24h 0m) -> 1d 0m
  const block24 = _agyUsageInternals.parseAgyLimitBlock('Weekly Limit 40% remaining · Refreshes in 24h', NOW);
  assert.equal(block24.resetsInText, 'Refreshes in 1d 0m');

  // over 24 hours with non-zero remaining hours (25h 15m) -> 1d 1h 15m
  const block25 = _agyUsageInternals.parseAgyLimitBlock('Weekly Limit 40% remaining · Refreshes in 25h 15m', NOW);
  assert.equal(block25.resetsInText, 'Refreshes in 1d 1h 15m');

  // over 24 hours with zero remaining hours (48h 5m) -> 2d 5m
  const block48 = _agyUsageInternals.parseAgyLimitBlock('Weekly Limit 40% remaining · Refreshes in 48h 5m', NOW);
  assert.equal(block48.resetsInText, 'Refreshes in 2d 5m');
});

test('parses every Antigravity group with independent weekly and five-hour limits', () => {
  const panels = [
    ['GEMINI MODELS', 'gemini', 'Gemini Models', 60, 46, 113, 36],
    ['ARGON MODELS', 'argon', 'Argon Models', 37, 12, 25, 15],
    ['CARBON MODELS', 'carbon', 'Carbon Models', 55, 33, 70, 20],
    ['NEON MODELS', 'neon', 'Neon Models', 71, 64, 90, 44],
  ];
  // Every header must bound the previous group, regardless of panel order.
  for (const ordered of [panels, [...panels].reverse()]) {
    const raw = ordered.map(([header, , , weekly, five, hours, minutes]) => `
      ${header}
      Weekly Limit ${weekly}% remaining · Refreshes in ${hours}h
      Five Hour Limit ${five}% remaining · Refreshes in ${minutes}m
    `).join('\n') + '\nWithin each group, models share quota.';
    const snap = parseAgyUsageSnapshot(raw, NOW);
    assert.equal(Object.keys(snap.groups).length, 4);
    for (const [, key, label, weekly, five, hours, minutes] of panels) {
      assert.equal(snap.groups[key].label, label);
      assert.equal(snap.groups[key].weekly.remainingPct, weekly);
      assert.equal(snap.groups[key].weekly.usedPct, 100 - weekly);
      assert.equal(snap.groups[key].weekly.resetsAt, NOW / 1000 + hours * 3600);
      assert.equal(snap.groups[key].fiveHour.remainingPct, five);
      assert.equal(snap.groups[key].fiveHour.usedPct, 100 - five);
      assert.equal(snap.groups[key].fiveHour.resetsAt, NOW / 1000 + minutes * 60);
    }
  }
});

test('Argon alone parses case-insensitively with full and exhausted windows', () => {
  const snap = parseAgyUsageSnapshot(`argon models
    Weekly Limit 100.00% Quota available
    Five Hour Limit 0% remaining · Refreshes in 5h`, NOW);
  assert.deepEqual(Object.keys(snap.groups), ['argon']);
  assert.equal(snap.groups.argon.weekly.usedPct, 0);
  assert.equal(snap.groups.argon.weekly.resetsAt, null);
  assert.equal(snap.groups.argon.fiveHour.usedPct, 100);
  assert.equal(snap.groups.argon.fiveHour.resetsAt, NOW / 1000 + 5 * 3600);
});

test('Usage drawer renders every group the server sends and omits absent or empty groups', () => {
  const dashboard = readFileSync(join(__dirname, 'dashboard.html'), 'utf8');
  const helper = dashboard.match(/function _quotaAgyGroupEntries\(agy\) \{[\s\S]*?\n\}/);
  assert.ok(helper, 'drawer group helper found');
  const entries = runInNewContext(`(${helper[0]})`);
  const groups = {
    argon: { weekly: { usedPct: 63 }, fiveHour: { usedPct: 88 } },
    gemini: { weekly: { usedPct: 0 } },
    neon: { label: 'Neon Models', fiveHour: { usedPct: 22 } },
    carbon: { weekly: { usedPct: 5 } },
  };
  const result = entries({ groups });
  assert.deepEqual(Array.from(result, g => g.id), ['gemini', 'argon', 'neon', 'carbon']);
  assert.deepEqual(Array.from(result, g => g.label), ['Gemini Models', 'Argon Models', 'Neon Models', 'Carbon Models']);
  assert.equal(result[1].weekly, groups.argon.weekly);
  assert.equal(result[1].fiveHour, groups.argon.fiveHour);
  assert.equal(entries(null).length, 0);
  assert.equal(entries({ groups: { gemini: {}, argon: { weekly: { usedPct: '' } } } }).length, 0);
  assert.deepEqual(Array.from(entries({ groups: { argon: groups.argon } }), g => g.id), ['argon']);

  const cardSource = dashboard.match(/function _quotaAgyGroupsCard\(agy\) \{[\s\S]*?\n\}/);
  assert.ok(cardSource, 'drawer card renderer found');
  const card = runInNewContext(`(${cardSource[0]})`, {
    _quotaAgyGroupEntries: entries,
    _quotaAgyStatusActions: () => '',
    _quotaProviderHead: () => '',
    _quotaAgyWindowRow: () => '<div>limit</div>',
    esc: value => value,
  })({ groups });
  for (const group of result) assert.ok(card.includes(group.label));
  assert.equal((card.match(/class="qd-divider"><\/div>/g) || []).length, 3);
  assert.equal((card.match(/<div>limit<\/div>/g) || []).length, 8);
});
