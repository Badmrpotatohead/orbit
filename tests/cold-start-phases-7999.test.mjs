import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { waitForStartupOnlineWithRetry } from '../electron/startup-online-retry.js';
import {
  coldStartPhaseSumHundredths,
  createColdStartPhaseClock,
} from '../src/cold-start-phases.js';
import { formatJourneyPerfReport } from '../scripts/journey-perf-summary.mjs';

function sumHundredths(phases, mainProcessMs) {
  return coldStartPhaseSumHundredths(phases) === Math.round(mainProcessMs * 100);
}

test('nested waits are exclusive and a shortfall is unaccounted', () => {
  let now = 0;
  const clock = createColdStartPhaseClock({ now: () => now });
  clock.note('module_loading', 10);
  now = 25;
  clock.begin('server_online_wait', 'poll');
  now = 40;
  clock.begin('server_online_retry_sleep', 'sleep');
  now = 45;
  clock.end('server_online_retry_sleep');
  now = 60;
  clock.end('server_online_wait');
  assert.equal(clock.carve('server_online_wait', 'db_open_migrations', 8), true);
  assert.equal(clock.carve('server_online_wait', 'db_open_migrations', 100), false);

  const finished = clock.finish(100);
  assert.equal(finished.phases.module_loading, 10);
  assert.equal(finished.phases.server_online_retry_sleep, 5);
  assert.equal(finished.phases.server_online_wait, 22);
  assert.equal(finished.phases.db_open_migrations, 8);
  assert.equal(finished.phases.unaccounted, 55);
  assert.equal(finished.phaseKinds.server_online_wait, 'poll');
  assert.equal(finished.phaseKinds.server_online_retry_sleep, 'sleep');
  assert.equal(sumHundredths(finished.phases, 100), true);
});

test('finish clips an open phase at mainProcessMs', () => {
  let now = 0;
  const clock = createColdStartPhaseClock({ now: () => now });
  clock.begin('electron_cache_clear', 'timeout');
  now = 50;
  const finished = clock.finish(40);
  assert.equal(finished.phases.electron_cache_clear, 40);
  assert.equal(finished.phases.unaccounted, undefined);
  assert.equal(finished.phaseKinds.electron_cache_clear, 'timeout');
  assert.equal(sumHundredths(finished.phases, 40), true);
  clock.begin('mcp_proxy_start');
  now = 80;
  clock.end('mcp_proxy_start');
  assert.equal(clock.finish(40).phases.mcp_proxy_start, undefined);
});

test('startup online retry reports the wait and the retry sleep separately', async () => {
  let now = 0;
  const clock = createColdStartPhaseClock({ now: () => now });
  const outcomes = [false, true];
  const result = await waitForStartupOnlineWithRetry({
    graceMs: 90_000,
    retryDelayMs: 5_000,
    waitForOnline: async () => {
      now += 30;
      return outcomes.shift();
    },
    getDiagnostics: () => '',
    log: () => {},
    setTimer: (resolve) => {
      now += 5;
      queueMicrotask(resolve);
    },
    phaseClock: clock,
  });
  assert.deepEqual(result, { ready: true, retryCount: 1 });
  const finished = clock.finish(now);
  assert.equal(finished.phases.server_online_wait, 60);
  assert.equal(finished.phases.server_online_retry_sleep, 5);
  assert.equal(finished.phaseKinds.server_online_wait, 'poll');
  assert.equal(finished.phaseKinds.server_online_retry_sleep, 'sleep');
  assert.equal(sumHundredths(finished.phases, now), true);
});

test('journey summary prints cold-start phases slowest first and flags waits', () => {
  const report = formatJourneyPerfReport([
    {
      journey: 'cold_start',
      totalMs: 100,
      clientMs: 40,
      serverIpcMs: 60,
      mainProcessMs: 70,
      rendererMs: 30,
      phases: { vault_read: 10, server_online_wait: 40, unaccounted: 20 },
      phaseKinds: { server_online_wait: 'poll' },
    },
    {
      journey: 'cold_start',
      totalMs: 80,
      clientMs: 30,
      serverIpcMs: 50,
      mainProcessMs: 50,
      rendererMs: 30,
      phases: { vault_read: 30, server_online_wait: 20 },
    },
  ]);
  const waitAt = report.indexOf('server_online_wait [poll]');
  const vaultAt = report.indexOf('vault_read:');
  assert.ok(waitAt > 0 && vaultAt > waitAt);
  assert.match(report, /server_online_wait \[poll\]: p50 20\.0 ms, p75 40\.0 ms/);
  assert.match(report, /vault_read: p50 10\.0 ms, p75 30\.0 ms/);
  const empty = formatJourneyPerfReport([{
    journey: 'cold_start', totalMs: 1, clientMs: 1, serverIpcMs: 0, mainProcessMs: 1, rendererMs: 0,
  }]);
  assert.match(empty, /phases: no phase samples/);
});

test('main process names the cold-start phases and keeps the adopt anchor', () => {
  const main = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');
  const retry = readFileSync(join(process.cwd(), 'electron', 'startup-online-retry.js'), 'utf8');
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  assert.match(main, /const startupAdopted = await adoptIfRunning\(\)/);
  assert.match(main, /waitForStartupOnlineWithRetry\(\{/);
  assert.match(main, /phaseClock: _coldStartPhases/);
  assert.match(main, /_coldStartPhases\.finish\(_mainToDashboardLoadMs\)/);
  assert.match(main, /phases: _coldStartPhaseRecord\?\.phases/);
  for (const name of [
    'module_loading',
    'config_read',
    'vault_read',
    'window_creation',
    'server_start',
    'server_adopt_health_probe',
    'server_online_wait',
    'port_reclaim_sleep',
    'db_open_migrations',
    'electron_cache_clear',
    'mcp_proxy_start',
    'relay_subdomain_poll',
    'relay_subdomain_retry_sleep',
  ]) {
    assert.match(main, new RegExp(name));
  }
  assert.match(retry, /server_online_retry_sleep/);
  assert.match(server, /recordMeasurement\('db_open_migrations'/);
  assert.match(main, /phases_largest_first=/);
});
