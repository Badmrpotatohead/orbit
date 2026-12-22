import test from 'node:test';
import assert from 'node:assert/strict';

import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import {
  normalizeQueueProjectionItems,
  normalizeQueueProjectionRow,
  normalizeQueueProjectionTransition,
} from '../src/queue-projection-normalizer.js';

const durableRow = {
  id: 5875,
  project: 'orbit',
  prompt_number: 5875,
  content: '[Orbit] PROMPT #5875 — producer identity fixture',
  status: 'pending_approval',
  launch_stage: 'awaiting_approval',
  launch_stage_reason: 'review required',
  error: 'Held for review',
  retry_count: 2,
  finalization_state: 'not_started',
};

function assertCanonicalIdentity(item, label) {
  assert.equal(item.queueRowId, durableRow.id, `${label} queueRowId`);
  assert.equal(item.renderKey, `queue:${durableRow.id}`, `${label} renderKey`);
}

test('PROMPT #5875 every durable producer form has one canonical queue identity', () => {
  const projectRoute = normalizeQueueProjectionRow(structuredClone(durableRow));
  const pollingSnapshot = normalizeQueueProjectionItems([projectRoute])[0];
  const typedSse = normalizeQueueProjectionTransition({
    type: 'queue:changed',
    id: durableRow.id,
    status: 'launching',
    renderKey: 'prompt:orbit:5875',
  }, { ...durableRow, status: 'launching' });
  const reconnectReplay = normalizeQueueProjectionTransition(structuredClone(typedSse), durableRow);
  const optimisticReconciliation = normalizeQueueProjectionRow({
    ...durableRow,
    status: 'pending',
    renderKey: 'stale-optimistic-key',
  });

  for (const [label, item] of Object.entries({
    projectRoute,
    pollingSnapshot,
    typedSse,
    reconnectReplay,
    optimisticReconciliation,
  })) {
    assertCanonicalIdentity(item, label);
  }

  assert.equal(projectRoute.launch_stage, durableRow.launch_stage);
  assert.equal(projectRoute.launch_stage_reason, durableRow.launch_stage_reason);
  assert.equal(projectRoute.error, durableRow.error);
  assert.equal(projectRoute.retry_count, durableRow.retry_count);
  assert.equal(projectRoute.finalization_state, durableRow.finalization_state);
});

test('PROMPT #5875 /queue/all worker output agrees with project, polling, and SSE producers', () => {
  const result = buildQueueAllPayload({
    dbReader: {
      readSnapshot: () => ({
        rows: [structuredClone(durableRow)],
        total: 1,
      }),
    },
    nowMs: 1_800_000_000_000,
    params: {
      activeOnly: false,
      showAll: true,
      days: 0,
      tab: null,
      limit: 100,
    },
    config: {
      projects: {
        orbit: { display_name: 'Orbit' },
      },
    },
    activeProcesses: [],
  });
  const queueAll = JSON.parse(result.body).items.find(item => item.queueRowId === durableRow.id);
  assert.ok(queueAll, 'durable row missing from /queue/all worker payload');
  assertCanonicalIdentity(queueAll, '/queue/all');

  const projectRoute = normalizeQueueProjectionRow(durableRow);
  const typedSse = normalizeQueueProjectionTransition({
    type: 'queue:changed',
    id: durableRow.id,
    status: durableRow.status,
  }, durableRow);
  assert.deepEqual(
    [projectRoute, queueAll, typedSse].map(item => [item.queueRowId, item.renderKey]),
    Array(3).fill([durableRow.id, `queue:${durableRow.id}`]),
  );
});

test('PROMPT #5875 durable rows fail closed instead of receiving synthetic prompt identity', () => {
  assert.throws(
    () => normalizeQueueProjectionRow({
      project: 'orbit',
      promptNumber: 5875,
      status: 'pending',
    }),
    error => error?.code === 'QUEUE_PROJECTION_IDENTITY_MISSING',
  );
});
