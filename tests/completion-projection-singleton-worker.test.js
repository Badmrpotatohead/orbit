import test from 'node:test';
import assert from 'node:assert/strict';

import { buildProjection } from '../src/completion-projection.js';
import {
  buildProjectionOffThread,
  completionProjectionWorkerStats,
} from '../src/completion-projection-worker-client.js';

function row(number) {
  return {
    id: Number(number),
    prompt_number: String(number),
    status: 'completed',
    content: `[Orbit] Prompt #${number} — singleton worker regression`,
    completed_at: `2026-07-11T09:${String(Number(number) % 60).padStart(2, '0')}:00.000Z`,
  };
}

function fixture(rows = 200, commits = 40) {
  return {
    slug: 'orbit',
    commits: Array.from({ length: commits }, (_, index) => ({
      hash: String(index + 1).padStart(40, '0'),
      shortHash: String(index + 1).padStart(7, '0'),
      committedAt: `2026-07-11T09:${String(index % 60).padStart(2, '0')}:00.000Z`,
      author: 'Orbit',
      message: `[Orbit] Prompt #${5000 - index} — singleton worker regression`,
    })),
    promptRows: Array.from({ length: rows }, (_, index) => row(5000 - index)),
  };
}

test('reuses ONE long-lived worker across many rebuilds (no spawn-per-rebuild)', async () => {
  const args = fixture();
  const expected = JSON.stringify(buildProjection(args));

  const before = completionProjectionWorkerStats().respawns;
  for (let i = 0; i < 5; i += 1) {
    const entries = await buildProjectionOffThread(args);
    assert.equal(JSON.stringify(entries), expected, `rebuild #${i} must match the pure projection`);
  }
  const after = completionProjectionWorkerStats().respawns;

  // Five sequential rebuilds must have been served by AT MOST one freshly spawned
  // worker — the whole point of #4999. A spawn-per-rebuild client would add 5.
  assert.ok(after - before <= 1, `expected <=1 new worker for 5 rebuilds, got ${after - before}`);
});

test('main event loop stays responsive while the worker builds', async () => {
  const args = fixture(800, 40);
  let heartbeatTicks = 0;
  const heartbeat = setInterval(() => { heartbeatTicks += 1; }, 5);
  const entries = await buildProjectionOffThread(args);
  clearInterval(heartbeat);
  assert.ok(entries.length > 0);
  assert.ok(heartbeatTicks > 0, 'timers kept firing — the build ran off the main thread');
});

test('a mid-run worker kill rejects the build and the singleton respawns for the next rebuild', async () => {
  // A large workload with a 1ms budget forces the timeout path: the client kills
  // the in-flight worker (simulating a crash mid-run). The client must never
  // rebuild synchronously on the main thread.
  const args = fixture(5000, 200);
  await assert.rejects(
    buildProjectionOffThread(args, { timeoutMs: 1 }),
    /timed out/,
    'a timed-out build must reject rather than block the main thread',
  );

  const respawnsAfterKill = completionProjectionWorkerStats().respawns;
  // The next rebuild must succeed on a FRESH worker — proving the killed worker
  // was respawned rather than leaving the queue permanently wedged.
  const recovered = await buildProjectionOffThread(fixture());
  assert.ok(recovered.length > 0, 'projections resume after a worker kill');
  assert.ok(
    completionProjectionWorkerStats().respawns > respawnsAfterKill,
    'a new worker was spawned to recover from the kill',
  );
});

test('large concurrent bursts serialize on the singleton worker without dropping work', async () => {
  const args = fixture();
  const expected = JSON.stringify(buildProjection(args));

  // Fire a large burst. The upstream rebuild path coalesces real calls; this
  // verifies direct callers also serialize rather than falling back to the UI thread.
  const results = await Promise.all(
    Array.from({ length: 96 }, () => buildProjectionOffThread(args)),
  );
  for (const entries of results) {
    assert.equal(JSON.stringify(entries), expected, 'every serialized worker rebuild matches the pure projection');
  }
});

test('worker projection prefers report_summary and preserves subject fallback for blank summaries', async () => {
  const richSummary = 'Implemented the full report summary hydration through the worker projection.';
  const args = {
    slug: 'orbit',
    commits: [
      {
        hash: '5039000000000000000000000000000000000001',
        shortHash: '5039000',
        committedAt: '2026-07-11T10:00:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #5039 — Restore report summary hydration',
      },
      {
        hash: '5035000000000000000000000000000000000001',
        shortHash: '5035000',
        committedAt: '2026-07-11T09:59:00.000Z',
        author: 'Orbit',
        message: '[Orbit] Prompt #5035 — Subject fallback remains sensible',
      },
    ],
    promptRows: [
      { ...row(5039), report_summary: richSummary },
      { ...row(5035), report_summary: '   ' },
    ],
  };

  const entries = await buildProjectionOffThread(args);
  const hydrated = entries.find((entry) => entry.number === '5039');
  const fallback = entries.find((entry) => entry.number === '5035');

  assert.equal(hydrated?.notes, richSummary);
  assert.equal(fallback?.notes, 'Subject fallback remains sensible');
  assert.equal(fallback?.description, 'Subject fallback remains sensible');
  assert.equal(entries._workerStats?.fallback, undefined, 'build stayed on the worker path');
});
