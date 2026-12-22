import assert from 'node:assert/strict';
import test from 'node:test';

import { getHealthDiagnostics } from '../src/server-manager.js';

test('server manager exposes elapsed-health failure diagnostics', () => {
  const diagnostics = getHealthDiagnostics();

  assert.equal(diagnostics.lastSuccessfulAt, null);
  assert.equal(diagnostics.lastFailedAt, null);
  assert.equal(diagnostics.consecutiveFailures, 0);
  assert.equal(diagnostics.pollInFlight, false);
  assert.equal(diagnostics.pollTimeoutMs, 8000);
  assert.equal(diagnostics.unresponsiveRestartMs, 20_000);
  assert.equal(typeof diagnostics.pollDelayMs, 'number');
});
