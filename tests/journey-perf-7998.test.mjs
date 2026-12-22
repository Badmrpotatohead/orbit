import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  appendJourneyPerf,
  classifyColdStartLaunchCause,
  formatJourneySummary,
  markNextLaunchCauseSync,
  NEXT_LAUNCH_CAUSE_MAX_AGE_MS,
  readNextLaunchCauseMarkerSync,
} from '../src/journey-perf-log.js';

function rendererHarness(file, warnings) {
  let now = 0;
  let onClick;
  const pending = [];
  const projects = new Map();
  const window = {
    orbit: {
      perf: {
        record: (row) => { pending.push(appendJourneyPerf(row, '2.163.60', file)); },
      },
    },
  };
  const document = {
    addEventListener: (_type, callback) => { onClick = callback; },
    querySelector: () => null,
    querySelectorAll: (selector) => {
      const slug = /data-project="([^"]+)"/.exec(selector)?.[1];
      return slug && projects.has(slug) ? [projects.get(slug)] : [];
    },
  };
  const timers = [];
  runInNewContext(readFileSync(resolve('src/modules/journey-perf.js'), 'utf8'), {
    window,
    document,
    performance: { now: () => now, getEntriesByType: () => [] },
    queueMicrotask,
    requestAnimationFrame: callback => callback(),
    CSS: { escape: value => value },
    console: { warn: (message) => warnings.push(String(message)), debug() {} },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout() {},
  });
  return {
    perf: window.OrbitJourneyPerf,
    click: () => onClick(),
    setNow: (value) => { now = value; },
    flush: () => Promise.all(pending),
    mount(slug, element) { projects.set(slug, element); },
    fireAbandon() { for (const fn of timers.splice(0)) fn(); },
  };
}

function readRows(file) {
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

test('open, queue, and completions journeys append a log record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journey-perf-7998-'));
  const file = join(dir, 'journeys.jsonl');
  const warnings = [];
  try {
    const h = rendererHarness(file, warnings);
    const project = {
      isConnected: true,
      textContent: 'Project ready',
      getClientRects: () => [{}],
      querySelector: () => null,
    };
    h.setNow(10);
    h.click();
    h.perf.begin('open_project', 'orbit');
    h.setNow(12);
    const started = h.perf.requestStart();
    h.setNow(28);
    h.perf.requestEnd('open_project', 'orbit', started);
    h.setNow(40);
    h.mount('orbit', project);
    h.perf.finishOpenProject('orbit');

    const feed = { querySelector: (selector) => selector.includes(':not(.is-loading)') ? { id: 'row' } : null };
    const list = {
      isConnected: true,
      getClientRects: () => [{}],
      querySelector: (selector) => selector === '.bold-completions-__feed' ? feed : null,
    };
    h.setNow(50);
    h.click();
    h.perf.begin('load_completions', 'win::completions_1');
    h.setNow(70);
    h.perf.finishCompletions('orbit', 'win::completions_1', list);

    const row = { getClientRects: () => [{}] };
    const container = { isConnected: true, querySelector: () => row };
    h.setNow(80);
    h.click();
    h.perf.begin('queue_prompt', 'win::queue_1');
    h.perf.expectedQueueRow('win::queue_1', 42);
    h.setNow(95);
    h.perf.finishQueue('win::queue_1', container);
    await h.flush();

    const rows = readRows(file);
    assert.deepEqual(rows.map(entry => entry.journey), ['open_project', 'load_completions', 'queue_prompt']);
    assert.equal(rows[0].totalMs, 30);
    assert.equal(rows[0].serverIpcMs, 16);
    assert.equal(rows[0].clientMs, 14);
    assert.equal(rows[1].totalMs, 20);
    assert.equal(rows[2].totalMs, 15);
    assert.equal(warnings.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a journey that never paints is dropped with a reason and writes nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journey-perf-7998-drop-'));
  const file = join(dir, 'journeys.jsonl');
  const warnings = [];
  try {
    const h = rendererHarness(file, warnings);
    h.setNow(5);
    h.click();
    h.perf.begin('open_project', 'missing');
    h.perf.finishOpenProject('missing');
    assert.equal(warnings.length, 0);
    h.fireAbandon();
    await h.flush();
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[journey-perf\] dropped open_project: project content missing/);
    assert.throws(() => readRows(file));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cold start launch cause is tagged, expired markers stay user launches, and restarts leave the baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'journey-perf-7998-cause-'));
  const markerFile = join(dir, 'next-launch-cause');
  const logFile = join(dir, 'journeys.jsonl');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    assert.equal(classifyColdStartLaunchCause({ argv: ['Orbit.exe'] }), 'user');
    assert.equal(classifyColdStartLaunchCause({
      argv: ['Orbit.exe', '--orbit-relaunch-after-pid=44'],
      env: { ORBIT_LAUNCH_CAUSE: 'update' },
    }), 'crash-recovery');
    assert.equal(classifyColdStartLaunchCause({ env: { ORBIT_FRESH_RELAUNCH: '1' } }), 'crash-recovery');
    assert.equal(classifyColdStartLaunchCause({ argv: ['Orbit.exe', '--orbit-launch-cause=auto-restart'] }), 'auto-restart');
    assert.equal(classifyColdStartLaunchCause({ openedAtLogin: true }), 'auto-restart');
    assert.equal(classifyColdStartLaunchCause({ argv: ['--background'] }), 'auto-restart');

    assert.equal(markNextLaunchCauseSync('update', markerFile), true);
    const marker = readNextLaunchCauseMarkerSync(markerFile);
    assert.equal(marker.cause, 'update');
    assert.equal(marker.stale, false);
    assert.equal(classifyColdStartLaunchCause({ marker, now: marker.mtimeMs + 1000 }), 'update');
    assert.equal(classifyColdStartLaunchCause({
      marker,
      now: marker.mtimeMs + NEXT_LAUNCH_CAUSE_MAX_AGE_MS + 1,
    }), 'user');

    const rejected = await appendJourneyPerf({
      journey: 'cold_start', totalMs: 20, clientMs: 10, serverIpcMs: 10, mainProcessMs: 12, rendererMs: 8,
    }, '2.163.60', logFile);
    assert.equal(rejected, false);
    assert.match(warnings.join('\n'), /dropped cold_start: cold_start missing launchCause/);

    const summary = formatJourneySummary([
      { journey: 'cold_start', totalMs: 10, clientMs: 4, serverIpcMs: 6, mainProcessMs: 3, rendererMs: 7, launchCause: 'user' },
      { journey: 'cold_start', totalMs: 30, clientMs: 10, serverIpcMs: 20, mainProcessMs: 12, rendererMs: 18 },
      { journey: 'cold_start', totalMs: 1000, clientMs: 500, serverIpcMs: 500, mainProcessMs: 400, rendererMs: 600, launchCause: 'auto-restart' },
      { journey: 'cold_start', totalMs: 800, clientMs: 400, serverIpcMs: 400, mainProcessMs: 300, rendererMs: 500, launchCause: 'update' },
    ]);
    assert.match(summary, /cold_start \(2 samples, 2 non-user restarts excluded\)/);
    assert.match(summary, /totalMs: p50 10\.0 ms, p75 30\.0 ms/);
    assert.doesNotMatch(summary, /1000/);
  } finally {
    console.warn = originalWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});
