// Lane B authority (performance recovery): the five-second routine /status
// path must be mutation-driven, not a global rebuild.
//
//  • createStatusProjection: unchanged revision serves the cached serialized
//    body with ZERO buildSnapshot calls; a bump rebuilds ONCE (single-flight);
//    a mutation landing mid-build leaves the cache stale so the next epoch
//    rebuilds; `fresh` (manual Refresh / startup authority) always rebuilds.
//  • server.js wiring: the routine /status route serves the projection and no
//    longer calls syncProjectsFromDisk/buildAllStatusesAsync/getQueue inline;
//    /status/revision is registered before /status/:project; bump listeners
//    are registered on the queue, config, and file-lock mutation choke points.
//  • dashboard.html: the routine tick probes /status/revision and skips the
//    full snapshot when unchanged; SSE status-revision triggers a refresh.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { createStatusProjection } from '../src/status-projection.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
const dashboardSource = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
const configSource = readFileSync(path.join(root, 'src', 'config.js'), 'utf8');
const routesQueueSource = readFileSync(path.join(root, 'src', 'routes', 'queue.js'), 'utf8');
const fileLocksSource = readFileSync(path.join(root, 'src', 'file-locks.js'), 'utf8');

test('unchanged revision serves the cached body without rebuilding', async () => {
  let builds = 0;
  const projection = createStatusProjection({
    seed: 100,
    buildSnapshot: async () => { builds += 1; return `[${builds}]`; },
  });
  const first = await projection.getPayload({});
  assert.equal(first.body, '[1]');
  assert.equal(builds, 1);
  // Ten routine epochs with no mutation: zero additional builds.
  for (let i = 0; i < 10; i += 1) {
    const next = await projection.getPayload({});
    assert.equal(next.body, '[1]');
  }
  assert.equal(builds, 1);
  assert.equal(projection.getRevision(), 100);
});

test('a mutation bump rebuilds exactly once, single-flight across concurrent epochs', async () => {
  let builds = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const projection = createStatusProjection({
    buildSnapshot: async () => { builds += 1; await gate; return `[${builds}]`; },
  });
  projection.bump('queue');
  const concurrent = Promise.all([
    projection.getPayload({}),
    projection.getPayload({}),
    projection.getPayload({}),
  ]);
  release();
  const results = await concurrent;
  assert.equal(builds, 1);
  for (const entry of results) assert.equal(entry.body, '[1]');
});

test('a bump landing mid-build leaves the cache stale so the next epoch rebuilds', async () => {
  let builds = 0;
  const projection = createStatusProjection({
    buildSnapshot: async () => {
      builds += 1;
      if (builds === 1) projection.bump('mid-build-mutation');
      return `[${builds}]`;
    },
  });
  await projection.getPayload({});
  assert.equal(builds, 1);
  // The revision moved while build #1 ran — the cache must not present as fresh.
  await projection.getPayload({});
  assert.equal(builds, 2);
  // Now settled: no further rebuilds.
  await projection.getPayload({});
  assert.equal(builds, 2);
});

test('fresh (manual Refresh / startup authority) always rebuilds', async () => {
  let builds = 0;
  const projection = createStatusProjection({
    buildSnapshot: async () => { builds += 1; return `[${builds}]`; },
  });
  await projection.getPayload({});
  await projection.getPayload({ fresh: true });
  assert.equal(builds, 2);
});

test('noisy writers cannot advance the published revision: semantic no-op rebuilds stay silent', async () => {
  // Observed live: queue maintenance heartbeats write the WAL every few
  // seconds and config.json is rewritten ~every 30s while fully idle. Those
  // bumps must re-verify WITHOUT publishing, or every probe looks changed and
  // clients refetch forever.
  let content = 'A';
  const published = [];
  const projection = createStatusProjection({
    seed: 10,
    buildSnapshot: async () => ({ body: `body:${content}:${Math.random()}`, semanticKey: content }),
    onPublish: revision => { published.push(revision); throw new Error('publish throw must not escape'); },
  });
  const first = await projection.getPayload({});
  assert.equal(projection.getRevision(), 10);
  assert.deepEqual(published, [10]);
  // Five noisy no-op mutation bursts: verified each time, never published,
  // probe value and served body BOTH stable.
  for (let i = 0; i < 5; i += 1) {
    projection.bump('queue-heartbeat');
    const entry = await projection.getPayload({});
    assert.equal(entry.body, first.body, 'semantic no-op must keep serving the previous body');
  }
  assert.equal(projection.getRevision(), 10);
  assert.deepEqual(published, [10]);
  // A REAL semantic change publishes and advances the probe value.
  content = 'B';
  projection.bump('queue-transition');
  const changed = await projection.getPayload({});
  assert.notEqual(changed.body, first.body);
  assert.equal(projection.getRevision(), 16);
  assert.deepEqual(published, [10, 16]);
});

test('ensureVerified re-verifies dirty state in the background without blocking the probe', async () => {
  let builds = 0;
  const projection = createStatusProjection({
    seed: 0,
    buildSnapshot: async () => { builds += 1; return { body: '[]', semanticKey: 'same' }; },
  });
  await projection.getPayload({});
  assert.equal(builds, 1);
  // Verified and clean: ensureVerified is a no-op.
  projection.ensureVerified();
  await Promise.resolve();
  assert.equal(builds, 1);
  // Dirty: ensureVerified kicks exactly one background rebuild.
  projection.bump('noise');
  projection.ensureVerified();
  projection.ensureVerified();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(builds, 2);
  assert.equal(projection.diagnostics().semanticNoops, 1);
});

test('server routes: routine /status serves the projection, never a direct global rebuild', () => {
  const statusRoutes = serverSource.slice(
    serverSource.indexOf("app.get('/status/revision'"),
    serverSource.indexOf("app.get('/check/:nonce'"),
  );
  assert.ok(statusRoutes.length > 0, 'status route block must exist');
  // The /status handler body itself may not run global construction.
  const routineHandler = statusRoutes.slice(
    statusRoutes.indexOf("app.get('/status',"),
    statusRoutes.indexOf("app.get('/status/:project'"),
  );
  assert.doesNotMatch(routineHandler, /buildAllStatusesAsync|getQueue\(|syncProjectsFromDisk/);
  assert.match(routineHandler, /_statusProjection\.getPayload/);
  // /status/revision registered before /status/:project so the literal wins.
  assert.ok(
    serverSource.indexOf("app.get('/status/revision'") < serverSource.indexOf("app.get('/status/:project'"),
    '/status/revision must be registered before /status/:project',
  );
  // /check/:nonce shares the cached projection.
  const checkHandler = serverSource.slice(
    serverSource.indexOf("app.get('/check/:nonce'"),
    serverSource.indexOf("app.get('/check/:nonce/:project'"),
  );
  assert.doesNotMatch(checkHandler, /buildAllStatusesAsync|syncProjectsFromDisk/);
  assert.match(checkHandler, /_statusProjection\.getPayload/);
  // Full construction lives only in the snapshot builder, with event-loop yields.
  const builder = serverSource.slice(
    serverSource.indexOf('async function _buildStatusSnapshotBody'),
    serverSource.indexOf('const _statusProjection ='),
  );
  assert.match(builder, /buildAllStatusesAsync/);
  assert.match(builder, /setImmediate/);
});

test('server wiring: bump listeners registered on every mutation choke point', () => {
  assert.match(serverSource, /setQueueDataInvalidationListener\(\(\) => _bumpStatusRevision\('queue'\)\)/);
  assert.match(serverSource, /setConfigInvalidationListener\(source => _bumpStatusRevision\(`config:\$\{source\}`\)\)/);
  assert.match(serverSource, /setFileLocksMutationListener\(\(\) => _bumpStatusRevision\('file-locks'\)\)/);
  // Queue pause transitions bump through the late-bound indirection.
  assert.match(serverSource, /_statusMutationBump\?\.\('queue-paused'\)/);
  assert.match(serverSource, /_statusMutationBump\?\.\('queue-unpaused'\)/);
  // The SSE notify is coalesced, not per-bump.
  assert.match(serverSource, /_statusRevisionNotifyTimer = setTimeout/);
  assert.match(serverSource, /type: 'status-revision'/);
});

test('choke points invoke their listeners inside the invalidation paths', () => {
  const configInvalidate = configSource.slice(
    configSource.indexOf('export function invalidateConfigCache'),
    configSource.indexOf('function _ensureConfigCacheWatchers'),
  );
  assert.match(configInvalidate, /_configInvalidationListener\(source\)/);
  const queueInvalidate = routesQueueSource.slice(
    routesQueueSource.indexOf('function invalidateQueueAllDataCaches'),
    routesQueueSource.indexOf('export function getQueueDataVersion'),
  );
  assert.match(queueInvalidate, /_queueDataInvalidationListener\(\)/);
  assert.match(fileLocksSource, /_fileLocksMutationListener/);
  const writeToDisk = fileLocksSource.slice(
    fileLocksSource.indexOf('function _writeToDisk'),
    fileLocksSource.indexOf('export function invalidateFileLocksCache'),
  );
  assert.match(writeToDisk, /_fileLocksMutationListener\(\)/);
});

// ── Renderer routine tick (vm-extracted from dashboard.html) ───────────────

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist in dashboard.html`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

function rendererHarness({ probeRevision, statuses, probeFails = false } = {}) {
  const fetches = [];
  const context = {
    console,
    document: { hidden: false },
    state: { statuses: statuses ? statuses.slice() : [] },
    window: {},
    safeFetch: async (url) => {
      fetches.push(url);
      if (url === '/status/revision') return probeFails ? null : { revision: probeRevision };
      if (url === '/status') return statuses ? statuses.slice() : null;
      return null;
    },
    _setDataSourceStale: (key, stale) => { context.staleCalls.push([key, stale]); },
    staleCalls: [],
    _setStatuses: (value) => { context.state.statuses = value; },
    _isWorktreeCapacityWait: () => false,
    reconcilePendingProjectValidationWindows: () => {},
    injectProjectColors: () => {},
    renderSidebar: () => {},
    renderFooter: () => {},
  };
  vm.createContext(context);
  const script = [
    'var _refreshAuthorityGeneration = 0;',
    'var _refreshRoutineInFlight = null;',
    'var _statusRevisionSeen = null;',
    extractFunction(dashboardSource, '_refreshRoutineStatusSignature'),
    extractFunction(dashboardSource, '_refreshRoutineStatus'),
    'this._run = _refreshRoutineStatus;',
    'this._setSeen = v => { _statusRevisionSeen = v; };',
    'this._getSeen = () => _statusRevisionSeen;',
  ].join('\n');
  vm.runInContext(script, context);
  return { context, fetches };
}

test('renderer routine tick: unchanged revision skips the /status snapshot entirely', async () => {
  const { context, fetches } = rendererHarness({
    probeRevision: 7,
    statuses: [{ slug: 'orbit' }],
  });
  context._setSeen(7);
  const changed = await context._run();
  assert.equal(changed, false);
  assert.deepEqual(fetches, ['/status/revision']);
  // The probe succeeded — the /status data source is NOT stale.
  assert.deepEqual(context.staleCalls, [['/status', false]]);
});

test('renderer routine tick: changed revision fetches the snapshot and records the revision', async () => {
  const { context, fetches } = rendererHarness({
    probeRevision: 8,
    statuses: [{ slug: 'orbit', code_status: 'working' }],
  });
  context._setSeen(7);
  context.state.statuses = [{ slug: 'orbit', code_status: 'idle' }];
  const changed = await context._run();
  assert.equal(changed, true);
  assert.deepEqual(fetches, ['/status/revision', '/status']);
  assert.equal(context._getSeen(), 8);
});

test('renderer routine tick: a failed probe falls back to the full snapshot (availability recovery preserved)', async () => {
  const { context, fetches } = rendererHarness({
    probeFails: true,
    statuses: [{ slug: 'orbit', code_status: 'working' }],
  });
  context._setSeen(7);
  context.state.statuses = [];
  await context._run();
  assert.deepEqual(fetches, ['/status/revision', '/status']);
  // Probe failure must NOT record a revision it never saw.
  assert.equal(context._getSeen(), 7);
});

test('renderer wiring: SSE status-revision handler and fresh manual-refresh authority', () => {
  assert.match(dashboardSource, /_sseRouter\.on\('status-revision'/);
  // Manual Refresh / startup (fetchAll) keeps full-snapshot authority.
  assert.match(dashboardSource, /safeFetch\('\/status\?fresh=1'\)/);
});
