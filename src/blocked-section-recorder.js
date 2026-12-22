// ============================================================================
// Orbit — blocked-section recorder
// ----------------------------------------------------------------------------
// The event-loop guardrail can SEE a hold (src/event-loop-guardrail.js) but it
// can only NAME one when something else left a breadcrumb that overlaps it.
// Heavy-op breadcrumbs cover asynchronous, owner-scoped work; they do not cover
// the class of cost that actually produces the residual unattributed bursts:
// short, synchronous, main-thread sections — a spawnSync, a synchronous SQLite
// transaction, a large JSON.stringify — entered and left inside a single tick.
//
// This module is the record for that class. It is deliberately NOT a profiler:
//
//   * O(1) per section. The ring's record objects are preallocated once and
//     mutated in place, so a recorded section allocates nothing.
//   * Zero allocation on the fast path. beginBlockedSection() returns a number.
//     The owner label is built only when a section actually clears the
//     threshold, via a caller-supplied module-level builder — never a closure.
//   * Bounded. A fixed ring; overwrites are counted as drops, never hidden.
//
// It is the performance authority's own measuring stick, so it must never
// become a hog itself.
// ============================================================================

import { performance } from 'node:perf_hooks';

const DEFAULT_CAPACITY = 256;
const MAX_CAPACITY = 4_096;
const DEFAULT_MIN_DURATION_MS = 5;
const DEFAULT_QUERY_LIMIT = 8;
const MAX_OWNER_LENGTH = 160;

function positiveNumber(value, fallback, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function nonNegativeNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

// Environment is read once. A per-call process.env lookup on a hot path is
// exactly the kind of cost this module exists to expose.
let _capacity = positiveNumber(process.env.ORBIT_BLOCKED_SECTION_CAPACITY, DEFAULT_CAPACITY, MAX_CAPACITY);
let _minDurationMs = nonNegativeNumber(process.env.ORBIT_BLOCKED_SECTION_MIN_MS, DEFAULT_MIN_DURATION_MS);
let _slots = allocateRing(_capacity);
let _writeIndex = 0;
let _recorded = 0;
let _dropped = 0;
let _sequence = 0;

function allocateRing(capacity) {
  const slots = new Array(capacity);
  for (let index = 0; index < capacity; index += 1) {
    slots[index] = { seq: 0, owner: '', kind: '', startMono: 0, endMono: 0, durationMs: 0 };
  }
  return slots;
}

function boundedOwner(value) {
  const text = String(value == null ? 'unknown' : value);
  return text.length > MAX_OWNER_LENGTH ? text.slice(0, MAX_OWNER_LENGTH) : text;
}

/**
 * Start a section. Returns a monotonic timestamp — not an object — so entering
 * a bracketed region costs one performance.now() and allocates nothing.
 */
export function beginBlockedSection() {
  return performance.now();
}

/**
 * Close a section opened by beginBlockedSection.
 *
 * `owner` may be a string, or a module-level builder function invoked as
 * owner(argA, argB) ONLY when the section clears the threshold. Pass a builder
 * (never a closure) when the label would otherwise be assembled on every call.
 *
 * Returns the measured duration so callers may reuse it; recording is silent.
 */
export function endBlockedSection(startMono, kind, owner, argA, argB) {
  const endMono = performance.now();
  const durationMs = endMono - startMono;
  if (!(durationMs >= _minDurationMs)) return durationMs;
  const label = typeof owner === 'function' ? owner(argA, argB) : owner;
  writeSection(boundedOwner(label), String(kind || 'blocked-section'), startMono, endMono, durationMs);
  return durationMs;
}

/**
 * Record an already-measured section. Used by callers that time a region
 * themselves (for example a wrapper that must report a duration anyway).
 */
export function recordBlockedSection(owner, startMono, durationMs, kind = 'blocked-section') {
  const start = Number(startMono);
  const duration = Number(durationMs);
  if (!Number.isFinite(start) || !Number.isFinite(duration) || duration < _minDurationMs) return false;
  writeSection(boundedOwner(owner), String(kind || 'blocked-section'), start, start + duration, duration);
  return true;
}

function writeSection(owner, kind, startMono, endMono, durationMs) {
  const slot = _slots[_writeIndex];
  // A slot that already carries a sequence is live evidence being overwritten:
  // that is a drop, and it is counted rather than silently losing the record.
  if (slot.seq !== 0) _dropped += 1;
  slot.seq = ++_sequence;
  slot.owner = owner;
  slot.kind = kind;
  slot.startMono = startMono;
  slot.endMono = endMono;
  slot.durationMs = durationMs;
  _writeIndex = (_writeIndex + 1) % _capacity;
  _recorded += 1;
}

/**
 * Every recorded section overlapping [startMono, endMono], strongest overlap
 * first. Bounded by the ring size, so this is a fixed-cost scan run only when
 * a hold is being attributed — never on the hot path.
 */
export function getBlockedSections(startMono, endMono, limit = DEFAULT_QUERY_LIMIT) {
  const start = Number(startMono);
  const end = Number(endMono);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return [];
  const cap = positiveNumber(limit, DEFAULT_QUERY_LIMIT, _capacity);
  const matches = [];
  for (let index = 0; index < _capacity; index += 1) {
    const slot = _slots[index];
    if (slot.seq === 0) continue;
    if (slot.startMono > end || slot.endMono < start) continue;
    const overlapMs = Math.max(0, Math.min(slot.endMono, end) - Math.max(slot.startMono, start));
    if (overlapMs <= 0) continue;
    matches.push({
      seq: slot.seq,
      owner: slot.owner,
      kind: slot.kind,
      startMono: slot.startMono,
      endMono: slot.endMono,
      durationMs: slot.durationMs,
      overlapMs,
    });
  }
  matches.sort((a, b) => b.overlapMs - a.overlapMs || b.durationMs - a.durationMs || b.seq - a.seq);
  return matches.length > cap ? matches.slice(0, cap) : matches;
}

/**
 * Bounded-buffer honesty: how many sections were recorded, how many records the
 * ring had to overwrite, and the thresholds in force. `dropped` above zero
 * means attribution for older holds may be incomplete — say so, do not guess.
 */
export function blockedSectionStats() {
  let live = 0;
  for (let index = 0; index < _capacity; index += 1) if (_slots[index].seq !== 0) live += 1;
  return {
    capacity: _capacity,
    recorded: _recorded,
    dropped: _dropped,
    live,
    minDurationMs: _minDurationMs,
  };
}

export function configureBlockedSections({ capacity, minDurationMs } = {}) {
  if (capacity !== undefined) {
    const next = positiveNumber(capacity, _capacity, MAX_CAPACITY);
    if (next !== _capacity) {
      _capacity = next;
      _slots = allocateRing(_capacity);
      _writeIndex = 0;
    }
  }
  if (minDurationMs !== undefined) _minDurationMs = nonNegativeNumber(minDurationMs, _minDurationMs);
  return { capacity: _capacity, minDurationMs: _minDurationMs };
}

export function resetBlockedSectionsForTest() {
  _slots = allocateRing(_capacity);
  _writeIndex = 0;
  _recorded = 0;
  _dropped = 0;
  _sequence = 0;
}

/** Bracket a synchronous function. The label builder runs only above threshold. */
export function withBlockedSection(kind, owner, fn) {
  const started = beginBlockedSection();
  try {
    return fn();
  } finally {
    endBlockedSection(started, kind, owner);
  }
}
