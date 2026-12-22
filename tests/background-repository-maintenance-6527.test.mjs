import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import test from 'node:test';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';

import {
  BACKGROUND_REPOSITORY_MIN_GAP_MS,
  BACKGROUND_REPOSITORY_TICK_BUDGET_MS,
  createBackgroundRepositoryMaintenanceGovernor,
} from '../src/background-repository-maintenance.js';

const readSource = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('#6527 repository maintenance has one global worker and coalesces duplicate work', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  const governor = createBackgroundRepositoryMaintenanceGovernor({
    minIntervalMs: 0,
    maxTickMs: 1,
    log: () => {},
  });

  for (let project = 0; project < 12; project += 1) {
    const admitted = governor.enqueue(`dirty-scan:${project}`, async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(`start:${project}`);
      await delay(4);
      order.push(`end:${project}`);
      inFlight -= 1;
    }, { taskType: 'dirty-scan', project: String(project) });
    assert.equal(admitted, true);
  }
  assert.equal(governor.enqueue('dirty-scan:0', async () => {}, {}), false);

  await governor.waitForIdle();
  assert.equal(maxInFlight, 1);
  assert.equal(order.length, 24);
  assert.equal(governor.snapshot().concurrencyLimit, 1);
  assert.ok(BACKGROUND_REPOSITORY_MIN_GAP_MS >= 500);
  assert.ok(BACKGROUND_REPOSITORY_TICK_BUDGET_MS <= 25);
});

test('#6527 UI routes stay below 100ms while 56 worker-backed project tasks drain', async () => {
  const governor = createBackgroundRepositoryMaintenanceGovernor({
    minIntervalMs: 0,
    maxTickMs: 5,
    log: () => {},
  });
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, path: request.url }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    for (let project = 0; project < 56; project += 1) {
      governor.enqueue(`maintenance:${project}`, () => delay(12), {
        taskType: 'simulated-worker-git',
        project: String(project),
      });
    }

    const latencies = [];
    const routes = ['/status', '/projects', ...Array.from({ length: 56 }, (_, index) => `/queue/project-${index}`)];
    let routeIndex = 0;
    while (governor.snapshot().running || governor.snapshot().depth > 0) {
      const startedAt = performance.now();
      const route = routes[routeIndex++ % routes.length];
      const body = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}${route}`, response => {
          let value = '';
          response.setEncoding('utf8');
          response.on('data', chunk => { value += chunk; });
          response.on('end', () => resolve(value));
        }).on('error', reject);
      });
      latencies.push(performance.now() - startedAt);
      assert.deepEqual(JSON.parse(body), { ok: true, path: route });
      await delay(2);
    }

    assert.ok(latencies.length > 10);
    assert.ok(Math.max(...latencies) < 100, `max route latency was ${Math.max(...latencies).toFixed(1)}ms`);
  } finally {
    await governor.waitForIdle();
    await new Promise(resolve => server.close(resolve));
  }
});

test('#6527 server maintenance entry points use the shared governor outside the queue poll', () => {
  const server = readSource('src/server.js');
  const gitRoutes = readSource('src/routes/git.js');
  const phase3 = server.slice(
    server.indexOf('pollMark("phase3:approval-dirty-scan")'),
    server.indexOf('const parallelMode', server.indexOf('pollMark("phase3:approval-dirty-scan")')),
  );
  const appMount = server.indexOf('_bindFirstApp.use(app);');
  const maintenanceBootstrap = server.indexOf("runAfterDashboardIdle('repository-maintenance-bootstrap'");

  assert.match(phase3, /enqueueBackgroundRepositoryMaintenance\(/);
  assert.doesNotMatch(phase3, /await pollStep/);
  assert.match(server, /`unpushed-row-reconciliation:\$\{slug\}`/);
  assert.match(server, /`sandbox-orphan-detection:\$\{project\}`/);
  assert.match(server, /`startup-project-maintenance:\$\{slug\}`/);
  assert.ok(maintenanceBootstrap > appMount, 'project maintenance must be armed only after the full app is mounted');
  assert.match(gitRoutes, /getBackgroundRepositoryMaintenanceGovernor/);
  assert.match(gitRoutes, /backgroundRepositoryMaintenance\.enqueue\(/);
  assert.doesNotMatch(gitRoutes.slice(gitRoutes.indexOf('async function processNextInQueue'), gitRoutes.indexOf('// Invalidation helper')), /Promise\.all\(/);
});

test('#6527 stale queue revalidation returns cached cards when the network times out', async () => {
  const dashboard = readSource('src/dashboard.html');
  const cacheSource = dashboard.slice(
    dashboard.indexOf('var _apiCache680 = new Map()'),
    dashboard.indexOf('/** Invalidate a cache entry', dashboard.indexOf('var _apiCache680 = new Map()')),
  );
  const staleSources = new Set();
  const context = vm.createContext({
    console: { warn() {}, log() {}, error() {} },
    Date,
    Map,
    Set,
    safeFetch: async () => null,
    _bgRefreshShow() {},
    _bgRefreshHide() {},
    _setDataSourceStale(key, stale) {
      if (stale) staleSources.add(key);
      else staleSources.delete(key);
    },
  });
  vm.runInContext(`${cacheSource}\nglobalThis.cache = _apiCache680; globalThis.cachedFetch = _cachedSafeFetch;`, context);
  const cards = [{ id: 1, project: 'orbit', status: 'pending' }];
  context.cache.set('/agent/pipeline', { data: cards, ts: 0 });

  const result = await context.cachedFetch('/agent/pipeline', 1, 5);
  assert.deepEqual(result, cards);
  assert.equal(context.cache.get('/agent/pipeline').data, cards);
  assert.equal(staleSources.has('/agent/pipeline'), true);

  const queueLoader = dashboard.slice(
    dashboard.indexOf('async function loadPdQueueContent'),
    dashboard.indexOf('async function pdQueueSubmitPrompt', dashboard.indexOf('async function loadPdQueueContent') + 1),
  );
  assert.match(queueLoader, /el\._queueLastGoodItems/);
  assert.match(queueLoader, /Showing the last loaded board/);
  assert.match(queueLoader, /_setDataSourceStale\(`queue:\$\{slug\}`, true\)/);
});
