import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.cwd();
const main = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const preload = readFileSync(join(root, 'electron', 'preload.cjs'), 'utf8');
const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');
const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const auditAutoQueue = readFileSync(join(root, 'src', 'audit-auto-queue.js'), 'utf8');
const serverManager = readFileSync(join(root, 'src', 'server-manager.js'), 'utf8');

test('paint readiness uses trusted IPC and validates boot, primary sender, navigation, and reload state', () => {
  assert.match(preload, /ipcRenderer\.send\('orbit:dashboardReady'/);
  assert.match(preload, /bootId: ORBIT_BOOT_ID/);
  assert.match(main, /event\.sender === win\.webContents/);
  assert.match(main, /payload\.bootId === _bootReadinessId/);
  assert.match(main, /navigationMatches/);
  assert.match(main, /!_primaryDashboardReloaded/);
  assert.match(main, /trigger: 'navigation-start'[\s\S]*navigationId: _primaryDashboardNavigationId/);
  assert.match(main, /void _forwardBootReadinessToServer\(\{\s*trigger: 'navigation-start'/);
  assert.match(server, /beginPrimaryNavigation/);
  assert.doesNotMatch(server, /app\.(?:get|post)\([^)]*boot-readiness/);
});

test('a replacement server child receives the already-trusted dashboard readiness sequence', () => {
  assert.match(serverManager, /const _bootReadinessSignals = new Map\(\)/);
  assert.match(serverManager, /rememberBootReadinessSignal\(payload\)/);
  assert.match(serverManager, /\['navigation-start', 'did-finish-load', 'paint-signal', 'navigation-failed'\]/);
  assert.match(serverManager, /replayBootReadinessSignalsForCurrentChild\(\);[\s\S]*setState\(nextOnlineState\)/);
  assert.match(serverManager, /ORBIT_SERVER_RESTART_ATTEMPT: String\(_restartAttempts\)/);
  assert.match(server, /respawn: process\.env\.ORBIT_BOOT_HAS_WINDOW === '1'[\s\S]*ORBIT_SERVER_RESTART_ATTEMPT/);
  assert.match(server, /_bootReadinessGate\?\.whenOpen\(\) \|\| _dashboardReadyPromise\)\.then\(_kickFirstPickup\)/);
});

test('renderer shell and full-ready signals follow double animation frame and report FCP when available', () => {
  assert.match(dashboard, /raf\(\(\) => raf\(resolve\)\)/);
  assert.match(dashboard, /performance\.getEntriesByName\('first-contentful-paint'\)/);
  assert.match(dashboard, /window\.orbit\.dashboardReady\(\{ reason, phase: 'shell', navigationId, firstContentfulPaintMs \}\)/);
  assert.match(dashboard, /window\.orbit\.dashboardReady\(\{ reason, phase: 'ready', navigationId, firstContentfulPaintMs,\s*rendererReadyMs, rendererServerIpcMs \}\)/);
});

test('did-finish-load is diagnostic only and ready-to-show is not an opener', () => {
  assert.match(main, /trigger: 'did-finish-load'/);
  assert.doesNotMatch(main, /trigger: 'ready-to-show'/);
  assert.match(server, /observeDidFinishLoad/);
});

test('old route and per-sweep fixed-delay readiness proxies are gone', () => {
  assert.doesNotMatch(server, /setTimeout\(markDashboardReady,\s*45_000\)/);
  assert.doesNotMatch(server, /_storageRetentionStartupTimer/);
  const reconcileStart = server.indexOf('const requestReconcileStartup');
  const reconcileEnd = server.indexOf('async function _runOrbitStorageRetention', reconcileStart);
  const reconcileBlock = server.slice(reconcileStart, reconcileEnd);
  assert.doesNotMatch(reconcileBlock, /initialDelayMs:\s*15 \* 60 \* 1000/);
  assert.match(server, /startExternalSyncPoller[\s\S]*bootReadinessGate: _bootReadinessGate/);
});

test('quota and audit startup fan-outs cannot bypass the gate or operation budget', () => {
  assert.match(server, /request\('codex-quota-refresh', run/);
  assert.doesNotMatch(server, /setTimeout\(\(\) => \{\s*void _runCodexBootAutofire\(false\)/);
  assert.match(server, /request\('audit-backfill', _runAuditBackfill/);
  assert.match(auditAutoQueue, /runBootIoOperation\(\s*`audit-backfill\.git:/);
  assert.match(server, /app\._runFullReconcileAndIntegritySweep[\s\S]*request\(\s*'reconcile\+integrity'/);
  assert.doesNotMatch(server, /const watcher = await startWatcher/);
  assert.match(server, /request\(\s*'project-watcher-startup'/);
  assert.match(server, /runBootIoOperation\('project-watcher\.startup'/);
});
