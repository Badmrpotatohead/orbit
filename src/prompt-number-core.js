// Small core of prompt-number reservation. Extracted so the
// allocation arithmetic is unit-testable without instantiating createApp(),
// which pulls in express, MemtraceProxy, native modules, and background timers.
//
// The reservation contract (see reserveNextPromptNumber in server.js):
//   1. read the stored counter,
//   2. pick the next collision-free candidate,
//   3. advance the counter to candidate + 1 IN THE SAME synchronous call,
//   4. return the candidate.
//
// Advancing in-line (not deferring it to prompt completion) is what makes two
// back-to-back reservations strictly increasing and immune to the read/advance
// race that issued the same number twice (#3347 on two commits) and let a stale
// read-modify-write clobber a newer counter (#3344 issued after #3347).

import { logDiscardedPromptNumberCorrection } from './prompt-number-correction-log.js';

// Coerce a stored counter value to a positive integer, or null when unset/junk.
// Accepts a number or a pure-integer string (e.g. "3345"); rejects "", "12a", 0.
export function coerceStoredCounter(raw) {
  const n = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function normalizePromptNumberSuppressedRanges(ranges) {
  return (Array.isArray(ranges) ? ranges : [])
    .filter(range => Array.isArray(range) && range.length === 2)
    .map(([start, end]) => [Number(start), Number(end)])
    .filter(([start, end]) => Number.isSafeInteger(start) && Number.isSafeInteger(end) && start > 0 && end >= start);
}

/** One shared range predicate for every prompt-number authority input. */
export function isPromptNumberSuppressed(number, ranges = []) {
  const candidate = Number(number);
  return Number.isSafeInteger(candidate) && (Array.isArray(ranges) ? ranges : []).some(range => {
    if (!Array.isArray(range) || range.length !== 2) return false;
    const start = Number(range[0]);
    const end = Number(range[1]);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end)
      && start > 0 && end >= start && candidate >= start && candidate <= end;
  });
}

/** A config override is valid only in the complete shape written by reseat. */
export function isPromptNumberFloorOverrideActive(projectConfig) {
  const override = projectConfig?.promptNumberFloorOverride;
  const current = coerceStoredCounter(projectConfig?.nextPromptNumber);
  const overrideNext = coerceStoredCounter(override?.nextPromptNumber);
  return override?.active === true
    && current !== null
    && overrideNext === current
    && typeof override.actor === 'string' && override.actor.trim().length > 0
    && typeof override.reason === 'string' && override.reason.trim().length > 0
    && typeof override.reseatedAt === 'string' && override.reseatedAt.trim().length > 0;
}

// Compute the smallest SAFE next prompt number for a project = max(consumed) + 1,
// where `consumed` is the union of every number-bearing source the caller hands in:
//   - gitNums:    numbers parsed from `git log` subjects (the projection-independent
//                 HEAD floor — the source of truth for the ghost-ship principle, and
//                 the one that catches a number present in history but absent from the
//                 completion log, e.g. the #3432 class).
//   - logNums:    completion-log + archive entries.
//   - queueNums:  every non-cancelled queue row.
//   - activeNums: active/pending queue rows (a subset of queueNums in practice; passed
//                 explicitly so the floor is correct even if queueNums ever narrows).
//
// `isSuppressed(n)` is applied to EVERY source — including queue/active rows — so a
// suppressed (mis-stamped) number sitting on any row cannot inflate the floor past the
// suppressed range. Returns 0 when nothing is consumed (no floor constraint), which a
// caller folds in harmlessly via Math.max(stored, floor).
//
// This is the ONE place "head" is computed. Both allocation guards and the startup
// heal derive their floor from it, so the multi-definition drift that produced
// below-head numbers cannot recur.
export function computePromptNumberFloor({
  gitNums = [],
  logNums = [],
  queueNums = [],
  activeNums = [],
  isSuppressed = () => false,
} = {}) {
  // Keep the densest contiguous cluster.  A mistyped queue row id (or a lone
  // completion-log typo) must not become the project's durable head.
  const numbers = [];
  const consider = (raw) => {
    const m = String(raw).match(/^(\d+)/);
    if (!m) return;
    const n = parseInt(m[1], 10);
    if (!Number.isFinite(n) || n <= 0) return;
    if (isSuppressed(n)) return;
    numbers.push(n);
  };
  for (const n of gitNums) consider(n);
  for (const n of logNums) consider(n);
  for (const n of queueNums) consider(n);
  for (const n of activeNums) consider(n);
  const unique = [...new Set(numbers)].sort((a, b) => a - b);
  if (!unique.length) return 0;
  const gap = 200;
  const runs = [];
  let run = [unique[0]];
  for (const n of unique.slice(1)) {
    if (n - run[run.length - 1] > gap) { runs.push(run); run = [n]; }
    else run.push(n);
  }
  runs.push(run);
  const densest = runs.sort((a, b) => b.length - a.length || b[b.length - 1] - a[a.length - 1])[0];
  return densest[densest.length - 1] + 1;
}

// Reserve the next prompt number for `slug` against the in-memory config object.
//
// - taken:   Set (or array) of already-claimed labels used for collision-skip.
// - derive:  () => number, the fallback allocator used ONLY when no stored
//            counter exists (fresh project). Never re-reads config.
// - floor:   number, the "≥ head" guard. The candidate is raised to at least this
//            value BEFORE collision-skip, so a stored counter that regressed below
//            head (or an external config edit after the one-time heal) can never
//            emit a below-head/already-used number. Computed server-side via
//            computePromptNumberFloor; core only enforces candidate ≥ floor.
// - persist: (cfg) => void, called with the SAME in-memory cfg after the advance.
//            Must NOT loadConfig() and re-mutate — the re-read is the lost-update
//            window. Wrapped so a disk failure never blocks the assignment.
//
// Returns the reserved candidate. Mutates cfg.projects[slug].nextPromptNumber to
// candidate + 1 synchronously, before persist and before returning.
export function reservePromptNumberOnConfig(cfg, slug, { taken = null, derive = null, floor = 0, persist = null, maxAdvance = 200, onCeiling = null } = {}) {
  const stored = coerceStoredCounter(cfg?.projects?.[slug]?.nextPromptNumber);
  const floorVal = Number.isFinite(floor) && floor > 0 ? floor : 0;
  const reseatActive = isPromptNumberFloorOverrideActive(cfg?.projects?.[slug]);
  let candidate;
  if (stored !== null) {
    const takenSet = taken instanceof Set ? taken : new Set([...(taken || [])].map(String));
    if (!reseatActive && floorVal > 0 && floorVal < stored) {
      logDiscardedPromptNumberCorrection({ path: 'reservePromptNumberOnConfig', project: slug, incoming: floorVal, kept: stored });
    }
    candidate = reseatActive ? stored : Math.max(stored, floorVal);
    while (takenSet.has(String(candidate))) candidate++;
  } else if (typeof derive === 'function') {
    candidate = Math.max(derive(), floorVal);
  } else {
    candidate = Math.max(1, floorVal);
  }
  // IMMEDIATE in-memory advance — must run before any persist and before return,
  // so a concurrent caller on this single-threaded runtime can never observe the
  // pre-advance value.
  if (cfg && cfg.projects && cfg.projects[slug]) {
    const next = candidate + 1;
    // Never turn one bad input into a persistent counter jump.  Keep the
    // previous sequence moving by one; callers still receive the safe value.
    if (stored !== null && next > stored + maxAdvance) {
      cfg.projects[slug].nextPromptNumber = stored + 1;
      if (typeof onCeiling === 'function') onCeiling({ stored, candidate, next, kept: stored + 1, maxAdvance });
    } else {
      cfg.projects[slug].nextPromptNumber = next;
    }
  }
  if (typeof persist === 'function') {
    try { persist(cfg); } catch { /* best-effort — the in-memory advance already protects concurrent callers */ }
  }
  return candidate;
}
