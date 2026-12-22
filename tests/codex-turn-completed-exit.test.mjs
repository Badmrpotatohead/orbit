import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CODEX_TURN_COMPLETED_EXIT_WAIT_MS,
  createCodexTurnCompletedExitController,
  detectCodexTurnCompletedMarker,
} from '../src/codex-pty-turn-completed-exit.js';

// ── detectCodexTurnCompletedMarker ──────────────────────────────────────────

test('detectCodexTurnCompletedMarker finds a turn.completed JSONL event line', () => {
  const jsonl = [
    '{"type":"thread.started","thread_id":"abc"}',
    '{"type":"turn.completed","usage":{"input_tokens":12,"output_tokens":34}}',
    '',
  ].join('\n');
  assert.equal(detectCodexTurnCompletedMarker(jsonl), true);
});

test('detectCodexTurnCompletedMarker tolerates whitespace around the colon', () => {
  assert.equal(detectCodexTurnCompletedMarker('{"type"  :   "turn.completed"}'), true);
});

test('detectCodexTurnCompletedMarker is false with no marker present', () => {
  const jsonl = [
    '{"type":"thread.started","thread_id":"abc"}',
    '{"type":"turn.started"}',
    '{"type":"item.completed","item":{"type":"agent_message"}}',
  ].join('\n');
  assert.equal(detectCodexTurnCompletedMarker(jsonl), false);
});

test('detectCodexTurnCompletedMarker is false on empty/nullish input', () => {
  assert.equal(detectCodexTurnCompletedMarker(''), false);
  assert.equal(detectCodexTurnCompletedMarker(null), false);
  assert.equal(detectCodexTurnCompletedMarker(undefined), false);
});

// ── createCodexTurnCompletedExitController ──────────────────────────────────

/**
 * A fake timer scheduler so tests can advance the controller's 20s wait
 * deterministically without a real sleep.
 */
function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map();
  return {
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeoutFn: (id) => { scheduled.delete(id); },
    fire: (id) => {
      const entry = scheduled.get(id);
      if (!entry) return false;
      scheduled.delete(id);
      entry.fn();
      return true;
    },
    pendingCount: () => scheduled.size,
    firstId: () => scheduled.keys().next().value,
  };
}

/**
 * A minimal fake Codex PTY child + queue-row entry, standing in for the real
 * node-pty wrapper and activeCodeProcesses record that _armCodexTurnCompletedExit
 * wires together in src/spawn/spawn-claude-code.js. Mirrors that integration
 * contract: sendExitSequence -> child.stdin.end() (Ctrl-D), forceKill -> SIGTERM,
 * and a successful trigger sets the same entry._ptyDetectorCloseRequested /
 * _ptyDetectorExitCode fields the parked/idle detector's close already uses,
 * so the exit is recorded downstream exactly the way that watchdog records one.
 */
function createFakeCodexPtySession() {
  const entry = { exitCode: null, _ptyMode: true };
  const calls = { stdinEnd: 0, sigterm: 0 };
  const child = {
    pid: 4242,
    stdin: { end: () => { calls.stdinEnd += 1; } },
    kill: () => { calls.sigterm += 1; },
  };
  return { entry, child, calls };
}

test('turn.completed WITH a parsed completion report sends Ctrl-D and records a code-0 exit within the wait', () => {
  const timers = createFakeTimers();
  const { entry, child, calls } = createFakeCodexPtySession();

  const controller = createCodexTurnCompletedExitController({
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    sendExitSequence: () => { child.stdin.end(); },
    forceKill: () => { child.kill(); },
    log: () => {},
  });

  const fired = controller.observe({ turnCompletedDetected: true, hasCompletionReport: true });
  assert.equal(fired, true, 'the exit sequence fires exactly on the call where both conditions are true');
  assert.equal(calls.stdinEnd, 1, 'Ctrl-D (child.stdin.end()) was sent — the existing Codex PTY stdin-close mechanism');
  assert.equal(calls.sigterm, 0, 'SIGTERM must not fire before the wait elapses');
  assert.equal(controller.waitMs, CODEX_TURN_COMPLETED_EXIT_WAIT_MS);
  assert.equal(controller.hasPendingTimer(), true);

  // Codex exits cleanly in response to Ctrl-D, well inside the 20s wait —
  // this is where the real integration sets the parked-close fields that the
  // process-exit coordinator already reads to record a code-0 exit.
  controller.onChildExited();
  entry._ptyDetectorCloseReason = 'codex-turn-completed-report';
  entry._ptyDetectorExitCode = 0;
  entry._ptyDetectorCloseRequested = true;
  entry.exitCode = 0;

  assert.equal(controller.exited, true);
  assert.equal(controller.forceKilled, false, 'a clean Ctrl-D exit must never escalate to SIGTERM');
  assert.equal(controller.hasPendingTimer(), false, 'the pending SIGTERM timer is cancelled once the child has exited');
  assert.equal(entry._ptyDetectorCloseRequested, true);
  assert.equal(entry._ptyDetectorExitCode, 0, 'downstream must see a recorded exit with code 0');
  assert.equal(calls.sigterm, 0);
});

test('Codex still parked after the 20s wait escalates to SIGTERM, and the eventual exit is still recorded as code 0', () => {
  const timers = createFakeTimers();
  const { entry, child, calls } = createFakeCodexPtySession();

  const controller = createCodexTurnCompletedExitController({
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    sendExitSequence: () => { child.stdin.end(); },
    forceKill: () => { child.kill(); },
    log: () => {},
  });

  controller.observe({ turnCompletedDetected: true, hasCompletionReport: true });
  assert.equal(calls.stdinEnd, 1);
  assert.equal(timers.pendingCount(), 1);

  // Advance past the 20s wait: Codex never quit on Ctrl-D.
  timers.fire(timers.firstId());
  assert.equal(calls.sigterm, 1, 'SIGTERM fires after the single 20s wait elapses with no exit');
  assert.equal(controller.forceKilled, true);

  // SIGTERM lands and the child now exits; the same parked-close fields are
  // still what get set, so the recorded exit is still code 0 either way.
  controller.onChildExited();
  entry._ptyDetectorCloseReason = 'codex-turn-completed-report';
  entry._ptyDetectorExitCode = 0;
  entry._ptyDetectorCloseRequested = true;

  assert.equal(controller.exited, true);
  assert.equal(entry._ptyDetectorExitCode, 0);
  assert.equal(calls.stdinEnd, 1, 'Ctrl-D was sent exactly once, never repeated');
  assert.equal(calls.sigterm, 1, 'SIGTERM was sent exactly once');
});

test('turn.completed marker WITHOUT a completion report does nothing', () => {
  const timers = createFakeTimers();
  const { child, calls } = createFakeCodexPtySession();

  const controller = createCodexTurnCompletedExitController({
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    sendExitSequence: () => { child.stdin.end(); },
    forceKill: () => { child.kill(); },
    log: () => {},
  });

  const fired = controller.observe({ turnCompletedDetected: true, hasCompletionReport: false });
  assert.equal(fired, false);
  assert.equal(controller.triggered, false);
  assert.equal(calls.stdinEnd, 0, 'no Ctrl-D was sent — a turn-completed marker alone must never end the process');
  assert.equal(calls.sigterm, 0);
  assert.equal(timers.pendingCount(), 0, 'no wait timer was armed');

  // Repeated observation with the report still missing stays a no-op.
  controller.observe({ turnCompletedDetected: true, hasCompletionReport: false });
  assert.equal(calls.stdinEnd, 0);

  // Once the report shows up on a LATER observation, the sequence fires then —
  // proving the earlier no-op was not a permanent latch against a real report.
  const firedLater = controller.observe({ turnCompletedDetected: true, hasCompletionReport: true });
  assert.equal(firedLater, true);
  assert.equal(calls.stdinEnd, 1);
});

test('a completion report WITHOUT the turn-completed marker does nothing', () => {
  const timers = createFakeTimers();
  const { child, calls } = createFakeCodexPtySession();

  const controller = createCodexTurnCompletedExitController({
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    sendExitSequence: () => { child.stdin.end(); },
    forceKill: () => { child.kill(); },
    log: () => {},
  });

  const fired = controller.observe({ turnCompletedDetected: false, hasCompletionReport: true });
  assert.equal(fired, false);
  assert.equal(calls.stdinEnd, 0);
});

test('the exit sequence fires exactly once even if observe() keeps being called after triggering', () => {
  const timers = createFakeTimers();
  const { child, calls } = createFakeCodexPtySession();

  const controller = createCodexTurnCompletedExitController({
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    sendExitSequence: () => { child.stdin.end(); },
    forceKill: () => { child.kill(); },
    log: () => {},
  });

  assert.equal(controller.observe({ turnCompletedDetected: true, hasCompletionReport: true }), true);
  assert.equal(controller.observe({ turnCompletedDetected: true, hasCompletionReport: true }), false);
  assert.equal(controller.observe({ turnCompletedDetected: true, hasCompletionReport: true }), false);
  assert.equal(calls.stdinEnd, 1, 'Ctrl-D must only ever be sent once per run');
  assert.equal(timers.pendingCount(), 1, 'only one SIGTERM-escalation timer is ever armed');
});
