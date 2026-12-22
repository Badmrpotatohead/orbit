import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRendererFreezeCapture } from '../electron/renderer-freeze-capture.js';

const FRAMES = [
  { functionName: 'hotLoop', url: 'file:///app/dashboard.html', location: { lineNumber: 9, columnNumber: 4 } },
  { functionName: '', url: 'file:///app/mod.js', location: { lineNumber: 0, columnNumber: 0 } },
];

function stubContents({ failPause = false, attached = false } = {}) {
  const emitter = new EventEmitter();
  const calls = [];
  const dbg = {
    attached,
    isAttached: () => dbg.attached,
    attach() { dbg.attached = true; calls.push('attach'); },
    detach() { dbg.attached = false; calls.push('detach'); },
    on: (...a) => emitter.on(...a),
    removeListener: (...a) => emitter.removeListener(...a),
    async sendCommand(method) {
      calls.push(method);
      if (method === 'Debugger.pause') {
        if (failPause) throw new Error('pause refused');
        setImmediate(() => emitter.emit('message', {}, 'Debugger.paused', { callFrames: FRAMES }));
      }
      if (method === 'Profiler.stop') return { profile: { nodes: [], samples: [] } };
      return {};
    },
  };
  return { debugger: dbg, isDestroyed: () => false, calls };
}

function harness(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rfc-8563-'));
  const contents = stubContents(opts);
  const logs = [];
  const timers = [];
  let clock = 1_000_000;
  const capture = createRendererFreezeCapture({
    getWebContents: () => contents,
    directory: dir,
    log: (m) => logs.push(m),
    now: () => (clock += 1),
    schedule: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
    cancel: (t) => { if (t) t.live = false; },
    profileMs: 0,
    pid: 1,
  });
  return { dir, contents, logs, timers, capture, files: () => readdirSync(dir).filter(f => f.endsWith('.json')),
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("'unresponsive' writes one renderer capture with the frames and resumes", async () => {
  const h = harness();
  try {
    await h.capture.reportUnresponsive();
    const files = h.files();
    assert.equal(files.length, 1);
    const record = JSON.parse(readFileSync(join(h.dir, files[0]), 'utf8'));
    assert.equal(record.role, 'renderer');
    assert.equal(record.frames[0].functionName, 'hotLoop');
    assert.equal(record.frames[0].line, 10);
    assert.equal(record.frames[1].functionName, '(anonymous)');
    assert.ok(Number.isFinite(record.resumeAtMs));
    const c = h.contents.calls;
    assert.ok(c.indexOf('Debugger.resume') > c.indexOf('Debugger.pause'));
    assert.equal(c.at(-1), 'detach');
    assert.ok(h.logs.some(m => m.includes('hotLoop@dashboard.html:10')));
  } finally { h.cleanup(); }
});

test('a stuck window is captured at 0, 15, 30 and 45 s and never a fifth time', async () => {
  const h = harness();
  try {
    await h.capture.reportUnresponsive();
    const intervals = [];
    for (let i = 0; i < 6; i += 1) {
      const t = h.timers.filter(x => x.live).at(-1);
      if (!t) break;
      intervals.push(t.ms);
      t.live = false;
      await t.fn();
      await h.capture.snapshot();
      // wait for the queued capture to settle
      await new Promise(r => setTimeout(r, 20));
    }
    assert.deepEqual(intervals, [15000, 15000, 15000]);
    assert.equal(h.files().length, 4);
    assert.equal(h.contents.calls.filter(c => c === 'Debugger.pause').length, 4);
    assert.equal(h.timers.filter(x => x.live).length, 0);
  } finally { h.cleanup(); }
});

test('a responsive event cancels the repeat captures', async () => {
  const h = harness();
  try {
    await h.capture.reportUnresponsive();
    h.capture.reportResponsive();
    assert.equal(h.timers.filter(x => x.live).length, 0);
  } finally { h.cleanup(); }
});

test('a failed pause is logged and the window is still resumed', async () => {
  const h = harness({ failPause: true });
  try {
    await h.capture.reportUnresponsive();
    assert.equal(h.files().length, 0);
    assert.ok(h.contents.calls.includes('Debugger.resume'));
    assert.equal(h.contents.calls.at(-1), 'detach');
    assert.ok(h.logs.some(m => m.includes('pause refused')));
  } finally { h.cleanup(); }
});

test('an already attached DevTools session is not detached', async () => {
  const h = harness({ attached: true });
  try {
    await h.capture.reportUnresponsive();
    assert.ok(!h.contents.calls.includes('attach'));
    assert.ok(!h.contents.calls.includes('detach'));
    assert.ok(h.contents.calls.includes('Debugger.resume'));
  } finally { h.cleanup(); }
});
