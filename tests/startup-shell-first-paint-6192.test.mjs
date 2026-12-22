import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('desktop reveals a painted shell without releasing server maintenance early', () => {
  assert.match(dashboard, /markDashboardShellReadyAfterPaint\('dashboard-shell-ready'\)/);
  assert.match(dashboard, /dashboardReady\(\{ reason, phase: 'shell', navigationId, firstContentfulPaintMs \}\)/);
  assert.match(dashboard, /dashboardReady\(\{ reason, phase: 'ready', navigationId, firstContentfulPaintMs,\s*rendererReadyMs, rendererServerIpcMs \}\)/);

  const ipcStart = main.indexOf("ipcMain.on('orbit:dashboardReady'");
  const ipcEnd = main.indexOf('const IS_PORT', ipcStart);
  const ipcBlock = main.slice(ipcStart, ipcEnd);
  const shellBranch = ipcBlock.indexOf("if (phase === 'shell')");
  const readinessForward = ipcBlock.indexOf('_forwardBootReadinessToServer');
  assert.ok(shellBranch >= 0, 'main process must recognize the shell paint phase');
  assert.ok(readinessForward > shellBranch, 'shell reveal must return before server readiness is forwarded');
  assert.match(ipcBlock, /_revealMainAndCloseSplash\('dashboard-shell-ready', \{ allowShellReady: true \}\)/);
});

test('restored completion tabs use the cache-only first-paint response', () => {
  const routeStart = server.indexOf("app.get('/completions/:project'");
  const routeEnd = server.indexOf("app.post('/completions/:project/refresh'", routeStart);
  const route = server.slice(routeStart, routeEnd);
  const firstPaintBranch = route.indexOf('if (firstPaint)');
  const projectionHydration = route.indexOf('await _projectionViewEntries');
  assert.ok(firstPaintBranch >= 0, 'completions route is missing its first-paint branch');
  assert.ok(firstPaintBranch < projectionHydration, 'first paint must return before projection and evidence hydration');
  assert.match(route, /rawEntries: firstPaint/);
  assert.match(route, /detailsDeferred: true/);
  assert.match(dashboard, /completions\/\$\{slug\}\?count=100&firstPaint=1/);
  assert.match(dashboard, /safeFetch\(`\/completions\/\$\{encodeURIComponent\(slug\)\}\?count=\$\{requestedCount\}&firstPaint=1`/);
});
