// Settlement latency instrument (#6067)
//
// Observed 2026-08-06 on the #6060/#6061 cleanup chain: a queue row's completion
// report latches, and the row then sits in FINALIZING for four to five minutes
// before it is genuinely terminal. Nothing in the server log said WHERE that time
// went, so every conversation about it was guesswork.
//
// This module is the missing measurement. It records one duration per settlement
// phase and emits exactly one structured line per settled row:
//
//   [settlement-timing] q1234 #6067 project=orbit evidence-gate=41 \
//     commit-verification=812 integration=2310 slot-return=2 log-write=1180 total=4602 reason=settled
//
// Deliberately dependency-free and injectable (now/setTimer/log) so it is unit
// testable without a live run, and so a bug in the instrument can never take a
// settlement down with it: every entry point swallows its own failures.

export const SETTLEMENT_PHASES = Object.freeze([
  'evidence-gate',
  'commit-verification',
  'integration',
  'slot-return',
  'log-write',
]);

const PHASE_SET = new Set(SETTLEMENT_PHASES);

// A settlement that never calls finish() (an early return down a path this
// instrument does not know about, or a throw inside the deferred arc) must still
// produce a line — a silently missing row reads as "that one was instant".
const DEFAULT_BACKSTOP_MS = 15 * 60 * 1000;

function normalizePhase(phase) {
  const key = String(phase || '').trim().toLowerCase();
  return PHASE_SET.has(key) ? key : null;
}

function normalizeToken(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  // Keep the line greppable: no whitespace inside a field.
  return raw.replace(/\s+/g, '-').slice(0, 64);
}

/**
 * Create a one-shot settlement timer for a queue row.
 *
 * Phases accumulate, so a phase entered more than once (a retried push, a second
 * integration attempt) reports its total cost rather than only the last slice.
 */
export function createSettlementTimer({
  queueRowId = null,
  promptNumber = null,
  project = null,
  log = null,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  backstopMs = DEFAULT_BACKSTOP_MS,
} = {}) {
  const startedAt = now();
  const durations = new Map();
  let finished = false;
  let finishedLine = null;

  let backstop = null;
  try {
    if (Number.isFinite(backstopMs) && backstopMs > 0) {
      backstop = setTimer(() => { finish('backstop'); }, backstopMs);
      if (backstop && typeof backstop.unref === 'function') backstop.unref();
    }
  } catch { /* a scheduler that will not take a backstop is not worth failing over */ }

  function record(phaseName, ms) {
    const key = normalizePhase(phaseName);
    if (!key) return false;
    const value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return false;
    durations.set(key, (durations.get(key) || 0) + Math.round(value));
    return true;
  }

  /** Time an async phase. The wrapped call's result and rejection both pass through unchanged. */
  async function phase(name, fn) {
    const t0 = now();
    try {
      return await fn();
    } finally {
      try { record(name, now() - t0); } catch { /* never break a settlement to measure it */ }
    }
  }

  /** Time a synchronous phase, same pass-through contract. */
  function phaseSync(name, fn) {
    const t0 = now();
    try {
      return fn();
    } finally {
      try { record(name, now() - t0); } catch { /* see phase() */ }
    }
  }

  function formatLine(reason = 'settled') {
    const parts = ['[settlement-timing]'];
    parts.push(queueRowId == null ? 'q?' : `q${queueRowId}`);
    const prompt = normalizeToken(promptNumber);
    parts.push(prompt ? `#${String(prompt).replace(/^#/, '')}` : '#?');
    const slug = normalizeToken(project);
    if (slug) parts.push(`project=${slug}`);
    for (const key of SETTLEMENT_PHASES) parts.push(`${key}=${durations.get(key) || 0}`);
    parts.push(`total=${Math.max(0, Math.round(now() - startedAt))}`);
    parts.push(`reason=${normalizeToken(reason) || 'settled'}`);
    return parts.join(' ');
  }

  /** Emit the line. Idempotent: later calls return the already-emitted line. */
  function finish(reason = 'settled') {
    if (finished) return finishedLine;
    finished = true;
    try { if (backstop != null) clearTimer(backstop); } catch { /* best effort */ }
    backstop = null;
    try {
      finishedLine = formatLine(reason);
    } catch {
      finishedLine = `[settlement-timing] q${queueRowId ?? '?'} format-failed reason=${reason}`;
    }
    try { log?.(finishedLine); } catch { /* logging must never fail a settlement */ }
    return finishedLine;
  }

  return {
    record,
    phase,
    phaseSync,
    finish,
    formatLine,
    get finished() { return finished; },
    /** Recorded durations so far, for tests and diagnostics. */
    snapshot() { return Object.fromEntries(SETTLEMENT_PHASES.map(key => [key, durations.get(key) || 0])); },
  };
}

/**
 * A no-op timer with the same shape, so call sites never need a null check when
 * construction was skipped or failed.
 */
export function nullSettlementTimer() {
  return {
    record: () => false,
    phase: async (_name, fn) => fn(),
    phaseSync: (_name, fn) => fn(),
    finish: () => null,
    formatLine: () => '',
    finished: true,
    snapshot: () => Object.fromEntries(SETTLEMENT_PHASES.map(key => [key, 0])),
  };
}
