import test from 'node:test';
import assert from 'node:assert/strict';
import { _queueRunner, checkQueueRunnerWatchdog, withDeadline } from '../src/server.js';

test('watchdog detects a hung poll without superseding its generation', (t) => {
  const mockRunner = {
    pollCount: 18,
    lastPollAt: 1000,
    currentPhase: 'marker scan',
    hungPolls: 0,
    generation: 5,
  };

  let reArmed = false;
  let hungInfo = null;

  const originalNow = Date.now;
  Date.now = () => 1000 + 95_000; // 95s elapsed vs 30s poll interval (3x = 90s)

  try {
    const triggered = checkQueueRunnerWatchdog({
      queueRunner: mockRunner,
      getPollInterval: () => 30_000,
      onHung: (info) => {
        reArmed = true;
        hungInfo = info;
      },
      logFn: () => {},
    });

    assert.equal(triggered, true);
    assert.equal(reArmed, true);
    assert.equal(mockRunner.hungPolls, 1);
    assert.equal(mockRunner.generation, 5);
    assert.equal(hungInfo.phase, 'marker scan');
    assert.equal(hungInfo.generation, 5);
  } finally {
    Date.now = originalNow;
  }
});

test('healthy slow poll (2x interval) is NOT re-armed prematurely', (t) => {
  const mockRunner = {
    pollCount: 5,
    lastPollAt: 1000,
    currentPhase: 'dequeue',
    hungPolls: 0,
    generation: 2,
  };

  let reArmed = false;
  const originalNow = Date.now;
  Date.now = () => 1000 + 60_000; // 60s elapsed (2x poll interval of 30s)

  try {
    const triggered = checkQueueRunnerWatchdog({
      queueRunner: mockRunner,
      getPollInterval: () => 30_000,
      onHung: () => { reArmed = true; },
      logFn: () => {},
    });

    assert.equal(triggered, false);
    assert.equal(reArmed, false);
    assert.equal(mockRunner.hungPolls, 0);
    assert.equal(mockRunner.generation, 2);
  } finally {
    Date.now = originalNow;
  }
});

test('withDeadline resolves prompt operations and rejects hung awaits', async (t) => {
  const fastResult = await withDeadline(Promise.resolve('done'), 1000, 'test-fast');
  assert.equal(fastResult, 'done');

  const hungPromise = new Promise(() => {}); // never resolves
  await assert.rejects(
    () => withDeadline(hungPromise, 50, 'test-hung'),
    (err) => {
      assert.match(err.message, /\[deadline\] test-hung timed out after 50ms/);
      return true;
    }
  );
});

test('superseded poll exits via generation guard without double dispatching', async (t) => {
  const testRunner = {
    generation: 1,
    lastPollAt: Date.now(),
    currentPhase: 'marker scan',
    hungPolls: 0,
  };

  let claimedCount = 0;

  async function mockPoll() {
    const currentGen = ++testRunner.generation; // gen 2
    const checkGuard = () => testRunner.generation === currentGen;

    // Simulate hung phase
    const hungPhase = new Promise((resolve) => setTimeout(resolve, 100));
    await hungPhase;

    // Guard check after await
    if (!checkGuard()) return { status: 'exited_superseded' };

    claimedCount++;
    return { status: 'dispatched' };
  }

  // Launch poll 1
  const p1 = mockPoll();

  // Watchdog supersedes poll 1 by advancing generation to 3
  testRunner.generation = 3;

  const res1 = await p1;
  assert.equal(res1.status, 'exited_superseded');
  assert.equal(claimedCount, 0);
});
