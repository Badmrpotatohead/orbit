import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

// #8231 — a slow or failed /vault request used to paint an empty vault
// ("No secrets yet") while the server still held every secret. A failed load
// must show a retryable error, and must not wipe a list that already loaded.

const dashboardSource = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const dashboardCss = await readFile(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `missing ${name}`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error(`unterminated ${name}`);
}

const REAL = [
  'renderVaultView', 'renderVaultIntoPanel', 'vaultPaint', 'vaultBind', 'vaultHeadingHtml', 'vaultTabsHtml',
  'vaultEmptyState', 'vaultLoadErrorHtml', 'vaultStaleNoticeHtml', 'vaultRetryLoad',
];

function fakeContainer() {
  return {
    innerHTML: '',
    _vltBound: false,
    querySelector(selector) { return selector === '.vlt-root' && this.innerHTML.includes('vlt-root') ? {} : null; },
    addEventListener() {},
  };
}

function makeDashboard(responses) {
  const fetched = [];
  const containers = [];
  const context = {
    state: { vaultSecrets: [], vaultSecretsLoaded: false, _vault: { tab: 'secrets', safetyChecks: [], backups: [] } },
    document: { getElementById: () => null },
    esc: value => String(value ?? '').replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
    vaultState() { return context.state._vault; },
    vaultInstallHooks() {},
    vaultTabFromHash() { return null; },
    vaultClearReveal() {},
    vaultOnClick() {}, vaultOnInput() {}, vaultOnKeydown() {},
    vaultEnsureBackupData() {},
    vaultShowDamageModal() {},
    vaultDamageHtml() { return 'DAMAGE'; },
    vaultBackupsHtml() { return 'BACKUPS'; },
    updateLaminarTracesSidebarVisibility() {},
    isSystemVaultEntry: entry => entry.system === true,
    // The real list builder pulls in the whole card renderer; the empty branch is what matters here.
    vaultSecretsHtml: user => (user.length ? `<div class="vlt-list">${user.map(s => s.service).join(',')}</div>` : context.vaultEmptyState('none')),
    vaultContainers: () => containers,
    async safeFetch(url) {
      fetched.push(url);
      if (url === '/api/vault/health') return null;
      return responses.shift();
    },
  };
  vm.createContext(context);
  vm.runInContext(REAL.map(name => extractFunction(dashboardSource, name)).join('\n'), context);
  return { context, fetched, containers };
}

test('a timed-out /vault request shows the load error, not the empty vault', async () => {
  const { context, fetched } = makeDashboard([null]); // safeFetch's timeout/error result
  const el = fakeContainer();
  await context.renderVaultView(el);
  assert.ok(fetched.includes('/vault'));
  assert.match(el.innerHTML, /class="vlt-load-error"/);
  assert.match(el.innerHTML, /Couldn’t load the vault/);
  assert.match(el.innerHTML, /data-vlt-act="retry-load"/);
  assert.doesNotMatch(el.innerHTML, /vlt-empty|No secrets yet/);
  assert.equal(context.state.vaultSecretsLoaded, false);
});

test('a real empty list still shows the empty vault', async () => {
  const { context } = makeDashboard([[]]);
  const el = fakeContainer();
  await context.renderVaultView(el);
  assert.match(el.innerHTML, /No secrets yet/);
  assert.doesNotMatch(el.innerHTML, /vlt-load-error|vlt-stale/);
  assert.equal(context.state.vaultSecretsLoaded, true);
});

test('a failed refresh keeps the last good list and flags it as stale', async () => {
  const { context } = makeDashboard([[{ service: 'openai' }, { service: 'github_token' }], null]);
  const el = fakeContainer();
  await context.renderVaultView(el);
  assert.match(el.innerHTML, /openai,github_token/);
  await context.renderVaultView(el);
  assert.match(el.innerHTML, /openai,github_token/);
  assert.match(el.innerHTML, /class="vlt-stale"/);
  assert.match(el.innerHTML, /data-vlt-act="retry-load"/);
  assert.doesNotMatch(el.innerHTML, /vlt-empty|vlt-load-error/);
  assert.equal(context.state.vaultSecrets.length, 2);
});

test('the windowed panel path fails the same way, and Retry recovers it', async () => {
  const { context, containers } = makeDashboard([null, [{ service: 'anthropic' }]]);
  const panel = fakeContainer();
  containers.push(panel);
  await context.renderVaultIntoPanel(panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(panel.innerHTML, /vlt-load-error/);
  assert.doesNotMatch(panel.innerHTML, /No secrets yet/);

  const button = { disabled: false, innerHTML: 'Retry' };
  context.vaultRetryLoad(button);
  assert.equal(button.disabled, true);
  assert.match(button.innerHTML, /Retrying/);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(panel.innerHTML, /anthropic/);
  assert.doesNotMatch(panel.innerHTML, /vlt-load-error|vlt-stale/);
});

test('the drawer and the click handler route through the same load path', () => {
  assert.match(extractFunction(dashboardSource, '_loadDrawerContent'), /renderVaultView\(body\)/);
  assert.match(extractFunction(dashboardSource, 'vaultOnClick'), /case 'retry-load': vaultRetryLoad\(t\); break;/);
});

test('the error and stale states use the vault theme tokens only', () => {
  for (const selector of ['.vlt-load-error {', '.vlt-stale {']) {
    const start = dashboardCss.indexOf(selector);
    assert.ok(start >= 0, `missing ${selector}`);
    const rule = dashboardCss.slice(start, dashboardCss.indexOf('}', start));
    assert.doesNotMatch(rule, /#[0-9a-f]{3,8}\b|rgb\(/i, `${selector} hard-codes a colour`);
    assert.match(rule, /var\(--vlt-/);
  }
});
