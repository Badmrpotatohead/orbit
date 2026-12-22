import test from 'node:test';
import assert from 'node:assert/strict';

import { isOtherLiveOrbitServer } from '../src/server-pid-adoption.js';

test('a server child does not reject the PID file Electron just wrote for that same child', () => {
  let probes = 0;
  const result = isOtherLiveOrbitServer({ pid: 41234, port: 4853 }, {
    currentPid: 41234,
    isAlive: () => { probes += 1; return true; },
  });
  assert.equal(result, false);
  assert.equal(probes, 0);
});

test('a different live PID still prevents a duplicate foreground server', () => {
  assert.equal(isOtherLiveOrbitServer({ pid: 50000 }, {
    currentPid: 41234,
    isAlive: pid => pid === 50000,
  }), true);
  assert.equal(isOtherLiveOrbitServer({ pid: 50001 }, {
    currentPid: 41234,
    isAlive: () => false,
  }), false);
});
