// #8554 — the Antigravity quota card shows Antigravity's OWN model groups (Gemini,
// Argon, Carbon, Neon, whatever agy prints next) and NEVER a "Claude & GPT Models"
// group: Claude and GPT usage belongs to the Claude and Codex cards.
//
// This is the third time the same class regressed, which is why it has a gate:
//   #3517 (e5a9dfa97) dropped the Claude & GPT group from the Antigravity card,
//   #4638 (b00e2f8c9) "Fix AGY quota telemetry fallback" reintroduced the label,
//   #8311 (2ba77a792) "Add Argon quota groups" carried it forward, adding Argon as one
//         more hard-coded name — which is why Carbon and Neon never appeared.
// If you are here because this test failed, do NOT hide the group in CSS or add it to a
// per-consumer list. Change `agyDisplayGroups` / `isAgyExcludedGroup` in
// quota-agy-usage.js, the one policy every consumer reads.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  agyDisplayGroups,
  agyGroupIdentity,
  isAgyExcludedGroup,
  parseAgyUsageSnapshot,
  stripAgyUsageText,
} from './quota-agy-usage.js';
import { buildDailyQuotaSummaryMessage, observeQuotaWindowResets } from './quota-alert-notifications.js';
import { selectUsageSnapshotInputs } from './usage-snapshot.js';
import { selectWeeklyReadings } from './usage-week-history.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);

// The real `agy /usage` capture (CLI 1.5.13, 2026-11-20). It prints GEMINI MODELS,
// CLAUDE AND GPT MODELS and "GEMINI 4 ARGON" — there is no Carbon or Neon header
// today (Neon is a model INSIDE the Gemini group) — so the expected set is derived
// from the headers the CLI actually printed, never from a hard-coded list.
const REAL = readFileSync(join(__dirname, 'fixtures', 'agy-usage-capture-cli-1.5.13.txt'), 'utf8');

const section = (header, weekly, five) => `${header}
Weekly Limit ${100 - weekly}% remaining · Refreshes in 100h 5m
${five === null ? '' : `Five Hour Limit ${100 - five}% remaining · Refreshes in 40m`}
`;

// Every family at once, Claude & GPT the MOST constrained so a leak is unmistakable.
const SYNTHETIC = `Models & Quota
Account: synthetic@sivants.local
${section('GEMINI MODELS', 20, 10)}
${section('CLAUDE AND GPT MODELS', 99, 98)}
${section('ARGON MODELS', 30, 15)}
${section('CARBON MODELS', 40, 25)}
${section('NEON MODELS', 50, 35)}
Within each group, models share a weekly limit and a 5-hour limit.
`;

// Same families in the newer "GEMINI <n> <NAME>" header form.
const SYNTHETIC_VERSIONED = `Models & Quota
Account: synthetic@sivants.local
${section('GEMINI MODELS', 20, 10)}
${section('CLAUDE AND GPT MODELS', 99, 98)}
${section('GEMINI 4 ARGON', 30, null)}
${section('GEMINI 4 CARBON', 40, null)}
${section('GEMINI 4 NEON', 50, null)}
Within each group, models share a weekly limit and a 5-hour limit.
`;

const FIXTURES = [
  { name: 'real agy 1.5.13 capture', raw: REAL, expected: null },
  { name: 'synthetic GEMINI/ARGON/CARBON/NEON/CLAUDE AND GPT', raw: SYNTHETIC, expected: ['gemini', 'argon', 'carbon', 'neon'] },
  { name: 'synthetic "GEMINI 4 <NAME>" headers', raw: SYNTHETIC_VERSIONED, expected: ['gemini', 'argon', 'carbon', 'neon'] },
];

// Headers the CLI printed, minus the excluded family — the set every path must carry.
function printedDisplayKeys(raw) {
  const clean = stripAgyUsageText(raw);
  const keys = [];
  for (const line of clean.split('\n')) {
    const text = line.trim();
    if (!/^[A-Z][A-Z0-9.]*(?: [A-Z0-9.]+)+$/.test(text) && !/^[A-Za-z0-9.&]+(?: [A-Za-z0-9.&]+){0,4} models$/i.test(text)) continue;
    if (/^models\s*&/i.test(text)) continue;
    const id = agyGroupIdentity(text);
    if (id && !isAgyExcludedGroup(id.key, id.label)) keys.push(id.key);
  }
  return keys;
}

function assertNoClaudeGpt(groups, where) {
  for (const [key, group] of Object.entries(groups || {})) {
    assert.notEqual(key, 'claude_gpt', `${where}: claude_gpt group leaked`);
    assert.doesNotMatch(String(group?.label || ''), /claude|gpt/i, `${where}: Claude/GPT label leaked (${key})`);
  }
}

// The drawer payload: what /api/devtools/quota serves as quota.antigravity.
async function drawerSlot(snapshot, statusLine = null) {
  const { _buildAntigravitySlot } = await import('./routes/devtools.js');
  return _buildAntigravitySlot({ models: [] }, snapshot, NOW, 600000, statusLine);
}

for (const fixture of FIXTURES) {
  test(`#8554 ${fixture.name}: every non-Claude/GPT group reaches the drawer, and no Claude/GPT group does`, async () => {
    const snapshot = parseAgyUsageSnapshot(fixture.raw, NOW);
    assert.ok(snapshot, 'fixture parses');
    const expected = fixture.expected || printedDisplayKeys(fixture.raw);
    assert.ok(expected.includes('gemini'), 'Gemini is always displayed');
    // Parser: generic, and already excludes Claude & GPT.
    assert.deepEqual([...Object.keys(snapshot.groups)].sort(), [...expected].sort());
    assertNoClaudeGpt(snapshot.groups, 'parser');

    // Drawer: through the real payload builder.
    const slot = await drawerSlot(snapshot);
    assert.equal(slot.source, 'usage-cli');
    assert.deepEqual([...Object.keys(slot.groups)].sort(), [...expected].sort());
    assertNoClaudeGpt(slot.groups, 'drawer payload');
    for (const key of expected) {
      assert.ok(slot.groups[key].weekly || slot.groups[key].fiveHour, `${key} carries a measured window`);
      assert.match(slot.groups[key].label, /Models$/);
    }
    assert.equal(Object.keys(slot.groups)[0], 'gemini', 'Gemini leads the card');
  });
}

test('#8554 carbon and neon appear automatically when agy prints them (no hard-coded names)', () => {
  for (const raw of [SYNTHETIC, SYNTHETIC_VERSIONED]) {
    const groups = parseAgyUsageSnapshot(raw, NOW).groups;
    assert.equal(groups.carbon.label, 'Carbon Models');
    assert.equal(groups.neon.label, 'Neon Models');
    assert.equal(groups.carbon.weekly.usedPct, 40);
    assert.equal(groups.neon.weekly.usedPct, 50);
  }
  // A family nobody has heard of yet shows up with no code change.
  const future = `Models & Quota
${section('GEMINI MODELS', 5, 5)}
${section('XENON MODELS', 61, 7)}
Within each group, models share a weekly limit.`;
  assert.equal(parseAgyUsageSnapshot(future, NOW).groups.xenon.weekly.usedPct, 61);
});

test('#8554 a raw claude_gpt group handed to the drawer builder (stale snapshot, status line) is still dropped', async () => {
  const win = (usedPct) => ({ usedPct, remainingPct: 100 - usedPct, resetsAt: NOW / 1000 + 3600, resetsInText: null });
  const raw = {
    lastUpdated: NOW,
    groups: {
      claude_gpt: { label: 'Claude & GPT Models', weekly: win(99), fiveHour: win(98) },
      neon: { label: 'Neon Models', weekly: win(50), fiveHour: win(35) },
      gemini: { label: 'Gemini Models', weekly: win(20), fiveHour: win(10) },
    },
  };
  const slot = await drawerSlot(raw);
  assert.deepEqual(Object.keys(slot.groups), ['gemini', 'neon']);
  assertNoClaudeGpt(slot.groups, 'usage-cli slot');

  const statusLine = {
    lastUpdated: NOW,
    meters: {
      a: { meter: 'claude and gpt weekly', lastRemainingFraction: 0.01 },
      b: { meter: 'gemini 4 neon weekly', lastRemainingFraction: 0.5 },
      c: { meter: 'carbon 5h', lastRemainingFraction: 0.4 },
      d: { meter: 'gemini weekly', lastRemainingFraction: 0.8 },
    },
  };
  const statusSlot = await drawerSlot(null, statusLine);
  assert.equal(statusSlot.source, 'agy-statusline');
  assert.deepEqual(Object.keys(statusSlot.groups).sort(), ['carbon', 'gemini', 'neon']);
  assertNoClaudeGpt(statusSlot.groups, 'status-line slot');

  // The stale-usage-panel path carries the panel groups along; they are filtered too.
  const staleSlot = await drawerSlot({ ...raw, lastUpdated: NOW - 3600000 }, statusLine);
  assertNoClaudeGpt(staleSlot.groups, 'status-line slot');
  assertNoClaudeGpt(staleSlot.usagePanel?.groups, 'usage panel');
});

for (const fixture of FIXTURES) {
  test(`#8554 ${fixture.name}: alerts, window resets, recap, daily summary and snapshot cover every displayed group and skip Claude/GPT`, async () => {
    const { _checkQuotaAlerts } = await import('./routes/devtools.js');
    const snapshot = parseAgyUsageSnapshot(fixture.raw, NOW);
    const displayed = Object.keys(snapshot.groups);
    const dir = mkdtempSync(join(tmpdir(), 'agy-policy-8554-'));

    // Feed the policy a snapshot that STILL carries the Claude/GPT group at 99%.
    const withLeak = (key, usedPct) => {
      const win = (pct) => ({ usedPct: pct, remainingPct: 100 - pct, resetsAt: NOW / 1000 + 7200, resetsInText: null });
      const groups = { claude_gpt: { label: 'Claude & GPT Models', weekly: win(99), fiveHour: win(99) } };
      for (const k of displayed) groups[k] = { label: snapshot.groups[k].label, weekly: win(k === key ? usedPct : 5), fiveHour: win(k === key ? usedPct : 5) };
      return { antigravity: { status: 'ok', stale: false, lastUpdated: NOW, groups, models: [] } };
    };

    for (const key of displayed) {
      const quotaData = withLeak(key, 80);
      const label = snapshot.groups[key].label;

      // Alerts (all-usage + low-remaining) — each group can be the one that fires.
      for (const alert of [
        { id: `all-${key}`, enabled: true, provider: 'all_usage', threshold: 50 },
        { id: `agy-${key}`, enabled: true, provider: 'agy', threshold: 50 },
      ]) {
        const events = [];
        _checkQuotaAlerts([alert], quotaData, {
          firedPath: join(dir, `${alert.id}-fired.json`),
          dismissalsPath: join(dir, `${alert.id}-dismissed.json`),
          now: NOW,
          broadcast: (event) => events.push(event),
        });
        assert.equal(events.length, 1, `${alert.provider} alert fires for ${key}`);
        assert.match(events[0].providerName, new RegExp(label.replace(/ Models$/, '')), `${alert.provider} alert names ${label}, not Claude/GPT`);
        assert.doesNotMatch(`${events[0].providerName} ${events[0].label}`, /claude|gpt/i);
      }

      // Weekly recap + usage snapshot read the most constrained DISPLAYED group.
      assert.equal(selectWeeklyReadings(quotaData).antigravity.pct, 80, `recap covers ${key}`);
      assert.equal(selectUsageSnapshotInputs(quotaData.antigravity ? { antigravity: quotaData.antigravity } : {}).agy, 80, `snapshot covers ${key}`);
      assert.match(buildDailyQuotaSummaryMessage(quotaData), /Agy: 20% remaining/, `daily summary covers ${key}`);
    }

    // Window-reset notifications: one watcher per displayed group, never claude_gpt.
    const emitted = [];
    const alerts = [{ id: 'window-reset', enabled: true }];
    observeQuotaWindowResets({ alerts, quotaData: withLeak('gemini', 90), emit: () => {}, log: () => {} });
    emitted.push(...observeQuotaWindowResets({ alerts, quotaData: withLeak('gemini', 10), emit: () => {}, log: () => {} }));
    const keys = emitted.map(win => win.key);
    assert.ok(keys.includes('agy:gemini:weekly'));
    assert.ok(keys.every(key => !/claude|gpt/i.test(key)), `no Claude/GPT window watcher: ${keys.join(',')}`);

    // The window-reset observer sees every displayed group, not only the dropping one.
    observeQuotaWindowResets({ alerts, quotaData: { antigravity: withLeak('gemini', 90).antigravity }, emit: () => {}, log: () => {} });
    const sweep = {};
    for (const key of displayed) sweep[key] = { label: snapshot.groups[key].label, weekly: { usedPct: 0, resetsAt: NOW / 1000 + 7200 }, fiveHour: { usedPct: 0, resetsAt: NOW / 1000 + 7200 } };
    const reset = observeQuotaWindowResets({ alerts, quotaData: { antigravity: { groups: { claude_gpt: { label: 'Claude & GPT Models', weekly: { usedPct: 0, resetsAt: NOW / 1000 + 7200 } }, ...sweep } } }, emit: () => {}, log: () => {} });
    assert.ok(reset.every(win => !/claude|gpt/i.test(win.key)));
  });
}

test('#8554 isAgyExcludedGroup / agyDisplayGroups are the one policy', () => {
  assert.equal(isAgyExcludedGroup('claude_gpt', { label: 'Anything' }), true);
  assert.equal(isAgyExcludedGroup('renamed', { label: 'Claude & GPT Models' }), true);
  assert.equal(isAgyExcludedGroup('gpt_oss', null), true);
  for (const key of ['gemini', 'argon', 'carbon', 'neon']) assert.equal(isAgyExcludedGroup(key, { label: `${key} Models` }), false);
  assert.deepEqual(Object.keys(agyDisplayGroups({ neon: {}, claude_gpt: {}, gemini: {}, carbon: null })), ['gemini', 'neon']);
  assert.deepEqual(agyDisplayGroups(null), {});
  assert.deepEqual(agyGroupIdentity('GEMINI 4 ARGON'), { key: 'argon', label: 'Argon Models' });
  assert.deepEqual(agyGroupIdentity('CLAUDE AND GPT MODELS'), { key: 'claude_gpt', label: 'Claude & GPT Models' });
});

// The gate that keeps this from regressing a fourth time: no consumer may carry its
// own list of Antigravity group names or its own Claude/GPT label.
test('#8554 no source file re-introduces a hard-coded Antigravity group list or Claude/GPT label', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (name === 'node_modules' || name === 'fixtures') continue;
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (!/\.(js|mjs|html)$/.test(name) || /\.test\.(js|mjs)$/.test(name)) continue;
      if (relative(__dirname, full) === 'quota-agy-usage.js') continue;
      const text = readFileSync(full, 'latin1');
      const flagged = /claude_gpt|Claude & GPT Models|Claude\/GPT/.test(text.replace(/One display policy[^\n]*\n[^\n]*\n/, ''))
        || /\[\s*'gemini'\s*,\s*'(?:claude_gpt|argon)'/.test(text);
      if (flagged) offenders.push(relative(__dirname, full));
    }
  };
  walk(__dirname);
  assert.deepEqual(offenders, [], 'only quota-agy-usage.js may name the Claude & GPT group');
});
