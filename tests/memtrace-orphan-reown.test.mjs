// An orphaned Memtrace daemon was adopted-but-unmanageable across Orbit restarts.
//
// Observed 2026-07-25 on the macOS node: a Memtrace tree whose parent Orbit had died
// (reparented to PPID 1) held port 3030 for 24 hours across multiple Orbit restarts,
// burning 6.4 CPU-hours in a `capture::run_git` loop while BLC, HereForIt and Orbit
// silently failed to index. Every in-app remediation missed it — `Restart daemon` only
// stops Memtrace-OWNED processes, and `Remove Orphaned` is about index records, not
// processes — so the tree had to be killed by hand.
//
// Root cause: `sharedStateOwnedBySpawn` answers "did an Orbit spawn this?" while the
// decision needed "does the Orbit that spawned it still exist?". The shared-state record
// already carried `ownerProcessPid`; the decision simply never consulted it.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { decideMemtracePortOwnership } from '../src/memtrace-startup-helpers.js';

const root = join(import.meta.dirname, '..');

// A live, genuine Memtrace daemon recorded as spawn-owned by a previous Orbit.
const ORPHAN = {
  portOwnerPid: 99493,
  portOwnerAlive: true,
  portOwnerIsExpected: true,
  sharedStateOwnedBySpawn: true,
  sharedStatePid: 99493,
  trackedChildPid: null,
};

describe('an orphaned daemon is re-owned, not blindly adopted', () => {
  test('recorder dead -> reown (the 24-hour orphan)', () => {
    assert.deepEqual(
      decideMemtracePortOwnership({ ...ORPHAN, ownerOrbitAlive: false }),
      { action: 'reown', reason: 'orphaned-recorder-dead' },
    );
  });

  test('recorder alive -> adopt, unchanged (a clean Orbit restart)', () => {
    // The behaviour this must NOT break: adopting a healthy daemon across a normal
    // restart is what avoids re-embedding the whole workspace every time Orbit starts.
    assert.deepEqual(
      decideMemtracePortOwnership({ ...ORPHAN, ownerOrbitAlive: true }),
      { action: 'adopt', reason: 'own-daemon' },
    );
  });

  test('a tracked child is never re-owned — its owner is this process', () => {
    // Own-spawn in THIS session. `ownerOrbitAlive` is irrelevant and must not
    // downgrade a live child we are already managing.
    assert.deepEqual(
      decideMemtracePortOwnership({
        ...ORPHAN, trackedChildPid: 99493, ownerOrbitAlive: false,
      }),
      { action: 'adopt', reason: 'own-daemon' },
    );
  });

  test('a dead recorder does not make a FOREIGN daemon seizable-as-own', () => {
    // No ownership record at all: still adoptable-pending, never reown.
    assert.deepEqual(
      decideMemtracePortOwnership({
        ...ORPHAN, sharedStateOwnedBySpawn: false, sharedStatePid: null, ownerOrbitAlive: false,
      }),
      { action: 'adoptable-pending', reason: 'live-memtrace-pending' },
    );
  });

  test('a dead orphan is still seized, not re-owned — there is nothing to keep', () => {
    assert.deepEqual(
      decideMemtracePortOwnership({ ...ORPHAN, portOwnerAlive: false, ownerOrbitAlive: false }),
      { action: 'seize', reason: 'stale-memtrace' },
    );
  });

  test('a live NON-Memtrace process is never touched, dead recorder or not', () => {
    assert.deepEqual(
      decideMemtracePortOwnership({
        ...ORPHAN, portOwnerIsExpected: false, ownerOrbitAlive: false,
      }),
      { action: 'blocked', reason: 'non-memtrace-owner' },
    );
  });

  test('omitting ownerOrbitAlive preserves the pre-existing behaviour', () => {
    // Every caller that predates this parameter must keep working: absent evidence
    // that the recorder died, a record is trusted.
    assert.deepEqual(
      decideMemtracePortOwnership(ORPHAN),
      { action: 'adopt', reason: 'own-daemon' },
    );
  });
});

describe('the startup path consumes the decision', () => {
  const main = readFileSync(join(root, 'electron/main.js'), 'utf8');

  test('ownerProcessPid is read from shared state and passed to the decision', () => {
    assert.match(main, /ownerProcessPid/, 'the recorded owning-Orbit pid must be read');
    assert.match(main, /ownerOrbitAlive,?\s*\n?\s*\}\);/, 'and handed to decideMemtracePortOwnership');
  });

  test("reown re-records ownership, or the orphan stays unmanageable", () => {
    const block = main.slice(main.indexOf("ownership.action === 'reown'"));
    assert.ok(block.length > 0, 'the reown branch must exist');
    const branch = block.slice(0, 1600);
    assert.match(branch, /_writeMemtraceSharedState\(/, 'must claim ownership');
    assert.match(branch, /ownedBySpawn:\s*true/, 'as an owned daemon');
    assert.doesNotMatch(branch, /killPid\(/, 'and must NOT kill it — it may be mid-index');
  });
});
