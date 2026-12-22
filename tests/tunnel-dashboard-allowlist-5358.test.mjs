import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  getTunnelHttpPathDenyReason,
  resolveAllowedTunnelHttpTarget,
  setTunnelHttpPathPolicyProvider,
} from '../src/tunnel-http-policy.js';
import { buildTunnelSafeHttpPathPolicy, collectDashboardRequestRoots } from '../src/server.js';

test('every dashboard request root is tunnel-derived or explicitly denied', async () => {
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const roots = collectDashboardRequestRoots(dashboard);
  const routeInventory = JSON.parse(await readFile(new URL('./fixtures/route-auth-inventory.json', import.meta.url), 'utf8'));
  const registeredRoots = new Set(routeInventory.map(route => new URL(route.path, 'http://orbit.test').pathname.split('/')[1] ?? ''));
  for (const root of ['chats', 'flash', 'mcp-tools', 'mcp-v2']) registeredRoots.add(root);

  // The inventory covers direct server/routes registrations. These three roots
  // are mounted by their dedicated runtime modules; createApp's live Express
  // stack supplies all of them in production.
  const policy = buildTunnelSafeHttpPathPolicy({
    registeredRoots,
    staticMountRoots: ['mobile', 'mobile-next', 'is', 'sweep-viewer'],
    dashboardSource: dashboard,
  });
  setTunnelHttpPathPolicyProvider(() => policy);

  assert.match(server, /buildTunnelSafeHttpPathPolicy\(\{/);
  assert.match(server, /_collectRegisteredExpressRouteRoots\(app\)/);
  for (const root of roots) {
    const path = root ? `/${root}/probe` : '/';
    assert.ok(
      resolveAllowedTunnelHttpTarget(path) || getTunnelHttpPathDenyReason(path),
      `${path} must be tunnel-allowed or have an explicit local-only reason`,
    );
  }

  for (const path of [
    '/theme-tokens.css', '/boards-panel.css', '/utils/html.js', '/node/info',
    '/cli/available', '/release/config/orbit', '/image-studio/status',
  ]) {
    assert.ok(resolveAllowedTunnelHttpTarget(path), `${path} should be derived as allowed`);
  }
  assert.equal(getTunnelHttpPathDenyReason('/vault'), 'Vault reads can reveal secret values and stay localhost-only.');
  assert.equal(getTunnelHttpPathDenyReason('/ui-actions'), 'The Electron action queue must not be drained by web clients.');
});

test('the live event stream stays tunnel-reachable for remote sessions (#7463)', async () => {
  // sse-router.js opens the feed as `new EventSource(url)` from a variable, so
  // the dashboard-source deriver cannot see '/events/stream'. Without an
  // explicit remote-client root every tunneled session loses live updates.
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const routeInventory = JSON.parse(await readFile(new URL('./fixtures/route-auth-inventory.json', import.meta.url), 'utf8'));
  const registeredRoots = new Set(routeInventory.map(route => new URL(route.path, 'http://orbit.test').pathname.split('/')[1] ?? ''));
  assert.ok(registeredRoots.has('events'), 'the server must still register an /events route');

  const policy = buildTunnelSafeHttpPathPolicy({ registeredRoots, dashboardSource: dashboard });
  setTunnelHttpPathPolicyProvider(() => policy);
  assert.ok(resolveAllowedTunnelHttpTarget('/events/stream'), '/events/stream must be tunnel-allowed');
  assert.equal(getTunnelHttpPathDenyReason('/events/stream'), null);
  // The deriver alone must not be credited for it — that is the regression.
  assert.equal(collectDashboardRequestRoots(dashboard).has('events'), false);
});

test('unknown roots, local-only roots, and traversal stay tunnel-blocked', () => {
  for (const path of [
    '/vault',
    '/vault/SIVANTS_API_KEY',
    '/ui-actions',
    '/api/../vault',
    '/api/%2e%2e/vault',
    'https://attacker.example/modules/state.js',
  ]) {
    assert.equal(resolveAllowedTunnelHttpTarget(path), null, `${path} should be blocked`);
  }
});

test('web dashboard does not boot-call its local-only surfaces', async () => {
  const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

  assert.match(dashboard, /const vaultFetch = _isWebTunnelSession\(\) \? Promise\.resolve\(null\) : safeFetch\('\/vault'\)/);
  assert.match(dashboard, /function _startPollUiActions\(\) \{[\s\S]*?if \(_isWebTunnelSession\(\)\) return;/);
  assert.match(dashboard, /if \(!_isWebTunnelSession\(\)\) pollUiActions\(\);/);
  assert.match(dashboard, /safeFetch\('\/image-studio\/status'\)/);
});
