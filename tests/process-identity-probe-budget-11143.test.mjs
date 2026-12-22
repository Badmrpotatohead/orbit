// q11143 candidate (2) — the process-identity probe budget must widen under load.
//
// `src/process-identity-windows.js` and `src/process-identity-posix.js` both
// hard-coded `timeoutMs = 5_000`. That is a fixed wall-clock budget on a machine
// whose speed is not fixed. Parity round 4 ran 13 concurrent agents with the CPU
// pinned; a WMI/CIM inspection exceeding 5s there is entirely ordinary, and every
// one of those timeouts returned UNKNOWN — "I could not tell you whether this
// process is alive" — for a process that was demonstrably alive.
//
// Closing the `incident` door (the previous commit) removed the PERMANENT damage:
// an unanswered probe no longer makes a runner unkillable forever. It did not
// remove the cost. Each timeout still burns a full retry interval, and q11143
// burned nine of them across 37 minutes.
//
// This is the same defect class as 640e57425, where the launch-stage widener had
// never once fired on Windows because os.loadavg() reports [0,0,0] there. That
// fix left behind `systemLoadFactor()`, which now measures real CPU utilization
// on Windows and loadavg on POSIX. The probe budget should use it rather than
// grow a second, differently-wrong load signal — and reuse the same ceiling, so
// the two budgets cannot drift apart.
//
// macOS matters here as much as Windows: the darwin probe spawns `ps -p <pid>`,
// and a process spawn on a saturated Mac is exactly the thing that blows a fixed
// 5s budget. The resolver therefore lives in the shared authority, above the
// platform split, so both inspectors get the same widened value.
//
// WHAT MUST NOT CHANGE: no evidence must never widen anything (an idle host, an
// unreadable load signal, and a caller's explicit budget all stay exactly as they
// were), and the widened budget must never exceed the shared ceiling.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
  resolveProcessIdentityProbeTimeoutMs,
  processStartIdentityAsync,
  _resetProcessIdentityCacheForTests,
} from '../src/process-identity-authority.js';
import { LAUNCH_STAGE_MAX_LOAD_MULTIPLIER } from '../src/launch-stage-deadline.js';

// A platform module stand-in that records the options the authority handed it.
// The point of asserting through this rather than through the resolver alone:
// a resolver that computes the right number and is never wired into the probe
// would pass a resolver-only test while changing nothing in production.
function capturingModule(sink) {
  return {
    inspectWindowsProcessStart: async (pid, options) => {
      sink.push({ pid, timeoutMs: options?.timeoutMs });
      return { ok: true, startedAt: '2026-08-29T08:13:24Z' };
    },
    inspectPosixProcessStart: async (pid, options) => {
      sink.push({ pid, timeoutMs: options?.timeoutMs });
      return { ok: true, startedAt: 'Fri Aug 29 08:13:24 2026' };
    },
  };
}

// Two os.cpus()-shaped samples with a known busy ratio BETWEEN them, so the
// Windows utilization path can be driven deterministically. The baseline must
// carry real accumulated ticks: an all-zero first reading is correctly treated
// as "no reading" by the widener, and building one here would have made this
// test pass for the wrong reason.
function cpuSamplesWithBusyRatio(busyRatio, { cores = 4, elapsedPerCore = 100_000 } = {}) {
  const idleDelta = Math.round(elapsedPerCore * (1 - busyRatio));
  const busyDelta = elapsedPerCore - idleDelta;
  const baselineUser = 1_000_000;
  const baselineIdle = 1_000_000;
  const previous = Array.from({ length: cores }, () => ({
    times: { user: baselineUser, nice: 0, sys: 0, idle: baselineIdle, irq: 0 },
  }));
  const current = Array.from({ length: cores }, () => ({
    times: { user: baselineUser + busyDelta, nice: 0, sys: 0, idle: baselineIdle + idleDelta, irq: 0 },
  }));
  return { previous, current };
}

describe('q11143 (2) — the identity probe budget widens under load', () => {
  it('an idle host gets exactly the base budget — no evidence never widens', () => {
    assert.equal(
      resolveProcessIdentityProbeTimeoutMs({ loadFactor: 1 }),
      PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
    );
    // An unusable load signal is also "no evidence", not "widen a little".
    for (const useless of [0, -1, NaN, null]) {
      assert.equal(
        resolveProcessIdentityProbeTimeoutMs({ loadFactor: useless, cpuSamples: cpuSamplesWithBusyRatio(0.1) }),
        PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
        `load signal ${String(useless)} carries no evidence of contention`,
      );
    }
  });

  it('a contended host widens the budget, capped at the shared ceiling', () => {
    const doubled = resolveProcessIdentityProbeTimeoutMs({ loadFactor: 2 });
    assert.equal(doubled, PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * 2);

    // The q11143 shape: 13 agents on a pinned box. Whatever the reported factor,
    // the budget may never exceed base x the shared launch-budget ceiling.
    const saturated = resolveProcessIdentityProbeTimeoutMs({ loadFactor: 99 });
    assert.equal(saturated, PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * LAUNCH_STAGE_MAX_LOAD_MULTIPLIER);
    assert.ok(saturated > PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS);
  });

  it('Windows CPU utilization widens it too — loadavg is [0,0,0] there', () => {
    // This is the 640e57425 lesson: on Windows the ONLY load signal that works is
    // utilization between two os.cpus() readings. A quiet host must still not widen.
    const quiet = resolveProcessIdentityProbeTimeoutMs({ cpuSamples: cpuSamplesWithBusyRatio(0.10) });
    assert.equal(quiet, PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS);

    const pinned = resolveProcessIdentityProbeTimeoutMs({ cpuSamples: cpuSamplesWithBusyRatio(0.99) });
    assert.ok(
      pinned > PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
      'a CPU-pinned Windows host must widen the probe budget, not silently keep 5s',
    );
    assert.ok(pinned <= PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * LAUNCH_STAGE_MAX_LOAD_MULTIPLIER);
  });

  it("a caller's explicit budget is stated truth and is never overridden", () => {
    assert.equal(
      resolveProcessIdentityProbeTimeoutMs({ timeoutMs: 4_000, loadFactor: 99 }),
      4_000,
      'an explicit budget must survive even on a saturated host',
    );
  });

  // ─── The wiring, which is the half that can silently not happen ───

  it('the WINDOWS probe actually receives the widened budget', async () => {
    _resetProcessIdentityCacheForTests();
    const seen = [];
    await processStartIdentityAsync(4242, {
      platform: 'win32',
      windowsModuleLoader: async () => capturingModule(seen),
      loadFactor: 3,
      nowMs: 1,
    });
    assert.equal(seen.length, 1);
    assert.equal(
      seen[0].timeoutMs,
      PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * 3,
      'the resolved budget must reach the platform inspector, not just exist',
    );
  });

  it('the macOS probe actually receives the widened budget', async () => {
    _resetProcessIdentityCacheForTests();
    const seen = [];
    await processStartIdentityAsync(4242, {
      platform: 'darwin',
      posixModuleLoader: async () => capturingModule(seen),
      loadFactor: 3,
      nowMs: 1,
    });
    assert.equal(seen.length, 1);
    assert.equal(
      seen[0].timeoutMs,
      PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS * 3,
      'darwin spawns `ps` per probe; a saturated Mac blows a fixed 5s budget the same way',
    );
  });

  it('an idle host still sends the unwidened base budget to the probe', async () => {
    _resetProcessIdentityCacheForTests();
    const seen = [];
    await processStartIdentityAsync(4242, {
      platform: 'win32',
      windowsModuleLoader: async () => capturingModule(seen),
      loadFactor: 1,
      nowMs: 1,
    });
    assert.equal(seen[0].timeoutMs, PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS);
  });
});
