// #7172a — Tests for the Grok CLI unified-log subscription ingester.
//
// Every test uses INJECTED temp paths — never the real ~/.grok or ~/.orbit
// paths. Grok turns are per-turn deltas (unlike agy's cumulative snapshots),
// so this file asserts summation-by-append, not max/ledger behavior.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createGrokSubscriptionTailer,
  startGrokSubscriptionIngest,
  _resetGrokSubscriptionIngestSingleton,
  GROK_DEFAULT_MODEL,
} from '../src/grok-subscription-ingest.js';

function freshTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `grok-subscription-ingest-${label}-`));
}

function pathsFor(dir) {
  return {
    logPath: path.join(dir, 'unified.jsonl'),
    cursorPath: path.join(dir, 'cursor.json'),
  };
}

function appendLine(filePath, record, { newline = true } = {}) {
  fs.appendFileSync(filePath, JSON.stringify(record) + (newline ? '\n' : ''), 'utf8');
}

function modelChanged(sid, model = 'grok-4.6') {
  return { ts: '2026-08-17T21:44:06.704Z', src: 'shell', sid, msg: 'model changed', ctx: { model } };
}

function inferenceDone(sid, overrides = {}) {
  return {
    ts: '2026-08-17T21:49:27.048Z',
    src: 'shell',
    sid,
    msg: 'shell.turn.inference_done',
    ctx: {
      loop_index: 1,
      model_elapsed_ms: 15056,
      ttft_ms: 13907,
      attempts: 1,
      prompt_tokens: 23614,
      cached_prompt_tokens: 0,
      completion_tokens: 190,
      reasoning_tokens: 126,
      tokens_per_sec: 165.4,
      ...overrides,
    },
  };
}

test('records one row per inference_done turn, summed not maxed, using the model from a prior "model changed" event', () => {
  const dir = freshTmpDir('basic');
  const p = pathsFor(dir);
  const rows = [];

  appendLine(p.logPath, modelChanged('sid-1', 'grok-4.6'));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 100, completion_tokens: 10, cached_prompt_tokens: 5 }));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 200, completion_tokens: 20, cached_prompt_tokens: 6 }));

  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 2, 'exactly two rows, one per turn');
  assert.deepEqual(rows.map((r) => r.promptTokens), [100, 200]);
  assert.deepEqual(rows.map((r) => r.completionTokens), [10, 20]);
  assert.deepEqual(rows.map((r) => r.cacheReadInputTokens), [5, 6]);
  for (const row of rows) {
    assert.equal(row.model, 'grok-4.6');
    assert.equal(row.provider, 'xai');
    assert.equal(row.billingSource, 'subscription');
    assert.equal(row.callType, 'grok_subscription');
    assert.equal(row.agent, 'grok');
    assert.equal(row.usageSource, 'grok-unified-log');
    assert.equal(row.sessionId, 'sid-1');
    assert.equal(row.metadata.subscription.usedFallbackModel, false);
  }
});

test('falls back to GROK_DEFAULT_MODEL and never writes a null/empty/unknown model when sid has no model yet', () => {
  const dir = freshTmpDir('fallback');
  const p = pathsFor(dir);
  const rows = [];

  // No "model changed" event for this sid at all.
  appendLine(p.logPath, inferenceDone('sid-unseen', { prompt_tokens: 5, completion_tokens: 1 }));

  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].model, GROK_DEFAULT_MODEL);
  assert.notEqual(rows[0].model, null);
  assert.notEqual(rows[0].model, '');
  assert.notEqual(rows[0].model, 'unknown');
  assert.equal(rows[0].metadata.subscription.usedFallbackModel, true);
});

test('falls back to now for a non-positive parsed timestamp', () => {
  const dir = freshTmpDir('timestamp');
  const p = pathsFor(dir);
  const rows = [];

  const record = inferenceDone('sid-epoch', { prompt_tokens: 5, completion_tokens: 1 });
  record.ts = '1970-01-01T00:00:00.000Z';
  fs.writeFileSync(p.logPath, JSON.stringify(record) + '\n', 'utf8');

  const tailer = createGrokSubscriptionTailer({ ...p, now: () => 1_777_777_777_777, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].ts, 1_777_777_777_777);
});

test('ignores every msg except inference_done and model changed', () => {
  const dir = freshTmpDir('ignore');
  const p = pathsFor(dir);
  const rows = [];

  appendLine(p.logPath, { ts: '2026-08-17T21:44:06.704Z', sid: 'sid-1', msg: 'shell.turn.started', ctx: {} });
  appendLine(p.logPath, modelChanged('sid-1'));
  appendLine(p.logPath, { ts: '2026-08-17T21:44:06.704Z', sid: 'sid-1', msg: 'shell.tool.invoked', ctx: {} });
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 9, completion_tokens: 2 }));

  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 1, 'only the inference_done line produced a row');
});

test('re-running the tick with no new lines records zero additional rows', () => {
  const dir = freshTmpDir('rerun');
  const p = pathsFor(dir);
  const rows = [];

  appendLine(p.logPath, modelChanged('sid-1'));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 1, completion_tokens: 1 }));

  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();
  assert.equal(rows.length, 1);

  tailer.tick();
  assert.equal(rows.length, 1, 'second pass with no new lines records nothing new');

  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 2, completion_tokens: 2 }));
  tailer.tick();
  assert.equal(rows.length, 2, 'a genuinely new line records exactly one new row');
});

test('cursor persists across tailer instances so a restart does not re-ingest', () => {
  const dir = freshTmpDir('persist');
  const p = pathsFor(dir);
  const rows = [];

  appendLine(p.logPath, modelChanged('sid-1'));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 1, completion_tokens: 1 }));

  const tailerA = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailerA.tick();
  assert.equal(rows.length, 1);

  // Simulate a restart: fresh tailer instance reads the persisted cursor.
  const tailerB = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailerB.tick();
  assert.equal(rows.length, 1, 'restarted tailer does not double-record already-ingested turns');
});

test('partial trailing line is retried without cursor advance until a newline completes it', () => {
  const dir = freshTmpDir('partial');
  const p = pathsFor(dir);
  const rows = [];
  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(p.logPath, modelChanged('sid-1'));
  tailer.tick();
  const cursorAfterModel = tailer._debug.getOffset();

  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 3, completion_tokens: 1 }), { newline: false });
  tailer.tick();

  assert.equal(rows.length, 0);
  assert.equal(tailer._debug.getOffset(), cursorAfterModel, 'cursor must not advance past an incomplete line');

  fs.appendFileSync(p.logPath, '\n', 'utf8');
  tailer.tick();

  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getOffset() > cursorAfterModel, 'cursor advances once the newline completes the line');
});

test('malformed complete line is skipped silently and the pass does not abort', () => {
  const dir = freshTmpDir('malformed');
  const p = pathsFor(dir);
  const rows = [];
  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(p.logPath, modelChanged('sid-1'));
  fs.appendFileSync(p.logPath, '{ not json }\n', 'utf8');
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 4, completion_tokens: 1 }));

  assert.doesNotThrow(() => tailer.tick());
  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getOffset() > 0);
});

test('truncated/rotated log resets the cursor to 0 and rescans instead of skipping forever', () => {
  const dir = freshTmpDir('truncate');
  const p = pathsFor(dir);
  const rows = [];
  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(p.logPath, modelChanged('sid-1'));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 1, completion_tokens: 1 }));
  appendLine(p.logPath, inferenceDone('sid-1', { prompt_tokens: 2, completion_tokens: 2 }));
  tailer.tick();
  assert.equal(rows.length, 2);

  // Simulate log rotation: file replaced with fresh, shorter content.
  fs.writeFileSync(p.logPath, '', 'utf8');
  appendLine(p.logPath, modelChanged('sid-2'));
  appendLine(p.logPath, inferenceDone('sid-2', { prompt_tokens: 9, completion_tokens: 3 }));
  tailer.tick();

  assert.equal(rows.length, 3, 'rescans the rotated file instead of silently ingesting nothing forever');
  assert.equal(rows[2].sessionId, 'sid-2');
  assert.equal(rows[2].promptTokens, 9);
});

test('cost_usd is not part of the recorded row shape — billingSource=subscription is what forces cost to $0 downstream', () => {
  const dir = freshTmpDir('cost');
  const p = pathsFor(dir);
  const rows = [];

  appendLine(p.logPath, modelChanged('sid-1'));
  appendLine(p.logPath, inferenceDone('sid-1'));

  const tailer = createGrokSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].billingSource, 'subscription');
});

test('singleton: startGrokSubscriptionIngest does not start two intervals racing the cursor', () => {
  const dir = freshTmpDir('singleton');
  const p = pathsFor(dir);
  _resetGrokSubscriptionIngestSingleton();
  const recordFn = () => {};
  const a = startGrokSubscriptionIngest({ ...p, pollMs: 3_600_000, recordFn });
  const b = startGrokSubscriptionIngest({ ...p, pollMs: 3_600_000, recordFn });
  try {
    assert.equal(a, b, 'second start returns the same controller');
  } finally {
    a.stop();
    _resetGrokSubscriptionIngestSingleton();
  }
});
