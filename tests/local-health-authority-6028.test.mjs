import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { settleManagedServerBeforeStart } from '../src/server-manager.js';

test('failed localhost health cannot be overridden by a recycled PID-file hint', () => {
  const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = mainSource.indexOf('const startupAdopted = await adoptIfRunning()');
  const end = mainSource.indexOf('await waitForStartupOnlineWithRetry({', start);
  const startupDecision = mainSource.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.doesNotMatch(startupDecision, /existingPid|isPidAlive\(pid\)/);
  assert.match(startupDecision, /if \(_devUseChildServer\(\)\)/);
});

test('orphan cleanup does not kill an unverified live PID-file process', async () => {
  // 48ae3ab (2026-08-17) replaced killOrphan/killPortHolder with authenticated
  // cleanup. A live PID-file hint is preserved unless that handshake succeeds.
  const killed = [];
  const deleted = [];
  const result = await settleManagedServerBeforeStart({
    readPidState: () => ({ pid: 4242, port: 4853, shutdownToken: 'stale-token' }),
    pidAlive: () => true,
    assessRespawn: async () => ({ allowed: true, reason: 'unresponsive-no-live-runs' }),
    killExact: async (pid) => {
      killed.push(pid);
      return { ok: true };
    },
    removePidFile: () => deleted.push(true),
    log: () => {},
    originForPort: port => `http://127.0.0.1:${port}`,
  });

  assert.equal(result.settled, false);
  assert.equal(result.reason, 'server-pid-identity-unverified');
  assert.deepEqual(killed, []);
  assert.deepEqual(deleted, []);
});
