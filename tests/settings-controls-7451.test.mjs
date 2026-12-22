import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const isElectron = Boolean(process.versions.electron);
let JSDOM = null;
if (!isElectron) ({ JSDOM } = await import('jsdom'));

const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const SEARCH_INDEX_SOURCE = readFileSync(new URL('../src/modules/settings-search-index.js', import.meta.url), 'utf8');
const SIDEBAR_SOURCE = readFileSync(new URL('../src/modules/settings-sidebar.js', import.meta.url), 'utf8');
const PALETTE_SOURCE = readFileSync(new URL('../src/modules/settings-palette.js', import.meta.url), 'utf8');
const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function makeTimerHost(overrides = {}) {
  const dom = new JSDOM('<body></body>');
  const timers = new Map();
  let nextTimerId = 1;
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: dom.window.navigator,
    state: { settings: {} },
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
    showToast() {},
    ...overrides,
  });
  context.window = context;
  context.globalThis = context;
  context.addEventListener = () => {};
  context.removeEventListener = () => {};
  context.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
  return { context, dom, timers };
}

function loadSettingsHost(fetch) {
  const host = makeTimerHost({ fetch });
  vm.runInContext(SETTINGS_SOURCE, host.context, { filename: 'settings.js' });
  host.timers.clear();
  return host;
}

test('port editor preserves raw values for inline boundary feedback and exposes an accessible error target', () => {
  assert.match(DASHBOARD_SOURCE, /onchange: 'savePortSetting\(this\.value,this\)'/);
  assert.match(DASHBOARD_SOURCE, /id: 'settings-port-input'/);
  assert.match(DASHBOARD_SOURCE, /id="settings-port-error" role="alert" aria-live="polite"/);
  assert.match(DASHBOARD_SOURCE, /describedBy: 'settings-port-error'/);
  assert.doesNotMatch(DASHBOARD_SOURCE, /onchange: 'savePortSetting\(\+this\.value,this\)'/);
});

test('capture retention controls toggle in both directions and roll back failed writes', { skip: isElectron }, async () => {
  for (const source of ['desktop', 'clipboard', 'mobile']) {
    const requests = [];
    let persisted = false;
    let failNext = false;
    const host = loadSettingsHost(async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body.retention[source].enabled);
      if (failNext) {
        failNext = false;
        return { ok: false, status: 503, json: async () => ({ error: 'capture store unavailable' }) };
      }
      persisted = body.retention[source].enabled;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    });
    host.context._capturesRememberPersisted({ retention: { [source]: { enabled: false } } });
    const control = host.dom.window.document.createElement('button');
    control.className = 'ms-toggle';
    control.setAttribute('aria-checked', 'false');
    host.dom.window.document.body.append(control);

    let result = await host.context.capturesToggleRetention(source, control);
    assert.equal(result.ok, true);
    assert.equal(control.getAttribute('aria-checked'), 'true');
    assert.equal(persisted, true);
    result = await host.context.capturesToggleRetention(source, control);
    assert.equal(result.ok, true);
    assert.equal(control.getAttribute('aria-checked'), 'false');
    assert.equal(persisted, false);

    // Start the next pair from true to prove the handler reads the current
    // control state instead of a value captured when the panel rendered.
    host.context._capturesApplyControl(control, 'enabled', true);
    result = await host.context.capturesToggleRetention(source, control);
    assert.equal(result.ok, true);
    assert.equal(control.getAttribute('aria-checked'), 'false');
    result = await host.context.capturesToggleRetention(source, control);
    assert.equal(result.ok, true);
    assert.equal(control.getAttribute('aria-checked'), 'true');
    assert.deepEqual(requests, [true, false, false, true]);

    failNext = true;
    result = await host.context.capturesToggleRetention(source, control);
    assert.equal(result.ok, false);
    assert.equal(control.getAttribute('aria-checked'), 'true');
    assert.equal(control.classList.contains('on'), true);
    assert.equal(persisted, true);

    host.dom.window.close();
  }
});

function loadSidebarHost() {
  const host = makeTimerHost({
    state: { settings: {} },
    _settingsSubTab: 'general',
  });
  host.context.mobileSetupShouldShow = () => false;
  host.context._settingsSetSubTab = (tabId) => { host.context._settingsSubTab = tabId; };
  host.context.openSidebarDrawer = () => {};
  host.context.closeSidebarDrawer = () => {};
  host.context.document.body.innerHTML = '<div id="left-sidebar-panel"><nav></nav><div id="settings-sidebar"></div></div>';
  vm.runInContext(SEARCH_INDEX_SOURCE, host.context, { filename: 'settings-search-index.js' });
  vm.runInContext(SIDEBAR_SOURCE, host.context, { filename: 'settings-sidebar.js' });
  vm.runInContext(PALETTE_SOURCE, host.context, { filename: 'settings-palette.js' });
  host.context.orbitSettingsFlipIn();
  return host;
}

test('hidden Mobile Setup agrees across sidebar counts, filter keyboard recovery, and command palette', { skip: isElectron }, () => {
  const host = loadSidebarHost();
  const { document } = host.dom.window;
  assert.equal(document.querySelector('#ss-tablist .ss-tab[data-tab="mobile-setup"]'), null);
  assert.equal(document.getElementById('ss-tabcount').textContent, '· 15');

  host.context.orbitSettingsOnFilter('mobile setup');
  const row = document.querySelector('#ss-tablist .ss-tab[data-tab="mobile-setup"]');
  assert.ok(row);
  assert.equal(row.classList.contains('ss-hidden'), false);
  assert.ok(Number(document.getElementById('ss-tabcount').textContent.replace('·', '').trim()) > 1);

  const groupHead = document.querySelector('#ss-tablist .ss-group-head[data-group="workspace"]');
  row.focus();
  row.dispatchEvent(new host.dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  assert.equal(document.activeElement, groupHead);

  host.context.orbitSettingsOpenPalette();
  const paletteInput = document.querySelector('#settings-palette .sk-input');
  paletteInput.value = 'mobile upload token';
  paletteInput.dispatchEvent(new host.dom.window.Event('input', { bubbles: true }));
  const palette = document.getElementById('settings-palette');
  assert.match(palette.textContent, /Upload token/);
  assert.match(palette.textContent, /Mobile Setup/);
  assert.match(palette.textContent, /Hidden from the main sidebar/);
  const paletteRow = palette.querySelector('.sk-row');
  assert.ok(paletteRow);
  paletteRow.click();
  assert.equal(host.context._settingsSubTab, 'mobile-setup');

  host.dom.window.close();
});
