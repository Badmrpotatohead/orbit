// Fixture for tests/test-runner-hang-bound-7624a.test.mjs. A single async test
// that never settles; the event loop stays free the whole time (unlike
// hang-bound-7624a-blocked-loop.mjs), so only node:test's own --test-timeout
// can end it -- proving an explicit caller --test-timeout is honored.
import test from 'node:test';

test('never settles', () => new Promise(() => {}));
