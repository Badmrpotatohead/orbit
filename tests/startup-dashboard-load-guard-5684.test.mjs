import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const mainSource = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');

describe('Prompt #5684 dashboard startup guard', () => {
  it('emits the renderer-ready startup budget measurement from the boot path', () => {
    assert.match(mainSource, /const DASHBOARD_STARTUP_BUDGET_MS = 15_000;/);
    assert.match(mainSource, /\[startup-budget\] dashboard_ready_ms=\$\{dashboardReadyMs\} budget_ms=\$\{DASHBOARD_STARTUP_BUDGET_MS\} over=\$\{overBudget\}/);
    assert.match(mainSource, /phases_largest_first=/);

    const readyStart = mainSource.indexOf("ipcMain.on('orbit:dashboardReady'");
    assert.notEqual(readyStart, -1, 'renderer dashboard-ready IPC should exist');
    const readyEnd = mainSource.indexOf('\n});', readyStart);
    const readyBlock = mainSource.slice(readyStart, readyEnd);
    assert.match(readyBlock, /_emitDashboardStartupBudget\(\)/);
    assert.match(readyBlock, /load_url_to_renderer_module_graph/);
  });

  it('suppresses re-entry while a dashboard load is in flight and retries only after failure', () => {
    const loadStart = mainSource.indexOf('async function loadDashboard(window, port)');
    assert.notEqual(loadStart, -1, 'loadDashboard should exist');
    const loadEnd = mainSource.indexOf('\nasync function _loadDashboardOnce', loadStart);
    const loadBlock = mainSource.slice(loadStart, loadEnd);

    assert.match(loadBlock, /if \(_dashboardLoadState\.inFlight\)/);
    assert.match(loadBlock, /dashboard load retry suppressed — load already in flight/);
    assert.match(loadBlock, /result\?\.status === 'failed'/);
    assert.match(loadBlock, /_scheduleDashboardLoadRetry\(\)/);
    assert.match(mainSource, /DASHBOARD_LOAD_NO_PROGRESS_GRACE_MS = 45_000/);
    assert.match(mainSource, /dashboard load made no progress/);
    assert.match(mainSource, /DASHBOARD_LOAD_RETRY_CEILING = 5/);
  });

  it('routes dashboard HTTP errors through the existing failure and retry path', () => {
    const loadOnceStart = mainSource.indexOf('async function _loadDashboardOnce(window, port)');
    assert.notEqual(loadOnceStart, -1, '_loadDashboardOnce should exist');
    const loadOnceEnd = mainSource.indexOf('\n// ── Show crash screen', loadOnceStart);
    const loadOnceBlock = mainSource.slice(loadOnceStart, loadOnceEnd);

    assert.match(loadOnceBlock, /window\.webContents\.on\('did-navigate', onDashboardDidNavigate\)/);
    assert.match(loadOnceBlock, /httpResponseCode/);
    assert.match(loadOnceBlock, /parsedUrl\.origin !== expectedDashboardUrl\.origin/);
    assert.match(loadOnceBlock, /parsedUrl\.pathname !== expectedDashboardUrl\.pathname/);
    assert.match(loadOnceBlock, /dashboardHttpError\.status/);
    assert.match(loadOnceBlock, /throw new Error\(`Dashboard navigation returned HTTP/);
    assert.match(loadOnceBlock, /Press Ctrl\+R to retry/);
    assert.match(loadOnceBlock, /removeListener\('did-navigate', onDashboardDidNavigate\)/);
    assert.match(mainSource, /retryUntilHealthy/);
  });
});
