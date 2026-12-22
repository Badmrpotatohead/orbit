import assert from 'node:assert/strict';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import test from 'node:test';

import {
  QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS,
  isQueueAllCompletionLogOverlayReady,
  markQueueAllCompletionLogOverlayReady,
  sanitizeQueueAllPayloadItems,
  shouldSkipQueueAllCompletionLogOverlay,
  _resetQueueAllCompletionLogOverlayReadyForTests,
} from '../src/routes/queue.js';

test('/queue/all 7k-row payload strips prompt bodies and stays under loop budget', async () => {
  const rows = Array.from({ length: 7000 }, (_, idx) => ({
    id: `queued-orbit-${idx + 1}`,
    project: 'orbit',
    projectName: 'Orbit',
    status: idx % 3 === 0 ? 'pending' : 'completed',
    promptNumber: idx + 1,
    promptNumberParsed: true,
    description: `Prompt ${idx + 1}`,
    content: `[Orbit] Prompt #${idx + 1} - Large body\n${'x'.repeat(8000)}`,
    queueRowId: idx + 1,
    time: '2026-07-03T00:00:00.000Z',
  }));

  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();

  await new Promise(resolve => setTimeout(resolve, 75)); // injected async disk/fs latency surrogate
  const started = performance.now();
  sanitizeQueueAllPayloadItems(rows);
  const body = JSON.stringify({ items: rows, capped: false, limit: null, total: rows.length, activeOnly: false, deltaEntryCount: 0 });
  const elapsed = performance.now() - started;
  await new Promise(resolve => setImmediate(resolve));
  lag.disable();

  assert.ok(elapsed < 250, `payload sanitize+serialization held the event loop for ${elapsed.toFixed(1)}ms`);
  assert.ok((lag.max / 1e6) < 250, `observed event-loop lag ${(lag.max / 1e6).toFixed(1)}ms`);
  assert.equal(rows.length, 7000);
  assert.ok(body.length < 2_500_000, `serialized payload remained too large: ${body.length}`);
  for (const row of rows) {
    assert.equal(row.content, '');
    assert.equal(row.contentOmitted, true);
  }
});

test('/queue/all completion-log overlay skip is readiness-scoped and short-capped', () => {
  const startedAt = 1_000_000;
  // Not ready + within the short hard cap → skip the cold overlay.
  assert.equal(
    shouldSkipQueueAllCompletionLogOverlay({ startedAt, now: startedAt + 5_000, ready: false }),
    true,
  );
  // Not ready + PAST the cap → STOP skipping; attempt the real overlay path.
  assert.equal(
    shouldSkipQueueAllCompletionLogOverlay({
      startedAt,
      now: startedAt + QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS + 1,
      ready: false,
    }),
    false,
  );
  // Ready (parse completed once, even zero rows) → never skip, even at t=0.
  assert.equal(
    shouldSkipQueueAllCompletionLogOverlay({ startedAt, now: startedAt, ready: true }),
    false,
  );
  // activeOnly views exclude history by design → never skip / never "warming".
  assert.equal(
    shouldSkipQueueAllCompletionLogOverlay({ activeOnly: true, startedAt, now: startedAt + 5_000, ready: false }),
    false,
  );
  // The hard cap is short — not a multi-minute wall clock.
  assert.ok(QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS <= 30_000);
});

test('/queue/all overlay readiness flips after a successful (even empty) parse', () => {
  _resetQueueAllCompletionLogOverlayReadyForTests();
  assert.equal(isQueueAllCompletionLogOverlayReady(), false);
  // Not ready → the default predicate skips within the cap window.
  assert.equal(
    shouldSkipQueueAllCompletionLogOverlay({ startedAt: Date.now(), now: Date.now() }),
    true,
  );
  // A successful overlay parse — even zero rows — marks the process ready.
  markQueueAllCompletionLogOverlayReady();
  assert.equal(isQueueAllCompletionLogOverlayReady(), true);
  // Once ready, the default predicate never skips (history always included).
  assert.equal(shouldSkipQueueAllCompletionLogOverlay({}), false);
  _resetQueueAllCompletionLogOverlayReadyForTests();
});
