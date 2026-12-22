// findPortOwnerPid must return the process LISTENING on a port, never a client connected
// to it.
//
// Observed 2026-07-25: `lsof -ti TCP:3030` (no state filter) reports listeners AND
// established clients, and the caller takes element [0] — ordered by pid, not by role.
// Orbit polls the Memtrace daemon over HTTP continuously, so Orbit's own Electron process
// is always in that list. Whenever Orbit's pid sorted below the daemon's, Orbit identified
// ITSELF as the port owner: `daemon.pid` and `port.ownerPid` both reported Orbit's pid
// while an orphaned daemon actually held the port.
//
// The consequence is worse than a cosmetic mislabel. An Electron process is not an
// expected Memtrace executable, so the ownership decision resolved to
// `blocked: non-memtrace-owner` — Orbit would neither seize the stale daemon nor spawn its
// own. A misidentified owner disables the whole seize-and-own system.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const root = join(import.meta.dirname, '..');
const { findPortOwnerPid } = require('../electron/async-process-inspection.cjs');

describe('the POSIX branch filters to listening sockets', () => {
  test('the lsof invocation carries -sTCP:LISTEN', () => {
    // Pinned as source because the defect is a missing ARGUMENT — a mocked exec would
    // simply reproduce whatever the mock returns and prove nothing about the real call.
    const src = readFileSync(join(root, 'electron/async-process-inspection.cjs'), 'utf8');
    const posixCall = src.slice(src.indexOf('async function findPortOwnerPid'), src.indexOf('async function getProcessIdentity'));
    assert.match(posixCall, /lsof'?,\s*\[[^\]]*-sTCP:LISTEN/s, 'lsof must filter to LISTEN state');
  });

  test('windows and posix branches agree on intent', () => {
    const src = readFileSync(join(root, 'electron/async-process-inspection.cjs'), 'utf8');
    const posixCall = src.slice(src.indexOf('async function findPortOwnerPid'), src.indexOf('async function getProcessIdentity'));
    // The Windows branch was always correct; the asymmetry is why this survived on the
    // Windows node and only bit the Mac.
    assert.match(posixCall, /-State Listen/, 'windows filters by listening state');
    assert.match(posixCall, /-sTCP:LISTEN/, 'and posix must too');
  });
});

// Division of labour, stated plainly so neither test is mistaken for the other's job:
// the source-pinning tests above are the REGRESSION GUARD (they fail the moment the
// argument is dropped); the tests below prove the MECHANISM against a real socket — that
// clients genuinely appear in unfiltered lsof output and that the flag genuinely removes
// them. Neither alone is sufficient: a mocked exec cannot catch a missing argument, and a
// live probe cannot deterministically reproduce the pid ordering that triggered the bug.
describe('mechanism: -sTCP:LISTEN is what excludes a connected client', () => {
  test('the LISTEN filter is what excludes a connected client', async (t) => {
    // Asserting only on findPortOwnerPid()'s return value here would be worthless: the
    // caller takes element [0] of a pid-ordered list, so whether the bug shows depends
    // entirely on whether the client's pid happens to sort below the listener's. A first
    // draft of this test spawned a child (always a HIGHER pid) and passed against the
    // BROKEN code. The real-world failure was the opposite ordering — Orbit pid 76527
    // below daemon pid 99493 — which a spawned child cannot reproduce.
    //
    // So assert the mechanism instead: unfiltered lsof sees the client, filtered does not.
    // That is order-independent and fails against the unfixed command.
    const server = createServer(() => {});
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;

    const client = spawn(process.execPath, [
      '-e',
      `require('net').connect(${port}, '127.0.0.1', () => setTimeout(() => {}, 10000));`,
    ], { stdio: 'ignore' });

    t.after(() => {
      try { client.kill('SIGKILL'); } catch { /* already gone */ }
      try { server.close(); } catch { /* already closed */ }
    });

    await new Promise((resolve) => {
      const probe = connect(port, '127.0.0.1', () => { probe.end(); resolve(); });
      probe.on('error', resolve);
    });
    await new Promise(r => setTimeout(r, 500));

    const pids = (args) => new Promise((resolve) => {
      const p = spawn('lsof', args, { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.on('close', () => resolve(out.trim().split(/\s+/).filter(Boolean).map(Number)));
      p.on('error', () => resolve([]));
    });

    const unfiltered = await pids(['-ti', `TCP:${port}`]);
    const filtered = await pids(['-ti', `TCP:${port}`, '-sTCP:LISTEN']);

    assert.ok(unfiltered.includes(client.pid), 'precondition: the client holds a connection lsof can see');
    assert.ok(unfiltered.includes(process.pid), 'precondition: the listener is this process');
    assert.ok(filtered.includes(process.pid), 'the listener survives the filter');
    assert.ok(!filtered.includes(client.pid), 'the client is excluded by -sTCP:LISTEN — this is the fix');

    // And the function itself, on this ordering, agrees.
    assert.equal(await findPortOwnerPid(port), process.pid);
  });

  test('a port nobody listens on has no owner', async () => {
    // Must stay null: a bogus owner pid is what pushes the decision to
    // `blocked: non-memtrace-owner` and stops Orbit spawning at all.
    const server = createServer(() => {});
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));

    assert.equal(await findPortOwnerPid(port), null);
  });
});
