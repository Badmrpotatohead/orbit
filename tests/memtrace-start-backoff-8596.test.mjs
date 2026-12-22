import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  createMemtraceStartBackoff,
  MEMTRACE_RETRY_CAP_MS,
  parseMemtracePauseSeconds,
} from '../src/memtrace-start-backoff.js';
import { createCachedAsync, runOffThread } from '../src/memtrace-off-thread.js';
import { selectOrphanedMemtraceProcesses } from '../src/memtrace-orphan-reaper.js';

const PAUSE_OUTPUT = 'memcore-server failed to become ready 219 consecutive times ... Startup is paused for another 1456s';

test('a daemon exit carrying a pause message blocks relaunch for that whole window', () => {
  let now = 1_000_000;
  const backoff = createMemtraceStartBackoff({ now: () => now });
  assert.equal(parseMemtracePauseSeconds(PAUSE_OUTPUT), 1456);
  const outcome = backoff.recordFailure(PAUSE_OUTPUT);
  assert.equal(outcome.pauseSeconds, 1456);
  assert.equal(backoff.isPaused(), true);
  assert.ok(outcome.delayMs >= 1456 * 1000, 'the next attempt waits out the stated pause');
  assert.match(backoff.panelMessage(), /^Memtrace paused: database not starting \(retry in 25 min\)$/);
  now += 1455 * 1000;
  assert.equal(backoff.isPaused(), true, 'still inside the window');
  now += 2 * 1000;
  assert.equal(backoff.isPaused(), false);
  backoff.recordSuccess();
  assert.equal(backoff.failureCount(), 0);
});

test('without a pause message the delay doubles each failure and stops at 30 minutes', () => {
  const backoff = createMemtraceStartBackoff({ now: () => 0 });
  const delays = Array.from({ length: 8 }, () => backoff.recordFailure('Memtrace could not start').delayMs / 60_000);
  assert.deepEqual(delays, [1, 2, 4, 8, 16, 30, 30, 30]);
  assert.equal(MEMTRACE_RETRY_CAP_MS, 30 * 60_000);
  assert.equal(backoff.isPaused(), false);
});

test('a retry cycle with 2 s synchronous agent detection keeps main-loop stall under 250 ms', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8596-'));
  const stub = join(dir, 'slow-detect.mjs');
  writeFileSync(stub, 'export function detect() { const end = Date.now() + 2000; while (Date.now() < end) {} return { agents: [{ id: "stub" }] }; }\n');
  let worst = 0;
  let last = Date.now();
  const probe = setInterval(() => { const t = Date.now(); worst = Math.max(worst, t - last - 20); last = t; }, 20);
  try {
    let calls = 0;
    const cached = createCachedAsync(() => { calls++; return runOffThread(pathToFileURL(stub).href, 'detect', [], { timeoutMs: 20_000 }); }, { ttlMs: 60_000 });
    const [first, second] = await Promise.all([cached(), cached()]);
    assert.deepEqual(first, { agents: [{ id: 'stub' }] });
    assert.equal(second, first);
    await cached();
    assert.equal(calls, 1, 'retries reuse the cached detection instead of re-running it');
  } finally { clearInterval(probe); }
  assert.ok(worst < 250, `main loop stalled ${worst}ms`);
});

test('orphan selection keeps the tracked daemon tree and anything a live parent owns', () => {
  const root = 'C:/Users/u/.orbit/memtrace';
  const mk = (pid, parentPid, image = 'memtrace.exe', executablePath = `${root}/bin/${image}`) => ({ pid, parentPid, image, executablePath });
  const processes = [
    mk(10, 1), // tracked daemon (parent gone, but protected)
    mk(11, 10), // child of tracked daemon
    mk(20, 999), // orphaned from an earlier session
    mk(21, 20, 'memcore-server.exe'), // child of an orphan whose parent is alive -> kept
    mk(30, 31), // parent alive (another live session)
    mk(31, 1, 'node.exe', 'C:/node.exe'),
    mk(40, 998, 'memtrace.exe', 'C:/other/memtrace.exe'), // not Orbit's install
    mk(50, 997), // port owner
  ];
  const picked = selectOrphanedMemtraceProcesses(processes, { installDir: root, protectedPids: [10, 50], selfPid: 1 }).map((p) => p.pid);
  assert.deepEqual(picked, [20]);
});

test('main process wires the backoff, off-thread detection and async version check', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(main, /await _detectMemtraceInstall\(\)/);
  assert.doesNotMatch(main.slice(main.indexOf('async function _detectMemtraceInstallUncached'), main.indexOf('// macOS (Apple Silicon) only')), /_memtraceVersionCheck\(/);
  assert.match(main, /reconcilePendingDcgForDetectedAgents = _reconcileDcgWithCachedAgents/);
  assert.match(main, /if \(_memtraceStartBackoff\.isPaused\(\)\)/);
  assert.match(main, /_memtraceStartBackoff\.recordSuccess\(\)/);
});
