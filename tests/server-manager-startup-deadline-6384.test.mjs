import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import {
  shouldExtendStartupDeadline,
} from '../src/server-manager.js';

test('responsive bind-first health promotes startup to one bounded readiness deadline', () => {
  const health = {
    ok: true,
    status: 'starting',
    phase: 'queue-recovery',
    listening: true,
    ready: false,
  };

  assert.equal(shouldExtendStartupDeadline({
    state: 'starting',
    alreadyExtended: false,
    health,
  }), true);
  assert.equal(shouldExtendStartupDeadline({
    state: 'starting',
    alreadyExtended: true,
    health,
  }), false, 'polling cannot extend the deadline repeatedly');
  assert.equal(shouldExtendStartupDeadline({
    state: 'online',
    alreadyExtended: false,
    health,
  }), false);
  assert.equal(shouldExtendStartupDeadline({
    state: 'starting',
    alreadyExtended: false,
    health: { ok: true, status: 'ok', ready: true },
  }), false, 'fully ready health clears startup through the normal online path');
});

test('the 30-second bind failure remains separate from the readiness deadline', async () => {
  const source = await readFile(new URL('../src/server-manager.js', import.meta.url), 'utf8');

  assert.match(source, /const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;/);
  assert.match(source, /const DEFAULT_STARTUP_READY_TIMEOUT_MS = 180_000;/);
  assert.match(source, /ORBIT_SERVER_READY_TIMEOUT_MS/);
  assert.match(source, /armStartupDeadline\(startupTimeoutMs, 'bind'\)/);
  assert.match(source, /armStartupDeadline\(readyTimeoutMs, 'readiness'\)/);
  assert.match(source, /startup readiness deadline exceeded/);
  assert.match(source, /startup health deadline exceeded/);
});
