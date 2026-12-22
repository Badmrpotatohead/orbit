// #4380 — Tests for the agy subscription sink ingester.
//
// Every test uses INJECTED temp paths and a FAKE clock — never the real
// ~/.orbit cursor/ledger/pending files (a FAILURE CONDITION otherwise).

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createAgySubscriptionTailer,
  startAgySubscriptionIngest,
  _resetAgySubscriptionIngestSingleton,
} from '../src/agy-subscription-ingest.js';

function freshTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `agy-ingest-${label}-`));
}

function pathsFor(dir) {
  return {
    sinkPath: path.join(dir, 'sink.jsonl'),
    cursorPath: path.join(dir, 'cursor.json'),
    pendingPath: path.join(dir, 'pending.json'),
    ledgerPath: path.join(dir, 'ledger.json'),
    quotaLedgerPath: path.join(dir, 'quota-ledger.json'),
  };
}

function snapshot(overrides = {}) {
  return {
    ts: '2026-06-30T00:00:00.000Z',
    conversation_id: 'conv-1',
    session_id: 'sess-1',
    model_id: 'Gemini 3.5 Flash (Low)',
    plan_tier: 'ultra',
    product: 'antigravity',
    agent_state: 'thinking',
    input_tokens: 0,
    output_tokens: 0,
    used_percentage: 0,
    context_window_size: 135000,
    quota: {},
    ...overrides,
  };
}

function appendLine(sinkPath, record, { newline = true } = {}) {
  fs.appendFileSync(sinkPath, JSON.stringify(record) + (newline ? '\n' : ''), 'utf8');
}

function makeClock(start = 1_000) {
  const state = { t: start };
  return {
    now: () => state.t,
    advance: (ms) => {
      state.t += ms;
    },
    set: (ms) => {
      state.t = ms;
    },
  };
}

test('aggregation + delta: takes the max, emits one row, computes quota delta', () => {
  const dir = freshTmpDir('agg');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: (args) => records.push(args),
  });

  appendLine(p.sinkPath, snapshot({
    input_tokens: 50,
    output_tokens: 20,
    quota: { 'gemini-weekly': { remaining_fraction: 0.8, reset_time: '2026-07-01T00:00:00Z', reset_in_seconds: 3600 } },
  }));
  appendLine(p.sinkPath, snapshot({
    input_tokens: 147,
    output_tokens: 84,
    quota: { 'gemini-weekly': { remaining_fraction: 0.7, reset_time: '2026-07-01T00:00:00Z', reset_in_seconds: 3000 } },
  }));
  appendLine(p.sinkPath, snapshot({
    input_tokens: 147,
    output_tokens: 89,
    quota: { 'gemini-weekly': { remaining_fraction: 0.6, reset_time: '2026-07-01T00:00:00Z', reset_in_seconds: 2400 } },
  }));

  tailer.tick(); // ingest, nothing idle yet
  assert.equal(records.length, 0, 'must not finalize before idle');

  clock.advance(90_001);
  tailer.tick(); // now idle → finalize

  assert.equal(records.length, 1, 'exactly one record');
  const row = records[0];
  assert.equal(row.promptTokens, 147, 'promptTokens = max input');
  assert.equal(row.completionTokens, 89, 'completionTokens = max output');
  assert.equal(row.billingSource, 'subscription');
  assert.equal(row.provider, 'google');
  assert.equal(row.callType, 'agy_subscription');
  assert.equal(row.agent, 'agy');
  assert.equal(row.usageSource, 'agy-statusline');
  assert.equal(row.sessionId, 'conv-1', 'top-level sessionId = conversation_id');
  assert.equal(row.ts, Date.parse('2026-06-30T00:00:00.000Z'));
  assert.equal(row.metadata.subscription.sessionId, 'sess-1', 'metadata sessionId = raw session_id');
  const meter = row.metadata.subscription.quotaDeltaByMeter['gemini-weekly'];
  assert.equal(meter.firstRemainingFraction, 0.8);
  assert.equal(meter.lastRemainingFraction, 0.6);
  assert.ok(Math.abs(meter.deltaRemainingFraction - 0.2) < 1e-9, 'delta = first - last');
});

test('quota-only movement: persists telemetry without fake token rows', () => {
  const dir = freshTmpDir('quota-only');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: (args) => records.push(args),
  });

  appendLine(p.sinkPath, snapshot({
    ts: '2026-07-05T19:20:00.000Z',
    input_tokens: 0,
    output_tokens: 0,
    conversation_id: 'quota-conv',
    model_id: 'gemini-2.5-pro',
    quota: { 'gemini-5h': { remaining_fraction: 0.25, reset_time: '2026-07-05T23:00:00Z', reset_in_seconds: 7200 } },
  }));
  appendLine(p.sinkPath, snapshot({
    ts: '2026-07-05T19:24:00.000Z',
    input_tokens: 0,
    output_tokens: 0,
    conversation_id: 'quota-conv',
    model_id: 'gemini-2.5-pro',
    quota: { 'gemini-5h': { remaining_fraction: 0, reset_time: '2026-07-05T23:00:00Z', reset_in_seconds: 6960 } },
  }));

  tailer.tick();
  assert.equal(records.length, 0, 'quota-only movement must not create api_usage rows');
  const pendingOnDisk = JSON.parse(fs.readFileSync(p.pendingPath, 'utf8'));
  assert.equal(pendingOnDisk.conversations['quota-conv'].quotaFirst['gemini-5h'].remaining_fraction, 0.25);
  assert.equal(pendingOnDisk.conversations['quota-conv'].quotaLast['gemini-5h'].remaining_fraction, 0);
  assert.ok(tailer._debug.getOffset() > 0, 'cursor can advance only after pending quota is durable');

  clock.advance(90_001);
  tailer.tick();

  assert.equal(records.length, 0, 'still no token/cost row after finalize');
  const quotaLedger = JSON.parse(fs.readFileSync(p.quotaLedgerPath, 'utf8'));
  assert.equal(quotaLedger.events.length, 1);
  assert.equal(quotaLedger.events[0].meter, 'gemini-5h');
  assert.equal(quotaLedger.events[0].firstRemainingFraction, 0.25);
  assert.equal(quotaLedger.events[0].lastRemainingFraction, 0);
  assert.equal(quotaLedger.events[0].conversationId, 'quota-conv');
  assert.equal(quotaLedger.events[0].modelId, 'gemini-2.5-pro');
  assert.equal(quotaLedger.events[0].source, 'agy-statusline');
  assert.equal(quotaLedger.latestByMeter['gemini-5h'].lastRemainingFraction, 0);
});

test('dedup / restart: a re-run over persisted state emits nothing', () => {
  const dir = freshTmpDir('restart');
  const p = pathsFor(dir);
  const clock = makeClock();

  appendLine(p.sinkPath, snapshot({ input_tokens: 100, output_tokens: 40 }));

  const firstRecords = [];
  const first = createAgySubscriptionTailer({ ...p, idleMs: 90_000, now: clock.now, recordFn: (a) => firstRecords.push(a) });
  first.tick();
  clock.advance(90_001);
  first.tick();
  assert.equal(firstRecords.length, 1, 'first run emits once');

  // Simulate a restart: brand-new tailer reading the SAME persisted cursor/
  // ledger/pending. Nothing new on the sink, ledger already records the tokens.
  const secondRecords = [];
  const second = createAgySubscriptionTailer({ ...p, idleMs: 90_000, now: clock.now, recordFn: (a) => secondRecords.push(a) });
  clock.advance(90_001);
  second.tick();
  assert.equal(secondRecords.length, 0, 'restart re-run emits nothing');
});

test('reset: a backwards counter starts a fresh baseline (never negative)', () => {
  const dir = freshTmpDir('reset');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const recordFn = (a) => records.push(a);

  appendLine(p.sinkPath, snapshot({ input_tokens: 147, output_tokens: 89 }));
  const t1 = createAgySubscriptionTailer({ ...p, idleMs: 90_000, now: clock.now, recordFn });
  t1.tick();
  clock.advance(90_001);
  t1.tick();
  assert.equal(records[0].promptTokens, 147);

  // Compaction reset the cumulative counter to a smaller value for the SAME
  // conversation_id. Delta must be the new max (30), never negative, never 147.
  appendLine(p.sinkPath, snapshot({ input_tokens: 30, output_tokens: 10 }));
  const t2 = createAgySubscriptionTailer({ ...p, idleMs: 90_000, now: clock.now, recordFn });
  t2.tick();
  clock.advance(90_001);
  t2.tick();

  assert.equal(records.length, 2, 'second window emits a row');
  assert.equal(records[1].promptTokens, 30, 'reset → delta = new max, not negative');
  assert.equal(records[1].completionTokens, 10);
});

test('interleave: nothing finalizes until idle; idle only the stale conversation', () => {
  const dir = freshTmpDir('interleave');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: (a) => records.push(a),
  });

  // Interleaved A,B,A,B status lines all seen at the same wall time.
  appendLine(p.sinkPath, snapshot({ conversation_id: 'A', session_id: 'sA', input_tokens: 10, output_tokens: 5 }));
  appendLine(p.sinkPath, snapshot({ conversation_id: 'B', session_id: 'sB', input_tokens: 20, output_tokens: 8 }));
  appendLine(p.sinkPath, snapshot({ conversation_id: 'A', session_id: 'sA', input_tokens: 40, output_tokens: 12 }));
  appendLine(p.sinkPath, snapshot({ conversation_id: 'B', session_id: 'sB', input_tokens: 60, output_tokens: 18 }));
  tailer.tick();
  assert.equal(records.length, 0, 'nothing finalizes immediately');

  // Keep B active a moment later; A stays stale.
  clock.advance(10_000);
  appendLine(p.sinkPath, snapshot({ conversation_id: 'B', session_id: 'sB', input_tokens: 75, output_tokens: 22 }));
  tailer.tick();
  assert.equal(records.length, 0, 'still nothing finalizes — neither idle yet');

  // Advance so A is idle (>90s since its last snapshot) but B is not.
  clock.advance(85_000); // A last-seen was 90_000 ago total; B only 85_000 ago
  tailer.tick();
  assert.equal(records.length, 1, 'only the stale conversation finalizes');
  assert.equal(records[0].sessionId, 'A');
  assert.equal(records[0].promptTokens, 40);
});

test('partial trailing line: cursor does not advance until the line completes', () => {
  const dir = freshTmpDir('partial');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: (a) => records.push(a),
  });

  // Append a complete JSON object WITHOUT a trailing newline.
  appendLine(p.sinkPath, snapshot({ input_tokens: 55, output_tokens: 25 }), { newline: false });
  tailer.tick();
  assert.equal(tailer._debug.getOffset(), 0, 'cursor must not advance past an incomplete line');
  assert.equal(Object.keys(tailer._debug.getPending()).length, 0, 'no record captured yet');

  // Complete the line with a newline; now it should process.
  fs.appendFileSync(p.sinkPath, '\n', 'utf8');
  tailer.tick();
  assert.ok(tailer._debug.getOffset() > 0, 'cursor advances once the line is complete');
  assert.equal(Object.keys(tailer._debug.getPending()).length, 1, 'record now captured');

  clock.advance(90_001);
  tailer.tick();
  assert.equal(records.length, 1);
  assert.equal(records[0].promptTokens, 55);
});

test('malformed complete line: skipped without crashing, cursor advances past it', () => {
  const dir = freshTmpDir('malformed');
  const p = pathsFor(dir);
  const clock = makeClock();
  const records = [];
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: (a) => records.push(a),
  });

  fs.appendFileSync(p.sinkPath, '{ this is not json }\n', 'utf8');
  appendLine(p.sinkPath, snapshot({ input_tokens: 12, output_tokens: 6 }));
  assert.doesNotThrow(() => tailer.tick());
  assert.ok(tailer._debug.getOffset() > 0, 'cursor advanced past both lines');

  clock.advance(90_001);
  tailer.tick();
  assert.equal(records.length, 1, 'the valid line still records');
  assert.equal(records[0].promptTokens, 12);
});

test('unpriced model: a throwing recordFn never crashes finalize', () => {
  const dir = freshTmpDir('unpriced');
  const p = pathsFor(dir);
  const clock = makeClock();
  const tailer = createAgySubscriptionTailer({
    ...p,
    idleMs: 90_000,
    now: clock.now,
    recordFn: () => {
      throw new Error('simulated unpriced-model recorder failure');
    },
  });

  appendLine(p.sinkPath, snapshot({ input_tokens: 99, output_tokens: 33 }));
  tailer.tick();
  clock.advance(90_001);
  assert.doesNotThrow(() => tailer.tick(), 'finalize must not throw on recorder failure');
  assert.equal(Object.keys(tailer._debug.getPending()).length, 0, 'conversation still cleared from pending');
});

test('singleton: startAgySubscriptionIngest does not start two intervals', () => {
  const dir = freshTmpDir('singleton');
  const p = pathsFor(dir);
  _resetAgySubscriptionIngestSingleton();
  const recordFn = () => {};
  const a = startAgySubscriptionIngest({ ...p, pollMs: 3_600_000, recordFn });
  const b = startAgySubscriptionIngest({ ...p, pollMs: 3_600_000, recordFn });
  try {
    assert.equal(a, b, 'second start returns the same controller — no second interval');
  } finally {
    a.stop();
    _resetAgySubscriptionIngestSingleton();
  }
});
