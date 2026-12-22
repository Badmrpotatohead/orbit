import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('startup worktree sweep is armed only after readiness and queue recovery completes without it', () => {
  const recoveryStart = server.indexOf('const _queueRecoveryT0 = Date.now()');
  const recoveryEnd = server.indexOf('queue-recovery completed in', recoveryStart);
  const ready = server.indexOf("_bootPhase.name = 'ready'");
  const startupTimer = server.indexOf('const _isoStartupSweepTimer = setTimeout', ready);

  assert.ok(recoveryStart >= 0 && recoveryEnd > recoveryStart);
  assert.ok(ready > recoveryEnd, 'full-app readiness follows queue recovery');
  assert.ok(startupTimer > ready, 'startup sweep is armed after full-app readiness');
  assert.doesNotMatch(server.slice(recoveryStart, recoveryEnd), /_runIsolationSweep\('startup'\)/);
  assert.doesNotMatch(server.slice(recoveryStart, recoveryEnd), /_isoSweepTimer\s*=\s*setInterval/);
  assert.match(server.slice(startupTimer, startupTimer + 240), /_runIsolationSweep\('startup'\)/);
});

test('startup and hourly sweeps share error containment and a non-overlap guard', () => {
  const runnerStart = server.indexOf('let _isoSweepInFlight = null');
  const runnerEnd = server.indexOf('// Phase 2 startup repair', runnerStart);
  const runner = server.slice(runnerStart, runnerEnd);
  const timerStart = server.indexOf('const _isoStartupSweepTimer = setTimeout');
  const timerBlock = server.slice(timerStart, timerStart + 520);

  assert.match(runner, /if \(_isoSweepInFlight\)/);
  assert.match(runner, /_isoSweepInFlight = sweepPromise/);
  assert.match(runner, /sweep failed \(non-fatal\)/);
  assert.match(runner, /queue-recovery isolation sweep completed in/);
  assert.match(timerBlock, /_runIsolationSweep\('startup'\)/);
  assert.match(timerBlock, /_runIsolationSweep\('hourly'\)/);
  assert.match(timerBlock, /15_000/);
});
