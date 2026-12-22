import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isTerminalPipelineStatus,
  mergeCanonicalPipelineItems,
  normalizePipelineItem,
  normalizePipelineItems,
} from '../src/pipeline-item-contract.js';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';

const q10064 = {
  id: 'done-10064',
  queueRowId: 10064,
  status: 'completed',
  project: 'Orbit',
  promptNumber: 10064,
  sessionId: 'orbit--q10064',
  liveProcess: { alive: false, pid: null },
};

test('PROMPT #5812 canonical liveness is explicit and terminal status always vetoes it', () => {
  const cases = [
    [{ status: 'completed', sessionId: 's' }, false],
    [{ status: 'completed', sessionId: 's', liveSession: true }, false],
    [{ status: 'failed', sessionId: 's' }, false],
    [{ status: 'partial', sessionId: 's' }, false],
    [{ status: 'cancelled', sessionId: 's' }, false],
    [{ status: 'superseded', sessionId: 's' }, false],
    [{ status: 'running', sessionId: 's', liveSession: false }, false],
    [{ status: 'running', sessionId: 's' }, false],
    [{ status: 'running', liveSession: true }, true],
    [{ status: 'finalizing_blocked', liveSession: true, liveProcess: { alive: true, pid: 4112 } }, false],
    [{ status: 'running', liveProcess: { alive: true, pid: 4112 } }, true],
    [{ status: 'running', liveProcess: { alive: false, pid: 4112 }, liveSession: true }, false],
    [{ status: 'running', sessionId: 's', liveProcess: { alive: true, pid: null } }, false],
  ];

  for (const [input, expected] of cases) {
    const item = normalizePipelineItem({ queueRowId: 7, project: 'Orbit', promptNumber: 5812, ...input });
    assert.equal(item.liveSession, expected, JSON.stringify(input));
    assert.equal(typeof item.liveSession, 'boolean');
  }
});

test('PROMPT #5812 queue identity is stable across every lifecycle representation', () => {
  const statuses = ['queued', 'running', 'verifying', 'completed', 'failed', 'partial'];
  const keys = statuses.map((status) => normalizePipelineItem({
    id: `${status === 'completed' ? 'done' : status}-37`,
    queueRowId: 37,
    status,
    project: 'Orbit',
    promptNumber: 5812,
    liveSession: status === 'running',
  }).renderKey);

  assert.deepEqual([...new Set(keys)], ['queue:37']);
  assert.equal(normalizePipelineItem({
    id: 'running-other',
    queueRowId: 37,
    renderKey: 'wrong-key',
    status: 'running',
  }).renderKey, 'queue:37');
});

test('PROMPT #5812 terminal overlays replace the active queue item instead of appending a twin', () => {
  const running = normalizePipelineItem({
    id: 'running-52',
    queueRowId: 52,
    status: 'running',
    liveSession: true,
    sessionId: 'durable-52',
    project: 'Orbit',
    promptNumber: 5812,
  });
  const doneOverlay = {
    id: 'done-52',
    queueRowId: 52,
    status: 'completed',
    liveSession: false,
    finalState: 'completed',
    report_status: 'PASS',
  };

  const merged = mergeCanonicalPipelineItems([running], [doneOverlay]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].renderKey, 'queue:52');
  assert.equal(merged[0].status, 'completed');
  assert.equal(merged[0].liveSession, false);
  assert.equal(merged.some((item) => item.status === 'running'), false);
});

test('PROMPT #5812 normal, worker, incremental-cache, and completion forms normalize identically', () => {
  const variants = [
    { source: 'normal', id: 'queued-83', queueRowId: 83, status: 'running' },
    { source: 'worker', id: 'running-83', queue_row_id: 83, status: 'running' },
    { source: 'incremental-cache', id: 'cached-running-83', queueRowId: '83', status: 'running' },
    { source: 'completion-overlay', id: 'done-83', queueRowId: 83, status: 'running' },
  ].map((item) => normalizePipelineItem({
    ...item,
    project: 'Orbit',
    prompt_number: 5812,
    session_id: 'orbit--q83',
    liveProcess: { alive: true, pid: 8300 },
    verdict: 'PASS',
    final_state: 'running',
  }));

  for (const item of variants) {
    assert.equal(item.renderKey, 'queue:83');
    assert.equal(item.queueRowId, 83);
    assert.equal(item.status, 'running');
    assert.equal(item.liveSession, true);
    assert.deepEqual(item.liveProcess, { alive: true, pid: 8300 });
    assert.equal(item.sessionId, 'orbit--q83');
    assert.equal(item.verdict, 'PASS');
    assert.equal(item.finalState, 'running');
  }
});

test('PROMPT #5812 q10064 full replacements remain one terminal History item without inferred liveness', () => {
  let store = normalizePipelineItems([
    { ...q10064, id: 'running-10064', status: 'running', liveSession: true },
  ]);

  for (let pass = 0; pass < 3; pass += 1) {
    store = normalizePipelineItems([q10064], { replace: true });
    assert.equal(store.length, 1);
    assert.equal(store[0].renderKey, 'queue:10064');
    assert.equal(store[0].liveSession, false);
    assert.equal(isTerminalPipelineStatus(store[0].status), true);
    assert.equal(store[0].sessionId, 'orbit--q10064');
  }
});

test('PROMPT #5812 every canonical item has a deterministic key and explicit liveness', () => {
  const items = normalizePipelineItems([
    q10064,
    {
      status: 'coordinating',
      coordinatorId: 'coord-5812',
      project: 'Orbit',
      promptNumber: 5812,
      liveSession: true,
    },
    {
      status: 'failed',
      source: 'session',
      sessionId: 'failed-session-5812',
      project: 'Orbit',
      promptNumber: 5812,
    },
  ]);

  for (const item of items) {
    assert.ok(item.renderKey);
    assert.equal(typeof item.liveSession, 'boolean');
    if (item.queueRowId != null) assert.equal(Number.isInteger(item.queueRowId), true);
    if (isTerminalPipelineStatus(item.status)) assert.equal(item.liveSession, false);
  }
});

test('PROMPT #5812 representative queue/all builder output is canonical and deduplicated', () => {
  const rows = [
    {
      id: 10064,
      project: 'orbit',
      prompt_number: 10064,
      content: '[Orbit] PROMPT #10064 — fixture',
      status: 'completed',
      terminal_reason: '{"state":"SHIPPED","headline":"Completed"}',
    },
    {
      id: 10065,
      project: 'orbit',
      prompt_number: 10065,
      content: '[Orbit] PROMPT #10065 — active fixture',
      status: 'running',
    },
  ];
  const result = buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) },
    nowMs: 1_800_000_000_000,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 100 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses: [{ queueRowId: 10065, sessionId: 'orbit--q10065', pid: 5812, exitCode: null }],
  });
  const items = JSON.parse(result.body).items;
  assert.equal(items.length, new Set(items.map((item) => item.renderKey)).size);
  for (const item of items) {
    assert.ok(item.renderKey);
    assert.equal(typeof item.liveSession, 'boolean');
    assert.equal(Number.isInteger(item.queueRowId), true);
    if (isTerminalPipelineStatus(item.status)) assert.equal(item.liveSession, false);
  }
});
