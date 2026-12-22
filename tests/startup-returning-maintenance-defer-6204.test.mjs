import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createReturningUserAuthRefreshScheduler } from '../src/startup-returning-auth-refresh.js';

test('returning-user refresh waits for dashboard-ready and coalesces repeated triggers', async () => {
  let dashboardReady = false;
  let refreshes = 0;
  const timers = [];
  const scheduler = createReturningUserAuthRefreshScheduler({
    isDashboardReady: () => dashboardReady,
    getToken: async () => 'vault-token',
    refresh: async (token) => {
      assert.equal(token, 'saved-token');
      refreshes += 1;
    },
    logger: () => {},
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, unref() {} };
      timers.push(timer);
      return timer;
    },
  });

  scheduler.seedToken('saved-token');
  for (let attempt = 0; attempt < 64; attempt += 1) {
    assert.equal(scheduler.scheduleAfterDashboard(`early-${attempt}`).reason, 'dashboard-not-ready');
  }
  assert.equal(timers.length, 0, 'no returning-user maintenance is armed before dashboard readiness');

  dashboardReady = true;
  for (let attempt = 0; attempt < 64; attempt += 1) scheduler.scheduleAfterDashboard(`ready-${attempt}`);
  assert.equal(timers.length, 1, 'repeated readiness triggers coalesce to one refresh');
  assert.equal(timers[0].delay, 10_000);
  await timers[0].callback();
  assert.equal(refreshes, 1);
});

test('saved-login navigation and crash diagnostics stay ahead of optional maintenance', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const savedLogin = main.slice(
    main.indexOf('if (startupAuth.jwtValid && startupAuth.token)'),
    main.indexOf('if (_needsSignIn && _getFirstLaunchState().firstLaunch)'),
  );
  const readyHandler = main.slice(
    main.indexOf("ipcMain.on('orbit:dashboardReady'"),
    main.indexOf('const IS_PORT = IMAGE_STUDIO_BACKEND_PORT'),
  );
  const crashSweep = server.slice(
    server.indexOf("runAfterDashboardIdle(\n    'crash-log-sweep'"),
    server.indexOf('const nodePty = _getPtyModule()'),
  );

  assert.match(savedLogin, /_returningUserAuthRefresh\.seedToken\(startupAuth\.token\)/);
  assert.doesNotMatch(savedLogin, /await _handleOAuthToken/);
  assert.match(readyHandler, /_returningUserAuthRefresh\.scheduleAfterDashboard\('dashboard-ready'\)/);
  assert.match(crashSweep, /initialDelayMs: 30_000/);
  assert.doesNotMatch(crashSweep, /await new Promise\(r => setImmediate/);
});
