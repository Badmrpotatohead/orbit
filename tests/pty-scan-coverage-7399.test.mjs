import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createPtyMainThreadBatcher } from '../src/pty-main-thread-batcher.js';
import {
  PTY_SCAN_COVERAGE_GRACE_MS,
  createPtyScanCoverageTracker,
} from '../src/pty-scan-coverage.js';
import {
  PTY_STREAM_SCAN_PRIMER_BYTES,
  createPtyStreamRuntime,
} from '../src/pty-stream-ingest.js';

const trustGate = [
  'Do you trust the contents of this directory?',
  'C:\\fresh-project',
  'Yes, proceed    y',
  'No, quit        n',
].join('\n');

function heldSchedulers() {
  const timers = [];
  const immediates = [];
  return {
    timers,
    immediates,
    setTimeoutFn(fn) { timers.push(fn); return { unref() {} }; },
    clearTimeoutFn() {},
    setImmediateFn(fn) { immediates.push(fn); return { unref() {} }; },
    clearImmediateFn() {},
  };
}

test('#7399 reproduces pty-websocket output with a zero legacy scanner cursor', () => {
  const scheduler = heldSchedulers();
  let viewerBytes = 0;
  let legacyScannerBytes = 0;
  const batcher = createPtyMainThreadBatcher({
    ...scheduler,
    onBatch(payload) { legacyScannerBytes += payload.length; },
  });

  // /agent/terminal subscribes to the raw PTY independently of this batcher.
  viewerBytes += Buffer.byteLength(trustGate);
  batcher.enqueue(trustGate);

  assert.ok(viewerBytes > 0, 'the direct PTY viewer visibly receives the gate');
  assert.equal(legacyScannerBytes, 0, 'the timer-held wrapper has not fed the scanner');
  assert.equal(scheduler.timers.length, 1, 'the only legacy scanner path is waiting on the batch timer');
});

test('#7399 scanner ingress precedes the deferrable terminal fan-out', () => {
  const scheduler = heldSchedulers();
  let scannerBytes = 0;
  let terminalFanoutBytes = 0;
  const batcher = createPtyMainThreadBatcher({
    ...scheduler,
    onIngress(payload) { scannerBytes += payload.length; },
    onBatch(payload) { terminalFanoutBytes += payload.length; },
  });

  batcher.enqueue(trustGate);

  assert.equal(scannerBytes, Buffer.byteLength(trustGate));
  assert.equal(terminalFanoutBytes, 0, 'expensive terminal work remains deferred');
});

test('#7399 the startup scan primer bypasses a held transfer timer', () => {
  const enqueued = [];
  const pool = {
    ingestPaused: false,
    open() {},
    close() {},
    enqueue(sessionId, bytes, seq) {
      enqueued.push({ sessionId, text: Buffer.from(bytes).toString(), seq });
      return { accepted: true };
    },
    snapshot() { return {}; },
    dispose() { return Promise.resolve(); },
  };
  const held = heldSchedulers();
  const runtime = createPtyStreamRuntime({ pool, ...held });
  const session = runtime.open('fresh-grok', { agentLabel: 'grok', commitLog: () => true });

  const result = session.push(trustGate);

  assert.equal(result.bytes, Buffer.byteLength(trustGate));
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].text, trustGate);
  assert.ok(PTY_STREAM_SCAN_PRIMER_BYTES >= 18_645, 'primer covers the measured q12027 startup span');
});

test('#7399 uncovered live output faults with the session and harness named', () => {
  let nowMs = 1_000;
  const tracker = createPtyScanCoverageTracker({
    sessionId: 'cadenze--q12027',
    harness: 'grok',
    now: () => nowMs,
  });
  tracker.observeRaw(trustGate, { eligible: true });
  nowMs += PTY_SCAN_COVERAGE_GRACE_MS;

  const snapshot = tracker.snapshot();
  assert.equal(snapshot.state, 'fault');
  assert.equal(snapshot.rawBytes, Buffer.byteLength(trustGate));
  assert.equal(snapshot.scanBytes, 0);
  assert.match(snapshot.message, /cadenze--q12027/);
  assert.match(snapshot.message, /grok/);
});

test('#7399 covered sessions stay healthy on both viewer transports', () => {
  for (const transport of ['pty-websocket', 'durable-sse']) {
    let nowMs = 10_000;
    const tracker = createPtyScanCoverageTracker({ sessionId: `healthy-${transport}`, harness: 'codex', now: () => nowMs });
    tracker.observeRaw(trustGate, { eligible: true });
    tracker.observeScan(trustGate);
    nowMs += PTY_SCAN_COVERAGE_GRACE_MS * 2;
    const snapshot = tracker.snapshot();
    assert.equal(snapshot.state, 'covered', transport);
    assert.equal(snapshot.rawBytes, Buffer.byteLength(trustGate));
    assert.equal(snapshot.scanBytes, Buffer.byteLength(trustGate));
  }
});

test('#7517 Codex bytes are eligible coverage; a zero scan cursor faults instead of staying gated', () => {
  let nowMs = 20_000;
  const tracker = createPtyScanCoverageTracker({
    sessionId: 'codex--q12131',
    harness: 'codex',
    now: () => nowMs,
  });
  tracker.observeRaw(trustGate);
  nowMs += PTY_SCAN_COVERAGE_GRACE_MS;
  const snapshot = tracker.snapshot();
  assert.equal(snapshot.state, 'fault');
  assert.notEqual(snapshot.state, 'gated');
  assert.equal(snapshot.eligibleRawBytes, Buffer.byteLength(trustGate));
  assert.equal(snapshot.scanBytes, 0);

  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /const scanEligible = agentLabel !== 'codex'/);
  assert.doesNotMatch(server, /observeRaw\(data, \{ eligible: scanEligible \}\)/);
});

test('#7399 diagnostics surface the coverage fault and bound slot consumption', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const routes = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');

  assert.match(dashboard, /data-pty-scan-coverage-fault/);
  assert.match(dashboard, /Auto-response coverage/);
  assert.match(server, /createPtyScanCoverageTracker/);
  assert.match(spawn, /PTY_SCAN_COVERAGE_GRACE_MS/);
  assert.match(spawn, /killProcessTree\(e\.pid, e\._child, 'pty-scan-coverage-fault'\)/);
  assert.match(routes, /scanCoverage/);
});
