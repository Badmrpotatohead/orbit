import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const drawerStart = dashboard.indexOf('var _activeDrawer = null;');
const drawerEnd = dashboard.indexOf('function _loadDrawerContent(name)', drawerStart);
const drawerSource = dashboard.slice(drawerStart, drawerEnd);
const escapeStart = dashboard.indexOf('// Escape key closes only the topmost transient overlay.');
const escapeHandlerStart = dashboard.indexOf('document.addEventListener(\'keydown\', (e) => {', escapeStart);
const escapeEnd = dashboard.indexOf('function _perfWrap(', escapeHandlerStart);
const escapeSource = dashboard.slice(escapeHandlerStart, escapeEnd);

function makeHarness() {
  const dom = new JSDOM(`<!doctype html><body>
    <button id="deep-link-opener" type="button">Open Settings</button>
    <button id="nav-settings" type="button">Settings</button>
    <div id="left-sidebar-panel"><div id="settings-sidebar">
      <button id="settings-back" type="button">Back to projects</button>
      <button id="settings-tab" type="button">Account</button>
    </div></div>
    <div id="settings-drawer" class="sidebar-drawer">
      <button id="settings-drawer-close" type="button">Close</button>
    </div>
    <div id="vault-drawer" class="sidebar-drawer"><button id="vault-control" type="button">Vault</button></div>
    <div id="drawer-backdrop"></div>
  </body>`);
  const context = vm.createContext({
    console,
    document: dom.window.document,
    window: dom.window,
    getComputedStyle: dom.window.getComputedStyle,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: callback => { callback(); return 1; },
    PointerEvent: dom.window.PointerEvent,
    esc: value => String(value),
    _apdOpen: false,
    closeAllProjectsDrawer() {},
    _maybeOpenPanelGuideExplainer() {},
    _setDrawerNavActive() {},
    orbitSettingsFlipIn() {},
    orbitSettingsFlipOut() {
      const active = context.document.activeElement;
      if (context.document.getElementById('settings-drawer')?.contains(active)
          || context.document.getElementById('settings-sidebar')?.contains(active)) active?.blur();
    },
    mcpAccountPanelDispose() {},
    _sivantsSetAccountPanelVisible() {},
    vaultPrepareDrawerOpen() {},
    _loadDrawerContent(name) {
      if (name === 'vault') context.document.getElementById('vault-control')?.focus();
    },
  });
  context.globalThis = context;
  vm.runInContext(drawerSource, context, { filename: 'dashboard-drawers.js' });
  vm.runInContext(escapeSource, context, { filename: 'dashboard-escape.js' });

  const opener = dom.window.document.getElementById('deep-link-opener');
  opener.onclick = () => context.openSidebarDrawer('settings');
  dom.window.document.getElementById('nav-settings').onclick = () => context.toggleSidebarDrawer('settings');
  dom.window.document.getElementById('settings-drawer-close').onclick = () => context.closeSidebarDrawer('settings');
  dom.window.document.getElementById('settings-back').onclick = () => context.closeSidebarDrawer('settings');
  return { dom, context, opener };
}

function openFrom(harness, opener = harness.opener) {
  opener.focus();
  opener.click();
  assert.equal(harness.context._activeDrawer, 'settings');
}

function focusSettingsControl(harness, id = 'settings-tab') {
  const control = harness.dom.window.document.getElementById(id);
  control.focus();
  assert.equal(harness.dom.window.document.activeElement, control);
  return control;
}

test('restores a mouse opener through the Settings close button', () => {
  const h = makeHarness();
  openFrom(h);
  focusSettingsControl(h);
  h.dom.window.document.getElementById('settings-drawer-close').click();
  assert.equal(h.dom.window.document.activeElement, h.opener);
});

test('restores a keyboard opener through Back to projects', () => {
  const h = makeHarness();
  const toolbar = h.dom.window.document.getElementById('nav-settings');
  toolbar.focus();
  toolbar.click();
  focusSettingsControl(h);
  h.dom.window.document.getElementById('settings-back').click();
  assert.equal(h.dom.window.document.activeElement, toolbar);
});

test('Escape uses the same close wiring and restores the opener', () => {
  const h = makeHarness();
  openFrom(h);
  focusSettingsControl(h);
  h.dom.window.document.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(h.dom.window.document.activeElement, h.opener);
});

test('falls back to the toolbar Settings button when a deep-link opener is removed', () => {
  const h = makeHarness();
  const toolbar = h.dom.window.document.getElementById('nav-settings');
  openFrom(h);
  h.opener.remove();
  focusSettingsControl(h);
  h.context.closeSidebarDrawer('settings');
  assert.equal(h.dom.window.document.activeElement, toolbar);
});

test('does not restore focus over a drawer opened by programmatic replacement', () => {
  const h = makeHarness();
  openFrom(h);
  focusSettingsControl(h);
  h.context.openSidebarDrawer('vault');
  assert.equal(h.dom.window.document.activeElement.id, 'vault-control');
});

test('does not force focus without a meaningful opener or over another modal', () => {
  const noOpener = makeHarness();
  noOpener.dom.window.document.body.focus();
  noOpener.context.openSidebarDrawer('settings');
  focusSettingsControl(noOpener);
  noOpener.context.closeSidebarDrawer('settings');
  assert.equal(noOpener.dom.window.document.activeElement, noOpener.dom.window.document.body);

  const modal = makeHarness();
  openFrom(modal);
  const dialog = modal.dom.window.document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  const modalControl = modal.dom.window.document.createElement('button');
  dialog.append(modalControl);
  modal.dom.window.document.body.append(dialog);
  focusSettingsControl(modal);
  modalControl.focus();
  modal.context.closeSidebarDrawer('settings');
  assert.equal(modal.dom.window.document.activeElement, modalControl);
});
