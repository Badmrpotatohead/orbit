import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
function section(start, end) {
  const at = dashboard.indexOf(start);
  const until = dashboard.indexOf(end, at);
  assert.ok(at >= 0 && until > at);
  return dashboard.slice(at, until);
}
const init = section('(function _creditsInit() {', '\n})();') + '\n})();';
const panel = section('function _creditsStartAutoRefresh() {', '\nfunction _creditsStopAutoRefresh()');

function fixture() {
  const timers = [];
  const windowEvents = new Map();
  const documentEvents = new Map();
  const state = { loading: false };
  let focused = false;
  let panelVisible = false;
  let requests = 0;
  let panelReads = 0;
  const document = {
    visibilityState: 'hidden', hasFocus: () => focused,
    addEventListener: (name, fn) => documentEvents.set(name, fn),
  };
  const context = vm.createContext({
    document, _creditsState: state, _creditsAutoRefreshTimer: null,
    _updateSidebarCreditsBadge() {}, _creditsStopAutoRefresh() {},
    creditsServiceFetch() { requests++; state.loading = true; return Promise.resolve(); },
    renderCreditsIntoOpenPanels() { panelReads++; },
    _creditsAnyPanelVisible: () => panelVisible,
    setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    window: { addEventListener: (name, fn) => windowEvents.set(name, fn) },
  });
  vm.runInContext(panel + '\n' + init, context);
  state.loading = false;
  return {
    document, state, requests: () => requests, panelReads: () => panelReads,
    foreground() { document.visibilityState = 'visible'; focused = true; },
    unfocus() { focused = false; },
    openPanel() { panelVisible = true; context._creditsStartAutoRefresh(); },
    emit(name) { (name === 'focus' ? windowEvents : documentEvents).get(name)?.(); },
    tick() { for (const timer of timers) timer.fn(); },
    timers,
  };
}

test('an idle sidebar makes one startup read and no recurring reads over ten minutes', () => {
  const f = fixture();
  for (let tick = 0; tick < 20; tick++) f.tick();
  assert.equal(f.requests(), 1);
  assert.equal(f.timers.length, 0, 'no unconditional sidebar interval');
  f.foreground(); f.emit('focus'); f.emit('visibilitychange');
  assert.equal(f.requests(), 2, 'return refreshes; concurrent return events do not duplicate it');
});

test('an unattended open panel makes zero recurring reads, then resumes foreground refresh', () => {
  const f = fixture(); f.openPanel();
  for (let tick = 0; tick < 20; tick++) f.tick();
  assert.equal(f.panelReads(), 0);
  f.foreground(); f.unfocus(); f.tick();
  assert.equal(f.panelReads(), 0);
  f.foreground(); f.tick();
  assert.equal(f.panelReads(), 1);
  assert.equal(f.timers[0].ms, 30_000, 'preserve the active panel refresh cadence');
});

test('payment confirmation keeps its bounded authoritative polling', () => {
  const source = section('function _creditsStartPolling(startBalance, purchased) {', '\nfunction _creditsStopPolling()');
  let tick;
  let stopped = 0;
  let forceReads = 0;
  const context = vm.createContext({
    _creditsState: { balance: 0, balanceStale: false },
    _creditsStopPolling: () => { stopped++; },
    _renderCreditsPollingSuccess() {}, _renderCreditsPollingTimeout() {},
    creditsServiceFetch: async ({ refresh }) => { assert.equal(refresh, true); forceReads++; },
    setInterval: (fn, ms) => { assert.equal(ms, 10_000); tick = fn; return 1; },
  });
  vm.runInContext(source + '\n_creditsStartPolling(10, 100);', context);
  return (async () => {
    for (let attempt = 0; attempt < 30; attempt++) await tick();
    assert.equal(forceReads, 30);
    assert.equal(stopped, 2, 'initial reset and the existing 30-attempt timeout');
  })();
});
