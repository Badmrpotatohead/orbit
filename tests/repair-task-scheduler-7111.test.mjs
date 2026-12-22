import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { BootReadinessGate } from '../src/boot-readiness-gate.js';
import { createBoundedRepairTaskScheduler } from '../src/startup-resilience.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeClock() {
  let now = 0;
  const timers = [];
  return {
    now: () => now,
    setTimer(callback, delayMs) {
      const timer = { callback, at: now + delayMs, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer(timer) { timer.cleared = true; },
    async advance(ms) {
      now += ms;
      let due;
      do {
        due = timers.filter(item => !item.cleared && item.at <= now);
        for (const timer of due) {
          timer.cleared = true;
          timer.callback();
        }
        await flush();
      } while (timers.some(item => !item.cleared && item.at <= now));
    },
  };
}

test('repair tasks run by their maximum delay while the dashboard gate stays closed', async () => {
  const clock = fakeClock();
  const gate = new BootReadinessGate({
    bootId: 'never-navigates',
    capMs: 60_000,
    now: clock.now,
    setTimeoutFn: clock.setTimer,
    clearTimeoutFn: clock.clearTimer,
  });
  const logs = [];
  const runs = [];
  const scheduler = createBoundedRepairTaskScheduler({
    getHealth: () => ({ status: 'degraded' }),
    log: line => logs.push(line),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  const stranded = scheduler.schedule('stranded publication recovery', async () => {
    runs.push('stranded publication recovery');
  }, {
    initialDelayMs: 10,
    retryDelayMs: 30,
    maxDelayMs: 100,
  });
  const backlog = scheduler.schedule('git push-backlog sweep', async () => {
    runs.push('git push-backlog sweep');
  }, {
    initialDelayMs: 20,
    retryDelayMs: 30,
    maxDelayMs: 100,
  });

  await clock.advance(99);
  assert.deepEqual(runs, []);
  assert.equal(gate.opened, false);

  await clock.advance(1);
  await Promise.all([stranded, backlog]);
  assert.deepEqual(runs.sort(), ['git push-backlog sweep', 'stranded publication recovery']);
  assert.equal(gate.opened, false, 'repair scheduling must not open or await the dashboard gate');
  assert.match(logs.join('\n'), /"event":"deferred"/);
  assert.match(logs.join('\n'), /"task":"stranded publication recovery","event":"ran","timestamp":"1970-01-01T00:00:00\.100Z"/);
  assert.match(logs.join('\n'), /"task":"git push-backlog sweep","event":"ran","timestamp":"1970-01-01T00:00:00\.100Z"/);
  assert.equal(scheduler.snapshot()['stranded publication recovery'].lastCompletedAt, '1970-01-01T00:00:00.100Z');
  assert.equal(scheduler.snapshot()['git push-backlog sweep'].lastCompletedAt, '1970-01-01T00:00:00.100Z');
});

test('the real recovery tasks use the independent scheduler and publish health state', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  for (const label of ['stranded publication recovery', 'git push-backlog sweep']) {
    const labelAt = server.indexOf(`'${label}'`);
    const callAt = server.lastIndexOf('runIndependentRepairTask(', labelAt);
    assert.notEqual(callAt, -1, `${label} must use the repair scheduler`);
    const block = server.slice(callAt, server.indexOf('\n  );', labelAt) + 5);
    assert.doesNotMatch(block, /_dashboardReadyPromise|_bootReadinessGate/);
    assert.match(block, /maxDelayMs:/);
  }
  assert.match(server, /repairTasks: _repairTaskScheduler\.snapshot\(\)/);
});
