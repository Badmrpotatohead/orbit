import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configDir = mkdtempSync(join(tmpdir(), 'orbit-monitor-lock-'));
const priorConfigDir = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = configDir;
const { acquireLock, releaseLock } = await import('../src/spawn-lock.js');

test('a server-owned session lock with no live agent is stale and relaunch acquires on attempt one', () => {
  const sessionId = 'orbit--q7851';
  try {
    assert.equal(acquireLock(sessionId, { source: 'queue', promptId: '7851' }), true);
    assert.equal(acquireLock(sessionId, { source: 'queue', promptId: '7851', isSessionRegistered: () => true }), false);
    assert.equal(acquireLock(sessionId, { source: 'queue', promptId: '7851', isSessionRegistered: () => false }), true);
  } finally {
    releaseLock(sessionId);
  }
});

test('live monitor releases its exact exited child lock before deferred settlement', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const match = server.indexOf('const _liveMonitorTerminationSettlement =');
  const release = server.indexOf('released session lock after exact process exit', match);
  const exitObservation = server.indexOf('const exitObservation = resolveAuthoritativeExitObservation', match);
  const finalRelease = server.indexOf('if (!_monitorSessionLockReleased) releaseLock(sessionId)', exitObservation);
  assert.ok(match >= 0 && release > match && exitObservation > release);
  assert.ok(finalRelease > exitObservation, 'deferred finalizer must preserve a replacement attempt lock');
});

test.after(() => {
  if (priorConfigDir === undefined) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = priorConfigDir;
  rmSync(configDir, { recursive: true, force: true });
});
