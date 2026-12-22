// #8539 — the quota drawer's Weekly recap card, extracted from src/dashboard.html
// and run in isolation (same technique as opencode-go-quota-card-7626a).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractBlock(source, startIndex) {
  let depth = 0;
  for (let i = source.indexOf('{', startIndex); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return i + 1;
  }
  assert.fail('unbounded block');
}

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} not found in dashboard.html`);
  const parenStart = source.indexOf('(', match.index);
  let depth = 0;
  let bodyFrom = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    if (source[i] === ')' && --depth === 0) { bodyFrom = i + 1; break; }
  }
  return source.slice(match.index, extractBlock(source, bodyFrom));
}

function extractConst(source, name) {
  const match = new RegExp(`const ${name} = \\{`).exec(source);
  assert.ok(match, `${name} not found in dashboard.html`);
  return source.slice(match.index, extractBlock(source, match.index)) + ';';
}

export const WEEK_RECAP_SOURCE = () => [
  extractConst(dashboard, 'QD_ZONE'),
  extractConst(dashboard, 'QD_WEEK_PROVIDER_VISIBILITY'),
  ...['_quotaUsageZone', '_quotaPct', '_quotaTsMs', '_quotaIcon', '_quotaBarHtml',
    '_quotaWeekDayLabel', '_quotaWeekGapLabel', '_quotaWeekEntries', '_quotaWeekAdvice', '_quotaWeekRecapHtml']
    .map(name => extractFunction(dashboard, name)),
].join('\n');

function load(hidden = []) {
  const ctx = vm.createContext({
    esc: (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    quotaProviderIsHidden: (id) => hidden.includes(id),
  });
  vm.runInContext(WEEK_RECAP_SOURCE(), ctx);
  return ctx;
}

const HOUR = 3600 * 1000;
const RESET = Date.UTC(2026, 10, 10, 23, 0, 0);
const sample = {
  claude: {
    label: 'Claude',
    current: { usedPct: 66, elapsedPct: 80, projectedPct: 83, roomPerDayPct: 25, resetsAt: RESET + 7 * 24 * HOUR },
    past: [
      { finalPct: 94, unusedPct: 6, resetsAt: RESET, lastReadBeforeResetMs: 20 * 60 * 1000 },
      { finalPct: 88, unusedPct: 12, resetsAt: RESET - 7 * 24 * HOUR, lastReadBeforeResetMs: HOUR },
    ],
  },
  codex: {
    label: 'Codex',
    current: { usedPct: 22, elapsedPct: 80, projectedPct: 28, roomPerDayPct: 56, resetsAt: RESET + 7 * 24 * HOUR },
    past: [{ finalPct: 70, unusedPct: 30, resetsAt: RESET, lastReadBeforeResetMs: 5 * HOUR }],
  },
};

test('renders where last week ended, unused %, and an imbalance hint', () => {
  const html = load()._quotaWeekRecapHtml(sample);
  assert.match(html, /Weekly recap/);
  assert.match(html, /Ended at 94%/);
  assert.match(html, /6%<\/span> <span class="qd-faint">unused/);
  assert.match(html, /earlier weeks 88%/);
  assert.match(html, /last reading 20m before reset/);
  assert.match(html, /5h 0m before reset, so it may have ended higher/);
  assert.match(html, /Codex left 30% unused/);
  assert.match(html, /pace ~83% at reset/);
  assert.match(html, /room ~25%\/day/);
});

test('warns when a provider is on pace to run out', () => {
  const html = load()._quotaWeekRecapHtml({
    claude: { label: 'Claude', current: { usedPct: 70, elapsedPct: 50, projectedPct: 140, roomPerDayPct: 9 }, past: [] },
  });
  assert.match(html, /on pace for ~140% and may run out before it resets/);
  assert.match(html, /Last-week totals appear after each window/);
});

test('grok shows with period wording when its window is not a week', () => {
  const html = load()._quotaWeekRecapHtml({
    grok: { label: 'Grok', current: { usedPct: 40, elapsedPct: 50, windowDays: 30, projectedPct: 80, roomPerDayPct: 4 }, past: [] },
  });
  assert.match(html, /Grok/);
  assert.match(html, /50% of 30-day period gone/);
  assert.doesNotMatch(load(['grok'])._quotaWeekRecapHtml({ grok: { label: 'Grok', current: { usedPct: 1, elapsedPct: 1 }, past: [] } }), /Grok/);
});

test('hidden runners are left out and an empty history renders nothing', () => {
  const ctx = load(['codex']);
  const html = ctx._quotaWeekRecapHtml(sample);
  assert.doesNotMatch(html, /Codex/);
  assert.equal(ctx._quotaWeekRecapHtml({}), '');
  assert.equal(ctx._quotaWeekRecapHtml(undefined), '');
});

test('the drawer renders the recap between provider cards and alerts', () => {
  const render = extractFunction(dashboard, 'quotaDrawerRender');
  const recapAt = render.indexOf('_quotaWeekRecapHtml(d.weekHistory)');
  assert.ok(recapAt > render.indexOf('_quotaProviderCardHtml('));
  assert.ok(recapAt < render.indexOf('_quotaAlertsConfigHtml('));
});
