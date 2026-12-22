// Prompt #7374 — headless is a degraded mode and must look like one.
// Source-fixture + DOM-harness checks against dashboard.html / dashboard.css.
// Live screenshots are skipped by skipLiveVisualVerification; these tests pin
// the markup, copy, and warning tokens the operator actually sees.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return dashboard.slice(start, end);
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}

function loadHelpers() {
  const context = {
    document: { getElementById: () => null },
    esc,
    _pdCliActiveSession: () => null,
    _pdCliFindEntry: () => null,
    _pdCliFitAndResizeWhenReady() {},
    requestAnimationFrame(fn) { fn(); },
    setTimeout,
    console,
  };
  vm.createContext(context);
  vm.runInContext(
    sourceBetween('function _pdCliSpawnModeInfo(meta, entry) {', 'function _pdCliRenderElapsedMetric(session) {'),
    context,
  );
  return context;
}

test('#7374 — spawn mode helper treats only headless as degraded', () => {
  const h = loadHelpers();
  const pty = h._pdCliSpawnModeInfo({ _spawnMode: 'pty' });
  assert.equal(pty.label, 'PTY');
  assert.equal(pty.reason, '');
  assert.equal(pty.isHeadless, false);
  const headless = h._pdCliSpawnModeInfo({
    _spawnMode: 'headless',
    _ptyFallbackReason: 'pretrust-failed:terminal trust',
  });
  assert.equal(headless.label, 'headless');
  assert.equal(headless.reason, 'pretrust-failed:terminal trust');
  assert.equal(headless.isHeadless, true);
  assert.equal(h._pdCliSpawnModeInfo({ _ptyMode: true }).isHeadless, false);
  assert.equal(h._pdCliSpawnModeInfo({ isHeadless: true }).isHeadless, true);
  assert.equal(h._pdCliSpawnModeInfo({}).label, null);
});

test('#7374 — HEADLESS chip names the lost input channel and carries the fallback reason', () => {
  const h = loadHelpers();
  const copy = h._pdCliHeadlessWarningCopy('pretrust-failed:terminal trust');
  assert.equal(copy.chip, 'HEADLESS');
  assert.match(copy.loss, /no input channel and cannot be messaged/);
  assert.match(copy.tooltip, /no input channel and cannot be messaged/);
  assert.match(copy.tooltip, /PTY fallback: pretrust-failed:terminal trust/);

  const chip = h._pdCliHeadlessChipHtml('cli-1', 'pretrust-failed:terminal trust');
  assert.match(chip, />HEADLESS</);
  assert.match(chip, /material-symbols-outlined/);
  assert.match(chip, /warning/);
  assert.match(chip, /title="[^"]*no input channel and cannot be messaged/);
  assert.match(chip, /PTY fallback: pretrust-failed:terminal trust/);
  assert.match(chip, /_pdCliRevealHeadlessWarning\('cli-1'\)/);
  assert.match(chip, /<button type="button"/);

  const nested = h._pdCliHeadlessChipHtml('cli-1', 'pretrust-failed:terminal trust', { nested: true });
  assert.match(nested, /<span class="pw-cli-headless-chip"/);
  assert.doesNotMatch(nested, /<button /);
});

test('#7374 — diagnostics warn on headless spawn mode and stay quiet for PTY', () => {
  const h = loadHelpers();
  const pty = h._pdCliRenderSpawnModeMetric({ label: 'PTY', reason: '', isHeadless: false }, 'cli-1');
  assert.match(pty, /Spawn mode/);
  assert.match(pty, />PTY</);
  assert.doesNotMatch(pty, /pw-cli-headless-chip/);
  assert.doesNotMatch(pty, /is-degraded/);
  assert.doesNotMatch(pty, /HEADLESS/);
  assert.doesNotMatch(pty, /no input channel/);
  assert.doesNotMatch(pty, /PTY fallback reason/);

  const headless = h._pdCliRenderSpawnModeMetric({
    label: 'headless',
    reason: 'pretrust-failed:terminal trust',
    isHeadless: true,
  }, 'cli-1');
  assert.match(headless, /id="pd-cli-spawn-mode-cli-1"/);
  assert.match(headless, /pw-cli-spawn-mode is-degraded/);
  assert.match(headless, /<strong>headless<\/strong>/);
  assert.match(headless, /material-symbols-outlined/);
  assert.match(headless, /This session has no input channel and cannot be messaged\./);
  assert.match(headless, /id="pd-cli-pty-fallback-cli-1"/);
  assert.match(headless, /PTY fallback reason/);
  assert.match(headless, /pretrust-failed:terminal trust/);
});

test('#7374 — session strip chip is on the normal CLI surface, not only diagnostics', () => {
  const elements = new Map();
  const strip = { id: 'cli-strip', innerHTML: '' };
  const diag = { id: 'cli-diag', innerHTML: '' };
  const header = { id: 'pd-cli-headless-chip-cli-1', innerHTML: '' };
  elements.set(strip.id, strip);
  elements.set(diag.id, diag);
  elements.set(header.id, header);

  const context = {
    console: { log() {}, warn() {}, error() {}, debug() {} },
    document: { getElementById: (id) => elements.get(id) || null },
    esc,
    encodeURIComponent,
    Date,
    Object,
    Array,
    String,
    Number,
    JSON,
    Math,
    Set,
    Map,
    requestAnimationFrame(fn) { fn(); },
    setTimeout,
    _cliSessionTabs: new Map(),
    _pdCliTerminals: new Map(),
    startElapsedTimerTick() {},
    _pdCliRenderReplayNotice() {},
    _pdCliRenderMessageDock() {},
    _pdCliFitAndResizeWhenReady() {},
    _elapsedColorClass: () => '',
    fmtTok: (n) => String(n),
    fmtCost: (n) => String(n),
    _projectDisplayName: (slug) => slug || 'Project',
    pw_getProjectWindowFailureCopy: () => 'unavailable',
    _pdCliKnownSessionIsCompleted: () => false,
  };
  context._pdCliActiveSession = (entry) => {
    const ts = context._cliSessionTabs.get(entry?._cKey);
    return (ts?.sessions || []).find((s) => s.sessionId === ts?.activeSessionId) || null;
  };
  context.pw_selectCliSessions = (cKey) => {
    const tabState = context._cliSessionTabs.get(cKey);
    if (!tabState) return null;
    return tabState.sessions.map((session) => ({
      ...session,
      isActive: session.sessionId === tabState.activeSessionId,
    }));
  };
  context.pw_selectCliState = (cKey) => {
    const entry = context._pdCliTerminals.get(cKey);
    const sessions = context.pw_selectCliSessions(cKey) || [];
    return { cKey, sessions, activeSession: sessions[0] || null, activeSessionId: sessions[0]?.sessionId || null };
  };
  context._cliPaneStreamStateForEntry = () => ({ state: 'live', label: 'Live' });

  vm.createContext(context);
  vm.runInContext([
    sourceBetween('function _pdCliShortSessionId(sessionId)', 'function _pdCliMarkSessionTerminalState'),
    sourceBetween('function _pdCliToolEvents', 'function _pdCliRenderDiagnostics'),
    sourceBetween('function _pdCliRenderDiagnostics', 'function _cliRenderSubTabBar'),
    sourceBetween('function _cliRenderSubTabBar', 'function cliSubTabSwitch'),
  ].join('\n'), context);

  const headlessSession = {
    sessionId: 'studio--q844',
    label: '#844 — image studio',
    running: true,
    promptNumber: 844,
    queueRowId: 844,
    pid: 1001,
    promptDesc: 'image studio',
    _spawnMode: 'headless',
    _ptyFallbackReason: 'pretrust-failed:terminal trust',
  };
  const ptySession = {
    sessionId: 'studio--q900',
    label: '#900 — live pty',
    running: true,
    promptNumber: 900,
    queueRowId: 900,
    pid: 1002,
    promptDesc: 'live pty',
    _spawnMode: 'pty',
    pty: true,
    _ptyMode: true,
  };

  const headlessEntry = {
    _domId: 'cli-1',
    _cKey: 'win-headless',
    _slug: 'imagestudio',
    _subTabAreaId: strip.id,
    _diagnosticsAreaId: diag.id,
    _currentSessionId: headlessSession.sessionId,
    _activeProcessMeta: headlessSession,
    _diagnosticsCollapsed: false,
  };
  context._pdCliTerminals.set('win-headless', headlessEntry);
  context._cliSessionTabs.set('win-headless', {
    sessions: [headlessSession],
    activeSessionId: headlessSession.sessionId,
  });
  context._cliRenderSubTabBar('win-headless', headlessEntry);

  assert.match(strip.innerHTML, /pw-cli-headless-chip/);
  assert.match(strip.innerHTML, />HEADLESS</);
  assert.match(strip.innerHTML, /is-headless/);
  assert.match(strip.innerHTML, /no input channel and cannot be messaged/);
  assert.match(strip.innerHTML, /PTY fallback: pretrust-failed:terminal trust/);
  assert.match(strip.innerHTML, /_pdCliRevealHeadlessWarning\('cli-1'\)/);
  assert.match(header.innerHTML, /pw-cli-headless-chip/);
  assert.match(header.innerHTML, />HEADLESS</);
  assert.match(diag.innerHTML, /pw-cli-spawn-mode is-degraded/);
  assert.match(diag.innerHTML, /id="pd-cli-pty-fallback-cli-1"/);
  assert.match(diag.innerHTML, /pretrust-failed:terminal trust/);

  const ptyEntry = {
    _domId: 'cli-1',
    _cKey: 'win-pty',
    _slug: 'imagestudio',
    _subTabAreaId: strip.id,
    _diagnosticsAreaId: diag.id,
    _currentSessionId: ptySession.sessionId,
    _activeProcessMeta: ptySession,
    _ptyRawMode: true,
  };
  context._pdCliTerminals.set('win-pty', ptyEntry);
  context._cliSessionTabs.set('win-pty', {
    sessions: [ptySession],
    activeSessionId: ptySession.sessionId,
  });
  context._cliRenderSubTabBar('win-pty', ptyEntry);

  assert.doesNotMatch(strip.innerHTML, /HEADLESS/);
  assert.doesNotMatch(strip.innerHTML, /pw-cli-headless-chip/);
  assert.doesNotMatch(strip.innerHTML, /is-headless/);
  assert.equal(header.innerHTML, '');
  assert.doesNotMatch(diag.innerHTML, /is-degraded/);
  assert.doesNotMatch(diag.innerHTML, /no input channel/);
  assert.match(diag.innerHTML, />PTY</);
});

test('#7374 — CLI tab header hosts the chip; reveal jumps to the fallback row', () => {
  assert.match(
    sourceBetween('function _pdCliRenderShell(domId) {', 'function _pdCliFindEntry(domId) {'),
    /id="pd-cli-headless-chip-\$\{esc\(domId\)\}"/,
    'the CLI view-controls header must host the HEADLESS chip',
  );
  const reveal = sourceBetween('function _pdCliRevealHeadlessWarning(domId) {', 'function _pdCliRenderSpawnModeMetric(info, domId) {');
  assert.match(reveal, /_diagnosticsCollapsed = false/);
  assert.match(reveal, /pd-cli-pty-fallback-/);
  assert.match(reveal, /scrollIntoView/);
});

test('#7374 — warning styling uses the themed yellow token in both light and dark', () => {
  assert.match(css, /\.pw-cli-headless-chip\s*\{/);
  assert.match(css, /\.pw-cli-spawn-mode\.is-degraded\s*\{/);
  assert.match(css, /color:\s*var\(--pw-yellow\)/);
  assert.match(css, /font-weight:\s*800/);
  const light = tokens.indexOf('--parchment-yellow: #b58a2e;');
  const dark = tokens.indexOf('--parchment-yellow: #f7ba8a;');
  assert.ok(light !== -1 && dark !== -1 && dark > light,
    'parchment-yellow must differ between the light and dark token blocks');
  assert.match(css, /--pw-yellow:\s*var\(--parchment-yellow\)/);
});

test('#7374 — Message Agent names the missing input channel for a headless session', () => {
  const dock = sourceBetween('function _pdCliRenderMessageDock(entry) {', 'async function _pdCliRefreshMessageStatus(entry) {');
  assert.match(dock, /This session is headless: it has no input channel and cannot be messaged\./);
});
