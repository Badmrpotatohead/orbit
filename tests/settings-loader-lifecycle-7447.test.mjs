import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const REVIEW_SOURCE = readFileSync(new URL('../src/modules/review-settings.js', import.meta.url), 'utf8');
const HARNESS_SOURCE = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');

function response(body, ok = true) {
  return { ok, json: async () => body };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

async function settle() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

function buildHost(fetch) {
  const dom = new JSDOM('<div id="settings-drawer-body"></div>');
  const context = vm.createContext({
    console,
    document: dom.window.document,
    state: { settings: { deepReview: {}, agentHarnesses: {} } },
    fetch,
    setTimeout: (callback) => { callback(); return 1; },
    clearTimeout() {},
    requestAnimationFrame: (callback) => { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    showToast() {},
    saveSettingsDebounced() {},
    getModelListForProvider: provider => provider === 'openai' ? ['gpt-test'] : ['claude-test'],
    esc: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    _mtPromptReviewBody: () => '<div>Standard review controls</div>',
    URL,
    history: { state: null, replaceState() {} },
  });
  context.window = context;
  context.globalThis = context;
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  vm.runInContext(REVIEW_SOURCE, context, { filename: 'review-settings.js' });
  vm.runInContext(HARNESS_SOURCE, context, { filename: 'agent-harness-settings.js' });
  vm.runInContext(`
    globalThis.renderCount = 0;
    renderSettingsDrawerContent = function () {
      globalThis.renderCount++;
      return '<div id="settings-sub-content"></div>';
    };
    _renderSettingsSubTabDeferred = function () {
      const target = document.getElementById('settings-sub-content');
      if (!target) return;
      if (_settingsSubTab === 'reviews') target.innerHTML = renderReviewSettings();
      if (_settingsSubTab === 'agent-harnesses') target.innerHTML = renderAgentHarnessSettings();
    };
    _activeDrawer = 'settings';
  `, context);
  return { context, dom };
}

function selectTab(context, tab) {
  vm.runInContext(`_settingsSubTab = ${JSON.stringify(tab)}; _settingsLastRenderedSubTab = ${JSON.stringify(tab)};`, context);
}

test('Agent Harnesses host lifecycle loads once, refreshes once, and preserves executable drafts', async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/diagnostics')) return response({ harnesses: {} });
    return response({
      harnesses: [{ id: 'grok', label: 'Grok', status: 'Ready', supportedProviders: [], capabilities: {} }],
      defaults: {},
    });
  };
  const { context, dom } = buildHost(fetch);
  selectTab(context, 'agent-harnesses');

  context.rerenderSettingsContent();
  await settle();
  assert.deepEqual(calls, ['/api/settings/agent-harnesses', '/api/settings/agent-harness/diagnostics']);

  context.settingsSetHarnessDraftField('grok', 'executablePath', 'C:\\tools\\grok-draft.exe');
  await context.agentHarnessSettingsRefresh();
  await settle();
  assert.deepEqual(calls, [
    '/api/settings/agent-harnesses', '/api/settings/agent-harness/diagnostics',
    '/api/settings/agent-harnesses?refresh=1', '/api/settings/agent-harness/diagnostics',
  ]);
  assert.equal(dom.window.document.querySelector('[data-agent-harness="grok"] input').value, 'C:\\tools\\grok-draft.exe');
  dom.window.close();
});

test('Reviews host lifecycle leaves failures idle until Retry and keeps the edits the operator made', async () => {
  const calls = [];
  let fail = true;
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url) === '/api/agent-sessions/agents') {
      return response({ agents: [{ runnerId: 'codex', label: 'Codex', providers: ['openai'] }] });
    }
    return fail ? response({}, false) : response({ prompt: 'Shipped prompt' });
  };
  const { context, dom } = buildHost(fetch);
  selectTab(context, 'reviews');

  context.rerenderSettingsContent();
  await settle();
  assert.deepEqual(calls, ['/api/agent-sessions/agents', '/api/reviews/defaults']);
  context.rerenderSettingsContent();
  await settle();
  assert.equal(calls.length, 2, 'a persistent failure must not schedule another request');

  fail = false;
  await context.reviewSettingsRetry();
  await settle();
  assert.equal(calls.length, 4, 'Retry must issue one inventory/defaults pair');

  const form = dom.window.document.querySelector('[data-review-settings-form]');
  form.elements.reviewPrompt.value = 'Review rubric in progress';
  form.elements.authSource.value = 'byok_api';
  form.elements.effort.value = 'high';
  // #7584 — the page autosaves, so it keeps no draft of its own: each edit
  // writes the complete object into settings state, which is what a repaint
  // (and a reload) reads back.
  context.reviewSettingsPromptChanged(form.elements.reviewPrompt);
  context.reviewSettingsPersist(form.elements.authSource);
  context.reviewSettingsPersist(form.elements.effort);
  assert.equal(context.state.settings.deepReview.promptOverride, 'Review rubric in progress');
  assert.equal(context.state.settings.deepReview.authSource, 'byok_api');
  await context.reviewSettingsRetry();
  await settle();
  const reviewsLoadCalls = () => calls.filter(url => url === '/api/agent-sessions/agents' || url === '/api/reviews/defaults');
  assert.equal(reviewsLoadCalls().length, 6, 'a second explicit Retry must issue exactly one pair');
  const refreshed = dom.window.document.querySelector('[data-review-settings-form]');
  assert.equal(refreshed.elements.reviewPrompt.value, 'Review rubric in progress');
  assert.equal(refreshed.elements.authSource.value, 'byok_api');
  assert.equal(refreshed.elements.effort.value, 'high');
  dom.window.close();
});

test('an Agent Harness refresh that completes after navigation does not repaint Reviews', async () => {
  const harnessResponse = deferred();
  const diagnosticsResponse = deferred();
  const fetch = (url) => {
    if (String(url).includes('/diagnostics')) return diagnosticsResponse.promise;
    if (String(url).includes('/agent-harnesses')) return harnessResponse.promise;
    return Promise.resolve(response({}));
  };
  const { context, dom } = buildHost(fetch);
  selectTab(context, 'agent-harnesses');

  const refresh = context.agentHarnessSettingsRefresh();
  selectTab(context, 'reviews');
  const rendersBeforeCompletion = context.renderCount;
  harnessResponse.resolve(response({ harnesses: [], defaults: {} }));
  diagnosticsResponse.resolve(response({ harnesses: {} }));
  await refresh;
  await settle();

  assert.equal(context.renderCount, rendersBeforeCompletion);
  dom.window.close();
});

test('a Reviews load that completes after navigation does not repaint Agent Harnesses', async () => {
  const inventoryResponse = deferred();
  const defaultsResponse = deferred();
  const fetch = (url) => String(url) === '/api/agent-sessions/agents'
    ? inventoryResponse.promise
    : defaultsResponse.promise;
  const { context, dom } = buildHost(fetch);
  selectTab(context, 'reviews');

  context.rerenderSettingsContent();
  selectTab(context, 'agent-harnesses');
  const rendersBeforeCompletion = context.renderCount;
  inventoryResponse.resolve(response({ agents: [] }));
  defaultsResponse.resolve(response({ prompt: 'Shipped prompt' }));
  await settle();

  assert.equal(context.renderCount, rendersBeforeCompletion);
  dom.window.close();
});
