// tests/awaiting-input-timeout.test.js
//
// Regression tests for Prompt #2904 — exempt LIVE awaiting_input PTY sessions
// from the age/silence-based monitors, with a dead-PID floor so the exemption
// is never immortal.
//
// Background: Phase 2 (#2895) keeps an interactive PTY alive as awaiting_input,
// but the inactivity / max-runtime kill (server.js Phase 1.7) and the stuck
// detector (Phase 2) only skipped `_ptyMode && _graceParked`. An awaiting_input
// session is mid-run (NOT _graceParked), so after warnMinutes / stuckMinutes it
// was killed and marked failed — which killed Orbit #5162. It escaped review
// because the SQLite-backed lifecycle tests were ABI-blocked and never ran.
//
// Test 1 imports the REAL exemption predicate (isLiveAwaitingInput, the shared
// guard used by all four monitors). Tests 2/3 are contract tests that mirror the
// loop bodies in src/server.js (a spawn-closure scope that is not exportable),
// pinning the kill-exemption condition and the dead-PID floor decision so CI
// guards them against regression.

import test from 'node:test';
import assert from 'node:assert/strict';

import { isLiveAwaitingInput } from '../src/needs-input.js';

// ── helpers ──────────────────────────────────────────────────────────────────
const aliveAlways = () => true;
const deadAlways = () => false;
// Probe that reports a specific set of pids as alive.
const aliveOnly = (...pids) => (pid) => pids.includes(pid);

// ── Test 1 — isLiveAwaitingInput (the real shared exemption predicate) ────────
test('isLiveAwaitingInput: only a live-PID PTY session flagged awaiting is exempt', () => {
  // LIVE awaiting → exempt (the #2895 guarantee).
  assert.equal(
    isLiveAwaitingInput({ _ptyMode: true, _awaitingInput: true, pid: 4242 }, aliveOnly(4242)),
    true,
    'live PTY awaiting input must be exempt',
  );

  // DEAD awaiting → NOT exempt (the dead-PID floor must reap it).
  assert.equal(
    isLiveAwaitingInput({ _ptyMode: true, _awaitingInput: true, pid: 4242 }, deadAlways),
    false,
    'a dead PID must NOT be exempt — the floor reaps it',
  );

  // RUNNING but NOT awaiting → NOT exempt (failure condition: runaways still die).
  assert.equal(
    isLiveAwaitingInput({ _ptyMode: true, _awaitingInput: false, pid: 4242 }, aliveAlways),
    false,
    'a live but non-awaiting session must remain killable',
  );

  // Awaiting but not a PTY session → NOT exempt (awaiting is only set on PTY).
  assert.equal(
    isLiveAwaitingInput({ _ptyMode: false, _awaitingInput: true, pid: 4242 }, aliveAlways),
    false,
    'non-PTY entries are never awaiting-exempt',
  );

  // Awaiting + ptyMode but no pid → NOT exempt (cannot prove it is alive).
  assert.equal(
    isLiveAwaitingInput({ _ptyMode: true, _awaitingInput: true, pid: null }, aliveAlways),
    false,
    'a null pid cannot be proven alive → not exempt',
  );

  // Defensive: missing probe / null entry → NOT exempt (never throws).
  assert.equal(isLiveAwaitingInput({ _ptyMode: true, _awaitingInput: true, pid: 1 }, undefined), false);
  assert.equal(isLiveAwaitingInput(null, aliveAlways), false);
});

// ── Test 2 — kill-loop exemption contract (mirrors server.js Phase 1.7 / 2) ───
// Both kill loops skip with:
//   if (entry._ptyMode && (entry._graceParked || isLiveAwaitingInput(entry, isAlive))) continue;
test('kill-loop exemption: live-awaiting and grace-parked skip; dead-awaiting and runaways do not', () => {
  const isExemptFromKill = (entry, isAlive) =>
    !!(entry._ptyMode && (entry._graceParked || isLiveAwaitingInput(entry, isAlive)));

  // LIVE awaiting, aged past every threshold → still exempt (never killed).
  assert.equal(
    isExemptFromKill({ _ptyMode: true, _graceParked: false, _awaitingInput: true, pid: 7 }, aliveOnly(7)),
    true,
    'a live awaiting session is never killed, however long it waits',
  );

  // Grace-parked (finished, held for viewing) → exempt (pre-existing #2813 behavior).
  assert.equal(
    isExemptFromKill({ _ptyMode: true, _graceParked: true, _awaitingInput: false, pid: 7 }, aliveAlways),
    true,
    'grace-parked sessions stay exempt',
  );

  // DEAD awaiting → NOT exempt → the loop proceeds to reap it.
  assert.equal(
    isExemptFromKill({ _ptyMode: true, _graceParked: false, _awaitingInput: true, pid: 7 }, deadAlways),
    false,
    'a dead awaiting session is not exempt — no immortal exemption',
  );

  // Genuinely runaway RUNNING (non-awaiting, non-parked) → NOT exempt → STILL killed.
  assert.equal(
    isExemptFromKill({ _ptyMode: true, _graceParked: false, _awaitingInput: false, pid: 7 }, aliveAlways),
    false,
    'a runaway running session must still be killed by the stuck detector',
  );

  // Non-PTY queue session → never exempt.
  assert.equal(
    isExemptFromKill({ _ptyMode: false, _graceParked: false, _awaitingInput: false, pid: 7 }, aliveAlways),
    false,
  );
});

// ── Test 3 — dead-PID floor decision (mirrors server.js Phase 1 dead-process) ─
// Pins the branch order added by #2904: a dead PTY entry still flagged awaiting
// is reaped TERMINALLY (flag cleared, notification dismissed, row marked failed),
// NOT reset to 'pending' and NOT left exempt.
test('dead-PID floor: dead awaiting entry is reaped terminal, not reset to pending', () => {
  // Mirror of the dead-process detector branch order in src/server.js.
  function deadProcessDecision(entry, isAlive, dbStatus) {
    // _entryExecutionLive: a real, still-alive PID is in-flight → skip.
    if (entry.pid && isAlive(entry.pid)) return 'skip-live';
    // #2904 floor: dead while still awaiting → terminal reap + dismiss notification.
    if (entry._awaitingInput) return 'reap-terminal-failed';
    // Pre-existing: DB row already terminal → clear from memory only.
    const TERMINAL = ['completed', 'failed', 'needs_input', 'cancelled'];
    if (TERMINAL.includes(dbStatus)) return 'clear-only';
    // Pre-existing default: reset a non-terminal dead row to pending.
    return 'reset-pending';
  }

  // Dead PID + still awaiting + DB row 'awaiting_input' → terminal reap.
  assert.equal(
    deadProcessDecision({ pid: 99, _awaitingInput: true }, deadAlways, 'awaiting_input'),
    'reap-terminal-failed',
    'a dead awaiting session must be reaped terminal — never silently re-run',
  );

  // Live PID + awaiting → still in-flight → skipped (not reaped).
  assert.equal(
    deadProcessDecision({ pid: 99, _awaitingInput: true }, aliveOnly(99), 'awaiting_input'),
    'skip-live',
    'a live awaiting session is in-flight and must not be touched here',
  );

  // Dead PID, NOT awaiting, non-terminal DB row → existing reset-to-pending path.
  assert.equal(
    deadProcessDecision({ pid: 99, _awaitingInput: false }, deadAlways, 'running'),
    'reset-pending',
    'a dead non-awaiting session keeps the pre-existing reset-to-pending behavior',
  );

  // Dead PID, DB row already terminal → clear-only (no double finalize).
  assert.equal(
    deadProcessDecision({ pid: 99, _awaitingInput: false }, deadAlways, 'failed'),
    'clear-only',
  );
});
