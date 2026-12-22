import test from 'node:test';
import assert from 'node:assert/strict';

import { createSettlementTimer, nullSettlementTimer, SETTLEMENT_PHASES } from '../src/settlement-timing.js';

function fakeClock(start = 1_000) {
  let value = start;
  return {
    now: () => value,
    advance(ms) { value += ms; },
  };
}

function stubTimers() {
  const scheduled = [];
  return {
    scheduled,
    setTimer(fn, ms) { const handle = { fn, ms, cleared: false, unref() { return handle; } }; scheduled.push(handle); return handle; },
    clearTimer(handle) { if (handle) handle.cleared = true; },
  };
}

test('emits one line carrying every settlement phase and a total', () => {
  const clock = fakeClock();
  const timers = stubTimers();
  const lines = [];
  const timer = createSettlementTimer({
    queueRowId: 1234,
    promptNumber: 6067,
    project: 'orbit',
    log: line => lines.push(line),
    now: clock.now,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  timer.record('evidence-gate', 41);
  timer.record('commit-verification', 812);
  timer.record('integration', 2310);
  timer.record('slot-return', 2);
  timer.record('log-write', 1180);
  clock.advance(4602);
  timer.finish('settled');

  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    '[settlement-timing] q1234 #6067 project=orbit evidence-gate=41 commit-verification=812 '
      + 'integration=2310 slot-return=2 log-write=1180 total=4602 reason=settled',
  );
  for (const phase of SETTLEMENT_PHASES) assert.match(lines[0], new RegExp(`\\b${phase}=`));
});

test('a phase entered twice reports its total cost, not only the last slice', () => {
  const clock = fakeClock();
  const timers = stubTimers();
  const timer = createSettlementTimer({ queueRowId: 7, now: clock.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });
  timer.record('commit-verification', 300);
  timer.record('commit-verification', 450);
  assert.equal(timer.snapshot()['commit-verification'], 750);
});

test('phase() measures around the call and passes result and rejection through', async () => {
  const clock = fakeClock();
  const timers = stubTimers();
  const timer = createSettlementTimer({ queueRowId: 8, now: clock.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer });

  const value = await timer.phase('integration', async () => { clock.advance(120); return 'integrated'; });
  assert.equal(value, 'integrated');

  await assert.rejects(
    () => timer.phase('log-write', async () => { clock.advance(30); throw new Error('append failed'); }),
    /append failed/,
  );

  const snapshot = timer.snapshot();
  assert.equal(snapshot.integration, 120);
  // A phase that threw still cost the operator that time, so it is still counted.
  assert.equal(snapshot['log-write'], 30);
});

test('finish is idempotent so the backstop can never double-emit', () => {
  const clock = fakeClock();
  const timers = stubTimers();
  const lines = [];
  const timer = createSettlementTimer({
    queueRowId: 9, log: line => lines.push(line), now: clock.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });

  const first = timer.finish('settled');
  const second = timer.finish('early-exit');
  assert.equal(first, second);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /reason=settled$/);
  assert.equal(timers.scheduled[0].cleared, true);
});

test('a settlement that never calls finish still emits via the backstop', () => {
  const clock = fakeClock();
  const timers = stubTimers();
  const lines = [];
  createSettlementTimer({
    queueRowId: 10, log: line => lines.push(line), now: clock.now, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
  });

  assert.equal(lines.length, 0);
  timers.scheduled[0].fn();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /reason=backstop$/);
});

test('a logger that throws never breaks the settlement it is measuring', () => {
  const timers = stubTimers();
  const timer = createSettlementTimer({
    queueRowId: 11,
    log: () => { throw new Error('log sink down'); },
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  assert.doesNotThrow(() => timer.finish('settled'));
});

test('the null timer keeps the same shape so call sites need no null checks', async () => {
  const timer = nullSettlementTimer();
  assert.equal(await timer.phase('integration', async () => 'value'), 'value');
  assert.equal(timer.phaseSync('slot-return', () => 'sync'), 'sync');
  assert.equal(timer.finish('settled'), null);
  assert.deepEqual(Object.keys(timer.snapshot()).sort(), [...SETTLEMENT_PHASES].sort());
});
