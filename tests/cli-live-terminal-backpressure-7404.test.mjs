import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import xtermHeadless from '@xterm/headless';

import { createPtySession } from '../src/server.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;
const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const agentRoute = readFileSync(new URL('../src/routes/agent.js', import.meta.url), 'utf8');

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.frames = [];
    this.closeEvent = null;
  }

  send(raw) { this.frames.push(JSON.parse(raw)); }
  ping() {}
  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closeEvent = { code, reason };
    this.emit('close', code, Buffer.from(reason));
  }
}

class FakePty extends EventEmitter {
  constructor() {
    super();
    this.cols = 132;
    this.rows = 40;
  }

  onData(handler) {
    this.on('data', handler);
    return { dispose: () => this.off('data', handler) };
  }

  onExit(handler) {
    this.on('exit', handler);
    return { dispose: () => this.off('exit', handler) };
  }

  write() {}
  resize() {}
}

const writeTerminal = (term, data) => new Promise((resolve) => term.write(data, resolve));
const terminalLines = (term) => Array.from(
  { length: term.buffer.active.length },
  (_, index) => term.buffer.active.getLine(index)?.translateToString(true) || '',
);

test('#7404 WebSocket backpressure records the exact blind span and declares mirror repaint recovery', async (t) => {
  const ws = new FakeWs();
  t.after(() => ws.close());
  const pty = new FakePty();
  const viewerStates = [];
  const logs = [];

  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: { beginSnapshot: () => ({ cutoff: 0, promise: Promise.resolve('\x1b[2J\x1b[Hauthoritative') }) },
    getScrollback: () => 'retained',
    replayRawBeforeSnapshot: true,
    replayLabel: 'session=7404 runner=grok',
    sessionId: 'orbit--q7404',
    initialOffset: 5_266_516,
    resizePty: () => Promise.resolve(),
    onViewerState: (state) => viewerStates.push(state),
    logFn: (line) => logs.push(line),
    initialResizeTimeoutMs: 1_000,
  });

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 40 } })));
  await nextTurn();
  await nextTurn();
  ws.bufferedAmount = 512 * 1024;
  pty.emit('data', 'lost-frame');

  assert.deepEqual(ws.closeEvent, { code: 1013, reason: 'viewer backpressure; reconnect' });
  assert.equal(viewerStates.length, 1);
  assert.equal(viewerStates[0].state, 'degraded');
  assert.equal(viewerStates[0].recovery, 'mirror-full-repaint');
  assert.equal(viewerStates[0].gap.offsetStart, 5_266_516);
  assert.equal(viewerStates[0].gap.offsetEnd, 5_266_526);
  assert.equal(viewerStates[0].gap.gapBytes, 10);
  assert.match(logs.at(-1), /gap=10 recovery=mirror-full-repaint/);
});

test('#7404 an incomplete retained window is corrected to the byte-exact recording by reset-and-snapshot repaint', async (t) => {
  const ws = new FakeWs();
  t.after(() => ws.close());
  const pty = new FakePty();
  const byteExactRecording = '\x1b[2J\x1b[HWorking\x1b[2;1Hknown-good pane';
  const snapshot = byteExactRecording;

  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: { beginSnapshot: () => ({ cutoff: 0, promise: Promise.resolve(snapshot) }) },
    getScrollback: () => '\x1b[99;99Hpartial-tail-without-its-prefix',
    replayRawBeforeSnapshot: true,
    replayLabel: 'session=7404 runner=grok',
    resizePty: () => Promise.resolve(),
    initialResizeTimeoutMs: 1_000,
  });

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 40 } })));
  await nextTurn();
  await nextTurn();

  const actual = new HeadlessTerminal({ cols: 132, rows: 40, allowProposedApi: true });
  const expected = new HeadlessTerminal({ cols: 132, rows: 40, allowProposedApi: true });
  await writeTerminal(actual, 'corrupt\r\nold pane');
  for (const frame of ws.frames.filter((item) => item.type === 'data')) {
    await writeTerminal(actual, '\x1b[0m\x1b[!p\x1b[r\x1b[2J\x1b[3J\x1b[H' + frame.data);
  }
  await writeTerminal(expected, byteExactRecording);

  assert.deepEqual(terminalLines(actual), terminalLines(expected));
  assert.deepEqual(
    ws.frames.filter((item) => item.type === 'data').map((item) => item.frameKind),
    ['retained-replay', 'screen-snapshot'],
  );
  actual.dispose();
  expected.dispose();
});

test('#7404 durable SSE pauses on response backpressure and exposes byte coverage', () => {
  assert.match(agentRoute, /if \(accepted === false\) responseBackpressured = true/);
  assert.match(agentRoute, /res\.once\('drain'/);
  assert.match(agentRoute, /if \(responseBackpressured\) \{ scheduleDeferredFlush\(\); return; \}/);
  assert.match(agentRoute, /type: 'viewer-state'/);
  assert.match(agentRoute, /recovery = 'durable-byte-replay'/);
  assert.match(agentRoute, /offsetStart,\s+offsetEnd,\s+replayOffset: offsetStart/);
  assert.match(agentRoute, /replayBytes: Math\.max\(0, offsetEnd - offsetStart\)/);
});

test('#7404 the pane stays visibly degraded until the known-good screen seed paints', () => {
  assert.match(dashboard, /Live terminal delivery fell behind\. The displayed screen is incomplete until Orbit restores it\./);
  assert.match(dashboard, /Live terminal is \$\{lag\} behind\. The screen is incomplete while Orbit replays the byte-exact recording\./);
  assert.match(dashboard, /replaceRetained: true, confirmPaint: false/);
  assert.match(dashboard, /frameKind === 'screen-snapshot' \|\| frameKind === 'screen-reseed'/);
});

test('#7404 every inventory-confirmed running raw PTY attempts the mirror WebSocket transport', () => {
  const start = dashboard.indexOf('function connectPdCliStream');
  const end = dashboard.indexOf('// ── CLI Session Sub-Tab Bar', start);
  const source = dashboard.slice(start, end);
  assert.match(source, /const liveTransportAvailable = proc\.running === true;/);
  assert.doesNotMatch(source, /liveTransportAvailable = proc\.running === true && proc\.lifecycle\?\.state === 'live'/);
  assert.match(source, /if \(entry\._ptyRawMode && liveTransportAvailable\) \{\s+_pdCliConnectPtyWs/);
});
