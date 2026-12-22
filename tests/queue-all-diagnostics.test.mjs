import assert from 'node:assert/strict';
import test from 'node:test';

import {
  QUEUE_ALL_DIAG_CATEGORIES,
  classifyQueueAllRequest,
  createQueueAllDiagCollector,
  createQueueAllDiagnostics,
  queueAllDiagnostics,
} from '../src/queue-all-diagnostics.js';

// ── classification ─────────────────────────────────────────────────────────

test('classifyQueueAllRequest — snapshot-cache hit is the governor-bypass fast path', () => {
  assert.equal(
    classifyQueueAllRequest({ snapshotCacheHit: true }),
    QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT,
  );
  // A snapshot hit outranks every other signal — it never rebuilt.
  assert.equal(
    classifyQueueAllRequest({ snapshotCacheHit: true, completionLogParsed: true, projectionRebuildScheduled: true }),
    QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT,
  );
});

test('classifyQueueAllRequest — completion-log parse only', () => {
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, completionLogParsed: true }),
    QUEUE_ALL_DIAG_CATEGORIES.COMPLETION_LOG_CACHE_MISS,
  );
});

test('classifyQueueAllRequest — projection rebuild scheduled only', () => {
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, projectionRebuildScheduled: true }),
    QUEUE_ALL_DIAG_CATEGORIES.PROJECTION_CACHE_MISS,
  );
});

test('classifyQueueAllRequest — both parse and rebuild → mixed', () => {
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, completionLogParsed: true, projectionRebuildScheduled: true }),
    QUEUE_ALL_DIAG_CATEGORIES.MIXED_CACHE_MISS,
  );
});

test('classifyQueueAllRequest — errored build and warm rebuild both fall to unknown', () => {
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, error: true }),
    QUEUE_ALL_DIAG_CATEGORIES.UNKNOWN,
  );
  // Rebuilt but both sub-caches warm: a snapshot miss with no governable work.
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, completionLogParsed: false, projectionRebuildScheduled: false }),
    QUEUE_ALL_DIAG_CATEGORIES.UNKNOWN,
  );
});

// ── ring buffer ────────────────────────────────────────────────────────────

test('QueueAllDiagnostics ring buffer stays bounded and never grows unbounded', () => {
  const diag = createQueueAllDiagnostics({ limit: 5 });
  for (let i = 0; i < 500; i += 1) {
    diag.record({ snapshotCacheHit: true, totalMs: i });
  }
  const snap = diag.snapshot();
  assert.equal(snap.recent.length, 5, 'ring buffer must cap retained events at limit');
  assert.equal(snap.totalRecorded, 500, 'total count survives even though events are capped');
  // Only the most-recent 5 survive.
  assert.deepEqual(snap.recent.map(e => e.totalMs), [495, 496, 497, 498, 499]);
  assert.equal(snap.counts[QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT], 500);
});

test('QueueAllDiagnostics counts each category', () => {
  const diag = createQueueAllDiagnostics({ limit: 50 });
  diag.record({ snapshotCacheHit: true });
  diag.record({ rebuilt: true, completionLogParsed: true });
  diag.record({ rebuilt: true, projectionRebuildScheduled: true });
  diag.record({ rebuilt: true, completionLogParsed: true, projectionRebuildScheduled: true });
  diag.record({ rebuilt: true, error: true });
  const { counts } = diag.snapshot();
  assert.equal(counts[QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT], 1);
  assert.equal(counts[QUEUE_ALL_DIAG_CATEGORIES.COMPLETION_LOG_CACHE_MISS], 1);
  assert.equal(counts[QUEUE_ALL_DIAG_CATEGORIES.PROJECTION_CACHE_MISS], 1);
  assert.equal(counts[QUEUE_ALL_DIAG_CATEGORIES.MIXED_CACHE_MISS], 1);
  assert.equal(counts[QUEUE_ALL_DIAG_CATEGORIES.UNKNOWN], 1);
});

test('QueueAllDiagnostics record only persists bounded scalar fields — no payload leakage', () => {
  const diag = createQueueAllDiagnostics({ limit: 10 });
  const hugeString = 'x'.repeat(5000);
  const entry = diag.record({
    snapshotCacheHit: false,
    rebuilt: true,
    completionLogParsed: true,
    totalMs: 42,
    itemCount: 7000,
    queueRowCount: 30,
    reason: hugeString,               // must be truncated
    prompt: hugeString,               // not whitelisted → must be dropped
    items: [{ content: hugeString }], // not whitelisted → must be dropped
    notes: hugeString,                // not whitelisted → must be dropped
  });
  assert.ok(entry.reason.length <= 160, 'reason must be truncated to a bounded length');
  assert.equal(entry.prompt, undefined);
  assert.equal(entry.items, undefined);
  assert.equal(entry.notes, undefined);
  assert.equal(entry.totalMs, 42);
  assert.equal(entry.itemCount, 7000);
  assert.equal(entry.completionLogParsed, true);
  // The persisted entry must be small — a rough guard against unbounded growth.
  assert.ok(JSON.stringify(entry).length < 600, 'each diagnostic entry must stay small');
});

test('QueueAllDiagnostics reset clears events and counts', () => {
  const diag = createQueueAllDiagnostics({ limit: 10 });
  diag.record({ snapshotCacheHit: true });
  diag.reset();
  const snap = diag.snapshot();
  assert.equal(snap.recent.length, 0);
  assert.equal(snap.totalRecorded, 0);
  assert.equal(snap.counts[QUEUE_ALL_DIAG_CATEGORIES.CACHE_HIT], 0);
});

// ── per-build collector ──────────────────────────────────────────────────────

test('createQueueAllDiagCollector — parse events mark completion-log as parsed (cache miss)', () => {
  const c = createQueueAllDiagCollector();
  c.onCompletionLog('activeParse');
  c.onCompletionLog('archiveParse');
  const s = c.summary();
  assert.equal(s.completionLogParsed, true);
  assert.equal(s.activeParses, 1);
  assert.equal(s.archiveParses, 1);
});

test('createQueueAllDiagCollector — cache-hit events keep completion-log unparsed', () => {
  const c = createQueueAllDiagCollector();
  c.onCompletionLog('completionLogCacheHit');
  c.onCompletionLog('mergedCacheHit');
  const s = c.summary();
  assert.equal(s.completionLogParsed, false, 'pure cache hits are not a parse (not a governing target)');
  assert.equal(s.completionLogCacheHits, 2);
});

test('createQueueAllDiagCollector — projection rebuild-scheduled flips the projection flag', () => {
  const c = createQueueAllDiagCollector();
  c.onProjection('projectionCacheHit');
  c.onProjection('projectionRebuildScheduled');
  const s = c.summary();
  assert.equal(s.projectionRebuildScheduled, true);
  assert.equal(s.projectionRebuildScheduledCount, 1);
  assert.equal(s.projectionCacheHits, 1);
});

test('collector hooks work when passed as detached callbacks (no this-binding)', () => {
  const c = createQueueAllDiagCollector();
  const cb = c.onCompletionLog; // detached — must still use closure state
  cb('activeParse');
  assert.equal(c.summary().completionLogParsed, true);
});

// ── end-to-end mapping the route relies on ───────────────────────────────────

test('collector summary + classifier produce the route categories', () => {
  const logOnly = createQueueAllDiagCollector();
  logOnly.onCompletionLog('activeParse');
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, ...logOnly.summary() }),
    QUEUE_ALL_DIAG_CATEGORIES.COMPLETION_LOG_CACHE_MISS,
  );

  const projOnly = createQueueAllDiagCollector();
  projOnly.onProjection('projectionRebuildScheduled');
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, ...projOnly.summary() }),
    QUEUE_ALL_DIAG_CATEGORIES.PROJECTION_CACHE_MISS,
  );

  const mixed = createQueueAllDiagCollector();
  mixed.onCompletionLog('archiveParse');
  mixed.onProjection('projectionRebuildScheduled');
  assert.equal(
    classifyQueueAllRequest({ rebuilt: true, ...mixed.summary() }),
    QUEUE_ALL_DIAG_CATEGORIES.MIXED_CACHE_MISS,
  );
});

test('the exported singleton is a QueueAllDiagnostics with the expected API', () => {
  assert.equal(typeof queueAllDiagnostics.record, 'function');
  assert.equal(typeof queueAllDiagnostics.snapshot, 'function');
  const snap = queueAllDiagnostics.snapshot();
  assert.ok(Object.prototype.hasOwnProperty.call(snap, 'counts'));
  assert.ok(Object.prototype.hasOwnProperty.call(snap, 'recent'));
});
