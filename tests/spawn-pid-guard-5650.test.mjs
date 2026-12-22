import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAgentSpawnPid } from '../src/spawn-pid-guard.js';

test('Prompt #5650: rejects Orbit self PID before an agent session can be stored', () => {
  assert.deepEqual(validateAgentSpawnPid(46124, { orbitPid: 46124 }), {
    ok: false,
    reason: 'orbit-owned-pid',
    pid: 46124,
  });
});

test('Prompt #5650: rejects other declared Orbit-owned PIDs but allows the PTY shell PID', () => {
  assert.equal(validateAgentSpawnPid(46125, { orbitPid: 46124, orbitOwnedPids: [46126] }).ok, true);
  assert.equal(validateAgentSpawnPid(46126, { orbitPid: 46124, orbitOwnedPids: [46126] }).reason, 'orbit-owned-pid');
});
