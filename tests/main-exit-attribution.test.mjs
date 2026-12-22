// Exercises the real exit-attribution source out of electron/main.js. The
// module cannot be imported outside Electron, so the block is sliced and run in
// a vm against fakes — the same harness shape as tests/pipeline-pause-reason-5892.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const mainSource = readFileSync(join(root, 'electron/main.js'), 'utf8');
const start = mainSource.indexOf('let _exitIntent = null;');
const end = mainSource.indexOf("process.on('beforeExit'");
assert.notEqual(start, -1, 'exit-intent recorder must exist');
assert.notEqual(end, -1, 'beforeExit handler must follow the exit handler');
const block = mainSource.slice(start, end);

function boot() {
  const lines = [];
  const calls = [];
  let exitHandler = null;
  const fakeApp = {
    quit: (...a) => { calls.push(['app.quit', a]); },
    exit: (...a) => { calls.push(['app.exit', a]); },
    relaunch: (...a) => { calls.push(['app.relaunch', a]); },
  };
  const fakeProcess = {
    exit: (...a) => { calls.push(['process.exit', a]); },
    on: (event, fn) => { if (event === 'exit') exitHandler = fn; },
    uptime: () => 1234,
    memoryUsage: () => ({ rss: 900 * 1048576 }),
  };
  const ctx = {
    app: fakeApp,
    process: fakeProcess,
    orbitLog: 'orbit.log',
    appendFileSync: (_path, text) => { lines.push(String(text).trim()); },
    Error,
    Date,
    Math,
    String,
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(block, ctx);
  return { ctx, lines, calls, fireExit: (code) => exitHandler(code) };
}

const find = (lines, marker) => lines.find(l => l.includes(marker));

test('an app.quit is attributed to app.quit', () => {
  const h = boot();
  h.ctx.app.quit();
  assert.ok(find(h.lines, '[main-exit-intent]')?.includes('source=app.quit'));
  h.fireExit(0);
  const exitLine = find(h.lines, '[main-exit] ');
  assert.match(exitLine, /code=0/);
  assert.match(exitLine, /intent=app\.quit/);
});

test('a process.exit is attributed and carries its code', () => {
  const h = boot();
  h.ctx.process.exit(3);
  h.fireExit(3);
  const exitLine = find(h.lines, '[main-exit] ');
  assert.match(exitLine, /intent=process\.exit/);
  assert.match(exitLine, /detail=3/);
});

test('chained quit paths keep the originating call, not the last one', () => {
  const h = boot();
  h.ctx.app.quit();
  h.ctx.process.exit(0);
  h.fireExit(0);
  assert.match(find(h.lines, '[main-exit] '), /intent=app\.quit/);
});

test('an exit nothing asked for reports intent=none', () => {
  const h = boot();
  h.fireExit(0);
  const exitLine = find(h.lines, '[main-exit] ');
  assert.match(exitLine, /intent=none/);
  assert.ok(find(h.lines, '[main-exit-stack]'), 'a stack is emitted even with no recorded intent');
});

test('every exit emits a single-line stack and process vitals', () => {
  const h = boot();
  h.ctx.app.exit(1);
  h.fireExit(1);
  const stackLine = find(h.lines, '[main-exit-stack]');
  assert.ok(stackLine, 'stack line present');
  assert.ok(!stackLine.includes('\n'), 'stack must be flattened to one line');
  const exitLine = find(h.lines, '[main-exit] ');
  assert.match(exitLine, /uptimeSec=1234/);
  assert.match(exitLine, /rssMB=900/);
});

test('wrappers delegate to the original implementation exactly once', () => {
  const h = boot();
  h.ctx.app.quit();
  h.ctx.app.relaunch();
  h.ctx.process.exit(0);
  assert.deepEqual(h.calls.map(c => c[0]), ['app.quit', 'app.relaunch', 'process.exit']);
});
