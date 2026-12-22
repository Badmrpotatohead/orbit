// Stage C1 — PTY report-transport hardening.
//
// Three defects the pool shipped since #6506, one test each:
//   1. backpressure DROPPED chunks with no replay when pressure cleared, so a
//      completion report that landed inside the dropped span was gone for good;
//   2. degradation was never re-evaluated against what the retained tail could
//      actually cover, so the pool could neither honestly clear it nor honestly
//      describe what was lost;
//   3. LRU eviction ended detection for a live run in total silence — no
//      onDegraded, so the owning run kept waiting for a report that could no
//      longer arrive.
//
// These are hostile on purpose: in the happy-path test the report is written
// ONLY into the span the pool refused, so a pool that does not replay cannot
// pass by accident.

import assert from 'node:assert/strict';
import test from 'node:test';

import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import {
  PTY_STREAM_REPLAY_TAIL_BYTES,
  createPtyStreamWorkerPool,
} from '../src/pty-stream-worker-pool.js';

const REPORT = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: report landed inside the dropped span',
  'FILES: src/pty-stream-worker-pool.js',
  'COMMIT: abcdef1234567',
  'NOTES: none',
  'TOKENS: unknown',
  '</completion_report>',
].join('\n');

/**
 * A worker whose readiness is under the test's control. Nothing drains while it
 * is gated, which is the only way to hold the pool in backpressure long enough
 * for a chunk to actually be refused.
 */
class GatedScanWorker {
  static latest = null;

  constructor() {
    this.listeners = { message: [], error: [], exit: [] };
    this.scanners = new Map();
    this.terminated = false;
    GatedScanWorker.latest = this;
  }

  on(event, fn) { this.listeners[event]?.push(fn); }

  emit(event, ...args) {
    for (const fn of this.listeners[event] || []) fn(...args);
  }

  /** Let the pool start draining. */
  release() { this.emit('message', { type: 'ready' }); }

  postMessage(message) {
    if (this.terminated) throw new Error('worker terminated');
    const sessionId = String(message?.sessionId || '');
    if (message?.type === 'open') {
      if (!this.scanners.has(sessionId)) {
        this.scanners.set(sessionId, createIncrementalPtyScanner({
          sessionId,
          agentLabel: message.agentLabel || '',
        }));
      }
      return;
    }
    if (message?.type === 'close') { this.scanners.delete(sessionId); return; }
    if (message?.type === 'chunk' || message?.type === 'replay') {
      let scanner = this.scanners.get(sessionId);
      if (!scanner) {
        scanner = createIncrementalPtyScanner({ sessionId, agentLabel: message.agentLabel || '' });
        this.scanners.set(sessionId, scanner);
      }
      const bytes = Buffer.from(message.buffer);
      const events = message.type === 'replay'
        ? scanner.resetFromTail(bytes, message.seq)
        : scanner.push(bytes, message.seq);
      for (const event of events) this.emit('message', event);
    }
  }

  terminate() { this.terminated = true; return Promise.resolve(); }

  removeAllListeners() { this.listeners = { message: [], error: [], exit: [] }; }
}

function waitFor(predicate, { timeoutMs = 2000 } = {}) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout'));
      setTimeout(tick, 5);
    };
    tick();
  });
}

test('a shrunken backlog ceiling keeps the 12/16 resume hysteresis while draining', async () => {
  const backpressure = [];
  const maxBacklogBytes = 64 * 1024;
  const chunkBytes = 8 * 1024;
  const resumeBytes = Math.floor(maxBacklogBytes * (12 / 16));
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: GatedScanWorker,
    workerCount: 1,
    maxBacklogBytes,
    onBackpressure: (state) => backpressure.push(state),
  });
  const gate = GatedScanWorker.latest;
  pool.open('scaled-hysteresis', { agentLabel: 'claude' });

  for (let i = 0; i < maxBacklogBytes / chunkBytes; i += 1) {
    assert.equal(
      pool.enqueue('scaled-hysteresis', Buffer.alloc(chunkBytes, 0x68), i + 1).accepted,
      true,
    );
  }
  const dropped = pool.enqueue('scaled-hysteresis', Buffer.alloc(chunkBytes, 0x69), 99);
  assert.equal(dropped.accepted, false, 'the full shrunken ceiling must engage backpressure');
  assert.equal(pool.ingestPaused, true);

  backpressure.length = 0;
  gate.release();

  const resumed = backpressure.find((state) => state.paused === false);
  assert.ok(resumed, 'draining below the scaled threshold must eventually resume ingest');
  assert.ok(
    resumed.queuedBytes <= resumeBytes,
    `ingest resumed at ${resumed.queuedBytes}B before the derived ${resumeBytes}B threshold`,
  );
  await pool.dispose();
});

test('a completion report dropped under backpressure is replayed once pressure clears', async () => {
  const events = [];
  const degraded = [];
  const backlog = 64 * 1024;
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: GatedScanWorker,
    workerCount: 1,
    maxBacklogBytes: backlog,
    onEvent: (event) => events.push(event),
    onDegraded: (info) => degraded.push(info),
  });
  const gate = GatedScanWorker.latest;
  pool.open('drop-and-replay', { agentLabel: 'claude' });

  // Fill the backlog while nothing can drain.
  let dropped = null;
  for (let i = 0; i < 12; i += 1) {
    const result = pool.enqueue('drop-and-replay', Buffer.alloc(8 * 1024, 0x61), i + 1);
    if (!result.accepted) { dropped = result; break; }
  }
  assert.ok(dropped, 'the pool must actually refuse a chunk');
  assert.equal(dropped.paused, true);

  // HOSTILE: the report is written ONLY into the refused span. It never reaches
  // a worker on the normal path, so only a replay can find it.
  const reportPush = pool.enqueue('drop-and-replay', REPORT, 99);
  assert.equal(reportPush.accepted, false, 'the report chunk is refused, not queued');
  assert.equal(reportPush.dropped, true);
  assert.equal(
    events.some((event) => event.metadata?.kind === 'completion_report'), false,
    'nothing can have detected the report yet — it was never sent to a worker',
  );

  const paused = pool.sessionState('drop-and-replay');
  assert.equal(paused.detectionDegraded, true, 'while blind, the pool says it is blind');
  assert.equal(paused.degradedReason, 'backpressure-drop');
  assert.equal(paused.scanStopped, false, 'a recoverable drop does not stop scanning');
  assert.equal(degraded.length, 0, 'a recoverable drop is not reported as terminal degradation');

  // Pressure clears.
  gate.release();

  await waitFor(() => events.some((event) => event.metadata?.kind === 'completion_report'));
  const report = events.find((event) => event.metadata?.kind === 'completion_report');
  assert.equal(report.sessionId, 'drop-and-replay');
  assert.match(report.metadata.rawReport, /report landed inside the dropped span/);

  const after = pool.sessionState('drop-and-replay');
  assert.equal(after.detectionDegraded, false, 'a provably covered replay clears the flag');
  assert.equal(after.degradedReason, null);
  assert.deepEqual(after.gapSpans, [], 'nothing was lost, so nothing is recorded as lost');
  assert.equal(after.droppedBytes, 0, 'the drop episode is closed');
  await pool.dispose();
});

test('a dropped span the retained tail cannot cover stays degraded and records the gap', async () => {
  const degraded = [];
  const replayTailBytes = 16 * 1024;
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: GatedScanWorker,
    workerCount: 1,
    maxBacklogBytes: 32 * 1024,
    replayTailBytes,
    onDegraded: (info) => degraded.push(info),
  });
  const gate = GatedScanWorker.latest;
  pool.open('uncoverable', { agentLabel: 'claude' });

  let droppedBytes = 0;
  for (let i = 0; i < 40; i += 1) {
    const chunk = Buffer.alloc(8 * 1024, 0x62);
    const result = pool.enqueue('uncoverable', chunk, i + 1);
    if (!result.accepted) droppedBytes += chunk.length;
  }
  assert.ok(droppedBytes > replayTailBytes,
    `the dropped span (${droppedBytes}B) must exceed the retained tail (${replayTailBytes}B)`);

  gate.release();
  await waitFor(() => degraded.length > 0);

  const state = pool.sessionState('uncoverable');
  assert.equal(state.detectionDegraded, true, 'an uncoverable gap is never silently cleared');
  assert.equal(state.degradedReason, 'backpressure-gap');
  assert.equal(state.gapSpans.length, 1, 'the gap is recorded, not merely implied');

  const gap = state.gapSpans[0];
  assert.ok(gap.spanBytes >= droppedBytes, 'the recorded span covers every dropped byte');
  assert.equal(gap.retainedTailBytes, replayTailBytes);
  assert.equal(gap.uncoveredBytes, gap.spanBytes - gap.retainedTailBytes);
  assert.ok(gap.uncoveredBytes > 0, 'the honest answer is a positive number of lost bytes');
  assert.match(gap.firstDropAt, /^\d{4}-\d{2}-\d{2}T/, 'the gap says WHEN, not just how much');
  assert.match(gap.lastDropAt, /^\d{4}-\d{2}-\d{2}T/);

  // The owning run is told, so it can settle on git evidence (Stage C2).
  const notice = degraded.find((info) => info.sessionId === 'uncoverable');
  assert.ok(notice, 'the gap fires the degradation callback');
  assert.equal(notice.gap.uncoveredBytes, gap.uncoveredBytes);
  assert.match(notice.reason, /backpressure gap/);
  await pool.dispose();
});

test('LRU eviction fires the degradation callback instead of ending detection silently', async () => {
  const degraded = [];
  const maxSessions = 2;
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: GatedScanWorker,
    maxSessions,
    onDegraded: (info) => degraded.push(info),
  });
  GatedScanWorker.latest.release();

  pool.open('run-a', { agentLabel: 'claude' });
  pool.open('run-b', { agentLabel: 'claude' });
  assert.equal(degraded.length, 0, 'nothing is degraded while under the cap');

  pool.open('run-c', { agentLabel: 'claude' });

  assert.equal(pool.sessionState('run-a'), null, 'the oldest session is evicted');
  const notice = degraded.find((info) => info.sessionId === 'run-a');
  assert.ok(notice, 'eviction must reach the same callback a backpressure gap uses');
  assert.equal(notice.evicted, true);
  assert.match(notice.reason, /evicted/i);
  assert.equal(degraded.filter((info) => info.sessionId === 'run-b').length, 0,
    'surviving sessions are not degraded');
  await pool.dispose();
});

test('the retained replay tail is large enough to hold a worst-case completion report', () => {
  // 64KB (PTY_SCAN_TAIL_BYTES, the worker\'s scan window) is inside the range a
  // real report can reach once a TUI agent repaints it — see the sizing note on
  // the constant. The replay tail is sized separately for that reason.
  assert.equal(PTY_STREAM_REPLAY_TAIL_BYTES, 256 * 1024);
  assert.ok(PTY_STREAM_REPLAY_TAIL_BYTES > 64 * 1024);
  // …and still far under the 16MB backlog ceiling that exists because of a real
  // OOM history. This is a bounded bump, not unbounded buffering.
  assert.ok(PTY_STREAM_REPLAY_TAIL_BYTES < 16 * 1024 * 1024);
});
