import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settingsModule = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const settingsUrl = '/config/settings';
const tiersUrl = '/config/model-tiers';
const savedSettings = { uiMode: 'advanced', closeToTray: false, pipelineFeedMode: 'grouped' };
const savedTiers = { low: { provider: 'anthropic', model: 'saved-model' } };
const settle = () => new Promise(setImmediate);

function between(start, end) {
  const from = dashboard.indexOf(start);
  const to = dashboard.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return dashboard.slice(from, to);
}

function startupHarness({ tierTimeouts = 1 } = {}) {
  const dom = new JSDOM('<body><div id="taskbar"></div><div id="settings-sub-content"></div></body>');
  const state = {
    startupConfigLoading: true,
    startupSettingsLoaded: false,
    startupModelTiersLoaded: false,
    settings: { closeToTray: true },
    modelTiers: { low: { provider: 'orbit-apollo', model: 'gemini-3.1-pro-preview' } },
    windows: [],
  };
  const attempts = new Map();
  const writes = [];
  const timers = new Map();
  const migrations = [];
  let timerId = 0;
  let pluginPreferenceReads = 0;
  const ctx = vm.createContext({
    state, document: dom.window.document, console, AbortController, DOMException, TextDecoder, performance,
    localStorage: { getItem() { return null; } },
    _origFetch(url, { method = 'GET', signal } = {}) {
      if (method !== 'GET') {
        writes.push(url);
        return Promise.resolve(Response.json({}));
      }
      const count = (attempts.get(url) || 0) + 1;
      attempts.set(url, count);
      if ((url === settingsUrl && count === 1) || (url === tiersUrl && count <= tierTimeouts)) {
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return Promise.resolve(Response.json(url === settingsUrl ? savedSettings : url === tiersUrl ? savedTiers : null));
    },
    _isSameOriginDashboardRequest: () => true,
    _normalizeRequestLabel: url => url,
    authHeaders: value => value,
    setTimeout(callback, delay) {
      timers.set(++timerId, { callback, delay });
      return timerId;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); },
    _refreshAuthorityGeneration: 0,
    _isWebTunnelSession: () => false,
    _setDataSourceStale() {},
    updateLaminarTracesSidebarVisibility() {},
    _syncPendingWindowAccents() {},
    refreshPdCodeStatusIndicators() {},
    _updateQubicSidebarVisibility() {},
    _mtShowLocalTier: false,
    _MT_LOCAL_TIER_SETTING: 'showLocalModelTier',
    _rpFeedMode: 'interleaved',
    rpSetFeedMode(mode, { persist = true } = {}) {
      if (persist) ctx.fetch(settingsUrl, { method: 'POST' });
      ctx._rpFeedMode = mode;
    },
    _rightPanels: [],
    _apolloTaskbarMinimized: false,
    _taskbarClockInterval: true,
    taskbarClockTick() {},
    updateBottomTrialIndicator() {},
    renderSidebar() {},
    renderAllWindows: () => ctx.renderTaskbar(),
    _modelTierSaveInFlight: {},
    validateAndMigrateStoredModelTiers() { migrations.push(state.startupConfigLoading); },
    _pluginPrefGet: async () => { pluginPreferenceReads++; return true; },
    _activeDrawer: 'settings',
  });
  ctx.window = ctx;
  vm.runInContext(settingsModule, ctx, { filename: 'settings.js' });
  vm.runInContext([
    between('window.fetch = async function(url', '// [moved to src/modules/modals.js]'),
    between('async function safeFetch(', 'var _pwSidebarBadgeRenderDepth'),
    between('var _initSettingsPromise = null;', 'async function getInitialPipelineState'),
    between('async function fetchAll()', '// Navigation'),
    between('function renderTaskbar()', '// #5254'),
    between('function _getUiMode()', 'function taskbarClockTick()'),
    between('async function saveModelTierSettingsAtomic(', '// #2906'),
    between('async function _pluginTrayAutoOpenDiscord()', 'function pluginTrayInit()'),
  ].join('\n'), ctx, { filename: 'dashboard.html' });
  vm.runInContext(`
    _settingsContentFrameHtml = html => html;
    _renderSettingsSubTabContent = () => '<button>Save</button>';
  `, ctx);
  return {
    ctx, state, attempts, writes, migrations, document: dom.window.document,
    get pluginPreferenceReads() { return pluginPreferenceReads; },
    async fireTimers(delay) {
      await settle();
      const matching = [...timers].filter(([, timer]) => timer.delay === delay);
      assert.ok(matching.length > 0, `expected a ${delay} ms timer`);
      for (const [id, timer] of matching) {
        timers.delete(id);
        timer.callback();
      }
      await settle();
    },
  };
}

async function attemptSaves({ ctx, writes }) {
  ctx.setUiMode('basic');
  assert.equal(await ctx.saveModelTierSettingsAtomic('low', { model: 'wrong' }), false);
  assert.equal((await ctx.settingsSavePreference('closeToTray', true)).ok, false);
  await ctx.saveSettingsDebounced({ flush: true });
  await assert.rejects(ctx.fetch('/config/model-tier-profiles', { method: 'POST' }), /Loading your settings/);
  await assert.rejects(ctx.fetch(settingsUrl, { method: 'POST' }), /Loading your settings/);
  assert.deepEqual(writes, []);
}

test('dashboard recovers both startup config reads after their first timeout without sending a save', async () => {
  const host = startupHarness();
  const { ctx, state, attempts, writes, migrations, document } = host;
  const startup = ctx.fetchAll();
  await host.fireTimers(5000);
  await startup;
  ctx.renderTaskbar();
  ctx._renderSettingsSubTabDeferred();

  assert.equal(state.startupConfigLoading, true);
  assert.equal(document.body.dataset.uiMode, undefined);
  assert.equal(document.getElementById('ui-mode-btn-basic').disabled, true);
  assert.equal(document.getElementById('ui-mode-btn-advanced').disabled, true);
  assert.match(document.getElementById('taskbar').textContent, /Loading your settings/);
  assert.match(document.getElementById('settings-sub-content').textContent, /Loading your settings/);
  assert.equal(document.querySelector('#settings-sub-content button'), null);
  await attemptSaves(host);
  await ctx._pluginTrayAutoOpenDiscord();
  assert.equal(host.pluginPreferenceReads, 0);
  assert.deepEqual(migrations, []);

  await host.fireTimers(2000);
  await vm.runInContext('_startupConfigRetry', ctx);
  assert.equal(attempts.get(settingsUrl), 2);
  assert.equal(attempts.get(tiersUrl), 2);
  assert.equal(state.startupConfigLoading, false);
  assert.equal(state.settings.uiMode, 'advanced');
  assert.equal(state.settings.closeToTray, false);
  assert.equal(document.body.dataset.uiMode, 'advanced');
  assert.equal(ctx._rpFeedMode, 'grouped');
  assert.equal(state.modelTiers.low.model, 'saved-model');
  assert.equal(document.getElementById('ui-mode-btn-basic').disabled, false);
  assert.deepEqual(migrations, [false]);
  assert.deepEqual(writes, []);
  await ctx.saveSettingsDebounced({ flush: true });
  assert.deepEqual(writes, [settingsUrl]);
});

test('a successful settings retry stays applied while only model tiers back off again', async () => {
  const host = startupHarness({ tierTimeouts: 2 });
  const { ctx, state, attempts, document } = host;
  const startup = ctx.fetchAll();
  await host.fireTimers(5000);
  await startup;
  await host.fireTimers(2000);
  await host.fireTimers(5000);
  assert.equal(state.startupConfigLoading, true);
  assert.equal(document.body.dataset.uiMode, 'advanced');
  await attemptSaves(host);
  await host.fireTimers(4000);
  await vm.runInContext('_startupConfigRetry', ctx);
  assert.equal(attempts.get(settingsUrl), 2);
  assert.equal(attempts.get(tiersUrl), 3);
  assert.equal(state.modelTiers.low.model, 'saved-model');
  assert.deepEqual(host.writes, []);
});
