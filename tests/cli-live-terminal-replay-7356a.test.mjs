import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import xtermHeadless from '@xterm/headless';

import { createPtySession } from '../src/server.js';
import { readPtyReplaySlices } from '../src/prompt-log.js';

const { Terminal: HeadlessTerminal } = xtermHeadless;

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function sourceBetween(startMarker, endMarker) {
  const start = dashboard.indexOf(startMarker);
  const end = dashboard.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return dashboard.slice(start, end);
}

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

const writeTerminal = (term, data) => new Promise(resolve => term.write(data, resolve));
const terminalLines = term => Array.from(
  { length: term.buffer.active.length },
  (_, index) => term.buffer.active.getLine(index)?.translateToString(true) || '',
);

test('#7356a wrong-width replay reproduces wrapping while the measured width stays clean', async () => {
  const paint = '\x1b[1;90HWorking';
  const wrong = new HeadlessTerminal({ cols: 80, rows: 4, allowProposedApi: true });
  const fitted = new HeadlessTerminal({ cols: 132, rows: 4, allowProposedApi: true });
  await writeTerminal(wrong, paint);
  await writeTerminal(fitted, paint);

  assert.deepEqual(terminalLines(wrong).slice(0, 2), [
    `${' '.repeat(79)}W`,
    'orking',
  ]);
  assert.equal(terminalLines(fitted)[0], `${' '.repeat(89)}Working`);
  wrong.dispose();
  fitted.dispose();
});

test('#7356a soft-reset raw replay recovers a deliberately corrupted pane', async () => {
  const term = new HeadlessTerminal({ cols: 40, rows: 6, allowProposedApi: true });
  await writeTerminal(term, 'or\r\nrk\r\nki\r\nin\r\nng');
  assert.deepEqual(terminalLines(term).slice(0, 5), ['or', 'rk', 'ki', 'in', 'ng']);

  const raw = '\x1b[2J\x1b[HWorking\x1b[2;1Hclean pane';
  await writeTerminal(term, '\x1b[0m\x1b[!p\x1b[r\x1b[2J\x1b[3J\x1b[H' + raw);
  assert.deepEqual(terminalLines(term).slice(0, 2), ['Working', 'clean pane']);
  assert.equal(terminalLines(term).some(line => /^(?:or|rk|ki|in|ng)$/.test(line)), false);
  term.dispose();
});

test('#7356a reconnect handoff replays retained ANSI bytes before the synthesized screen', async (t) => {
  const ws = new FakeWs();
  t.after(() => ws.close());
  const pty = new FakePty();
  const retained = '\x1b[45;4Ho\x1b[45;5Hr\x1b[45;6Hk';

  createPtySession({
    ptyProc: pty,
    ws,
    screenMirror: { beginSnapshot: () => ({ cutoff: 0, promise: Promise.resolve('\x1b[2J\x1b[HWorking') }) },
    getScrollback: () => retained,
    replayRawBeforeSnapshot: true,
    replayLabel: 'session=7356a runner=codex',
    resizePty: () => Promise.resolve(),
    initialResizeTimeoutMs: 1_000,
  });

  ws.emit('message', Buffer.from(JSON.stringify({ type: 'resize', data: { cols: 132, rows: 41 } })));
  await nextTurn();
  await nextTurn();

  const frames = ws.frames.filter(frame => frame.type === 'data');
  assert.equal(frames[0]?.frameKind, 'retained-replay');
  assert.equal(frames[0]?.data, retained, 'cursor-addressing escapes must survive byte-for-byte');
  assert.equal(frames[1]?.frameKind, 'screen-snapshot');
});

test('#7356a Reset display replays raw ANSI instead of the flattened transcript', () => {
  const reset = sourceBetween('function _pdCliResetDisplay', 'function _pdCliToggleDiagnostics');
  assert.match(reset, /_pdCliReplayRetainedRaw/);
  assert.doesNotMatch(reset, /_plainTranscript/);
  assert.doesNotMatch(reset, /replace\(\/\\n\/g, '\\r\\n'\)/);
});

test('#7356a raw replay uses SGR, DECSTR, and margin reset before retained bytes', () => {
  const replay = sourceBetween('function _pdCliReplayRetainedRaw', 'function _pdCliSetPtyRestoreStatus');
  const constants = sourceBetween('const _PD_CLI_REPLAY_SOFT_RESET', 'function _pdCliRetainRaw');
  assert.match(constants, /\\x1b\[0m\\x1b\[!p\\x1b\[r/);
  assert.match(replay, /_PD_CLI_REPLAY_SOFT_RESET \+ _PD_CLI_REPLAY_CLEAR \+ clean/);
  assert.match(replay, /entry\['_raw' \+ 'Buffer'\]/);
  assert.match(replay, /replaceRetained/);
  assert.match(replay, /retain/);
});

test('#7356a reconnect frame kinds replace the pane and retain only byte-exact replay data', () => {
  const connect = sourceBetween('function _pdCliConnectPtyWs', 'function _pdCliRecoverActiveEntries');
  assert.match(connect, /frameKind === 'retained-replay'/);
  assert.match(connect, /frameKind === 'bounded-scrollback'/);
  assert.match(connect, /replaceRetained: true/);
  assert.match(connect, /retain: false/);
});

test('#7356a disposed-terminal replay waits for a measured fit', () => {
  const load = sourceBetween('function loadPdCliContent', 'function _pdCliLogReplayEventHasContent');
  const disposedBranch = load.slice(load.indexOf('const snapshot = existing._rawBuffer'), load.indexOf('if (existing && !existing._disposed)'));
  assert.doesNotMatch(disposedBranch, /snapFit\.fit\(\)/);
  const fit = disposedBranch.indexOf('_pdCliFitAndResizeWhenReady');
  const replay = disposedBranch.indexOf('_pdCliReplayRetainedRaw');
  assert.ok(fit >= 0 && replay > fit, 'replay must occur only inside the ready-gated fit callback');
});

test('#7356a resize scheduling never falls back to the construction grid', () => {
  const resize = sourceBetween('function _pdCliSchedulePtyResize', 'function _pdCliFitAndResizeWhenReady');
  assert.doesNotMatch(resize, /entry\.term\.cols/);
  assert.doesNotMatch(resize, /entry\.term\.rows/);
});

test('#7356a tab activation always requests a ready-gated fit', () => {
  const visibility = sourceBetween('function _pdCliSyncRenderVisibility', 'function _pdCliSyncAllRenderVisibility');
  assert.match(visibility, /becameVisible/);
  assert.match(visibility, /_pdCliFitAndResizeWhenReady/);
});

test('#7356a every live-pane fit routes through the ready gate', () => {
  const livePane = sourceBetween('// ── Project-detail CLI tab', 'function _pdCliRecoverActiveEntries');
  const bareFits = livePane.match(/fitTerminalWithPinning\(/g) || [];
  assert.equal(bareFits.length, 1, 'only the ready-gated helper may call FitAddon for the live pane');
});

test('#7356a log modal keeps byte replay and its between-slice soft reset', () => {
  const logReplay = sourceBetween('function _openPtyReplayModal', 'function _escAttr');
  assert.match(logReplay, /_b64ToBytes\(payload\.head\)/);
  assert.match(logReplay, /_b64ToBytes\(payload\.tail\)/);
  assert.match(logReplay, /\\x1b\[0m\\x1b\[!p\\x1b\[r/);
});

test('#7356a a real .pty.raw sidecar replays through the log-modal algorithm', async (t) => {
  const capturePath = process.env.ORBIT_REAL_PTY_CAPTURE;
  if (!capturePath) return t.skip('ORBIT_REAL_PTY_CAPTURE not supplied');
  assert.match(capturePath, /\.pty\.raw$/);
  const slices = readPtyReplaySlices(capturePath);
  assert.ok(slices.byteLength > 0);
  assert.ok(slices.tail.includes(0x1b), 'retained tail must still contain terminal escapes');

  const term = new HeadlessTerminal({ cols: 132, rows: 48, scrollback: 20_000, allowProposedApi: true });
  await writeTerminal(term, slices.head);
  if (slices.omittedBytes > 0) await writeTerminal(term, '\r\n\x1b[0m\x1b[!p\x1b[r\r\n');
  await writeTerminal(term, slices.tail);
  assert.ok(terminalLines(term).some(Boolean), 'the real recording must render a non-empty terminal');
  term.dispose();
});
