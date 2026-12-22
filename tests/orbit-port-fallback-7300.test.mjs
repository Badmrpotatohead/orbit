import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  classifyOrbitPortOccupant,
  formatOrbitPortConflictNotice,
  resolveOrbitPort,
} from '../src/orbit-port.js';
import { preferredOrbitServerPort, selectAvailableOrbitPort } from '../src/server-manager.js';

test('an explicitly assigned ORBIT_PORT is the managed server\'s preferred port', async () => {
  assert.equal(preferredOrbitServerPort({}), 4853);
  assert.equal(preferredOrbitServerPort({ ORBIT_PORT: 'not-a-port' }), 4853);
  assert.equal(preferredOrbitServerPort({ ORBIT_PORT: '48731' }), 48731);
  // A live desktop holding 4853-4857 must not prevent an isolated instance on its own port.
  const occupied = new Set([4853, 4854, 4855, 4856, 4857]);
  const selected = await selectAvailableOrbitPort({
    preferredPort: preferredOrbitServerPort({ ORBIT_PORT: '48731' }),
    checkAvailable: async port => !occupied.has(port),
    inspect: async () => null,
  });
  assert.equal(selected.port, 48731);
});

test('a WSL helper occupant produces a named fallback notice and selects the next port', async () => {
  const preferredPort = 4853;
  const selected = await selectAvailableOrbitPort({
    preferredPort,
    maxAttempts: 3,
    checkAvailable: async port => port !== preferredPort,
    inspect: async port => {
      assert.equal(port, preferredPort);
      return { version: { environment: 'wsl2', label: 'Orbit WSL helper' } };
    },
  });
  const occupant = classifyOrbitPortOccupant(selected.occupant.version);
  const message = formatOrbitPortConflictNotice({
    preferredPort,
    actualPort: selected.port,
    holderLabel: occupant.label,
    isWslHelper: occupant.isWslHelper,
  });

  assert.equal(selected.port, 4854);
  assert.equal(occupant.isWslHelper, true);
  assert.match(message, /Orbit is on port 4854 because 4853 was taken by Orbit WSL helper/);
  assert.match(message, /helper's ORBIT_PORT setting/);
});

test('local clients prefer the actual port recorded by the managed pid file', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-port-7300-'));
  try {
    const pidFile = join(root, 'orbit.pid');
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port: 4855 }), 'utf8');
    assert.equal(resolveOrbitPort({ configuredPort: 4853, env: {}, pidFile }), 4855);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
