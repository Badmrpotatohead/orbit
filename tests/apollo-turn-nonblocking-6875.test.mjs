import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createStatusProjection } from '../src/status-projection.js';
import { status as orbitStatus } from '../src/apollo/bindings/read.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('Apollo status uses the last dashboard snapshot while a refresh runs in the background', async () => {
  let builds = 0;
  const projection = createStatusProjection({
    buildSnapshot: async () => ({ body: JSON.stringify([{ slug: 'orbit' }]), semanticKey: 'orbit' }),
    seed: 1,
  });
  await projection.getPayload();
  projection.bump('queue');
  const payload = await projection.getPayload({ allowStale: true });
  assert.equal(payload.body, JSON.stringify([{ slug: 'orbit' }]));
  builds = projection.diagnostics().rebuilds;
  assert.equal(builds, 2, 'stale read schedules one background rebuild without awaiting it');
});

test('warm orbit.status binding returns the dashboard cache within 300ms', async () => {
  const started = performance.now();
  const result = await orbitStatus({
    projects: {
      orbit: { path: root, completion_log: 'COMPLETION_LOG.md' },
    },
    _helpers: {
      getCachedStatus: async (slug) => ({ slug, project: 'Orbit', path: root, code_status: 'idle' }),
    },
  }, { projectSlug: 'orbit' });
  const durationMs = performance.now() - started;
  assert.equal(result.status, 'ok');
  assert.ok(durationMs < 300, `warm orbit.status binding took ${durationMs.toFixed(2)}ms`);
  console.info(`warm orbit.status binding durationMs=${durationMs.toFixed(2)}`);
});

test('POST /prompt/:project enqueue path has no synchronous subprocess fallback', () => {
  const routeSource = readFileSync(join(root, 'src', 'routes', 'queue.js'), 'utf8');
  const serverSource = readFileSync(join(root, 'src', 'server.js'), 'utf8');
  const floorSource = readFileSync(join(root, 'src', 'prompt-number-repo-floor.js'), 'utf8');
  const routeStart = routeSource.indexOf("app.post('/prompt/:project'");
  const routeEnd = routeSource.indexOf('\n  });', routeStart);
  const serverRouteStart = serverSource.indexOf("app.post('/prompt/:project'");
  const serverRouteEnd = serverSource.indexOf('\n  });', serverRouteStart);
  const floorStart = floorSource.indexOf('function defaultReadGitSubjects');
  const floorEnd = floorSource.indexOf('\nfunction authorityGitFailure', floorStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart && serverRouteStart >= 0 && serverRouteEnd > serverRouteStart);
  assert.ok(floorStart >= 0 && floorEnd > floorStart);
  assert.match(routeSource.slice(routeStart, routeEnd), /await queuePromptWithAtomicNumber\(/);
  assert.doesNotMatch(routeSource.slice(routeStart, routeEnd), /\b(?:spawnSync|execSync|execFileSync)\b/);
  assert.match(serverSource.slice(serverRouteStart, serverRouteEnd), /await queuePromptWithReviewPolicy\(/);
  assert.doesNotMatch(serverSource.slice(serverRouteStart, serverRouteEnd), /\b(?:spawnSync|execSync|execFileSync)\b/);
  assert.doesNotMatch(floorSource.slice(floorStart, floorEnd), /\b(?:spawnSync|execSync|execFileSync)\b/);
});
