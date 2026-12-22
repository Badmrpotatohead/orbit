import assert from 'node:assert/strict';

/**
 * Assert that a source file contains a pattern, without embedding the source in
 * the failure.
 *
 * `assert.match(source, pattern)` puts its entire subject into the error
 * message. These suites match against whole source files — src/dashboard.html
 * is 4.8 MB and src/server.js is 3.4 MB — so a single failure dumped megabytes,
 * and a suite with 28 of them dumped over a hundred. That much output blocked
 * the test process writing to its pipe, which is what wedged CI for an hour at
 * a time: the test itself finished in ten milliseconds, and the process then
 * never exited.
 *
 * Report the pattern and the size scanned instead. The failure is both bounded
 * and readable, which the old form was not even when it worked.
 */
export function assertSourceContains(source, pattern, label = String(pattern)) {
  if (source.match(pattern)) return;
  assert.fail(`${label} not found (scanned ${source.length} bytes)`);
}

/** Inverse of assertSourceContains; assert.doesNotMatch dumps the subject too. */
export function assertSourceLacks(source, pattern, label = String(pattern)) {
  if (!source.match(pattern)) return;
  assert.fail(`${label} unexpectedly present (scanned ${source.length} bytes)`);
}
