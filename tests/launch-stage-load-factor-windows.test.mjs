// The launch-stage load widener has never once fired on Windows.
//
// `systemLoadFactor` widens pre-registration launch budgets while the machine
// is busy. Its own comment block records why it exists: on 2026-07-25 BLC #1024
// failed launch five consecutive times on `repository_snapshot` at 6000ms while
// that snapshot measured 18ms unloaded — the host was simply saturated by
// concurrent runs.
//
// It reads `os.loadavg()`. On Windows that is documented to always return
// [0, 0, 0], and the guard `if (load <= 0) return 1` turns the widener off
// permanently. Measured on ChrisPC (24 cores) during parity round 1,
// 2026-08-29: fourteen concurrent Codex agents, CPU pinned at 94%, and
// `systemLoadFactor()` returned exactly 1 while the same function returns 3 for
// a saturated POSIX host. Six launches timed out at `session_bootstrap` after
// 6000ms before process registration and the round lost ~24 minutes of wall
// clock to retries that a working widener would have prevented.
//
// Section 1.1 counts that as an Orbit-injected failure: a prompt that a bare
// terminal launches fine fails here only because nineteen others are starting.
// The fix reads a load signal the platform ACTUALLY reports — cumulative CPU
// ticks from os.cpus(), which Windows populates — and leaves the POSIX
// loadavg path exactly as it was.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LAUNCH_STAGE_MAX_LOAD_MULTIPLIER,
  cpuUtilizationLoadFactor,
  resolveLaunchStageTimeoutMs,
  systemLoadFactor,
} from '../src/launch-stage-deadline.js';

// A busy sample: `busy` of every core's ticks are non-idle between two reads.
const cpuSample = (cores, idleTicks, busyTicks) => Array.from({ length: cores }, () => ({
  times: { user: busyTicks, nice: 0, sys: 0, idle: idleTicks, irq: 0 },
}));

test('an unreported load average no longer disables the widener when the CPUs are busy', () => {
  // Exactly the Windows shape: loadavg is all zeros, but the CPU ticks show a
  // machine that went from idle to almost entirely busy.
  const previous = cpuSample(24, 1_000, 1_000);
  const current = cpuSample(24, 1_060, 1_940); // 60 idle ticks of 940 elapsed ≈ 94% busy

  const factor = systemLoadFactor({
    loadavg: [0, 0, 0],
    cpuCount: 24,
    cpuSamples: { previous, current },
  });

  assert.ok(factor > 1, `the widener stayed off on a 94%-busy host (factor ${factor})`);
  assert.ok(
    factor <= LAUNCH_STAGE_MAX_LOAD_MULTIPLIER,
    `factor ${factor} exceeded the documented ceiling`,
  );
});

test('the 6s session_bootstrap budget actually widens on a saturated host', () => {
  const previous = cpuSample(24, 1_000, 1_000);
  const current = cpuSample(24, 1_060, 1_940);
  const loadFactor = systemLoadFactor({ loadavg: [0, 0, 0], cpuCount: 24, cpuSamples: { previous, current } });

  const widened = resolveLaunchStageTimeoutMs('session_bootstrap', { attempt: 0, loadFactor });
  assert.ok(
    widened > 6_000,
    `session_bootstrap stayed at its idle budget (${widened}ms) on a saturated host`,
  );
});

test('an idle machine still gets no widening', () => {
  const previous = cpuSample(8, 1_000, 1_000);
  const current = cpuSample(8, 1_900, 1_100); // 900 idle of 1000 elapsed = 10% busy
  assert.equal(systemLoadFactor({ loadavg: [0, 0, 0], cpuCount: 8, cpuSamples: { previous, current } }), 1);
});

test('a real POSIX load average still wins and behaves exactly as before', () => {
  assert.equal(systemLoadFactor({ loadavg: [64], cpuCount: 16 }), 3);
  assert.equal(systemLoadFactor({ loadavg: [8], cpuCount: 16 }), 1);
  assert.equal(systemLoadFactor({ loadavg: [24], cpuCount: 16 }), 1.5);
});

test('cpuUtilizationLoadFactor refuses to guess without two real samples', () => {
  assert.equal(cpuUtilizationLoadFactor({ previous: null, current: cpuSample(4, 1, 1) }), 1);
  assert.equal(cpuUtilizationLoadFactor({ previous: cpuSample(4, 1, 1), current: null }), 1);
  // Identical samples mean no elapsed ticks to divide by — never NaN, never widen.
  const same = cpuSample(4, 500, 500);
  assert.equal(cpuUtilizationLoadFactor({ previous: same, current: same }), 1);
});

test('the factor is always a finite number at or above 1', () => {
  for (const args of [
    { loadavg: [0, 0, 0], cpuCount: 0 },
    { loadavg: null, cpuCount: null },
    { loadavg: [Number.NaN], cpuCount: 24 },
    { loadavg: [0, 0, 0], cpuCount: 24, cpuSamples: { previous: [], current: [] } },
  ]) {
    const factor = systemLoadFactor(args);
    assert.ok(Number.isFinite(factor) && factor >= 1, `bad factor ${factor} for ${JSON.stringify(args)}`);
  }
});
