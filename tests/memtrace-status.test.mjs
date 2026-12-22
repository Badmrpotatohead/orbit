import test from 'node:test';
import assert from 'node:assert/strict';
import { assembleMemtraceStatus } from '../src/memtrace-status.js';

test('status snapshot reports a live adopted daemon and its real socket owner', () => {
  const status = assembleMemtraceStatus({
    orbitState: { pid: 29364, ownedBySpawn: false, status: 'healthy', updatedAt: '2026-07-15T12:00:00.000Z' },
    adoptedProcess: { alive: true, uptime: 60 },
    portOwner: { pid: 29364, processName: 'memtrace.exe' },
    helpers: [{ pid: 1 }], repoProbeAlive: true, workspacePath: 'C:\\Orbit', repoId: 'orbit',
  });
  assert.equal(status.status, 'warming');
  assert.equal(status.port.ownerPid, 29364);
  assert.equal(status.port.staleAsOf, null);
  assert.equal(status.statusStaleAsOf, null);
  assert.equal(status.daemon.ownership, 'adopted');
  assert.equal(status.workspace.repoId, 'orbit');
});

test('a timed-out repo probe retains an alive adopted daemon as stale warming evidence', () => {
  const status = assembleMemtraceStatus({
    orbitState: { pid: 29364, status: 'healthy', updatedAt: '2026-07-15T12:00:00.000Z' },
    adoptedProcess: { alive: true, processName: 'memtrace.exe' },
    now: '2026-07-15T12:01:00.000Z',
  });
  assert.equal(status.status, 'warming');
  assert.equal(status.port.ownerPid, 29364);
  assert.equal(status.statusStaleAsOf, '2026-07-15T12:00:00.000Z');
});

test('a dead daemon is down while preserving its kill log', () => {
  const status = assembleMemtraceStatus({ orbitState: { pid: 29364 }, killLogLines: ['killed stale helper'] });
  assert.equal(status.status, 'down');
  assert.deepEqual(status.killLogLines, ['killed stale helper']);
});
