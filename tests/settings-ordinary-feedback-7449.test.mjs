import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(start, end) {
  const startIndex = DASHBOARD_SOURCE.indexOf(start);
  const endIndex = DASHBOARD_SOURCE.indexOf(end, startIndex);
  assert.notEqual(startIndex, -1, `missing start marker: ${start}`);
  assert.notEqual(endIndex, -1, `missing end marker: ${end}`);
  return DASHBOARD_SOURCE.slice(startIndex, endIndex);
}

function response(body = {}, ok = true, status = ok ? 200 : 500) {
  return { ok, status, json: async () => body };
}

test('onboarding PATCH failure preserves saved truth and success survives a reload snapshot', async () => {
  const saved = { showOnboarding: false, onboardingComplete: true };
  const toasts = [];
  const context = vm.createContext({
    state: { settings: structuredClone(saved) },
    fetch: async () => response({ error: 'disk is read-only' }, false, 500),
    showToast: (...args) => toasts.push(args),
    userSafeErrorMessage: (error) => error.message,
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(sourceBetween('let _showOnboardingSaving = false;', 'async function downloadOnboardingGuide'), context);

  assert.equal(await context.toggleShowOnboarding(true), false);
  assert.deepEqual(context.state.settings, saved);
  assert.equal(toasts.at(-1)[1], 'error');
  assert.match(toasts.at(-1)[0], /not saved.*Try again/i);

  context.fetch = async (_url, options) => {
    Object.assign(saved, JSON.parse(options.body));
    return response({ ok: true });
  };
  assert.equal(await context.toggleShowOnboarding(true), true);
  assert.equal(context.state.settings.showOnboarding, true);
  assert.equal(context.state.settings.onboardingComplete, false);
  assert.deepEqual(structuredClone(context.state.settings), saved, 'freshly loaded truth matches the durable PATCH');
  assert.equal(toasts.at(-1)[1], 'success');
});

test('QA clear actions do nothing on cancellation and report success only for ok responses', async () => {
  const confirmations = [];
  const toasts = [];
  let fetchCalls = 0;
  let nextResponse = response({ error: 'database busy' }, false, 500);
  const context = vm.createContext({
    state: { statuses: [{ slug: 'orbit' }] },
    confirmModal: (...args) => confirmations.push(args),
    fetch: async () => { fetchCalls++; return nextResponse; },
    showToast: (...args) => toasts.push(args),
    userSafeErrorMessage: (error) => error.message,
    encodeURIComponent,
    Error,
  });
  vm.runInContext(sourceBetween('function qaSettingsClearHistory()', 'async function qaSettingsEnableTemplate'), context);

  context.qaSettingsClearHistory();
  assert.equal(fetchCalls, 0, 'opening then cancelling confirmation performs no request');
  await confirmations.pop().at(-1)();
  assert.equal(fetchCalls, 1);
  assert.equal(toasts.at(-1)[1], 'error');
  assert.equal(toasts.some((toast) => toast[0] === 'QA history cleared'), false);

  nextResponse = response({ ok: true, deleted: 2 });
  context.qaSettingsClearHistory();
  await confirmations.pop().at(-1)();
  assert.deepEqual(toasts.at(-1).slice(0, 2), ['QA history cleared', 'success']);

  nextResponse = response({ error: 'all clear failed' }, false, 500);
  context.qaSettingsClearAllHistory();
  await confirmations.pop().at(-1)();
  assert.equal(toasts.at(-1)[1], 'error');
  assert.equal(toasts.some((toast) => toast[0] === 'All QA history cleared'), false);

  nextResponse = response({ ok: true, deleted: 4 });
  context.qaSettingsClearAllHistory();
  await confirmations.pop().at(-1)();
  assert.deepEqual(toasts.at(-1).slice(0, 2), ['All QA history cleared', 'success']);
});

test('plugin enable and pin writes visibly mark saving, success, and rollback failure', async () => {
  const dom = new JSDOM('<body></body>');
  const toasts = [];
  const state = {
    plugins: [{ id: 'demo', name: 'Demo' }],
    flags: { demo: { enabled: false, pinned: false } },
  };
  let toggleResponse = response({ enabled: true });
  let vaultShouldFail = false;
  let pinnedRefreshes = 0;
  const context = vm.createContext({
    document: dom.window.document,
    _pluginsSettingsState: state,
    _pluginsSettingsRender() {
      dom.window.document.body.innerHTML = '<div id="plugin-card-msg-demo" role="status" aria-live="polite" style="display:none"></div>';
    },
    fetch: async () => toggleResponse,
    _pluginVaultSet: async () => {
      if (vaultShouldFail) throw new Error('vault failed');
      return true;
    },
    _pluginRenderPinnedSidebar: async () => { pinnedRefreshes++; },
    showToast: (...args) => toasts.push(args),
    encodeURIComponent,
    Set,
  });
  vm.runInContext(sourceBetween('const _pluginFlagWritesInFlight = new Set();', 'let _dashboardShellReadySignalStarted'), context);

  assert.equal(await context._pluginToggleEnabled('demo'), true);
  assert.equal(state.flags.demo.enabled, true);
  assert.match(dom.window.document.getElementById('plugin-card-msg-demo').textContent, /enabled when you restart/i);

  toggleResponse = response({ error: 'toggle failed' }, false, 500);
  assert.equal(await context._pluginToggleEnabled('demo'), false);
  assert.equal(state.flags.demo.enabled, true, 'rejected enable change rolls back');
  assert.match(dom.window.document.getElementById('plugin-card-msg-demo').textContent, /try again/i);

  assert.equal(await context._pluginTogglePinned('demo'), true);
  assert.equal(state.flags.demo.pinned, true);
  assert.match(dom.window.document.getElementById('plugin-card-msg-demo').textContent, /pinned to sidebar/i);
  assert.equal(pinnedRefreshes, 1);

  vaultShouldFail = true;
  assert.equal(await context._pluginTogglePinned('demo'), false);
  assert.equal(state.flags.demo.pinned, true, 'rejected pin change rolls back');
  assert.match(dom.window.document.getElementById('plugin-card-msg-demo').textContent, /try again/i);
  assert.equal(toasts.some((toast) => toast[1] === 'success'), true);
  dom.window.close();
});

test('rendered plugin rows provide an accessible per-plugin message target', () => {
  assert.match(DASHBOARD_SOURCE, /function _pluginCardMessage\(pluginId, text, tone\)/);
  const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  assert.match(settingsSource, /id="plugin-card-msg-\$\{_settingsEsc\(pluginId\)\}" role="status" aria-live="polite"/);
});
