// IO Governor — Phase 4A (#4681): MEASUREMENT ONLY for the dashboard hot path
// (`GET /queue/all`).
//
// This module records low-overhead, bounded diagnostics that distinguish a
// snapshot-cache HIT (the fast path that must never be admitted through the IO
// Governor) from the expensive cache-MISS rebuild work — completion-log parsing
// and projection-cache rebuild scheduling. It does NOT govern any work and MUST
// NOT reference the IO Governor. Phase 4B will use what this measures to decide
// which cache-miss work (if any) may eventually be routed through the governor.
//
// See context/design-io-governor-plan.md (Phase 4) and
// context/run-notes/prompt-4681-io-governor-queue-all-measurement.md.

// The five diagnostic categories the plan asks /queue/all requests to be sorted
// into. Kept as an exported frozen map so the route, the endpoint, and tests all
// share one source of truth for the strings.
export const QUEUE_ALL_DIAG_CATEGORIES = Object.freeze({
  CACHE_HIT: 'queueAll.cacheHit',
  COMPLETION_LOG_CACHE_MISS: 'queueAll.completionLogCacheMiss',
  PROJECTION_CACHE_MISS: 'queueAll.projectionCacheMiss',
  MIXED_CACHE_MISS: 'queueAll.mixedCacheMiss',
  UNKNOWN: 'queueAll.unknown',
});

const DEFAULT_RING_LIMIT = 50;
const REASON_MAX_CHARS = 160;

// Scalar-only fields we are willing to persist in the ring buffer. Deliberately
// small: no prompt content, no completion notes, no queue payloads, no project
// data — only bounded numbers/booleans/short strings. This is the guardrail
// against the "diagnostics grow without bounds / leak large bodies" failure mode.
const _ENTRY_NUMBER_FIELDS = [
  'totalMs',
  'completionLogOverlayMs',
  'projectionOverlayMs',
  'itemCount',
  'projectCount',
  'queueRowCount',
  'activeParses',
  'archiveParses',
  'projectionRebuildScheduledCount',
  'days',
];
const _ENTRY_BOOLEAN_FIELDS = [
  'snapshotCacheHit',
  'rebuilt',
  'completionLogParsed',
  'projectionRebuildScheduled',
  'activeOnly',
  'showAll',
];

function _nowIso() {
  return new Date().toISOString();
}

function _boundedNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _boundedReason(value) {
  if (value == null) return null;
  const text = String(value);
  return text.length <= REASON_MAX_CHARS ? text : `${text.slice(0, REASON_MAX_CHARS - 3)}...`;
}

function _zeroCounts() {
  const counts = {};
  for (const category of Object.values(QUEUE_ALL_DIAG_CATEGORIES)) counts[category] = 0;
  return counts;
}

// Pure classifier — no side effects, no IO Governor, unit-tested directly.
// Precedence:
//   1. snapshot-cache hit  → cacheHit (the governor-bypass fast path)
//   2. build errored       → unknown
//   3. parse + rebuild     → mixedCacheMiss
//   4. parse only          → completionLogCacheMiss
//   5. rebuild-sched only  → projectionCacheMiss
//   6. rebuilt, both warm  → unknown (a snapshot-miss with no governable work)
export function classifyQueueAllRequest({
  snapshotCacheHit = false,
  rebuilt = false,
  completionLogParsed = false,
  projectionRebuildScheduled = false,
  error = false,
} = {}) {
  if (snapshotCacheHit) return QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT;
  if (error) return QUEUE_ALL_DIAG_CATEGORIES.UNKNOWN;
  if (completionLogParsed && projectionRebuildScheduled) return QUEUE_ALL_DIAG_CATEGORIES.MIXED_CACHE_MISS;
  if (completionLogParsed) return QUEUE_ALL_DIAG_CATEGORIES.COMPLETION_LOG_CACHE_MISS;
  if (projectionRebuildScheduled) return QUEUE_ALL_DIAG_CATEGORIES.PROJECTION_CACHE_MISS;
  // Rebuilt but every sub-cache was warm (or nothing rebuilt): no governable
  // cache-miss work happened. Not a fast-path hit either — surface as unknown so
  // Phase 4B does not mistake it for a governing candidate.
  return QUEUE_ALL_DIAG_CATEGORIES.UNKNOWN;
}

function _sanitizeEntry(input, category) {
  const entry = { at: _nowIso(), category };
  for (const field of _ENTRY_BOOLEAN_FIELDS) {
    if (input[field] != null) entry[field] = !!input[field];
  }
  for (const field of _ENTRY_NUMBER_FIELDS) {
    const value = _boundedNumber(input[field]);
    if (value != null) entry[field] = value;
  }
  if (typeof input.servedFrom === 'string') entry.servedFrom = _boundedReason(input.servedFrom);
  if (input.reason != null) entry.reason = _boundedReason(input.reason);
  return entry;
}

// Bounded ring buffer of recent /queue/all diagnostics plus per-category counts.
// Memory is capped at `limit` entries; each entry is scalar-only (see above).
export class QueueAllDiagnostics {
  constructor({ limit = DEFAULT_RING_LIMIT } = {}) {
    this.limit = Math.max(1, Number(limit) || DEFAULT_RING_LIMIT);
    this.events = [];
    this.counts = _zeroCounts();
    this.totalRecorded = 0;
  }

  record(input = {}) {
    const category = QUEUE_ALL_DIAG_CATEGORIES[input.category]
      ? QUEUE_ALL_DIAG_CATEGORIES[input.category]
      : (typeof input.category === 'string' && Object.values(QUEUE_ALL_DIAG_CATEGORIES).includes(input.category)
        ? input.category
        : classifyQueueAllRequest(input));
    const entry = _sanitizeEntry(input, category);
    this.events.push(entry);
    if (this.events.length > this.limit) {
      this.events.splice(0, this.events.length - this.limit);
    }
    this.counts[category] = (this.counts[category] || 0) + 1;
    this.totalRecorded += 1;
    return entry;
  }

  snapshot() {
    return {
      limit: this.limit,
      totalRecorded: this.totalRecorded,
      counts: { ...this.counts },
      recent: this.events.slice(-this.limit),
    };
  }

  reset() {
    this.events = [];
    this.counts = _zeroCounts();
    this.totalRecorded = 0;
  }
}

// Per-build signal collector. The completion-log overlay and projection overlay
// each call one of these hooks so the route can tell whether expensive parse /
// rebuild-scheduling work actually happened this build. The hooks close over
// private state (not `this`), so they stay correct when passed as detached
// callbacks into _getCompletionEntries / _projectionStatusEntriesCacheOnly.
export function createQueueAllDiagCollector() {
  const state = {
    activeParses: 0,
    archiveParses: 0,
    completionLogCacheHits: 0,
    projectionCacheHits: 0,
    projectionRebuildScheduled: 0,
  };
  return {
    onCompletionLog(event) {
      if (event === 'activeParse') state.activeParses += 1;
      else if (event === 'archiveParse') state.archiveParses += 1;
      else if (event === 'completionLogCacheHit' || event === 'mergedCacheHit') state.completionLogCacheHits += 1;
    },
    onProjection(event) {
      if (event === 'projectionRebuildScheduled') state.projectionRebuildScheduled += 1;
      else if (event === 'projectionCacheHit') state.projectionCacheHits += 1;
    },
    summary() {
      return {
        completionLogParsed: (state.activeParses + state.archiveParses) > 0,
        projectionRebuildScheduled: state.projectionRebuildScheduled > 0,
        activeParses: state.activeParses,
        archiveParses: state.archiveParses,
        completionLogCacheHits: state.completionLogCacheHits,
        projectionCacheHits: state.projectionCacheHits,
        projectionRebuildScheduledCount: state.projectionRebuildScheduled,
      };
    },
  };
}

// Process-wide singleton the route records into and the diagnostics endpoint reads.
export const queueAllDiagnostics = new QueueAllDiagnostics();

export function createQueueAllDiagnostics(options) {
  return new QueueAllDiagnostics(options);
}
