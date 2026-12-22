import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);
const bridgePanelPath = new URL('../src/modules/bridge-panel.js', import.meta.url);

test('Bridge 401 and 403 stay panel-local while non-Bridge failures retain global login handling', async () => {
  const dashboard = await readFile(dashboardPath, 'utf8');

  assert.match(dashboard, /function _isLocallyHandledAuthFailureRoute\(url\)/);
  assert.match(dashboard, /path === '\/api\/bridge' \|\| path\.startsWith\('\/api\/bridge\/'\)/);
  assert.match(
    dashboard,
    /isSameOrigin && \(resp\.status === 401 \|\| resp\.status === 403\)[\s\S]*?!_isLocallyHandledAuthFailureRoute\(url\)[\s\S]*?_surfaceAuthFailure\(resp\.status, url\)/,
  );

  // The wrapper still determines same-origin and injects headers before the
  // auth-failure classification, so Bridge keeps Orbit/session auth headers.
  assert.match(
    dashboard,
    /const isSameOrigin = _isSameOriginDashboardRequest\(url\);[\s\S]*?if \(isSameOrigin\) \{[\s\S]*?headers: authHeaders\([\s\S]*?_isLocallyHandledAuthFailureRoute\(url\)/,
  );

  const start = dashboard.indexOf('var _origFetch = window.fetch.bind(window);');
  const end = dashboard.indexOf('// [moved to src/modules/modals.js]', start);
  assert.ok(start >= 0 && end > start, 'global fetch wrapper must be extractable for routing simulation');

  let loginCalls = 0;
  const seenHeaders = [];
  const context = {
    window: {
      location: { origin: 'https://remote.example', href: 'https://remote.example/' },
      fetch: async (_url, options) => {
        seenHeaders.push(options.headers);
        return { status: 401 };
      },
    },
    document: { body: { classList: { contains: () => false } } },
    Headers,
    URL,
    Date,
    console: { warn() {}, info() {} },
    authHeaders: (headers) => ({ ...headers, authorization: 'Bearer orbit-session' }),
    _isSameOriginDashboardRequest: () => true,
    _retryableLocalRequest: () => false,
    _retryUrlVia127: () => null,
    _isLocalAuthBypassSession: () => false,
    showToast() {},
    showLoginScreen() { loginCalls++; },
  };
  vm.runInNewContext(dashboard.slice(start, end), context);

  await context.window.fetch('/api/bridge/channels/example/messages');
  assert.equal(loginCalls, 0, 'a Bridge 401 must not take over the dashboard');
  assert.equal(seenHeaders[0].authorization, 'Bearer orbit-session', 'Bridge keeps injected same-origin auth headers');

  await context.window.fetch('/api/projects');
  assert.equal(loginCalls, 1, 'a non-Bridge same-origin 401 must still show the global login');
});

test('Bridge list auth failures expire only the panel while per-channel failures stay scoped', async () => {
  const bridgePanel = await readFile(bridgePanelPath, 'utf8');

  assert.match(
    bridgePanel,
    /async function _apiFetch\(path, opts\) \{[\s\S]*?return _ownedFetch\(`\$\{BRIDGE_BASE\}\$\{path\}`,[\s\S]*?\}/,
  );
  assert.match(bridgePanel, /await fetch\(url, \{ \.\.\.options, signal: controller\.signal \}\)/);
  const apiFetchBody = bridgePanel.slice(
    bridgePanel.indexOf('async function _apiFetch'),
    bridgePanel.indexOf('function _markSessionExpired'),
  );
  assert.doesNotMatch(apiFetchBody, /_markSessionExpired/);
  assert.match(
    bridgePanel,
    /const r = await _apiFetch\('\/channels'\);[\s\S]*?if \(r\.status === 401 \|\| r\.status === 403\) \{ _markSessionExpired\(\); return; \}/,
  );
  assert.match(
    bridgePanel,
    /_apiFetch\(`\/channels\/\$\{ch\.id\}\/messages`\)[\s\S]*?_apiFetch\(`\/channels\/\$\{ch\.id\}\/participants`\)[\s\S]*?_setChannelUnavailable\(normalized\)/,
  );
});
