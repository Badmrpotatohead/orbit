// Fixture for tests/test-runner-hang-bound-7624a.test.mjs. Blocks the event
// loop synchronously and indefinitely, so neither --test-force-exit nor
// --test-timeout can rescue it -- both need a live event-loop tick to fire.
// Only an external kill (the runner's CHILD_TIMEOUT_MS + grace) can end this.
import test from 'node:test';

test('registered but never runs', () => {});

const deadline = Date.now() + 24 * 60 * 60 * 1000;
while (Date.now() < deadline) {
  // Deliberately synchronous and unbounded from inside the process.
}
