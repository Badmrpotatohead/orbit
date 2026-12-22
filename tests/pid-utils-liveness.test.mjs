import test from 'node:test';
import assert from 'node:assert/strict';
import { isPidAlive } from '../src/pid-utils.js';

// Regression cover for the 2026-07-23 false pid-dead kill loop. isPidAlive gates
// the force-kill of the Memtrace daemon during recovery. It used to spawn
// `tasklist` with a 5s timeout and read a timeout/empty result as DEAD — so under
// recovery load it killed a daemon that had already logged "MemDB ready" and was
// serving, three spawns in a row. It must now answer from an in-process check
// that cannot time out, and must never report a live process as dead.

test('the current process is reported alive', () => {
  assert.equal(isPidAlive(process.pid), true);
});

test('a process owned by another user (EPERM) is alive, not dead', () => {
  // PID 4 is the Windows System process (EPERM for a normal user). On POSIX,
  // PID 1 is init/systemd — also present and not owned by us. Either way the
  // answer must be "alive", which is the case tasklist-timeout got wrong.
  const systemPid = process.platform === 'win32' ? 4 : 1;
  assert.equal(isPidAlive(systemPid), true);
});

test('a non-existent pid is reported dead', () => {
  // 0x7fffffff is far above any real PID on Windows or Linux.
  assert.equal(isPidAlive(2147483647), false);
});

test('invalid pids are dead, never alive-by-accident', () => {
  for (const bad of [0, -1, NaN, null, undefined, 1.5]) {
    assert.equal(isPidAlive(bad), false, `isPidAlive(${String(bad)}) must be false`);
  }
});

test('a numeric-string pid is accepted', () => {
  assert.equal(isPidAlive(String(process.pid)), true);
});

test('liveness is fast and in-process — 200 checks stay well under a tasklist timeout', () => {
  // The old path spawned a 5s-timeout subprocess per call. If this regressed to
  // spawning again, 200 calls would blow far past this bound.
  const t0 = Date.now();
  for (let i = 0; i < 200; i += 1) isPidAlive(process.pid);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1000, `200 liveness checks took ${elapsed}ms; expected in-process speed`);
});
