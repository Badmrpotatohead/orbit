import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const SIDEBAR_SOURCE = readFileSync(new URL('../src/modules/settings-sidebar.js', import.meta.url), 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function response(body, ok = true, status = ok ? 200 : 500) {
  return {
    ok,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

async function settle() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

function integrationData(label) {
  return {
    connected: [{ key: label.toLowerCase(), label, description: `${label} response`, mcpUrl: '' }],
    available: [],
  };
}

function buildHost(fetch) {
  const dom = new JSDOM('<body><div id="integrations-panel">Loading integrations…</div></body>');
  const context = vm.createContext({
    console,
    document: dom.window.document,
    navigator: dom.window.navigator,
    state: { settings: {}, vaultSecrets: [] },
    fetch,
    AbortController,
    URL,
    URLSearchParams,
    CSS: dom.window.CSS,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: (callback) => { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    esc: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    userSafeErrorMessage: error => error?.message || String(error || ''),
    showToast() {},
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  vm.runInContext(`_settingsSubTab = 'integrations'; _settingsLastRenderedSubTab = 'integrations'; _activeDrawer = 'settings';`, context);
  return { context, dom };
}

async function runOverlappingIntegrations({ first, second, resolveOrder }) {
  const firstFetch = deferred();
  const secondFetch = deferred();
  const queue = [firstFetch, secondFetch];
  const host = buildHost((url) => {
    assert.equal(String(url), '/api/integrations');
    return queue.shift().promise;
  });

  const oldLoad = host.context.integrationsSettingsInit({ skipGithub: true });
  host.context.settingsInvalidateResponseWork('integrations');
  const newLoad = host.context.integrationsSettingsInit({ skipGithub: true });
  const pending = { old: { deferred: firstFetch, promise: oldLoad, result: first }, new: { deferred: secondFetch, promise: newLoad, result: second } };
  for (const key of resolveOrder) {
    const item = pending[key];
    item.deferred.resolve(response(item.result.body, item.result.ok, item.result.status));
    await item.promise;
  }
  return host;
}

test('overlapping Integrations loads retain the new success when new resolves before old', async () => {
  const { dom } = await runOverlappingIntegrations({
    first: { ok: true, body: integrationData('Old') },
    second: { ok: true, body: integrationData('New') },
    resolveOrder: ['new', 'old'],
  });
  assert.match(dom.window.document.getElementById('integrations-panel').textContent, /New response/);
  assert.doesNotMatch(dom.window.document.getElementById('integrations-panel').textContent, /Old response/);
  dom.window.close();
});

test('overlapping Integrations loads retain the new success when old resolves before new', async () => {
  const { dom } = await runOverlappingIntegrations({
    first: { ok: true, body: integrationData('Old') },
    second: { ok: true, body: integrationData('New') },
    resolveOrder: ['old', 'new'],
  });
  assert.match(dom.window.document.getElementById('integrations-panel').textContent, /New response/);
  assert.doesNotMatch(dom.window.document.getElementById('integrations-panel').textContent, /Old response/);
  dom.window.close();
});

test('an old Integrations failure cannot replace a newer success', async () => {
  const { dom } = await runOverlappingIntegrations({
    first: { ok: false, status: 503, body: { error: 'Old service failure' } },
    second: { ok: true, body: integrationData('New') },
    resolveOrder: ['new', 'old'],
  });
  assert.match(dom.window.document.getElementById('integrations-panel').textContent, /New response/);
  assert.doesNotMatch(dom.window.document.getElementById('integrations-panel').textContent, /Old service failure/);
  dom.window.close();
});

test('an old Integrations success cannot conceal a newer failure', async () => {
  const { dom } = await runOverlappingIntegrations({
    first: { ok: true, body: integrationData('Old') },
    second: { ok: false, status: 503, body: { error: 'Current service failure' } },
    resolveOrder: ['new', 'old'],
  });
  const text = dom.window.document.getElementById('integrations-panel').textContent;
  assert.match(text, /Current service failure/);
  assert.match(text, /Retry/);
  assert.doesNotMatch(text, /Old response/);
  dom.window.close();
});

test('tab navigation invalidates an obsolete Integrations paint', async () => {
  const pending = deferred();
  const { context, dom } = buildHost(() => pending.promise);
  const load = context.integrationsSettingsInit({ skipGithub: true });
  vm.runInContext(`_activeDrawer = null; _settingsSetSubTab('general');`, context);
  dom.window.document.body.innerHTML = '<div id="integrations-panel">new route sentinel</div>';
  pending.resolve(response(integrationData('Old')));
  await load;
  assert.equal(dom.window.document.getElementById('integrations-panel').textContent, 'new route sentinel');
  dom.window.close();
});

test('tab-scoped invalidation leaves another tab current while close invalidation retires both', () => {
  const { context, dom } = buildHost(async () => response({}));
  const integrations = context._settingsResponseStart('integrations', 'services');
  const reviews = context._settingsResponseStart('reviews', 'options');
  context.settingsInvalidateResponseWork('integrations');
  assert.equal(context._settingsResponseIsCurrent(integrations, { requireActiveTab: false }), false);
  assert.equal(context._settingsResponseIsCurrent(reviews, { requireActiveTab: false }), true);
  context.settingsInvalidateResponseWork();
  assert.equal(context._settingsResponseIsCurrent(reviews, { requireActiveTab: false }), false);
  assert.match(SIDEBAR_SOURCE, /function flipOut\(\)[\s\S]*settingsInvalidateResponseWork\(\)/);
  dom.window.close();
});

test('a stale Captures response cannot replace newer data or a dirty control', async () => {
  const oldStorage = deferred();
  const oldConfig = deferred();
  const newStorage = deferred();
  const newConfig = deferred();
  const refreshStorage = deferred();
  const refreshConfig = deferred();
  const requests = [oldStorage, oldConfig, newStorage, newConfig, refreshStorage, refreshConfig];
  const { context, dom } = buildHost(() => requests.shift().promise);
  vm.runInContext(`_settingsSubTab = 'captures'; _settingsLastRenderedSubTab = 'captures';`, context);
  dom.window.document.body.innerHTML = '<div id="captures-settings-panel"></div>';

  const oldLoad = context.capturesSettingsInit();
  const newLoad = context.capturesSettingsInit();
  newStorage.resolve(response({ usedMB: 9, percentUsed: 1, totalCount: 2 }));
  newConfig.resolve(response({ storageLimitMB: 900, retention: {} }));
  await newLoad;

  const control = dom.window.document.getElementById('captures-storage-limit');
  assert.equal(control.value, '900');
  control.value = '777';

  const currentRefresh = context.capturesSettingsInit();
  refreshStorage.resolve(response({ usedMB: 10, percentUsed: 2, totalCount: 3 }));
  refreshConfig.resolve(response({ storageLimitMB: 1000, retention: {} }));
  await currentRefresh;
  assert.equal(dom.window.document.getElementById('captures-storage-limit').value, '777', 'current refresh preserves a dirty draft');

  oldStorage.resolve(response({ usedMB: 1, percentUsed: 1, totalCount: 1 }));
  oldConfig.resolve(response({ storageLimitMB: 100, retention: {} }));
  await oldLoad;
  assert.equal(dom.window.document.getElementById('captures-storage-limit').value, '777', 'stale refresh cannot replace the dirty draft');
  dom.window.close();
});

test('API usage first-open starts one request per panel and stale ranges cannot win', async () => {
  const requests = [];
  const { context, dom } = buildHost((url) => {
    const item = deferred();
    requests.push({ url: String(url), ...item });
    return item.promise;
  });
  vm.runInContext(`_settingsSubTab = 'developer'; _settingsLastRenderedSubTab = 'developer';`, context);
  dom.window.document.body.innerHTML = `<details id="dev-api-usage" open>${context._st2ApiUsagePanel()}</details>`;

  context.settingsApiUsageToggleOpen({ open: true });
  assert.equal(requests.length, 2, 'first open should issue one background and one BYOK request');
  requests[0].resolve(response({ totals: {}, by_call_type_model: [] }));
  requests[1].resolve(response({ totals: {}, by_call_type_model: [] }));
  await settle();

  const oldRange = context.apiUsagePanelSetRange('api-usage-panel-byok', '1d');
  const newRange = context.apiUsagePanelSetRange('api-usage-panel-byok', '30d');
  assert.match(requests[2].url, /days=1/);
  assert.match(requests[3].url, /days=30/);
  requests[3].resolve(response({ totals: { calls: 1 }, by_call_type_model: [{ call_type: 'current', model: 'new-model', tokens: 2 }] }));
  await newRange;
  requests[2].resolve(response({ totals: { calls: 1 }, by_call_type_model: [{ call_type: 'stale', model: 'old-model', tokens: 1 }] }));
  await oldRange;
  const text = dom.window.document.getElementById('api-usage-panel-byok').textContent;
  assert.match(text, /new-model/);
  assert.doesNotMatch(text, /old-model/);
  dom.window.close();
});
