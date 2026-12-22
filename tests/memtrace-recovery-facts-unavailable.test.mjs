import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateMemtraceRecoveryBudget,
  MEMTRACE_RECOVERY_INACTIVE_MS,
  MEMTRACE_RECOVERY_MAX_MS,
} from '../src/memtrace-startup-helpers.js';

// Regression cover for the 2026-07-22 kill loop. getProcessFamilyFacts enumerates
// every process through CIM and times out precisely when the machine is busiest —
// i.e. during the recovery the budget exists to wait out. A null probe used to
// compare as NaN > x === false, so a FAILED PROBE read as IDLE and Orbit killed
// daemons that were rebuilding the index at full CPU. Each kill was an unclean
// shutdown that made the next recovery longer, so it never converged.

const POLL_MS = 5_000;

// Drive the same loop electron/main.js runs: poll, classify, carry lastActiveAt
// forward, stop on failure.
function runRecovery({ factsFailFromMs = Infinity, totalMs, cpuPerPoll = 100 }) {
  let lastActiveAt = 0;
  let previousFacts = { cpuSeconds: 0, rssBytes: 1_000_000_000 };
  let cpu = 0;
  for (let now = POLL_MS; now <= totalMs; now += POLL_MS) {
    cpu += cpuPerPoll;
    const facts = now >= factsFailFromMs ? null : { cpuSeconds: cpu, rssBytes: 1_000_000_000 };
    const verdict = evaluateMemtraceRecoveryBudget({
      startedAt: 0,
      lastActiveAt,
      now,
      pidAlive: true,
      previousFacts,
      facts,
    });
    if (facts) previousFacts = facts;
    lastActiveAt = verdict.lastActiveAt;
    if (verdict.state === 'failed') return { killedAtMs: now, reason: verdict.reason };
  }
  return { killedAtMs: null, reason: null };
}

test('a daemon making visible progress is never terminated', () => {
  const result = runRecovery({ totalMs: 45 * 60_000 });
  assert.equal(result.killedAtMs, null);
});

test('a failed facts probe is unknown, not idle, and does not kill a working daemon', () => {
  // The probe dies 20 minutes in while the daemon keeps burning CPU. Before the
  // fix this was killed at 29.9 min as 'inactive-too-long'.
  const result = runRecovery({ factsFailFromMs: 20 * 60_000, totalMs: 89 * 60_000 });
  assert.equal(result.killedAtMs, null, `killed at ${result.killedAtMs} ms as ${result.reason}`);
});

test('an unusable probe is reported as facts-unavailable while recovering', () => {
  const verdict = evaluateMemtraceRecoveryBudget({
    startedAt: 0,
    lastActiveAt: 0,
    now: 60_000,
    pidAlive: true,
    previousFacts: { cpuSeconds: 10, rssBytes: 1_000 },
    facts: null,
  });
  assert.equal(verdict.state, 'recovering');
  assert.equal(verdict.reason, 'facts-unavailable');
});

test('the hard budget still terminates a daemon whose probe never works', () => {
  const result = runRecovery({ factsFailFromMs: 0, totalMs: 95 * 60_000 });
  assert.equal(result.reason, 'recovery-budget-exhausted');
  assert.equal(result.killedAtMs, MEMTRACE_RECOVERY_MAX_MS);
});

test('a live but genuinely idle daemon is still caught at the inactivity limit', () => {
  const flat = { cpuSeconds: 5, rssBytes: 1_000 };
  let lastActiveAt = 0;
  let outcome = null;
  for (let now = POLL_MS; now <= 20 * 60_000; now += POLL_MS) {
    const verdict = evaluateMemtraceRecoveryBudget({
      startedAt: 0, lastActiveAt, now, pidAlive: true, previousFacts: flat, facts: flat,
    });
    lastActiveAt = verdict.lastActiveAt;
    if (verdict.state === 'failed') { outcome = { at: now, reason: verdict.reason }; break; }
  }
  assert.equal(outcome?.reason, 'inactive-too-long');
  assert.equal(outcome?.at, MEMTRACE_RECOVERY_INACTIVE_MS);
});

test('a dead pid still fails immediately and by name', () => {
  const verdict = evaluateMemtraceRecoveryBudget({
    startedAt: 0, lastActiveAt: 0, now: 100_000, pidAlive: false, previousFacts: null, facts: null,
  });
  assert.equal(verdict.state, 'failed');
  assert.equal(verdict.reason, 'pid-dead');
});
