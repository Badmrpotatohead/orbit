// Fixture for tests/test-runner-hang-bound-7624a.test.mjs. Leaves a listening
// TCP server open after its one test passes -- the exact shape of the q12258
// and #7615 hangs (2026-09-17): the test itself finished, but the process
// never did, because nothing forced the event loop closed.
import { createServer } from 'node:net';
import assert from 'node:assert/strict';
import test from 'node:test';

test('passes but leaves a listener open', () => {
  createServer().listen(0);
  assert.ok(true);
});
