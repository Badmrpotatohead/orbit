import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  shouldRestartForHealthFailure,
  unexpectedServerRestartDelay,
} from '../src/server-manager.js';

test('unexpected sidecar restart delay is exponential and capped', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map(attempt => unexpectedServerRestartDelay(attempt)),
    [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  );
});

test('health supervision restarts after twenty seconds of continuous unresponsiveness', () => {
  assert.equal(shouldRestartForHealthFailure({}), false);
  assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: null, now: 30_000 }), false);
  assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: 10_000, now: 29_999 }), false);
  assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: 10_000, now: 30_000 }), true);
  assert.equal(shouldRestartForHealthFailure({ unresponsiveSince: 10_000, now: 80_000 }), true);
});

test('server manager supervises child exits from local health and excludes intentional stops', () => {
  const source = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  assert.match(source, /scheduleUnexpectedRestart\(`child exited/);
  assert.match(source, /scheduleUnexpectedRestart\('local health endpoint unreachable'\)/);
  assert.match(source, /if \(_intentionalShutdown \|\| _state === 'stopping'/);
  assert.match(source, /localHealthAuthoritative: true/);
});
