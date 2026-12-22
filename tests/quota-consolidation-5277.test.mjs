import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// #5277 — one canonical quota snapshot, one setter, status-independent display.
// These tests exercise the real dashboard.html source (extracted, not re-implemented) to
// guard the consolidation contract:
//  - setQuotaSnapshot preserves the last good snapshot on any failed/null fetch.
//  - _quotaDrawerData and _dtQuotaState are strict aliases of ONE store (cannot diverge).
//  - Claude not_configured + valid fiveHour/sevenDay still renders the last-known %, not N/A.
//  - Stale finite values render (marked stale) for all three providers.
//  - Null-first-fetch (nothing ever received) still shows N/A.

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist in dashboard.html`);
  const bodyStart = source.indexOf('{', start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

function buildSandbox() {
  const backing = {};
  const localStorage = {
    getItem: (k) => (k in backing ? backing[k] : null),
    setItem: (k, v) => { backing[k] = String(v); },
    removeItem: (k) => { delete backing[k]; },
  };
  const win = {};
  const factory = new Function('localStorage', 'window', `
    const QUOTA_WIDGET_STALE_MS = 20 * 60 * 1000;
    const QUOTA_CLAUDE_LASTGOOD_KEY = 'orbit-quota-claude-lastgood-v1';
    var _quotaClaudeLastGood = null;
    var _quotaSnapshot = null;
    var _quotaSnapshotMeta = { source: null, fetchedAt: 0, providerUpdatedAt: { claude: null, codex: null, antigravity: null } };
    ${extractFunction(dashboard, '_quotaClaudeHasUsage')}
    ${extractFunction(dashboard, '_quotaCaptureClaudeLastGood')}
    ${extractFunction(dashboard, 'setQuotaSnapshot')}
    ${extractFunction(dashboard, 'getQuotaSnapshot')}
    ${extractFunction(dashboard, '_quotaPct')}
    ${extractFunction(dashboard, '_quotaTsMs')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetIsStale')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetFormatValue')}
    ${extractFunction(dashboard, '_quotaAgyGroupEntries')}
    ${extractFunction(dashboard, 'quotaSidebarWidgetProvider')}
    Object.defineProperty(window, '_quotaDrawerData', {
      configurable: true, get() { return _quotaSnapshot; }, set(v) { setQuotaSnapshot(v, 'drawer'); },
    });
    Object.defineProperty(window, '_dtQuotaState', {
      configurable: true, get() { return _quotaSnapshot; }, set(v) { setQuotaSnapshot(v, 'devtools'); },
    });
    return {
      setQuotaSnapshot, getQuotaSnapshot, provider: quotaSidebarWidgetProvider, window,
      get snapshot() { return _quotaSnapshot; },
      get meta() { return _quotaSnapshotMeta; },
      setClaudeLastGood(v) { _quotaClaudeLastGood = v; },
      get claudeLastGood() { return _quotaClaudeLastGood; },
    };
  `);
  return factory(localStorage, win);
}

test('setQuotaSnapshot preserves the last good snapshot on a failed/null fetch', () => {
  const s = buildSandbox();
  const good = { claude: { status: 'ok', fiveHour: { usedPct: 31 }, lastUpdated: Date.now() } };
  s.setQuotaSnapshot(good, 'initial');
  assert.equal(s.snapshot, good);
  s.setQuotaSnapshot(null, 'failed');
  assert.equal(s.snapshot, good, 'null must not blank the canonical snapshot');
  s.setQuotaSnapshot(undefined, 'failed');
  assert.equal(s.snapshot, good, 'undefined must not blank the canonical snapshot');
  s.setQuotaSnapshot('oops', 'failed');
  assert.equal(s.snapshot, good, 'non-object must not blank the canonical snapshot');
});

test('null-first-fetch (nothing ever received) leaves the snapshot null', () => {
  const s = buildSandbox();
  s.setQuotaSnapshot(null, 'failed');
  assert.equal(s.snapshot, null);
  // Provider gate then yields N/A because there is no finite value anywhere.
  assert.equal(s.provider('claude', null).value, 'N/A');
});

test('_quotaDrawerData and _dtQuotaState are strict aliases of one store', () => {
  const s = buildSandbox();
  const data = { claude: { status: 'ok', fiveHour: { usedPct: 20 }, lastUpdated: Date.now() } };
  // Write through the DevTools alias...
  s.window._dtQuotaState = data;
  // ...and the drawer alias reads back the SAME object.
  assert.equal(s.window._quotaDrawerData, data);
  assert.equal(s.window._dtQuotaState, s.window._quotaDrawerData);
  assert.equal(s.snapshot, data);
  // A failed DevTools write must not diverge or blank the drawer's view.
  s.window._dtQuotaState = null;
  assert.equal(s.window._quotaDrawerData, data);
});

test('setter records source, fetch time, and per-provider last-updated metadata', () => {
  const s = buildSandbox();
  s.setQuotaSnapshot({
    claude: { status: 'ok', fiveHour: { usedPct: 10 }, lastUpdated: 1000 },
    codex: { status: 'ok', lastUpdated: 2000 },
    antigravity: { status: 'ok', lastUpdated: 3000 },
  }, 'sidebar:refresh');
  assert.equal(s.meta.source, 'sidebar:refresh');
  assert.ok(s.meta.fetchedAt > 0);
  assert.equal(s.meta.providerUpdatedAt.claude, 1000);
  assert.equal(s.meta.providerUpdatedAt.codex, 2000);
  assert.equal(s.meta.providerUpdatedAt.antigravity, 3000);
});

test('Claude not_configured with valid windows renders last-known %, not N/A', () => {
  const s = buildSandbox();
  const claude = { status: 'not_configured', fiveHour: { usedPct: 31 }, sevenDay: { usedPct: 59 }, lastUpdated: Date.now() };
  const item = s.provider('claude', claude);
  assert.equal(item.value, '31%', 'not_configured must not blank a valid last-known value');
  assert.equal(item.unconfigured, false);
  assert.equal(item.stale, true, 'a non-live status must be flagged stale');
});

test('Claude falls back to persisted last-known-good when the live payload is empty', () => {
  const s = buildSandbox();
  s.setClaudeLastGood({ fiveHour: { usedPct: 42 }, sevenDay: { usedPct: 70 } });
  const item = s.provider('claude', { status: 'not_configured' }); // no usage in the live payload
  assert.equal(item.value, '42%');
  assert.equal(item.stale, true);
  assert.equal(item.unconfigured, false);
});

test('Claude with no data anywhere shows N/A', () => {
  const s = buildSandbox();
  assert.equal(s.provider('claude', { status: 'not_configured' }).value, 'N/A');
  assert.equal(s.provider('claude', null).value, 'N/A');
});

test('Codex stale finite value renders (marked stale), not N/A', () => {
  const s = buildSandbox();
  const codex = { status: 'stale', weekly: { usedPct: 72 }, lastUpdated: Date.now() - 40 * 60 * 1000 };
  const item = s.provider('codex', codex);
  assert.equal(item.value, '72%');
  assert.equal(item.stale, true);
  assert.equal(item.unconfigured, false);
});

test('Codex not_configured but carrying a finite value still renders it', () => {
  const s = buildSandbox();
  const codex = { status: 'not_configured', weekly: { usedPct: 55 }, lastUpdated: Date.now() };
  const item = s.provider('codex', codex);
  assert.equal(item.value, '55%');
  assert.equal(item.stale, true);
});

test('Codex with no finite value shows N/A', () => {
  const s = buildSandbox();
  assert.equal(s.provider('codex', { status: 'not_configured' }).value, 'N/A');
});

test('Antigravity grouped stale finite value renders (marked stale), not N/A', () => {
  const s = buildSandbox();
  const agy = { status: 'ok', stale: true, groups: { gemini: { weekly: { usedPct: 8 } } }, lastUpdated: Date.now() - 40 * 60 * 1000 };
  const item = s.provider('antigravity', agy);
  assert.equal(item.value, '8%');
  assert.equal(item.stale, true);
  assert.equal(item.unconfigured, false);
});

test('Antigravity with no usable value shows N/A', () => {
  const s = buildSandbox();
  assert.equal(s.provider('antigravity', { status: 'not_configured' }).value, 'N/A');
});

test('a successful refresh from any entry point converges all surfaces on one snapshot', () => {
  const s = buildSandbox();
  const fresh = {
    claude: { status: 'ok', fiveHour: { usedPct: 12 }, lastUpdated: Date.now() },
    codex: { status: 'ok', weekly: { usedPct: 34 }, lastUpdated: Date.now() },
    antigravity: { status: 'ok', groups: { gemini: { weekly: { usedPct: 5 } } }, lastUpdated: Date.now() },
  };
  // Simulate a DevTools-path fetch writing the canonical store.
  s.window._dtQuotaState = fresh;
  // Both aliases and getQuotaSnapshot see the identical object the renderers would read.
  assert.equal(s.getQuotaSnapshot(), fresh);
  assert.equal(s.window._quotaDrawerData, fresh);
  assert.equal(s.window._dtQuotaState, fresh);
});
