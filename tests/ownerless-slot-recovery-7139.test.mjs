import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { buildProjectSlotCapacity } from '../src/project-slot-capacity.js';
import { _liveWorktreeProcessInternals } from '../src/live-worktree-processes.js';

const projectEntry = { settings: { worktree: { dependencyMode: 'pool', maxWorktrees: 1 } } };
const unavailable = {
  slug: 'hereforit', slot_id: 1, state: 'unavailable', worktree_path: 'C:/pool/slot-1',
  owner_queue_row_id: null, owner_pid: null, last_error: 'npm ci failed',
};

function projection(overrides = {}) {
  return buildProjectSlotCapacity({
    projectSlug: 'hereforit', projectEntry, poolRows: [{ ...unavailable, ...overrides }],
    now: new Date('2030-01-01T00:00:00.000Z'),
    worktreeProcessesBySlotId: { 1: { status: 'clear', processes: [] } },
  }).slots[0];
}

test('ownerless unavailable slot is recoverable only after a clear holder scan and no live lease', () => {
  assert.equal(projection().forceReleaseAvailable, true);
  assert.equal(projection({ owner_queue_row_id: 9 }).forceReleaseAvailable, false);
  assert.equal(projection({ lease_expires_at: '2030-01-01T01:00:00.000Z' }).forceReleaseAvailable, false);
  const withHolders = buildProjectSlotCapacity({
    projectSlug: 'hereforit', projectEntry, poolRows: [unavailable], now: new Date('2030-01-01T00:00:00.000Z'),
    worktreeProcessesBySlotId: { 1: { status: 'holders', processes: [{ pid: 41732, command: 'esbuild.exe', commandLine: 'C:/pool/slot-1/node_modules/esbuild.exe', startedAt: '2030-01-01T00:00:00.000Z' }] } },
  }).slots[0];
  assert.equal(withHolders.forceReleaseAvailable, false);
  assert.equal(withHolders.holderProcesses[0].pid, 41732);
});

test('Windows holder inspection retains PID, image, start time, and command line', () => {
  const rows = JSON.stringify([{ ProcessId: 41732, Name: 'esbuild.exe', ExecutablePath: 'C:/pool/slot-1/node_modules/esbuild.exe', CommandLine: 'C:/pool/slot-1/node_modules/esbuild.exe --service=0.25', CreationDate: '2030-01-01T00:00:00.000Z' }]);
  const [holder] = _liveWorktreeProcessInternals.parseWindowsProcesses(rows, 'C:/pool/slot-1');
  assert.deepEqual(holder, {
    pid: 41732, command: 'esbuild.exe', commandLine: 'C:/pool/slot-1/node_modules/esbuild.exe --service=0.25',
    startedAt: '2030-01-01T00:00:00.000Z', cwd: 'C:/pool/slot-1/node_modules/esbuild.exe', source: 'windows-process-path',
  });
});

test('Windows holder inspection ignores a helper that only names the slot in CommandLine', () => {
  const rows = JSON.stringify([{
    ProcessId: 41733,
    Name: 'node.exe',
    ExecutablePath: 'C:/Program Files/nodejs/node.exe',
    CommandLine: 'node.exe dependencyTreeFingerprint C:/pool/slot-1',
    CreationDate: '2030-01-01T00:00:00.000Z',
  }]);
  assert.deepEqual(_liveWorktreeProcessInternals.parseWindowsProcesses(rows, 'C:/pool/slot-1'), []);
});

test('Slot Inspector lists holder evidence and preserves typed guarded recovery', () => {
  const inspector = readFileSync(resolve('src/modules/slot-capacity.js'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(inspector, /holderProcesses/);
  assert.match(inspector, /data-slot-terminate-holders/);
  assert.match(inspector, /data-slot-force-release/);
  assert.doesNotMatch(inspector, /no process ·/);
  assert.match(server, /RELEASE \$\{slug\}\/slot-\$\{slotId\} OWNERLESS/);
  assert.match(server, /_operatorConfirmation\(req, expected\)/);
  assert.match(server, /TERMINATE \$\{slug\}\/slot-\$\{slotId\} HOLDERS/);
});
