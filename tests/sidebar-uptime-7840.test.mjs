import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

import { JSDOM } from 'jsdom';

const dashboardPath = new URL('../src/dashboard.html', import.meta.url);

function sourceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `could not isolate ${startMarker}`);
  return source.slice(start, end);
}

async function renderVersion({ health = {}, serverState = 'online', restarting = false, availabilityTitle = 'A newer build is available', availableVersion = '2.7840', sync = null } = {}) {
  const source = await readFile(dashboardPath, 'utf8');
  const dom = new JSDOM('<span id="sidebar-version"></span>');
  const formatter = sourceBetween(source, 'function _formatSidebarUptime', 'function fmtFileSize');
  const checkoutIndicator = sourceBetween(source, 'function _sidebarCheckoutIndicatorView', 'function _nodeSyncStatusView');
  const renderer = sourceBetween(
    source,
    "const _verEl = document.getElementById('sidebar-version');",
    '// (icon strip removed',
  );
  const context = vm.createContext({
    document: dom.window.document,
    _localNodeSyncStatus: sync,
    _localHealthState: true,
    _isRestarting: restarting,
    _renderDevLaunchStaleTreeChip() {},
    state: {
      serverState,
      health,
      version: '2.7840',
      versionAvailable: availableVersion,
      versionAvailability: { state: 'current', available: availableVersion },
    },
    _versionAvailabilityView: () => ({ version: availableVersion, title: availabilityTitle }),
  });
  vm.runInContext(`${formatter}\n${checkoutIndicator}\nfunction renderSidebarVersion() {\n${renderer}\n}\nglobalThis.render = renderSidebarVersion;`, context);
  context.render();
  return dom.window.document.getElementById('sidebar-version');
}

test('formats minute, hour, and day uptime compactly in the version tooltip', async () => {
  assert.match((await renderVersion({ health: { uptime_seconds: 42 * 60 } })).title, /Up for 42 minutes/);
  assert.match((await renderVersion({ health: { uptime_seconds: (3 * 60 + 18) * 60 } })).title, /Up for 3 hours 18 minutes/);
  assert.match((await renderVersion({ health: { uptime_seconds: (2 * 24 + 4) * 60 * 60 } })).title, /Up for 2 days 4 hours/);
});

test('preserves version availability text while appending current-process uptime', async () => {
  const version = await renderVersion({
    health: { uptime_seconds: 42 * 60 },
    availabilityTitle: 'A newer build is integrated - restart Orbit to load it.',
  });
  assert.equal(
    version.title,
    'A newer build is integrated - restart Orbit to load it. Up for 42 minutes',
  );
  assert.equal(version.textContent, 'v2.7840');
});

test('preserves uptime when the checkout indicator refreshes the version and update badge tooltips', async () => {
  const version = await renderVersion({
    health: { uptime_seconds: 42 * 60 },
    availableVersion: '2.7841',
    sync: {
      state: 'pulled_not_restarted',
      currentHeadShort: '0123456789ab',
      processHeadShort: 'fedcba987654',
      canonicalBranch: 'master',
      behind: 2,
    },
  });
  assert.equal(
    version.title,
    'A newer build is integrated - restart Orbit to load it. Checkout 0123456789ab; running process fedcba987654; canonical branch master; 2 commits behind master. Up for 42 minutes',
  );
  assert.equal(
    version.ownerDocument.getElementById('sidebar-version-badge').title,
    'Latest shipped version: v2.7841. Restart Orbit to update. Up for 42 minutes',
  );
});

test('suppresses stale or unavailable uptime while offline, restarting, or missing valid health data', async () => {
  for (const options of [
    { serverState: 'offline', health: { uptime_seconds: 42 * 60 } },
    { serverState: 'online', restarting: true, health: { uptime_seconds: 42 * 60 } },
    { serverState: 'online', health: {} },
    { serverState: 'online', health: { uptime_seconds: -1 } },
    { serverState: 'online', health: { uptime_seconds: 'not-a-number' } },
  ]) {
    const version = await renderVersion(options);
    assert.equal(version.title, 'A newer build is available');
  }
});
