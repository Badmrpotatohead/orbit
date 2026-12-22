import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { createPtySession } from '../src/server.js';

class FakeWs extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.frames = [];
  }

  send(raw) { this.frames.push(JSON.parse(raw)); }
  ping() {}
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit('close');
  }
}

class FakePty extends EventEmitter {
  constructor() {
    super();
    this.pid = 5156;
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

const dataFrames = ws => ws.frames
  .filter(frame => frame.type === 'data')
  .map(({ type, data }) => ({ type, data }));

test('mirror handoff waits for first resize, sends snapshot first, then exact ordered live frames', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  const order = [];
  let resolveSnapshot;
  const snapshotPromise = new Promise(resolve => { resolveSnapshot = resolve; });
  const screenMirror = {
    beginSnapshot() {
      order.push('cutoff');
      return { cutoff: 1, promise: snapshotPromise };
    },
  };

  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror,
    getScrollback: () => 'raw-fallback',
    replayLabel: 'session=test runner=codex',
    initialResizeTimeoutMs: 1_000,
    resizePty: async (cols, rows) => {
      order.push(`resize:${cols}x${rows}`);
    },
  });

  pty.emit('data', 'PRE-RESIZE');
  assert.deepEqual(ws.frames, []);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 41 } })));
  await nextTurn();
  assert.deepEqual(order, ['resize:132x41', 'cutoff']);

  pty.emit('data', 'POST-A');
  pty.emit('data', 'POST-B');
  assert.deepEqual(ws.frames, []);
  resolveSnapshot('SERIALIZED-SCREEN');
  await nextTurn();

  assert.deepEqual(dataFrames(ws), [
    { type: 'data', data: 'SERIALIZED-SCREEN' },
    { type: 'data', data: 'POST-A' },
    { type: 'data', data: 'POST-B' },
  ]);
  assert.equal(order.filter(item => item === 'cutoff').length, 1);
  pty.emit('data', 'POST-C');
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(dataFrames(ws).at(-1), { type: 'data', data: 'POST-C' });
  ws.close();
});

test('a valid empty mirror snapshot is the first data frame, not a raw fallback', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  const logs = [];
  let fallbackReads = 0;
  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: { beginSnapshot: () => ({ cutoff: 0, promise: Promise.resolve('') }) },
    getScrollback: () => { fallbackReads += 1; return 'RAW'; },
    replayLabel: 'session=empty runner=claude',
    resizePty: () => Promise.resolve(),
    logFn: message => logs.push(message),
    initialResizeTimeoutMs: 1_000,
  });
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 80, rows: 24 } })));
  await nextTurn();

  assert.deepEqual(dataFrames(ws)[0], { type: 'data', data: '' });
  assert.equal(fallbackReads, 0);
  assert.match(logs.join('\n'), /state=mirror-empty bytes=0/);
  ws.close();
});

test('snapshot failure uses one raw fallback frame and continues live', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  const logs = [];
  let raw = 'RAW-BEFORE';
  let rejectSnapshot;
  const snapshotPromise = new Promise((_, reject) => { rejectSnapshot = reject; });
  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: { beginSnapshot: () => ({ cutoff: 0, promise: snapshotPromise }) },
    getScrollback: () => raw,
    replayLabel: 'session=failed runner=antigravity',
    resizePty: () => Promise.resolve(),
    logFn: message => logs.push(message),
    initialResizeTimeoutMs: 1_000,
  });
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 80, rows: 24 } })));
  await nextTurn();
  raw += '|POST-A';
  pty.emit('data', 'POST-A');
  rejectSnapshot(new Error('serialize failed'));
  await nextTurn();
  pty.emit('data', 'POST-B');
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.deepEqual(dataFrames(ws), [
    { type: 'data', data: 'RAW-BEFORE|POST-A' },
    { type: 'data', data: 'POST-B' },
  ]);
  assert.match(logs.join('\n'), /state=mirror-failed-raw-fallback/);
  ws.close();
});

test('initial snapshot timeout synchronizes the mirror to the PTY current dimensions, never xterm defaults', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  pty.cols = 155;
  pty.rows = 47;
  const resizeCalls = [];
  const logs = [];
  let snapshots = 0;
  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: {
      beginSnapshot() {
        snapshots += 1;
        return { cutoff: 0, promise: Promise.resolve('CURRENT-DIMENSIONS') };
      },
    },
    getScrollback: () => 'RAW',
    replayLabel: 'session=timeout runner=codex',
    initialResizeTimeoutMs: 25,
    resizePty: (cols, rows) => { resizeCalls.push([cols, rows]); },
    logFn: message => logs.push(message),
  });
  await new Promise(resolve => setTimeout(resolve, 40));

  assert.equal(snapshots, 1);
  assert.deepEqual(resizeCalls, [[155, 47]]);
  assert.deepEqual(dataFrames(ws)[0], { type: 'data', data: 'CURRENT-DIMENSIONS' });
  assert.match(logs.join('\n'), /dims=155x47 source=timeout/);
  ws.close();
});

test('viewer dimensions arriving after a timeout snapshot re-seed the mirror', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  pty.cols = 155;
  pty.rows = 47;
  const resizeCalls = [];
  const logs = [];
  let snapshots = 0;
  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: {
      beginSnapshot() {
        snapshots += 1;
        return { cutoff: 0, promise: Promise.resolve(snapshots === 1 ? 'PTY-SIZED' : 'VIEWER-SIZED') };
      },
    },
    replayLabel: 'session=reseed runner=codex',
    initialResizeTimeoutMs: 25,
    resizePty: (cols, rows) => { resizeCalls.push([cols, rows]); },
    logFn: message => logs.push(message),
  });

  await new Promise(resolve => setTimeout(resolve, 40));
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 41 } })));
  await nextTurn();
  await nextTurn();

  assert.equal(snapshots, 2);
  assert.deepEqual(resizeCalls, [[155, 47], [132, 41]]);
  assert.deepEqual(dataFrames(ws), [
    { type: 'data', data: 'PTY-SIZED' },
    { type: 'data', data: '\x1b[2J\x1b[3J\x1b[H' },
    { type: 'data', data: 'VIEWER-SIZED' },
  ]);
  assert.match(logs.join('\n'), /state=mirror-reseed.*dims=132x41 source=viewer/);
  ws.close();
});

test('changed viewer dimensions re-seed even when the initial snapshot also used viewer dimensions', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  const resizeCalls = [];
  const logs = [];
  let snapshots = 0;
  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: {
      beginSnapshot() {
        snapshots += 1;
        return { cutoff: 0, promise: Promise.resolve(snapshots === 1 ? 'STALE-VIEWER-SCREEN' : 'CURRENT-VIEWER-SCREEN') };
      },
    },
    replayLabel: 'session=viewer-reseed runner=codex',
    initialResizeTimeoutMs: 1_000,
    resizePty: (cols, rows) => { resizeCalls.push([cols, rows]); },
    logFn: message => logs.push(message),
  });

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 100, rows: 30 } })));
  await nextTurn();
  await nextTurn();
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 41 } })));
  await nextTurn();
  await nextTurn();

  assert.equal(snapshots, 2);
  assert.deepEqual(resizeCalls, [[100, 30], [132, 41]]);
  assert.deepEqual(dataFrames(ws), [
    { type: 'data', data: 'STALE-VIEWER-SCREEN' },
    { type: 'data', data: '\x1b[2J\x1b[3J\x1b[H' },
    { type: 'data', data: 'CURRENT-VIEWER-SCREEN' },
  ]);
  assert.match(logs.join('\n'), /state=mirror-reseed.*dims=132x41 source=viewer/);
  ws.close();
});

test('a synchronous resize failure returns a promise, is logged, and does not escape', async () => {
  const ws = new FakeWs();
  const pty = new FakePty();
  const logs = [];
  const session = createPtySession({
    ptyProc: pty,
    ws,
    sessionId: 'dead-pty-session',
    resizePty: () => { throw new Error('Cannot resize a pty that has already exited'); },
    logFn: message => logs.push(message),
  });

  let resizePromise;
  assert.doesNotThrow(() => { resizePromise = session.resizeTo(132, 41); });
  assert.ok(resizePromise instanceof Promise);
  await assert.doesNotReject(resizePromise);
  assert.match(logs.join('\n'), /resize skipped: session=dead-pty-session.*already exited/);
  ws.close();
});
