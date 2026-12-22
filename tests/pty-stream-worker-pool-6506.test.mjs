import assert from 'node:assert/strict';
import test from 'node:test';

import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import {
  PTY_STREAM_BACKLOG_BYTES,
  PTY_STREAM_WORKER_COUNT,
  createPtyStreamWorkerPool,
} from '../src/pty-stream-worker-pool.js';

class FakeScanWorker {
  constructor() {
    this.listeners = { message: [], error: [], exit: [] };
    this.scanners = new Map();
    this.terminated = false;
    queueMicrotask(() => this.emit('message', { type: 'ready' }));
  }

  on(event, fn) {
    this.listeners[event]?.push(fn);
  }

  emit(event, ...args) {
    for (const fn of this.listeners[event] || []) fn(...args);
  }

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
      if (message.tail) {
        const events = this.scanners.get(sessionId).resetFromTail(Buffer.from(message.tail), message.seq || 0);
        for (const event of events) this.emit('message', event);
      }
      return;
    }
    if (message?.type === 'close') {
      this.scanners.delete(sessionId);
      return;
    }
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

  terminate() {
    this.terminated = true;
    return Promise.resolve();
  }

  removeAllListeners() {
    this.listeners = { message: [], error: [], exit: [] };
  }
}

function waitFor(predicate, { timeoutMs = 1000 } = {}) {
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

test('pool is capped at two workers and fairly drains per-session deques', async () => {
  const seen = [];
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: FakeScanWorker,
    onEvent: (event) => seen.push(event),
  });
  assert.equal(pool.workerCount, PTY_STREAM_WORKER_COUNT);
  assert.equal(PTY_STREAM_WORKER_COUNT, 2);

  pool.open('alpha', { agentLabel: 'claude' });
  pool.open('beta', { agentLabel: 'claude' });
  const report = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: fair-drain',
    'FILES: none',
    'COMMIT: abcdef1234567',
    'NOTES: none',
    'TOKENS: unknown',
    '</completion_report>',
  ].join('\n');
  pool.enqueue('alpha', 'noise-a', 1);
  pool.enqueue('beta', report, 1);
  await waitFor(() => seen.some((event) => event.sessionId === 'beta' && event.metadata?.kind === 'completion_report'));
  assert.ok(seen.every((event) => event.sessionId === 'alpha' || event.sessionId === 'beta'));
  await pool.dispose();
});

test('backlog above 16MB pauses ingest instead of growing the worker queue', async () => {
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: FakeScanWorker,
    maxBacklogBytes: PTY_STREAM_BACKLOG_BYTES,
  });
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let accepted = 0;
  let paused = false;
  for (let i = 0; i < 20; i += 1) {
    const result = pool.enqueue('loud', chunk, i + 1);
    if (result.accepted) accepted += 1;
    if (result.paused) {
      paused = true;
      break;
    }
  }
  assert.equal(paused, true);
  assert.ok(pool.queuedBytes <= PTY_STREAM_BACKLOG_BYTES);
  assert.ok(accepted <= 16);
  const afterPause = pool.enqueue('loud', chunk, 99);
  assert.equal(afterPause.accepted, false);
  assert.equal(afterPause.paused, true);
  await pool.dispose();
});

test('worker crash replays the retained 64KB tail and never falls back to a main-thread scan', async () => {
  let created = 0;
  const events = [];
  const degraded = [];
  class CountingWorker extends FakeScanWorker {
    constructor(...args) {
      super(...args);
      created += 1;
    }
  }
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: CountingWorker,
    onEvent: (event) => events.push(event),
    onDegraded: (info) => degraded.push(info),
  });
  pool.open('s', { agentLabel: 'claude' });
  pool.enqueue('s', 'prefix '.repeat(100), 1);
  await waitFor(() => created >= 2);
  const before = created;
  pool.crashWorkerForTest(0, new Error('synthetic crash'));
  await waitFor(() => created > before);
  const state = pool.sessionState('s');
  assert.ok(state.tailBytes > 0);
  assert.equal(state.detectionDegraded, false);
  assert.equal(degraded.length, 0);
  assert.equal(events.some((event) => event.type === 'scan-main-thread'), false);
  await pool.dispose();
});

test('failed worker recovery marks detection degraded instead of scanning on this thread', async () => {
  let attempts = 0;
  class FailAfterBootWorker extends FakeScanWorker {
    constructor(...args) {
      super(...args);
      attempts += 1;
      if (attempts > 2) throw new Error('cannot respawn');
    }
  }
  const degraded = [];
  const pool = createPtyStreamWorkerPool({
    WorkerImpl: FailAfterBootWorker,
    onDegraded: (info) => degraded.push(info),
  });
  pool.open('dead', { agentLabel: 'claude' });
  pool.crashWorkerForTest(0, new Error('boom'));
  await waitFor(() => degraded.some((info) => info.sessionId === 'dead'));
  const state = pool.sessionState('dead');
  assert.equal(state.detectionDegraded, true);
  const result = pool.enqueue('dead', 'later-chunk', 2);
  assert.equal(result.degraded, true);
  assert.equal(result.accepted, false);
  await pool.dispose();
});

test('LRU eviction closes the evicted session on its worker instead of orphaning its scanner', async () => {
  const spawned = [];
  class TrackedWorker extends FakeScanWorker {
    constructor(...args) {
      super(...args);
      spawned.push(this);
    }
  }
  const maxSessions = 3;
  const pool = createPtyStreamWorkerPool({ WorkerImpl: TrackedWorker, maxSessions });
  const liveScanners = () => spawned.reduce((total, worker) => total + worker.scanners.size, 0);
  const hasScanner = (id) => spawned.some((worker) => worker.scanners.has(id));

  // Drive each session all the way through to its worker so the worker really
  // holds a live incremental scanner for it before the next session evicts it.
  const feed = async (id) => {
    pool.open(id, { agentLabel: 'claude' });
    pool.enqueue(id, `chunk-for-${id}`, 1);
    await waitFor(() => hasScanner(id));
  };

  for (let i = 0; i < maxSessions; i += 1) await feed(`sess-${i}`);
  assert.equal(liveScanners(), maxSessions, 'every opened session reached a worker scanner');

  // Now push past the cap. Each new session evicts the oldest one.
  for (let i = maxSessions; i < maxSessions + 3; i += 1) await feed(`sess-${i}`);

  // The evicted sessions must be gone from BOTH the pool map and the workers.
  // An eviction that only deletes the map entry leaves the worker-side scanner
  // (and its retained 64KB tail) alive for the life of the process.
  for (let i = 0; i < maxSessions; i += 1) {
    assert.equal(pool.sessionState(`sess-${i}`), null, `sess-${i} is evicted from the pool`);
    assert.equal(hasScanner(`sess-${i}`), false, `evicted sess-${i} is closed on its worker`);
  }
  assert.equal(liveScanners(), maxSessions,
    'worker-side scanner count stays pinned to the session cap');
  assert.equal(hasScanner(`sess-${maxSessions + 2}`), true, 'the newest session stays live');
  assert.equal(pool.queuedBytes, 0, 'evicted bytes are released from the shared backlog');
  await pool.dispose();
});
