import assert from 'node:assert/strict';
import test from 'node:test';

import { applyPipelineOutcome } from '../src/pipeline-error-authority.js';
import { buildQueueAllCanonicalPayload } from '../src/queue-all-builder.js';

const NOW = Date.parse('2026-09-05T12:00:00.000Z');
const params = { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 };
const config = { projects: { orbit: { display_name: 'Orbit' } } };

function byRowId(items) {
  return new Map(items.map((item) => [item.queueRowId, item]));
}

function parseWorkerBody(result) {
  assert.equal(typeof result.body, 'string');
  return JSON.parse(result.body);
}

async function buildPayload(rows, projectionEntries) {
  const result = await buildQueueAllCanonicalPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    readSnapshots: async () => ({
      completions: new Map(),
      projections: new Map([['orbit', { availability: 'loaded', entries: projectionEntries }]]),
      qa: new Map(),
      counters: {},
    }),
    nowMs: NOW,
    params,
    config,
  });
  return parseWorkerBody(result);
}

test('#7154 queue row failed + projection entry SHIPPED with commit heals to shipped and leaves the Errors tab', async () => {
  const rows = [
    {
      id: 7122,
      project: 'orbit',
      prompt_number: 7122,
      content: '[Orbit] Prompt #7122 — landed in origin/master but queue row disagrees',
      status: 'failed',
      error: 'stall sweep marked this failed before the commit landed',
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: 'stall sweep failure' }),
      created_at: '2026-09-04 11:00:00',
      completed_at: '2026-09-04 11:30:00',
    },
  ];
  const projectionEntries = [
    {
      number: '7122',
      status: 'completed',
      finalState: 'SHIPPED',
      commit: 'c9bf7098abc',
      terminalReason: { state: 'SHIPPED', headline: 'Shipped' },
      flags: ['db-failed-git-shipped'],
    },
  ];

  const payload = await buildPayload(rows, projectionEntries);
  const item = byRowId(payload.items).get(7122);
  assert.ok(item, 'healed row must still be present in the payload');
  assert.equal(item.finalState, 'SHIPPED');
  assert.equal(item.status, 'completed');
  assert.equal(item.commit, 'c9bf7098abc');
  assert.equal(item.retryable, false);
  assert.deepEqual(applyPipelineOutcome({ ...item }).pipelineOutcome, {
    kind: 'resolved',
    finalState: 'SHIPPED',
    actionAvailable: false,
  });
});

test('superseded retry predecessor is not revived by its successor projection', async () => {
  const rows = [
    {
      id: 1059,
      project: 'orbit',
      prompt_number: 128,
      content: '[Orbit] Prompt #128 — superseded retry predecessor',
      status: 'superseded',
      replaced_by_queue_id: 1063,
      error: 'Dependency baseline blocked; retry created',
      created_at: '2026-09-04 11:00:00',
    },
  ];
  const projectionEntries = [
    {
      number: '128',
      status: 'completed',
      finalState: 'SHIPPED',
      commit: '70d7c34da9a55dc577f555d8ad214f4873109c9d',
      terminalReason: { state: 'SHIPPED', headline: 'Shipped by successor' },
    },
  ];

  const payload = await buildPayload(rows, projectionEntries);
  const item = byRowId(payload.items).get(1059);
  assert.ok(item, 'superseded history row must remain visible');
  assert.equal(item.status, 'superseded');
  assert.equal(item.commit ?? null, null);
  assert.notEqual(item.finalState, 'SHIPPED');
  assert.equal(item.terminalReasonNormalized?.rawEvidence?.status, 'superseded');
});

test('#7154 queue row shipped + projection entry negative stays shipped (one-way guard)', async () => {
  const rows = [
    {
      id: 7200,
      project: 'orbit',
      prompt_number: 7200,
      content: '[Orbit] Prompt #7200 — already shipped',
      status: 'completed',
      commit_verified_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      has_verified_owned_task_commit: 1,
      report_status: 'Shipped',
      report_seen_at: '2026-09-04T11:30:00.000Z',
      terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Shipped' }),
      verdict: 'shipped',
      created_at: '2026-09-04 11:00:00',
      completed_at: '2026-09-04 11:30:00',
    },
  ];
  const projectionEntries = [
    {
      number: '7200',
      status: 'failed',
      finalState: 'FAILED',
      commit: null,
      terminalReason: { state: 'FAILED', headline: 'a later re-derive claims this failed' },
    },
  ];

  const payload = await buildPayload(rows, projectionEntries);
  const item = byRowId(payload.items).get(7200);
  assert.ok(item, 'already-shipped row must still be present in the payload');
  assert.equal(item.finalState, 'SHIPPED');
  assert.equal(item.status, 'completed');
  assert.deepEqual(applyPipelineOutcome({ ...item }).pipelineOutcome, {
    kind: 'resolved',
    finalState: 'SHIPPED',
    actionAvailable: false,
  });
});

test('#7154 non-terminal rows (pending/running/etc.) are never healed by the projection override', async () => {
  const NON_TERMINAL_STATUSES = ['pending', 'running', 'awaiting_input', 'needs_input', 'waiting', 'pending_approval', 'pending_review'];
  for (const status of NON_TERMINAL_STATUSES) {
    const rows = [
      {
        id: 8000,
        project: 'orbit',
        prompt_number: 8000,
        content: `[Orbit] Prompt #8000 — currently ${status}`,
        status,
        created_at: '2026-09-04 11:00:00',
      },
    ];
    const projectionEntries = [
      {
        number: '8000',
        status: 'completed',
        finalState: 'SHIPPED',
        commit: 'c9bf7098abc',
        terminalReason: { state: 'SHIPPED', headline: 'Shipped' },
      },
    ];
    const payload = await buildPayload(rows, projectionEntries);
    const item = byRowId(payload.items).get(8000);
    assert.ok(item, `row in status ${status} must still be present`);
    assert.notEqual(item.status, 'completed', `row in status ${status} must not be healed to completed`);
  }
});
