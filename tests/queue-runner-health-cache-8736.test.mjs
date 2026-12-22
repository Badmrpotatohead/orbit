import assert from 'node:assert/strict';
import test from 'node:test';

import { invalidateRouteCachesForEvent, registerJsonRouteCacheInvalidator } from '../src/route-response-cache.js';

function countInvalidations() {
  const counts = { 'queue-all': 0, completions: 0, 'shipping-health': 0 };
  const releases = Object.keys(counts).map(domain => registerJsonRouteCacheInvalidator(domain, () => { counts[domain] += 1; }));
  return { counts, release: () => releases.forEach(release => release()) };
}

// The exact shape the queue runner's onSnapshot broadcast published on the
// live node (captured from /events/stream on 2026-12-15).
const runnerSnapshot = phase => ({
  type: 'queue-updated',
  project: 'hereforit',
  queueCounters: { pending: 0, retrying: 0, launching: 0, running: 0 },
  projectQueueHealth: {
    currentLaunchPhase: phase,
    activeLaunchCount: 0,
    counts: { pending: 0, retrying: 0, launching: 0, running: 0 },
    unresolvedLaunchHolds: [],
  },
});

test('queue runner health snapshots do not invalidate data caches', () => {
  const { counts, release } = countInvalidations();
  try {
    for (let poll = 0; poll < 50; poll += 1) {
      invalidateRouteCachesForEvent(runnerSnapshot('polling:scheduled'));
      invalidateRouteCachesForEvent(runnerSnapshot('idle'));
    }
    assert.deepEqual(counts, { 'queue-all': 0, completions: 0, 'shipping-health': 0 });
  } finally { release(); }
});

test('queue events that report a data change still invalidate', () => {
  const { counts, release } = countInvalidations();
  try {
    invalidateRouteCachesForEvent({ type: 'queue-updated', project: 'orbit' });
    invalidateRouteCachesForEvent({ type: 'deploy' });
    invalidateRouteCachesForEvent({ type: 'prompt-completed', project: 'orbit' });
    assert.deepEqual(counts, { 'queue-all': 3, completions: 3, 'shipping-health': 3 });
  } finally { release(); }
});
