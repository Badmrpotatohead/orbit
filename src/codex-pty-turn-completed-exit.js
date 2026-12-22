// Codex PTY turn-completed + completion-report exit.
//
// Interactive Codex PTY runs park after their turn instead of exiting on
// their own — see createCodexPtyStdinCloser's header comment in server.js:
// spawn-trace evidence shows every accepted Codex PTY run has markerExit=null,
// so something else (the parked/idle detector, or an operator) has always had
// to close the shell. That detector waits on general idleness. This module is
// a faster, deterministic trigger: when Codex's own event stream reports the
// turn finished (a `"type":"turn.completed"` line in the anchored session
// JSONL — Codex's interactive PTY screen itself never renders this marker,
// only the rollout log does) AND Orbit has already parsed a structured
// <completion_report> for this run, there is nothing left for the session to
// do, so end it instead of waiting on the generic parked/idle path.
//
// A turn-completed marker with NO completion report must never end the
// process — the agent may still be mid-run (e.g. between turns), so both
// conditions are required every time.
//
// Reuses the Ctrl-D mechanism documented next to createCodexPtyStdinCloser
// (child.stdin.end() on a PTY child is not a pipe EOF — it types a literal
// Ctrl-D keystroke, which the Codex TUI's key reader treats as a quit) as the
// graceful first step, then falls back to a plain SIGTERM after a single
// bounded wait. No new liveness probe/guard/healer: this fires at most once
// per run and owns exactly one timer.

export const CODEX_TURN_COMPLETED_EXIT_WAIT_MS = 20000;

const TURN_COMPLETED_RE = /"type"\s*:\s*"turn\.completed"/;

/**
 * Detect the Codex `turn.completed` event marker inside raw text (a slice of
 * the anchored session JSONL, or any text that may carry the JSON event
 * line). Pure string test — tolerant of surrounding JSON fields/whitespace.
 */
export function detectCodexTurnCompletedMarker(text) {
  return TURN_COMPLETED_RE.test(String(text || ''));
}

/**
 * Stateful, single-fire controller for the turn-completed + completion-report
 * exit sequence. Pure/injectable (timers, exit sequence, and force-kill are
 * all callbacks) so it is unit-testable without a real PTY child.
 */
export function createCodexTurnCompletedExitController({
  waitMs = CODEX_TURN_COMPLETED_EXIT_WAIT_MS,
  sendExitSequence,
  forceKill,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  log = () => {},
} = {}) {
  let triggered = false;
  let exited = false;
  let forceKilled = false;
  let timer = null;

  function _clearTimer() {
    if (timer !== null) {
      try { clearTimeoutFn(timer); } catch { /* ignore */ }
      timer = null;
    }
  }

  return {
    get triggered() { return triggered; },
    get exited() { return exited; },
    get forceKilled() { return forceKilled; },
    get waitMs() { return waitMs; },
    hasPendingTimer() { return timer !== null; },

    /**
     * Feed the latest observation. Fires the exit sequence exactly once, and
     * ONLY when both `turnCompletedDetected` and `hasCompletionReport` are
     * true on the SAME call — a turn-completed marker without a report is a
     * no-op, every time it is observed.
     * Returns true the one time this call fires the sequence.
     */
    observe({ turnCompletedDetected, hasCompletionReport } = {}) {
      if (triggered) return false;
      if (!turnCompletedDetected || !hasCompletionReport) return false;
      triggered = true;
      try {
        log('[codex-turn-exit] turn.completed observed with a parsed completion report — sending Ctrl-D exit sequence');
      } catch { /* logging is best-effort */ }
      try { sendExitSequence?.(); } catch { /* ignore */ }
      timer = setTimeoutFn(() => {
        timer = null;
        if (exited) return;
        forceKilled = true;
        try {
          log(`[codex-turn-exit] Codex PTY did not exit within ${waitMs}ms of the Ctrl-D exit sequence — sending SIGTERM`);
        } catch { /* logging is best-effort */ }
        try { forceKill?.(); } catch { /* ignore */ }
      }, waitMs);
      timer?.unref?.();
      return true;
    },

    /**
     * Call once the child's real exit event has fired, to cancel any pending
     * SIGTERM escalation. Idempotent.
     */
    onChildExited() {
      if (exited) return;
      exited = true;
      _clearTimer();
    },
  };
}
