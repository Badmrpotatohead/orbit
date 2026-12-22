import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createIncrementalPtyScanner } from '../src/pty-stream-scan-core.js';
import { createPtyStreamRuntime } from '../src/pty-stream-ingest.js';
import { createPtyStreamWorkerPool } from '../src/pty-stream-worker-pool.js';
import {
  PTY_SCAN_COVERAGE_GRACE_MS,
  createPtyScanCoverageTracker,
} from '../src/pty-scan-coverage.js';
import {
  freezeCodexFirstTurnScanOffset,
  planPtyCompletionReportObservation,
} from '../src/pty-completion-observer-policy.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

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

function spawnAgentPtyBlock() {
  const start = serverSource.indexOf('async function spawnAgentPtyAsChild(');
  const end = serverSource.indexOf('\n  const activeCodeProcesses = new Map()', start);
  assert.ok(start >= 0 && end > start, 'spawnAgentPtyAsChild must remain in server.js');
  return serverSource.slice(start, end);
}

function hooksMenuBytes() {
  return [
    '\x1b[?25l\x1b[2K\rHooks need review\r\n',
    '\x1b[2K\r2 hooks are new or changed\r\n',
    '\x1b[2K\r› 1. Review hooks\r\n',
    '\x1b[2K\r  2. Trust all and continue\r\n',
    '\x1b[2K\r  3. Continue without trusting\r\n',
    '\x1b[5A\x1b[2K\rHooks need review\r\n',
    '\x1b[2K\r  2 hooks are new or changed\r\n',
    '\x1b[2K\r› 1. Review hooks\r\n',
    '\x1b[2K\r  2. Trust all and continue\r\n',
    '\x1b[2K\r  3. Continue without trusting\r\n\x1b[?25h',
  ].join('');
}

const ECHO_REPORT = [
  '<completion_report>',
  'STATUS: Shipped',
  'SUMMARY: echoed from the submitted prompt before Codex painted a turn.',
  'FILES: src/server.js',
  'COMMIT: abcdef1234567',
  'NOTES: none',
  'VERIFICATION: none declared',
  'TOKENS: unknown',
  '</completion_report>',
].join('\n');

test('#7517 Codex PTY bytes reach the scan worker before first turn', () => {
  const block = spawnAgentPtyBlock();
  assert.doesNotMatch(
    block,
    /shouldIngestChunk:\s*\(\)\s*=>\s*agentLabel\s*!==\s*'codex'/,
    'the Codex first-turn ingest gate must be deleted so startup menus are scanned',
  );
  assert.doesNotMatch(block, /shouldIngestChunk:/);
  assert.match(block, /ingestChunk:\s*\(buf\)\s*=>/);
  assert.match(block, /kind === 'interactive_prompt'/);
  assert.doesNotMatch(
    block.slice(block.indexOf('if (kind === \'interactive_prompt\')'), block.indexOf('if (kind === \'quota\'')),
    /firstTurn|completionReportFirstTurnDetected|_codexFirstTurnScanOffset/,
    'interactive-prompt handling must not be gated by first turn',
  );
});

test('#7517 hooks menu before the first-turn marker is answered with Down+Enter exactly once', async () => {
  const firstTurnDetected = () => false;
  const writes = [];
  const fired = new Set();
  const runtime = createPtyStreamRuntime({
    transferFlushMs: 0,
    createPool: (opts) => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  try {
    const session = runtime.open('codex-hooks-pre-turn', {
      agentLabel: 'codex',
      commitLog: () => true,
      onEvent: (event) => {
        if (event.metadata?.kind !== 'interactive_prompt') return;
        if (firstTurnDetected()) throw new Error('hooks menu must be handled before first turn');
        const { label, once, response } = event.metadata;
        if (once && fired.has(label)) return;
        fired.add(label);
        writes.push(response);
      },
    });
    session.push(hooksMenuBytes());
    await waitFor(() => writes.length > 0);
    assert.deepEqual(writes, ['\x1b[B\r']);
    session.push(hooksMenuBytes());
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(writes, ['\x1b[B\r']);
  } finally {
    await runtime.dispose();
  }
});

test('#7517 prompt-echo completion report delivered after the live first-turn flag flips is rejected', async () => {
  let resolveLog;
  const logGate = new Promise((resolve) => { resolveLog = resolve; });
  const delivered = [];
  const runtime = createPtyStreamRuntime({
    transferFlushMs: 0,
    createPool: (opts) => createPtyStreamWorkerPool({ ...opts, WorkerImpl: FakeScanWorker }),
  });
  try {
    const session = runtime.open('codex-echo-race', {
      agentLabel: 'codex',
      commitLog: () => logGate,
      onEvent: (event) => delivered.push(event),
    });
    const echoBytes = Buffer.byteLength(ECHO_REPORT);
    session.push(ECHO_REPORT);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(delivered.length, 0, 'worker event must stay queued until the log commits');

    const liveFirstTurnDetected = true;
    const firstTurnScanOffset = freezeCodexFirstTurnScanOffset({
      detected: liveFirstTurnDetected,
      scanStreamBytes: echoBytes,
    });
    resolveLog();
    await waitFor(() => delivered.some((event) => event.metadata?.kind === 'completion_report'));

    const report = delivered.find((event) => event.metadata?.kind === 'completion_report');
    assert.ok(report, 'the echo must still reach the worker so offset gating can see it');
    assert.equal(typeof report.metadata.streamEndOffset, 'number');
    assert.ok(report.metadata.streamEndOffset <= firstTurnScanOffset);

    const decision = planPtyCompletionReportObservation({
      agentLabel: 'codex',
      codexFirstTurnDetected: liveFirstTurnDetected,
      firstTurnScanOffset,
      reportStreamEndOffset: report.metadata.streamEndOffset,
      rawReport: report.metadata.rawReport || report.metadata.clean,
      parsedReport: report.metadata.parsedReport,
    });
    assert.equal(decision.accept, false);
    assert.equal(decision.reason, 'codex-pre-first-turn');
  } finally {
    await runtime.dispose();
  }
});

test('#7517 first-turn offset stays unfrozen until detection, including a zero boundary', () => {
  assert.equal(freezeCodexFirstTurnScanOffset({ alreadyFrozen: null, detected: false, scanStreamBytes: 40 }), null);
  assert.equal(freezeCodexFirstTurnScanOffset({ detected: true, scanStreamBytes: 0 }), 0);
  assert.equal(freezeCodexFirstTurnScanOffset({ alreadyFrozen: 0, detected: true, scanStreamBytes: 80 }), 0);
});

test('#7517 a genuine report after the first-turn scan offset is still accepted', () => {
  const decision = planPtyCompletionReportObservation({
    agentLabel: 'codex',
    codexFirstTurnDetected: true,
    firstTurnScanOffset: 400,
    reportStreamEndOffset: 900,
    rawReport: ECHO_REPORT,
  });
  assert.equal(decision.accept, true);
  assert.equal(decision.reason, 'eligible');
});

test('#7517 Codex output with a zero scan cursor past the grace period faults, not gated', () => {
  let nowMs = 5_000;
  const tracker = createPtyScanCoverageTracker({
    sessionId: 'codex--q12131',
    harness: 'codex',
    now: () => nowMs,
  });
  tracker.observeRaw(hooksMenuBytes());
  nowMs += PTY_SCAN_COVERAGE_GRACE_MS;
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.state, 'fault');
  assert.notEqual(snapshot.state, 'gated');
  assert.equal(snapshot.scanBytes, 0);
  assert.ok(snapshot.eligibleRawBytes > 0);
  assert.match(snapshot.message, /codex--q12131/);
});

test('#7517 spawnAgentPtyAsChild records the first-turn boundary as a scan-stream offset', () => {
  const block = spawnAgentPtyBlock();
  assert.match(block, /freezeCodexFirstTurnScanOffset/);
  assert.match(block, /firstTurnScanOffset: _codexFirstTurnScanOffset/);
  assert.match(block, /reportStreamEndOffset: meta\.streamEndOffset/);
  assert.doesNotMatch(block, /const scanEligible = agentLabel !== 'codex'/);
  assert.match(block, /_ptyScanCoverage\.observeRaw\(data\)/);
});
