import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import express from 'express';

import {
  createMobileBuildHistoryReadModel,
  normalizeDispatchBuild,
  normalizeLegacyMobileBuild,
} from '../src/mobile-build-history.js';
import { createLegacyMobileBuildRouteTelemetry } from '../src/legacy-mobile-build-route-telemetry.js';
import { mountReleaseRoutes } from '../src/routes/release.js';

const legacyArtifact = 'C:\\apps\\demo\\android\\app-debug.apk';
const legacyBundle = 'C:\\apps\\demo\\android\\app-release.aab';
const dispatchArtifact = 'C:\\apps\\demo\\dist\\demo.exe';

function readModel(overrides = {}) {
  return createMobileBuildHistoryReadModel({
    readLegacyBuilds: () => [
      {
        id: 41,
        project_slug: 'demo',
        target: 'android-release-aab',
        started_at: '2026-07-19 10:00:00',
        ended_at: '2026-07-19 10:05:00',
        exit_code: 0,
        artifact_path: legacyBundle,
        artifactExists: true,
      },
      {
        id: 42,
        project_slug: 'demo',
        target: 'android-debug',
        started_at: '2026-07-20 10:00:00',
        exit_code: null,
        artifact_path: legacyArtifact,
      },
    ],
    readLegacyActiveBuild: () => ({
      target: 'android-debug',
      getState: () => ({
        buildId: 42,
        status: 'running',
        startedAt: '2026-07-20T10:00:00.000Z',
        artifactPath: legacyArtifact,
        durationMs: 2500,
      }),
    }),
    readDispatchBuilds: () => [{
      id: 9001,
      project: 'demo',
      platform: 'win',
      target: 'win',
      kind: 'installer',
      node: 'local-node',
      started_at: '2026-07-20T09:00:00.000Z',
      finished_at: '2026-07-20T09:03:00.000Z',
      status: 'succeeded',
      exit_code: 0,
      artifact_manifest: JSON.stringify([{ path: dispatchArtifact, size: 10 }]),
      verify_result: 'passed',
    }],
    readDispatchLiveStatus: () => null,
    artifactExists: path => path === dispatchArtifact,
    ...overrides,
  });
}

test('two-store read model combines Dispatch and legacy rows with active state and artifact paths', async () => {
  const result = await readModel()('demo', { limit: 20 });

  assert.equal(result.ok, true);
  assert.equal(result.mode, 'two-store');
  assert.equal(result.degraded, false);
  assert.equal(result.builds.length, 3);
  assert.deepEqual(result.sources, {
    legacy: { available: true, count: 2 },
    dispatch: { available: true, count: 1 },
    remote: { available: true, count: 0, nodes: [] },
  });

  const active = result.builds[0];
  assert.equal(active.id, 42);
  assert.equal(active.status, 'running');
  assert.equal(active.exit_code, null);
  assert.equal(active.live.running, true);
  assert.equal(active._legacyMobile, true);
  assert.equal(active.engine, 'legacy');
  assert.equal(active._pbKey, 'local:mobile:42');
  assert.equal(active.platform, 'android');
  assert.equal(active.source, 'local');
  assert.equal(active.sourceNodeId, 'local');
  assert.equal(active.sourceNodeLabel, 'This machine');
  assert.equal(active.kind, 'apk');
  assert.equal(active.artifact_path, legacyArtifact);
  assert.deepEqual(active.artifact_manifest, [{ path: legacyArtifact }]);

  const aab = result.builds.find(row => row.id === 41);
  assert.equal(aab.kind, 'aab');
  assert.equal(aab.status, 'succeeded');
  assert.equal(aab.artifactExists, true);
  assert.deepEqual(aab.artifact_manifest, [{ path: legacyBundle }]);

  const dispatch = result.builds.find(row => row.id === '9001');
  assert.equal(dispatch._pbKey, 'local:9001');
  assert.equal(dispatch.engine, 'dispatch');
  assert.equal(dispatch.sourceNodeLabel, 'This machine');
  assert.equal(dispatch.artifact_path, dispatchArtifact);
  assert.equal(dispatch.artifactExists, true);
  assert.deepEqual(dispatch.artifact_manifest, [{ path: dispatchArtifact, size: 10 }]);
});

test('legacy normalizer remains shape-compatible with the desktop ST4 adapter', () => {
  const row = normalizeLegacyMobileBuild({
    id: 7,
    target: 'android-release-apk',
    exitCode: 0,
    artifactPath: legacyArtifact,
    artifact_exists: true,
  });
  assert.deepEqual({
    id: row.id,
    target: row.target,
    platform: row.platform,
    kind: row.kind,
    source: row.source,
    sourceNodeId: row.sourceNodeId,
    sourceNodeLabel: row.sourceNodeLabel,
    status: row.status,
    exit_code: row.exit_code,
    artifact_path: row.artifact_path,
    artifactExists: row.artifactExists,
    artifact_manifest: row.artifact_manifest,
    verify_result: row.verify_result,
    engine: row.engine,
    _legacyMobile: row._legacyMobile,
    _pbKey: row._pbKey,
  }, {
    id: 7,
    target: 'android-release-apk',
    platform: 'android',
    kind: 'apk',
    source: 'local',
    sourceNodeId: 'local',
    sourceNodeLabel: 'This machine',
    status: 'succeeded',
    exit_code: 0,
    artifact_path: legacyArtifact,
    artifactExists: true,
    artifact_manifest: [{ path: legacyArtifact }],
    verify_result: 'not-run',
    engine: 'legacy',
    _legacyMobile: true,
    _pbKey: 'local:mobile:7',
  });
});

test('Dispatch normalizer does not invent local attribution and preserves an explicit failed remote target', () => {
  const unknown = normalizeDispatchBuild({ id: 81, platform: 'mac', status: 'failed' });
  assert.equal(unknown.source, 'unknown');
  assert.equal(unknown.sourceNodeId, null);
  assert.equal(unknown.sourceNodeLabel, 'Unknown node');
  assert.equal(unknown._pbKey, 'unknown:81');

  const remoteFailure = normalizeDispatchBuild({
    id: 82,
    platform: 'mac',
    status: 'failed',
    node: 'mac-node',
    source_node_id: 'windows-node',
    target_node_id: 'mac-node',
  }, {
    source: 'local',
    sourceNodeId: 'local',
    sourceNodeLabel: 'This machine',
    keyPrefix: 'local',
  });
  assert.equal(remoteFailure.status, 'failed');
  assert.equal(remoteFailure.source, 'remote');
  assert.equal(remoteFailure.sourceNodeId, 'mac-node');
  assert.equal(remoteFailure.sourceNodeLabel, 'mac-node');
  assert.equal(remoteFailure.sourceOriginNodeId, 'windows-node');
  assert.equal(remoteFailure.targetNodeId, 'mac-node');
  assert.equal(remoteFailure._pbKey, 'remote:mac-node:82');
});

test('read model falls back independently when either store is empty or unavailable', async () => {
  const legacyOnly = readModel({
    readDispatchBuilds: () => { throw new Error('dispatch database unavailable'); },
  })('demo');
  const legacyOnlyResult = await legacyOnly;
  assert.equal(legacyOnlyResult.mode, 'legacy-only');
  assert.equal(legacyOnlyResult.degraded, true);
  assert.equal(legacyOnlyResult.sources.dispatch.available, false);
  assert.match(legacyOnlyResult.sources.dispatch.error, /dispatch database unavailable/);
  assert.ok(legacyOnlyResult.builds.every(row => row._legacyMobile === true));

  const dispatchOnly = await readModel({
    readLegacyBuilds: () => { throw new Error('legacy database unavailable'); },
  })('demo');
  assert.equal(dispatchOnly.mode, 'dispatch-only');
  assert.equal(dispatchOnly.degraded, true);
  assert.equal(dispatchOnly.sources.legacy.available, false);
  assert.equal(dispatchOnly.builds.length, 1);
  assert.equal(dispatchOnly.builds[0]._pbKey, 'local:9001');

  const emptyLegacy = await readModel({
    readLegacyBuilds: () => [],
    readLegacyActiveBuild: () => null,
  })('demo');
  assert.equal(emptyLegacy.mode, 'two-store');
  assert.equal(emptyLegacy.degraded, false);
  assert.equal(emptyLegacy.sources.legacy.count, 0);
  assert.equal(emptyLegacy.builds.length, 1);

  const activeRegistryUnavailable = await readModel({
    readLegacyActiveBuild: () => { throw new Error('active registry unavailable'); },
  })('demo');
  assert.equal(activeRegistryUnavailable.mode, 'two-store');
  assert.equal(activeRegistryUnavailable.sources.legacy.available, true);
  assert.equal(activeRegistryUnavailable.builds.length, 3);
});

test('read model applies merged retention after keeping the active row', async () => {
  const result = await readModel()('demo', { limit: 2 });
  assert.equal(result.builds.length, 2);
  assert.equal(result.builds[0].status, 'running');
  assert.equal(result.retention.limit, 2);
  assert.equal(result.retention.activeRowsPinned, true);
});

test('read model includes remote Dispatch history with provenance and collision-safe keys', async () => {
  const result = await readModel({
    readLegacyBuilds: () => [{ id: 5, target: 'android-debug', status: 'succeeded' }],
    readLegacyActiveBuild: () => null,
    readDispatchBuilds: () => [{ id: 5, platform: 'android', status: 'succeeded' }],
    readRemoteBuildNodes: () => [{ nodeId: 'node-X', nodeLabel: 'Remote Mac', online: true }],
    readRemoteBuildHistory: async () => ({
      node: { nodeId: 'node-X', nodeLabel: 'Remote Mac' },
      builds: [{ id: 5, platform: 'ios', target: 'ios-release', status: 'succeeded' }],
    }),
  })('demo');

  assert.equal(result.degraded, false);
  assert.equal(result.builds.length, 3);
  assert.deepEqual(result.builds.map(row => row._pbKey).sort(), ['local:5', 'local:mobile:5', 'remote:node-X:5']);
  assert.ok(result.builds.every(row => row.engine === 'legacy' || row.engine === 'dispatch'));
  const remote = result.builds.find(row => row._pbKey === 'remote:node-X:5');
  assert.equal(remote.engine, 'dispatch');
  assert.equal(remote.source, 'remote');
  assert.equal(remote.sourceNodeId, 'node-X');
  assert.equal(remote.sourceNodeLabel, 'Remote Mac');
  assert.deepEqual(result.sources.remote, {
    available: true,
    count: 1,
    nodes: [{ nodeId: 'node-X', nodeLabel: 'Remote Mac', available: true, count: 1 }],
  });
});

test('unreachable remote nodes degrade their source without dropping reachable history', async () => {
  const result = await readModel({
    readRemoteBuildNodes: () => [
      { nodeId: 'node-ok', nodeLabel: 'Reachable Mac', online: true },
      { nodeId: 'node-down', nodeLabel: 'Unavailable Mac', online: true },
    ],
    readRemoteBuildHistory: async (nodeId) => {
      if (nodeId === 'node-down') throw new Error('build node timed out');
      return { builds: [{ id: 77, platform: 'ios', status: 'succeeded' }] };
    },
  })('demo');

  assert.equal(result.degraded, true);
  assert.equal(result.builds.some(row => row._pbKey === 'remote:node-ok:77'), true);
  const unavailable = result.sources.remote.nodes.find(node => node.nodeId === 'node-down');
  assert.deepEqual(unavailable.available, false);
  assert.match(unavailable.error, /build node timed out/);
  assert.equal(result.sources.legacy.available, true);
  assert.equal(result.sources.dispatch.available, true);
});

test('canonical history endpoint returns the shared read-model envelope', async () => {
  const expected = await readModel()('demo');
  const app = express();
  mountReleaseRoutes({
    app,
    config: { projects: { demo: { path: 'C:\\apps\\demo' } } },
    requireLocalhost: (_req, _res, next) => next(),
    readBuildHistory: (project, options) => ({ ...expected, project, requestedLimit: options.limit }),
  });
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release/builds/demo/history?limit=8`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.project, 'demo');
    assert.equal(body.requestedLimit, '8');
    assert.equal(body.builds.length, 3);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('legacy route telemetry emits on a hit and cannot alter the response', async () => {
  const events = [];
  const telemetry = createLegacyMobileBuildRouteTelemetry({
    now: () => 'fixed-observation',
    record: event => events.push(event),
  });
  const app = express();
  app.get('/api/projects/:slug/mobile-builds', telemetry('/api/projects/:slug/mobile-builds'), (_req, res) => {
    res.status(207).json({ builds: [{ id: 1 }], unchanged: true });
  });
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/demo/mobile-builds`, {
      headers: { 'x-orbit-client': 'acceptance-test' },
    });
    assert.equal(response.status, 207);
    assert.deepEqual(await response.json(), { builds: [{ id: 1 }], unchanged: true });
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      schemaVersion: 1,
      observedAt: 'fixed-observation',
      route: '/api/projects/:slug/mobile-builds',
      method: 'GET',
      project: 'demo',
      client: 'acceptance-test',
      userAgent: 'node',
      referer: null,
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }

  const nextCalls = [];
  const failingTelemetry = createLegacyMobileBuildRouteTelemetry({ record: () => { throw new Error('disk full'); } });
  failingTelemetry('/api/builds/:projectSlug/history')({ method: 'GET', params: { projectSlug: 'demo' }, headers: {} }, {}, () => nextCalls.push(true));
  assert.deepEqual(nextCalls, [true]);
});

test('all retained local legacy route registrations include telemetry middleware', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const route of [
    '/api/projects/:slug/mobile-build',
    '/api/projects/:slug/mobile-build/:id/stream',
    '/api/projects/:slug/mobile-build/:id/cancel',
    '/api/projects/:slug/mobile-builds',
    '/api/builds/:projectSlug/history',
    '/api/builds/start',
    '/api/builds/cancel/:id',
    '/api/projects/:slug/ship',
  ]) {
    const routeIndex = server.indexOf(`'${route}'`);
    assert.ok(routeIndex >= 0, `missing route ${route}`);
    assert.ok(
      server.slice(routeIndex, routeIndex + 500).includes(`legacyMobileBuildRouteTelemetry('${route}')`),
      `route ${route} must record legacy usage`,
    );
  }
});
