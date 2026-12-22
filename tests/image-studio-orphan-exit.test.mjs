// An Image Studio backend must not outlive the Orbit process that spawned it.
// On Linux the server-spawned copy could win the port race, leave Electron's
// quit path without its pid, and survive Quit re-parented to systemd.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const guardPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'image-studio-single-backend-guard.cjs');
const { watchSpawningParent } = require(guardPath);

function fakeInterval() {
  const state = { fn: null };
  return { state, setIntervalFn: (fn) => { state.fn = fn; return { unref() {} }; } };
}

test('exits once the spawning parent is gone, not before', () => {
  let ppid = 4242;
  const exits = [];
  const timers = fakeInterval();
  watchSpawningParent({ platform: 'linux', getPpid: () => ppid, expectedSpawner: 4242, exit: (c) => exits.push(c), ...timers });
  timers.state.fn();
  assert.deepEqual(exits, []);
  ppid = 1;
  timers.state.fn();
  assert.deepEqual(exits, [0]);
});

test('Windows and a start with no known spawner do not arm the watch', () => {
  const timers = fakeInterval();
  const exits = [];
  const exit = (c) => exits.push(c);
  assert.equal(watchSpawningParent({ platform: 'win32', getPpid: () => 4242, exit, expectedSpawner: 4242, ...timers }), null);
  assert.equal(watchSpawningParent({ platform: 'linux', getPpid: () => 1, exit, expectedSpawner: null, ...timers }), null);
  assert.equal(timers.state.fn, null);
  assert.deepEqual(exits, []);
});

test('a spawner that died before the guard loaded exits the backend at once', () => {
  const timers = fakeInterval();
  const exits = [];
  watchSpawningParent({ platform: 'linux', getPpid: () => 1, expectedSpawner: 4242, exit: (c) => exits.push(c), ...timers });
  assert.deepEqual(exits, [0]);
  assert.equal(timers.state.fn, null);
});

test('the Image Studio child env names its spawner', async () => {
  const { buildImageStudioChildEnv } = await import('../src/image-studio-process.js');
  assert.equal(buildImageStudioChildEnv('/tmp/is', 4854).ORBIT_IMAGE_STUDIO_SPAWNER_PID, String(process.pid));
});

test('a real guarded child exits after its parent is SIGKILLed', { skip: process.platform === 'win32' }, async () => {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_IMAGE_STUDIO_BACKEND_PORT: '0' };
  // node:test marks its workers with NODE_TEST_CONTEXT; a child that inherits it
  // behaves as a test worker rather than as the plain backend Orbit spawns.
  delete env.NODE_TEST_CONTEXT;
  // The parent spawns the guarded child, prints its pid, then waits forever.
  const parentScript = `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['--require', ${JSON.stringify(guardPath)}, '-e', 'setInterval(() => {}, 1000)'],
      { stdio: 'ignore', env: { ...process.env, ORBIT_IMAGE_STUDIO_SPAWNER_PID: String(process.pid) }, detached: false });
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 1000);
  `;
  const parent = spawn(process.execPath, ['-e', parentScript], { stdio: ['ignore', 'pipe', 'inherit'], env });
  const childPid = await new Promise((resolve, reject) => {
    parent.stdout.once('data', (d) => resolve(Number(String(d).trim())));
    parent.once('error', reject);
  });
  assert.ok(childPid > 0);
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.equal(alive(childPid), true);
  parent.kill('SIGKILL');
  const deadline = Date.now() + 10_000;
  while (alive(childPid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  const survived = alive(childPid);
  if (survived) process.kill(childPid, 'SIGKILL');
  assert.equal(survived, false, 'guarded Image Studio child outlived its spawner');
});
