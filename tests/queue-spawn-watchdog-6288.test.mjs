import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearHeavyOpsByLabel,
  getCurrentHeavyOp,
  resetHeavyOpBreadcrumbsForTest,
  setHeavyOp,
} from '../src/heavy-op-breadcrumb.js';
import { buildNeedsYouEntries } from '../src/needs-you.js';
import { createQueueSpawnWatchdog } from '../src/queue-spawn-watchdog.js';

const never = () => new Promise(() => {});

test('Simulate a spawnClaudeCode that never settles; the in-flight flag clears within the bounded interval and a subsequent tick spawns', async () => {
  let calls = 0;
  let finallyCalls = 0;
  const watchdog = createQueueSpawnWatchdog({
    spawn: () => (++calls === 1 ? never() : Promise.resolve({ launched: true })),
    spawnTimeoutMs: 20,
    onFinally: () => { finallyCalls += 1; },
  });

  const hung = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  assert.equal(hung.started, true);
  await hung.promise;
  assert.equal(watchdog.hasInFlight('orbit'), false);
  assert.equal(finallyCalls, 1, 'the bounded promise finalizer ran on timeout');

  const retry = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  assert.equal(retry.started, true);
  await retry.promise;
  assert.equal(calls, 2);
  assert.equal(finallyCalls, 2);
});

test("Assert a hung spawn's heavy-op registration is released without waiting 600s", async (t) => {
  resetHeavyOpBreadcrumbsForTest();
  t.after(() => resetHeavyOpBreadcrumbsForTest());
  const label = 'agent-spawn:orbit:watchdog';
  const startedAt = Date.now();
  const watchdog = createQueueSpawnWatchdog({
    spawn: () => {
      setHeavyOp(label);
      return never();
    },
    releaseHeavyOp: () => clearHeavyOpsByLabel(label),
    spawnTimeoutMs: 20,
  });

  const hung = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  await Promise.resolve();
  assert.equal(getCurrentHeavyOp()?.label, label);
  await hung.promise;
  assert.equal(getCurrentHeavyOp(), null);
  assert.ok(Date.now() - startedAt < 600, 'release is operation-bound, not the 600s stale sweep');
});

test('Assert a skipped tick logs with the age of the held flag', async () => {
  let clock = 1_000;
  const logs = [];
  const watchdog = createQueueSpawnWatchdog({
    spawn: never,
    now: () => clock,
    log: line => logs.push(line),
    skipLogIntervalMs: 10,
    spawnTimeoutMs: 25,
  });

  const hung = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  clock += 11;
  const skipped = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  assert.equal(skipped.reason, 'in_flight');
  assert.match(logs.join('\n'), /skipped: watchdog spawn already in flight for 11ms/);
  await hung.promise;
});

test('Assert a genuinely degraded loop (stall over the gate threshold) still defers', () => {
  let calls = 0;
  const logs = [];
  const watchdog = createQueueSpawnWatchdog({
    spawn: () => { calls += 1; },
    getHealth: () => ({ status: 'degraded', lastStall: { durationMs: 1_200 } }),
    log: line => logs.push(line),
  });

  assert.equal(watchdog.deferIfDegraded('watchdog'), true);
  assert.equal(calls, 0);
  assert.match(logs[0], /event loop degraded.*deferring re-spawn/);
});

test('End to end: free slots plus approved pending prompts plus a hung previous spawn causes a prompt to run without restart or operator action', async () => {
  let clock = Date.parse('2026-08-12T18:00:00.000Z');
  let calls = 0;
  let liveProcess = false;
  const watchdog = createQueueSpawnWatchdog({
    spawn: () => {
      calls += 1;
      if (calls === 1) return never();
      liveProcess = true;
      return Promise.resolve({ launched: true });
    },
    getQueueState: () => ({ pendingCount: 4, freeSlots: 2 }),
    getLiveness: () => ({ liveProcess, activeRow: liveProcess }),
    now: () => clock,
    spawnTimeoutMs: 20,
    invariantAfterMs: 30,
  });

  const hung = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  clock += 31;
  watchdog.observe('orbit');
  const [warning] = watchdog.getOperatorWarnings();
  const [needsYouWarning] = buildNeedsYouEntries({ operatorWarnings: [warning] });
  assert.ok(needsYouWarning, 'the invariant is admitted to Needs You');
  clock += 1_000;
  const [refreshedWarning] = buildNeedsYouEntries({ operatorWarnings: watchdog.getOperatorWarnings() });
  assert.equal(refreshedWarning.dismissalKey, needsYouWarning.dismissalKey, 'elapsed-time updates retain one dismissible identity');

  await hung.promise;
  assert.equal(watchdog.hasInFlight('orbit'), false);
  const retry = watchdog.attempt({ slug: 'orbit', source: 'watchdog' });
  await retry.promise;
  assert.equal(liveProcess, true);
  assert.equal(calls, 2);
  watchdog.observe('orbit');
  assert.deepEqual(watchdog.getOperatorWarnings(), [], 'live launch clears the operator warning');
});
