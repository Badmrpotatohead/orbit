import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const SETTINGS = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const SEARCH_INDEX = readFileSync(new URL('../src/modules/settings-search-index.js', import.meta.url), 'utf8');
const DASHBOARD = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const REVIEW = readFileSync(new URL('../src/modules/review-settings.js', import.meta.url), 'utf8');
const HARNESSES = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function sourceBetween(source, start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(from, -1, `missing ${start}`);
  assert.notEqual(to, -1, `missing ${end}`);
  return source.slice(from, to);
}

function settingsHost() {
  const dom = new JSDOM('<main></main>');
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: { platform: 'Win32' },
    state: { settings: {} },
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: callback => { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    URL,
    history: { state: null, replaceState() {} },
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SEARCH_INDEX, context, { filename: 'settings-search-index.js' });
  vm.runInContext(SETTINGS, context, { filename: 'settings.js' });
  return { context, dom };
}

test('all 17 Settings destinations retain stable ids and gain narrow-width navigation', () => {
  const host = settingsHost();
  const tabs = host.context.orbitSettingsGetTabs();
  const ids = Array.from(tabs, tab => tab.id);
  assert.deepEqual(ids, [
    'account', 'integrations', 'mcp-servers', 'model-tiers', 'reviews', 'agent-harnesses',
    'context', 'intelligence', 'queue', 'captures', 'plugins', 'shared-compute', 'mobile-setup', 'general',
    'updates', 'developer', 'setup',
  ]);

  vm.runInContext(`_settingsSubTab = 'reviews';`, host.context);
  host.dom.window.document.querySelector('main').innerHTML = host.context._settingsChromeHtml();
  const select = host.dom.window.document.querySelector('.settings-mobile-destination select');
  assert.equal(select.getAttribute('aria-label'), 'Settings section');
  // #8623 added Shared computers.
  assert.equal(select.options.length, 17);
  assert.equal(select.value, 'reviews');
  assert.match(select.getAttribute('onchange'), /_settingsSetSubTab\(this\.value\)/);
  assert.equal(host.dom.window.document.querySelector('.settings-close-btn').getAttribute('aria-label'), 'Close settings');
  host.dom.window.close();
});

test('Settings layout declares desktop workspace and 900, 700, and 480 pixel containment rules', () => {
  assert.match(CSS, /#settings-drawer\.drawer-wide\s*{[\s\S]*?width:\s*min\(1080px,\s*calc\(100vw - var\(--sidebar-width\) - 20px\)\)/);
  assert.match(CSS, /@media \(max-width: 900px\)[\s\S]*?#settings-drawer\.drawer-wide\s*{[\s\S]*?left:\s*0;[\s\S]*?width:\s*100vw;/);
  assert.match(CSS, /@media \(max-width: 768px\)[\s\S]*?#settings-drawer\.drawer-wide\s*{\s*bottom:\s*56px;/);
  assert.match(CSS, /@media \(max-width: 700px\)[\s\S]*?\.settings-content-area \.st2-row\s*{[\s\S]*?flex-direction:\s*column;/);
  assert.match(CSS, /@media \(max-width: 480px\)[\s\S]*?\.settings-mobile-destination select\s*{\s*width:\s*100%;/);
  assert.match(CSS, /\.settings-content-area\s+:is\(button, input, select, textarea, summary, a\):focus-visible/);
  assert.match(CSS, /\.settings-content-area code,[\s\S]*?overflow-wrap:\s*anywhere/);
});

test('shared page, row, disclosure, dirty-state, and save-status primitives expose stable semantics', () => {
  const host = settingsHost();
  host.dom.window.document.querySelector('main').innerHTML = [
    host.context._st2PageHeader('Example', 'Helpful context'),
    host.context._st2RowGroup([host.context._st2Row('Field', 'Explanation', '<input aria-label="Field value">')]),
    host.context._st2Disclose('advanced-example', 'Advanced tuning', '<button type="button">Action</button>'),
    host.context._settingsSaveStatusHtml(),
  ].join('');
  const document = host.dom.window.document;
  assert.equal(document.querySelector('h1').textContent, 'Example');
  assert.ok(document.querySelector('.st2-row-main .st2-row-copy'));
  assert.ok(document.querySelector('.st2-row-control input[aria-label="Field value"]'));
  assert.equal(document.querySelector('details > summary').textContent.trim().startsWith('Advanced tuning'), true);
  const saveStatus = document.getElementById('settings-save-status');
  assert.equal(saveStatus.getAttribute('role'), 'status');
  assert.equal(saveStatus.getAttribute('aria-live'), 'polite');
  assert.equal(saveStatus.dataset.state, 'idle');
  host.dom.window.close();
});

test('Setup owns onboarding while General provides one route to that owner', () => {
  const general = sourceBetween(DASHBOARD, 'function renderGeneralSettings()', 'function resetDismissedPatterns');
  const setup = sourceBetween(DASHBOARD, 'function renderSetupSettings()', 'async function loadSetupStatus');
  assert.doesNotMatch(general, /showFirstLaunchOverlay|downloadOnboardingGuide|toggleShowOnboarding/);
  assert.match(general, /_settingsSetSubTab\('setup'\)/);
  assert.match(setup, /showFirstLaunchOverlay/);
  assert.match(setup, /toggleShowOnboarding/);
  assert.match(setup, /downloadOnboardingGuide/);
  assert.match(setup, /settings-danger-zone/);
  assert.match(setup, /setupResetOnboardingFromSettings/);
});

test('connection and harness language keeps the three capabilities and responsibilities distinct', () => {
  assert.match(DASHBOARD, /External clients such as Claude\.ai and ChatGPT connect to Orbit here/);
  assert.match(SETTINGS, /Manage connected services and the credentials Orbit uses with them/);
  assert.match(SETTINGS, /tool servers that Orbit makes available to coding agents/);
  assert.match(HARNESSES, /you install and sign in through each harness/);
  assert.match(HARNESSES, /The harness owns its installation, updates, and account authentication/);
  assert.doesNotMatch(sourceBetween(SETTINGS, 'function renderIntegrationsSettings()', 'function _integrationsLoadFailureHtml'), /MCP Client Connections/);
});

test('Restore shipped prompt saves the default through the same autosave as every other field', () => {
  const restore = sourceBetween(REVIEW, 'async function reviewSettingsRestorePrompt', 'async function reviewSettingsTest');
  assert.match(restore, /form\.elements\.reviewPrompt\.value = _reviewSettingsDefaults\.prompt/);
  assert.match(restore, /return reviewSettingsFlush\(form\)/);
  assert.match(REVIEW, /Restore shipped prompt</);
  assert.match(REVIEW, /promptOverride: prompt === _reviewSettingsDefaults\?\.prompt \? null : prompt/);
  // #7584 — restoring is no longer a special prompt-only write, and the page
  // keeps no unsaved-changes indicator to go with one.
  assert.doesNotMatch(REVIEW, /Restore shipped prompt only/);
  assert.doesNotMatch(REVIEW, /Saves only this prompt/);
  assert.doesNotMatch(REVIEW, /data-review-dirty-status/);
  assert.doesNotMatch(CSS, /data-review-settings-form/);
});
