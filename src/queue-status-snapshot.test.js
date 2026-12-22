import test from 'node:test';
import assert from 'node:assert/strict';

import { attachQueueStatusSnapshot, buildQueueStatusSnapshot } from './queue-status-snapshot.js';

const PROJECT = {
  path: 'C:\\Temp\\OrbitSnapshotTest',
  completion_log: 'COMPLETION_LOG.md',
};

test('attachQueueStatusSnapshot appends current status snapshot to queue response', async () => {
  const response = await attachQueueStatusSnapshot(
    { queued: true, assignedNumber: '2298', project: 'orbit', id: 10 },
    'orbit',
    PROJECT,
    {
      parseCompletionEntriesAsync: async () => [
        { number: '2297', description: 'Previous shipped prompt', status: 'Shipped' },
      ],
      queueListActive: () => [
        {
          id: 10,
          project: 'orbit',
          status: 'pending_approval',
          content: '[Orbit] Prompt #2298 - Snapshot support\ncomplexity: medium',
          created_at: '2026-05-21T12:00:00.000Z',
          metadata: { sourceNode: 'local' },
        },
      ],
      buildStatusForProjectAsync: async () => ({ code_status: 'idle' }),
    },
  );

  assert.equal(response.queued, true);
  assert.equal(response.assignedNumber, '2298');
  assert.deepEqual(response.status_snapshot, {
    last_completed: {
      number: '2297',
      description: 'Previous shipped prompt',
      status: 'Shipped',
    },
    queue: [{
      id: 10,
      project: 'orbit',
      status: 'pending_approval',
      promptNumber: '2298',
      description: '[Orbit] Prompt #2298 - Snapshot support',
      createdAt: '2026-05-21T12:00:00.000Z',
      metadata: { sourceNode: 'local' },
    }],
    code_status: 'idle',
  });
});

test('buildQueueStatusSnapshot returns null last_completed when completion log has no entries', async () => {
  const snapshot = await buildQueueStatusSnapshot('orbit', PROJECT, {
    parseCompletionEntriesAsync: async () => [],
    queueListActive: () => [],
    buildStatusForProjectAsync: async () => ({ code_status: 'idle' }),
  });

  assert.deepEqual(snapshot, {
    last_completed: null,
    queue: [],
    code_status: 'idle',
  });
});

test('buildQueueStatusSnapshot returns null after read failures without throwing', async () => {
  let attempts = 0;
  const snapshot = await buildQueueStatusSnapshot('orbit', PROJECT, {
    retries: 3,
    retryDelayMs: 1,
    timeoutMs: 200,
    parseCompletionEntriesAsync: async () => {
      attempts += 1;
      throw new Error('completion log locked');
    },
    queueListActive: () => [],
    buildStatusForProjectAsync: async () => ({ code_status: 'idle' }),
  });

  assert.equal(snapshot, null);
  assert.equal(attempts, 3);
});
