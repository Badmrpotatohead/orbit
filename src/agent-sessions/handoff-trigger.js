// ============================================================
// Orbit — Agent Session context meter + handoff trigger (#7219a)
// ============================================================
// Turns the measured facts session-controls.js already establishes into the
// {used, window, pct, measured} shape the chrome broadcasts, and decides when that
// meter crosses a threshold worth offering a handoff for.
//
// No new context-window knowledge is invented here. `contextLimitFor` is the only
// source of a window, and it stays null unless the agent's own CLI declared one (see
// session-controls.js's header) — there is still no static per-model fallback, which
// tests/agent-sessions-session-controls-7076.test.mjs codifies as an invariant this
// module must not violate.

import { contextLimitFor } from './session-controls.js';

/**
 * @param {object|null} sessionControls  record.sessionControls
 * @param {{structured: boolean}} opts   true only for CHANNEL_MODES.STRUCTURED — a PTY
 *   Session has no measured usage at all, so it is reported unmeasured rather than
 *   guessed at, and (per the trigger below) never offered an automatic handoff.
 */
export function computeContextMeter(sessionControls, { structured = false } = {}) {
  const measured = structured === true;
  const used = measured ? (sessionControls?.context?.consumedTokens ?? null) : null;
  const window = measured ? contextLimitFor(sessionControls) : null;
  const pct = used != null && window ? Math.min(1, used / window) : null;
  return Object.freeze({ used, window, pct, measured });
}

const REARM_THRESHOLD_PCT = 90;

function normalizeThreshold(value, fallback = 80) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number < 100 ? number : fallback;
}

/** One state machine per Session epoch. `armedThresholdPct: null` means disarmed. */
export function createHandoffTriggerState(thresholdPct = 80) {
  return Object.freeze({ armedThresholdPct: normalizeThreshold(thresholdPct) });
}

/**
 * Evaluate whether the meter just crossed the armed threshold.
 *
 * Fires AT MOST ONCE per armed threshold — a fire immediately disarms
 * (`nextState.armedThresholdPct = null`), so the caller must broadcast the trigger
 * exactly when `fire` is true and never again for the same threshold. Call this only
 * between turns (the RESULT / "turn ended" event), never mid-tool and never while a
 * permission ask is open — the caller owns picking that call site, not this function.
 */
export function evaluateHandoffTrigger(state, meter) {
  const armed = state?.armedThresholdPct;
  if (armed == null || !meter?.measured || meter.pct == null) {
    return { fire: false, nextState: state ?? createHandoffTriggerState() };
  }
  if (meter.pct * 100 < armed) return { fire: false, nextState: state };
  return {
    fire: true,
    thresholdPct: armed,
    nextState: Object.freeze({ armedThresholdPct: null }),
  };
}

/**
 * "Not now" re-arms at 90% — a fixed second tier, not the configured threshold again.
 * Idempotent: re-arming an already-90-or-higher-armed state leaves it there rather than
 * lowering it.
 */
export function reArmAfterNotNow(state) {
  const armed = state?.armedThresholdPct;
  return Object.freeze({ armedThresholdPct: armed == null ? REARM_THRESHOLD_PCT : Math.max(armed, REARM_THRESHOLD_PCT) });
}
