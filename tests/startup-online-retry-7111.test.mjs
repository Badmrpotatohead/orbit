import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { waitForStartupOnlineWithRetry } from '../electron/startup-online-retry.js';

test('a slow server beyond the first startup grace window retries and recovers handoff', async () => {
  const outcomes = [false, false, true];
  const waits = [];
  const logs = [];
  const result = await waitForStartupOnlineWithRetry({
    graceMs: 90_000,
    retryDelayMs: 5_000,
    waitForOnline: async graceMs => {
      waits.push(graceMs);
      return outcomes.shift();
    },
    getDiagnostics: () => 'queue init still running',
    log: line => logs.push(line),
    setTimer: resolve => queueMicrotask(resolve),
  });

  assert.deepEqual(result, { ready: true, retryCount: 2 });
  assert.deepEqual(waits, [90_000, 90_000, 90_000]);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /retrying startup handoff in 5000ms \(retry 1\)/);
  assert.match(logs[0], /queue init still running/);
});

test('Electron startup uses retrying handoff instead of returning on the first 90s miss', () => {
  const source = readFileSync(join(process.cwd(), 'electron', 'main.js'), 'utf8');
  assert.match(source, /waitForStartupOnlineWithRetry\(\{/);
  assert.doesNotMatch(source, /server did not become online within \$\{STARTUP_GRACE_MS\}ms; leaving loading screen in place/);
});
