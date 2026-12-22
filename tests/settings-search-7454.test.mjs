import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const INDEX_SOURCE = readFileSync(new URL('../src/modules/settings-search-index.js', import.meta.url), 'utf8');
const SIDEBAR_SOURCE = readFileSync(new URL('../src/modules/settings-sidebar.js', import.meta.url), 'utf8');
const PALETTE_SOURCE = readFileSync(new URL('../src/modules/settings-palette.js', import.meta.url), 'utf8');
const CSS_SOURCE = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function makeHost(body = '<div id="settings-sub-content"><div class="settings-content-inner"></div></div>') {
  const dom = new JSDOM(`<body>${body}</body>`, { url: 'http://localhost/' });
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    history: dom.window.history,
    location: dom.window.location,
    URL: dom.window.URL,
    Event: dom.window.Event,
    MutationObserver: dom.window.MutationObserver,
    setTimeout: dom.window.setTimeout.bind(dom.window),
    clearTimeout: dom.window.clearTimeout.bind(dom.window),
    requestAnimationFrame: callback => dom.window.setTimeout(callback, 0),
    cancelAnimationFrame: id => dom.window.clearTimeout(id),
    state: { settings: {} },
  });
  context.window = context;
  context.globalThis = context;
  context.addEventListener = dom.window.addEventListener.bind(dom.window);
  context.removeEventListener = dom.window.removeEventListener.bind(dom.window);
  context.confirm = () => false;
  vm.runInContext(INDEX_SOURCE, context, { filename: 'settings-search-index.js' });
  return { context, dom };
}

test('one catalog searches labels, descriptions, aliases, and sections across all 17 destinations', () => {
  const host = makeHost();
  const index = host.context.OrbitSettingsSearchIndex;
  assert.deepEqual(Array.from(host.context.orbitSettingsValidateSearchIndex()), []);
  assert.equal(index.destinations.length, 17); // #8623 added Shared computers
  for (const destination of index.destinations) {
    const tabId = `tab:${destination.id}`;
    assert.ok(host.context.orbitSettingsSearch(destination.label).some(result => result.id === tabId), `${destination.id} label`);
    assert.ok(host.context.orbitSettingsSearch(destination.description).some(result => result.id === tabId), `${destination.id} description`);
    assert.ok(host.context.orbitSettingsSearch(destination.aliases[0]).some(result => result.destinationId === destination.id), `${destination.id} alias`);
    assert.ok(destination.controls.length > 0, `${destination.id} controls`);
    for (const control of destination.controls) {
      assert.ok(host.context.orbitSettingsSearch(control.label).some(result => result.id === control.id), `${control.id} label`);
      assert.ok(host.context.orbitSettingsSearch(control.description).some(result => result.id === control.id), `${control.id} description`);
      assert.ok(host.context.orbitSettingsSearch(control.section).some(result => result.destinationId === destination.id), `${control.id} section`);
      if (control.aliases?.length) assert.ok(host.context.orbitSettingsSearch(control.aliases[0]).some(result => result.id === control.id), `${control.id} alias`);
    }
  }
  host.dom.window.close();
});

test('catalog validation rejects duplicate ids and malformed target selectors', () => {
  const host = makeHost();
  const errors = host.context.orbitSettingsValidateSearchIndex({
    groups: [{ id: 'group' }],
    destinations: [{
      id: 'duplicate', oldId: 'one', group: 'group', label: 'One', controls: [
        { id: 'same', label: 'One', selector: '#valid' },
        { id: 'same', label: 'Two', selector: '[' },
      ],
    }, { id: 'duplicate', oldId: 'two', group: 'missing', label: 'Two', controls: [] }],
    actions: [],
  });
  assert.ok(Array.from(errors).some(error => error.includes('Duplicate search id: same')));
  assert.ok(Array.from(errors).some(error => error.includes('Invalid selector for same')));
  assert.ok(Array.from(errors).some(error => error.includes('Duplicate destination id: duplicate')));
  assert.ok(Array.from(errors).some(error => error.includes('unknown group missing')));
  host.dom.window.close();
});

test('expanded catalog covers startup, notification, backup, tray, port, and timeout controls with prefix matching', () => {
  const host = makeHost();
  const searches = [
    ['startup', 'general-launch-at-startup'],
    ['launch', 'general-launch-at-startup'],
    ['notification', 'general-os-notify-completion'],
    ['timeout', 'queue-inactivity-timeout'],
    ['backup', 'general-backup-export'],
    ['tray', 'general-minimize-tray'],
    ['port', 'general-port'],
    ['notif complet', 'general-os-notify-completion'],
    ['backup exp', 'general-backup-export'],
  ];
  for (const [query, id] of searches) {
    assert.ok(host.context.orbitSettingsSearch(query).some(result => result.id === id), `${query} finds ${id}`);
  }

  const index = host.context.OrbitSettingsSearchIndex;
  const general = index.destinations.find(destination => destination.id === 'general');
  assert.ok(general.controls.some(control => control.id === 'general-backup-import'));
  assert.ok(general.controls.some(control => control.id === 'general-os-notify-deploy-failure'));
  const queue = index.destinations.find(destination => destination.id === 'queue');
  assert.ok(queue.controls.some(control => control.id === 'queue-dead-process-timeout'));
  assert.ok(queue.controls.some(control => control.id === 'queue-project-timeout-overrides'));
  host.dom.window.close();
});

test('filtering marks matching controls in the active destination without moving focus', () => {
  const host = makeHost(`
    <div id="settings-sub-content"><div class="settings-content-inner">
      <section id="general-window-startup"><div class="st2-row"><button aria-label="Launch at startup">Launch</button></div></section>
    </div></div>`);
  const matches = host.context.orbitSettingsHighlightSearchMatches('startup', 'general');
  assert.equal(matches.length, 1);
  assert.ok(matches[0].classList.contains('sk-filter-match'));
  assert.equal(host.dom.window.document.activeElement, host.dom.window.document.body);
  host.context.orbitSettingsHighlightSearchMatches('', '');
  assert.equal(host.dom.window.document.querySelectorAll('.sk-filter-match').length, 0);
  host.dom.window.close();
});

test('opening a hydrated result reveals its disclosure, focuses the real control, and announces it', async () => {
  const host = makeHost();
  let activeTab = '';
  let frames = 0;
  host.context.orbitSettingsIsOpen = () => true;
  host.context.orbitSettingsActivateTab = tab => { activeTab = tab; };
  host.context.requestAnimationFrame = callback => host.dom.window.setTimeout(() => {
    if (++frames === 2) {
      host.dom.window.document.querySelector('.settings-content-inner').insertAdjacentHTML('beforeend',
        '<details id="review-prompt-disclose"><summary>Review prompt</summary><textarea name="reviewPrompt" aria-label="Deep Review prompt"></textarea></details>');
    }
    callback();
  }, 0);

  const result = await host.context.orbitSettingsOpenSearchResult('reviews-prompt', { maxFrames: 6, timeoutMs: 500 });
  const document = host.dom.window.document;
  assert.equal(result.ok, true);
  assert.equal(activeTab, 'reviews');
  assert.equal(document.getElementById('review-prompt-disclose').open, true);
  assert.equal(document.activeElement, document.querySelector('[name="reviewPrompt"]'));
  assert.equal(document.querySelector('#settings-search-status[role="status"]').textContent, 'Focused Review prompt in Settings › Reviews.');
  assert.ok(document.getElementById('review-prompt-disclose').classList.contains('sk-jump-target'));
  assert.match(document.activeElement.getAttribute('aria-describedby'), /settings-search-status/);
  host.dom.window.close();
});

test('conditional controls open their owner and explain requirements instead of becoming dead links', async () => {
  const host = makeHost();
  let activeTab = '';
  host.context.orbitSettingsIsOpen = () => true;
  host.context.orbitSettingsActivateTab = tab => { activeTab = tab; };
  const result = await host.context.orbitSettingsOpenSearchResult('harness-executable', { maxFrames: 0, timeoutMs: 0 });
  const status = host.dom.window.document.getElementById('settings-search-status');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unavailable');
  assert.equal(activeTab, 'agent-harnesses');
  assert.match(status.textContent, /CodeWhale, Grok, or OpenCode/);
  assert.equal(host.dom.window.document.activeElement, status);
  host.dom.window.close();
});

test('filter Enter leaves no-result, IME, and stale-result states inert', async () => {
  const host = makeHost('<div id="left-sidebar-panel"><nav></nav><div id="settings-sidebar"></div></div>');
  const { context, dom } = host;
  context._settingsSubTab = 'general';
  context._settingsSetSubTab = tab => { context._settingsSubTab = tab; };
  context.openSidebarDrawer = () => {};
  context.closeSidebarDrawer = () => {};
  vm.runInContext(SIDEBAR_SOURCE, context, { filename: 'settings-sidebar.js' });
  context.orbitSettingsFlipIn();
  const filterInput = dom.window.document.getElementById('ss-search-input');

  context.orbitSettingsOnFilter('query with no result');
  filterInput.focus();
  const noResult = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  filterInput.dispatchEvent(noResult);
  assert.equal(noResult.defaultPrevented, false);
  assert.equal(context._settingsSubTab, 'general');

  context.orbitSettingsOnFilter('phone token');
  const composing = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
  filterInput.dispatchEvent(composing);
  assert.equal(composing.defaultPrevented, false);
  assert.equal(context._settingsSubTab, 'general');

  const stale = await context.orbitSettingsActivateSearchResult('result-that-was-removed');
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'invalid-result');
  assert.match(dom.window.document.getElementById('settings-search-status').textContent, /no longer available/);
  host.dom.window.close();
});

test('sidebar and palette share control results, recover hidden Mobile Setup, and retain keyboard focus', async () => {
  const host = makeHost('<div id="left-sidebar-panel"><nav></nav><div id="settings-sidebar"></div></div><div id="settings-sub-content"><div class="settings-content-inner"></div></div>');
  const { context, dom } = host;
  let activeTab = '';
  context.mobileSetupShouldShow = () => false;
  context._settingsSubTab = 'general';
  context._settingsSetSubTab = oldId => {
    context._settingsSubTab = oldId;
    activeTab = oldId;
    if (oldId === 'mobile-setup') dom.window.document.querySelector('.settings-content-inner').innerHTML = '<div class="ms-tab"><input aria-label="Upload token" value="secret"></div>';
  };
  context.openSidebarDrawer = () => {};
  context.closeSidebarDrawer = () => {};
  vm.runInContext(SIDEBAR_SOURCE, context, { filename: 'settings-sidebar.js' });
  vm.runInContext(PALETTE_SOURCE, context, { filename: 'settings-palette.js' });
  context.orbitSettingsFlipIn();
  const filterInput = dom.window.document.getElementById('ss-search-input');
  filterInput.value = 'phone token';
  context.orbitSettingsOnFilter(filterInput.value);
  filterInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  assert.equal(dom.window.document.activeElement.getAttribute('data-search-result'), 'mobile-upload-token');
  const activateSearchResult = context.orbitSettingsActivateSearchResult;
  let activation = null;
  context.orbitSettingsActivateSearchResult = id => {
    activation = activateSearchResult(id);
    return activation;
  };
  filterInput.focus();
  filterInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await activation;
  const sidebarResult = dom.window.document.querySelector('[data-search-result="mobile-upload-token"]');
  assert.ok(sidebarResult);
  assert.equal(activeTab, 'mobile-setup');
  assert.equal(dom.window.document.activeElement.getAttribute('aria-label'), 'Upload token');
  filterInput.value = 'phone token';
  filterInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(filterInput.value, '');

  context.orbitSettingsOpenPalette();
  await new Promise(resolve => dom.window.setTimeout(resolve, 5));
  const paletteInput = dom.window.document.querySelector('#settings-palette .sk-input');
  assert.equal(dom.window.document.activeElement, paletteInput);
  paletteInput.value = 'phone token';
  paletteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  assert.ok(Array.from(dom.window.document.querySelectorAll('#settings-palette .sk-row-title')).some(node => node.textContent === 'Upload token'));
  assert.match(CSS_SOURCE, /#settings-sidebar :focus-visible/);
  assert.match(CSS_SOURCE, /#settings-palette \.sk-header:focus-within/);
  assert.match(CSS_SOURCE, /\.sk-jump-target/);
  host.dom.window.close();
});

test('palette no longer owns a second hand-written Settings registry', () => {
  assert.doesNotMatch(PALETTE_SOURCE, /OrbitSettingsControls|const\s+ACTIONS\s*=/);
  assert.match(PALETTE_SOURCE, /orbitSettingsSearch/);
  assert.match(PALETTE_SOURCE, /orbitSettingsOpenSearchResult/);
  assert.match(SIDEBAR_SOURCE, /orbitSettingsSearch/);
  assert.doesNotMatch(SIDEBAR_SOURCE, /const\s+SS_TABS|const\s+SS_TAB_TO_OLD/);
  const indexScript = DASHBOARD_SOURCE.indexOf('<script src="modules/settings-search-index.js"></script>');
  const settingsScript = DASHBOARD_SOURCE.indexOf('<script src="modules/settings.js"></script>');
  const sidebarScript = DASHBOARD_SOURCE.indexOf('<script src="modules/settings-sidebar.js"></script>');
  const paletteScript = DASHBOARD_SOURCE.indexOf('<script src="modules/settings-palette.js"></script>');
  assert.ok(indexScript >= 0 && indexScript < settingsScript && settingsScript < sidebarScript && sidebarScript < paletteScript);
});

test('catalog-backed palette actions retain their existing behavior', async () => {
  const host = makeHost();
  let refreshes = 0;
  host.context.orbitSettingsIsOpen = () => true;
  host.context.refreshModelLists = () => { refreshes += 1; };
  host.context.showToast = () => {};
  vm.runInContext(PALETTE_SOURCE, host.context, { filename: 'settings-palette.js' });
  host.context.orbitSettingsOpenPalette();
  await new Promise(resolve => host.dom.window.setTimeout(resolve, 5));
  const input = host.dom.window.document.querySelector('#settings-palette .sk-input');
  input.value = 'reload models';
  input.dispatchEvent(new host.dom.window.Event('input', { bubbles: true }));
  const row = Array.from(host.dom.window.document.querySelectorAll('#settings-palette .sk-row'))
    .find(candidate => candidate.querySelector('.sk-row-title')?.textContent === 'Refresh models');
  assert.ok(row);
  row.click();
  assert.equal(refreshes, 1);
  host.dom.window.close();
});
