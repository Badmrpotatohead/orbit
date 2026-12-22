import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboard = readFileSync(resolve(__dirname, '../src/dashboard.html'), 'utf8');
const batchingStart = dashboard.indexOf('const _PD_CLI_RENDER_INTERVAL_MS');
const batchingEnd = dashboard.indexOf('/** Pin-aware writeln:', batchingStart);
const batchingSource = dashboard.slice(batchingStart, batchingEnd);

function createHarness({ visible = true } = {}) {
  const timerQueue = [];
  const writeCallbacks = [];
  const writes = [];
  const renderPaused = [];
  let now = 100;
  const context = vm.createContext({
    console,
    Date,
    __orbitLastHeavyOp: null,
    document: { hidden: false, hasFocus: () => true },
    performance: { now: () => now },
    requestAnimationFrame: () => 1,
    setTimeout: (callback, delay) => {
      const timer = { callback, delay, cancelled: false };
      timerQueue.push(timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timer.cancelled = true; },
    _pdCliUtf8ByteLength: (value) => Buffer.byteLength(value, 'utf8'),
    _pdCliTerminals: new Map(),
  });
  vm.runInContext(batchingSource, context);
  context._pdCliEntryVisible = () => visible;
  context._pdCliSetRenderPaused = (_entry, paused) => renderPaused.push(paused);
  const entry = {
    _slug: 'orbit',
    _disposed: false,
    _termDisposed: false,
    _termOpened: true,
    _writeQueue: [],
    _writeQueueHead: 0,
    _writeQueueChars: 0,
    _writeFlushTimer: null,
    _writeInFlight: false,
    _lastVisibleWriteAt: 0,
    _writeSliceChars: 16 * 1024,
    term: {
      write(data, callback) { writes.push(data); writeCallbacks.push(callback); },
    },
  };
  const runNextTimer = () => {
    const timer = timerQueue.find(item => !item.cancelled);
    assert.ok(timer, 'expected a scheduled timer');
    timer.cancelled = true;
    timer.callback();
    return timer;
  };
  return {
    context,
    entry,
    timerQueue,
    writeCallbacks,
    writes,
    renderPaused,
    runNextTimer,
    setNow(value) { now = value; },
  };
}

test('project-detail CLI coalesces chunks behind one non-resetting throttle deadline', () => {
  const h = createHarness();
  h.context._pdCliWrite(h.entry, 'one');
  h.context._pdCliWrite(h.entry, 'two');
  h.context._pdCliWrite(h.entry, 'three');

  assert.equal(h.timerQueue.length, 1, 'continuous input must not reset or duplicate the trailing timer');
  assert.deepEqual(h.writes, []);
  h.runNextTimer();
  assert.deepEqual(h.writes, ['onetwothree']);

  h.setNow(110);
  h.context._pdCliWrite(h.entry, 'four');
  h.context._pdCliWrite(h.entry, 'five');
  assert.equal(h.timerQueue.filter(timer => !timer.cancelled).length, 0, 'a second xterm write waits for the in-flight callback');
  h.writeCallbacks.shift()();
  const trailing = h.timerQueue.find(timer => !timer.cancelled);
  assert.equal(trailing.delay, 56, 'the next paint uses the fixed 66ms interval without debounce reset');
  h.runNextTimer();
  assert.deepEqual(h.writes, ['onetwothree', 'fourfive']);
});

test('batched write timing covers deferred xterm completion without moving scroll state', () => {
  const h = createHarness();
  h.context._pdCliWrite(h.entry, 'stream output');
  h.runNextTimer();
  h.setNow(112);
  h.writeCallbacks.shift()();

  assert.equal(h.entry._lastWriteProfile.name, '_pdCliXtermWriteBatch');
  assert.equal(h.entry._lastWriteProfile.chunks, 1);
  assert.equal(h.entry._lastWriteProfile.bytes, 'stream output'.length);
  assert.ok(h.entry._lastWriteProfile.ms >= h.entry._lastWriteProfile.writeMs);
});

test('first-paint confirmation waits for the xterm write callback', () => {
  const h = createHarness();
  let painted = false;
  h.context._pdCliWrite(h.entry, 'snapshot', { onComplete: () => { painted = true; } });

  h.runNextTimer();
  assert.equal(painted, false);
  h.writeCallbacks.shift()();
  assert.equal(painted, true);
});

test('hidden terminals do not schedule parser or presentation work', () => {
  const h = createHarness({ visible: false });
  h.context._pdCliWrite(h.entry, '\x1b[2J');
  h.context._pdCliWrite(h.entry, '\x1b[Hlatest');

  assert.equal(h.timerQueue.filter(timer => !timer.cancelled).length, 0);
  assert.deepEqual(h.writes, []);
});

test('large writes are queued as bounded Unicode-safe slices', () => {
  const h = createHarness();
  const chunk = 'a'.repeat(32 * 1024 - 1) + '😀' + 'b'.repeat(10);
  h.context._pdCliWrite(h.entry, chunk);

  assert.ok(h.entry._writeQueue.length >= 2);
  assert.ok(h.entry._writeQueue.every(item => item.data.length <= 32 * 1024));
  assert.equal(h.entry._writeQueue.map(item => item.data).join(''), chunk);
});

test('raw PTY flush path does not rerender session diagnostics', () => {
  const rawWriteStart = dashboard.indexOf('function _pdCliWriteRawTerminal(');
  const rawWriteEnd = dashboard.indexOf('function _pdCliSchedulePtyResize(', rawWriteStart);
  const rawWriteSource = dashboard.slice(rawWriteStart, rawWriteEnd);
  assert.doesNotMatch(rawWriteSource, /_pdCliRenderDiagnostics\s*\(/);
  assert.match(rawWriteSource, /_pdCliWrite\(entry, clean,\s*\{/);
});
