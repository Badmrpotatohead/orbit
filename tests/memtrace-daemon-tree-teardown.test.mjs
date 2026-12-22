// Killing the Memtrace daemon must reap its helpers too.
//
// The daemon spawns memcore-server (:50051) and memcortex-daemon as CHILDREN. Killing only
// the parent leaves them running, holding their own ports, reparented to init — the exact
// unreachable-orphan state the seize path exists to prevent.
//
// Observed 2026-07-25 on macOS: killing the daemon left memcore-server alive on :50051 and
// it had to be killed by hand. The sidecar sweep that was supposed to cover this returns []
// on every non-Windows platform, so POSIX had no helper cleanup at all — the same
// Windows/POSIX asymmetry as the port-owner lookup.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { killProcessTree, isPidAlive } from '../src/pid-utils.js';

const root = join(import.meta.dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

describe('the seize path tears down the whole tree', () => {
  const main = readFileSync(join(root, 'electron/main.js'), 'utf8');
  const fn = main.slice(
    main.indexOf('async function _killMemtraceDaemonAndSidecars'),
    main.indexOf('// Forcibly take over port 3030'),
  );

  test('the daemon is killed as a tree, not as a single pid', () => {
    assert.ok(fn.length > 0, 'the kill helper must exist');
    assert.match(fn, /killProcessTree\(pid\)/, 'daemon teardown must use killProcessTree');
    assert.doesNotMatch(fn, /\bkillPid\(pid\)/, 'a bare single-pid kill leaves helpers orphaned');
  });

  test('killProcessTree is imported', () => {
    assert.match(main, /import \{[^}]*killProcessTree[^}]*\} from '\.\.\/src\/pid-utils\.js'/);
  });

  test('the POSIX gap this covers is still real — the sweep is Windows-only', () => {
    // If the sweep ever gains POSIX support this assertion should be revisited, but until
    // then the tree kill is the ONLY thing reaping helpers on macOS/Linux.
    const sweep = main.slice(main.indexOf('async function _findMemtracePhantomPortSweepProcesses'));
    assert.match(sweep.slice(0, 200), /process\.platform !== 'win32'\) return \[\]/);
  });
});

describe('killProcessTree actually reaps grandchildren', () => {
  test('a parent -> child -> grandchild chain dies entirely', async (t) => {
    // Mirrors the real shape: memtrace -> memcore-server / memcortex-daemon.
    // Node spawns a child which spawns a grandchild; both must be gone.
    const parent = spawn(process.execPath, [
      '-e',
      `const { spawn } = require('child_process');
       const g = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
       process.stdout.write(String(g.pid));
       setInterval(()=>{}, 1000);`,
    ], { stdio: ['ignore', 'pipe', 'ignore'] });

    const grandchildPid = await new Promise((resolve) => {
      let buf = '';
      parent.stdout.on('data', d => {
        buf += d;
        if (buf.trim()) resolve(Number(buf.trim()));
      });
      setTimeout(() => resolve(NaN), 5000);
    });

    t.after(() => {
      for (const p of [parent.pid, grandchildPid]) {
        try { if (Number.isInteger(p)) process.kill(p, 'SIGKILL'); } catch { /* gone */ }
      }
    });

    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, 'grandchild must have started');
    await sleep(300);
    assert.ok(isPidAlive(parent.pid), 'precondition: parent alive');
    assert.ok(isPidAlive(grandchildPid), 'precondition: grandchild alive');

    killProcessTree(parent.pid);
    await sleep(600);

    assert.equal(isPidAlive(parent.pid), false, 'parent must be dead');
    assert.equal(isPidAlive(grandchildPid), false, 'grandchild must be dead — this is the whole point');
  });

  test('killProcessTree refuses to kill this process', () => {
    const result = killProcessTree(process.pid);
    assert.equal(result.ok, false);
    assert.match(result.error, /self/i);
  });

  test('an invalid pid is rejected rather than broadcast', () => {
    // process.kill(-n) with a bad n could signal a whole group; the guard matters.
    for (const bad of [0, -1, NaN, null, undefined, 'x']) {
      assert.equal(killProcessTree(bad).ok, false);
    }
  });
});
