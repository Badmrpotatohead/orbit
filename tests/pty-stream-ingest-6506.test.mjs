import assert from 'node:assert/strict';
import test from 'node:test';

import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { createPtyStreamRuntime } from '../src/pty-stream-ingest.js';
import { createPtyStreamWorkerPool } from '../src/pty-stream-worker-pool.js';

class FakeScanWorker {
  constructor() {
    this.listeners = { message: [], error: [], exit: [] };
    this.scanners = new Map();
    queueMicrotask(() => this.emit('message', { type: 'ready' }));
  }
  on(event, fn) { this.listeners[event]?.push(fn); }
  emit(event, ...args) { for (const fn of this.listeners[event] || []) fn(...args); }
  postMessage(message) {
    const sessionId = String(message?.sessionId || '');
    if (message?.type === 'open') {
      this.scanners.set(sessionId, createIncrementalPtyScanner({
        sessionId,
        agentLabel: message.agentLabel || '',
      }));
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
  terminate() { return Promise.resolve(); }
  removeAllListeners() { this.listeners = { message: [], error: [], exit: [] }; }
}

function waitFor(predicate, timeoutMs = 1000) {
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

const report = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: ingest-order',
  'FILES: none',
  'COMMIT: abcdef1234567',
  'NOTES: none',
  'TOKENS: unknown',
  '</completion_report>',
].join('\n');

test('lifecycle events wait until prior seqs are committed to log and transport', async () => {
  let resolveLog;
  const logGate = new Promise((resolve) => { resolveLog = resolve; });
  const delivered = [];
  const transported = [];
  const runtime = createPtyStreamRuntime({
    transferFlushMs: 0,
    createPool: (opts) => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  const session = runtime.open('ord', {
    agentLabel: 'claude',
    commitLog: () => logGate,
    publishTransport: (payload) => transported.push(payload.toString()),
    onEvent: (event) => delivered.push(event),
  });

  session.push(report);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(delivered.length, 0, 'must not finalize a marker before the log sink commits');
  assert.equal(session.lastSeq, 1);
  assert.equal(session.transportSeq, 1);
  assert.equal(session.durableSeq, 0);

  resolveLog();
  await waitFor(() => delivered.some((event) => event.metadata?.kind === 'completion_report'));
  assert.equal(session.durableSeq, 1);
  assert.ok(delivered[0].seq <= session.durableSeq);
  assert.ok(delivered[0].seq <= session.transportSeq);
  await runtime.dispose();
});

test('push assigns a strictly monotonic per-session sequence and does not scan on this thread', () => {
  const runtime = createPtyStreamRuntime({
    createPool: (opts) => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  const session = runtime.open('mono', { agentLabel: 'claude' });
  assert.equal(session.push('a').seq, 1);
  assert.equal(session.push('b').seq, 2);
  assert.equal(session.push('c').seq, 3);
  assert.equal(session.lastSeq, 3);
  return runtime.dispose();
});

for (const [name, commitLog] of [
  ['missing sink', null], ['disk rejection', () => Promise.reject(new Error('disk full'))],
  ['sync failure', () => { throw new Error('disk full'); }], ['false return', () => false],
]) test(`no durable acknowledgement on ${name}`, async () => {
  const degraded = [];
  const events = [];
  const runtime = createPtyStreamRuntime({
    transferFlushMs: 0,
    createPool: opts => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  try {
    const session = runtime.open('failure', { commitLog, onEvent: e => events.push(e), onDegraded: e => degraded.push(e) });
    session.push(report);
    session.push('later output');
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(session.durableSeq, 0);
    assert.equal(events.length, 0);
    assert.match(degraded[0].reason, /durable-log-write-failed/);
  } finally { await runtime.dispose(); }
});

test('out-of-order log writes cannot acknowledge a durable gap', async () => {
  const gates = [];
  const runtime = createPtyStreamRuntime({
    createPool: opts => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  try {
    const session = runtime.open('gap', { commitLog: () => new Promise(resolve => gates.push(resolve)) });
    session.push('one'); session.push('two');
    gates[1](); await Promise.resolve();
    assert.equal(session.durableSeq, 0);
    gates[0](); await Promise.resolve();
    assert.equal(session.durableSeq, 2);
  } finally { await runtime.dispose(); }
});

test('concurrent launches sharing a pool slot keep scanner evidence separate', async () => {
  const runtime = createPtyStreamRuntime({
    transferFlushMs: 0,
    createPool: opts => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  const events = [];
  try {
    for (const [launch, commit] of [['first', 'a'.repeat(40)], ['second', 'b'.repeat(40)]]) {
      const session = runtime.open(`same-pool-slot:${launch}`, { commitLog: () => true, onEvent: event => events.push(event) });
      session.push(report.replace('abcdef1234567', commit));
    }
    await waitFor(() => events.filter(e => e.metadata?.kind === 'completion_report').length === 2);
    const captures = events.filter(e => e.metadata?.kind === 'completion_report');
    assert.equal(captures.find(e => e.sessionId.endsWith(':first')).metadata.parsedReport.commit, 'a'.repeat(40));
    assert.equal(captures.find(e => e.sessionId.endsWith(':second')).metadata.parsedReport.commit, 'b'.repeat(40));
  } finally { await runtime.dispose(); }
});
