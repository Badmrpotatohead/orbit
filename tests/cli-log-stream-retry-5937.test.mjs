// The CLI tab's log stream must survive the startup race (2026-07-30).
//
// A run's log file is created a moment AFTER its agent spawns. The server
// decides once, at connect time — `existsSync(logPath)` in src/routes/agent.js —
// and if the file is not there yet it sends a single error frame and ENDS the
// stream. The client printed that frame, set `_exited = true`, and stopped.
// Nothing retried, so the only recovery was a manual page refresh.
//
// Observed: #5915 and #5936 spawned two seconds apart, both healthy and running
// for ~27 minutes. Opening the CLI tab in that window showed "Log file not
// found" and "Session complete" for both, and they read as having failed
// immediately. One click from cancelling two live runs.
//
// "Not there yet" is pending, not fatal.
//
// Source-level assertions: this logic lives in an inline <script> in
// dashboard.html and drives a real EventSource, so it cannot be imported or
// exercised headlessly. These pin the contract; they do not execute it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

// The CLI log-stream block: from its retry ladder to the initial connect call.
function streamBlock() {
  const start = html.indexOf('const CLI_LOG_RETRY_DELAYS_MS');
  assert.ok(start > 0, 'the CLI log-stream retry ladder must exist');
  const end = html.indexOf('connectLogStream();', html.indexOf('function connectLogStream()', start));
  assert.ok(end > start, 'connectLogStream must be defined and then invoked');
  return html.slice(start, end + 40);
}

test('every inline dashboard script still parses', () => {
  const blocks = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  assert.ok(blocks.length > 0, 'dashboard must contain inline scripts');
  for (const [i, body] of blocks.entries()) {
    // eslint-disable-next-line no-new-func
    assert.doesNotThrow(() => new Function(body), `inline script block ${i} must parse`);
  }
});

test('a missing log file is retried, not reported as failure', () => {
  const block = streamBlock();
  assert.match(
    block,
    /if \(scheduleLogRetry\(msg\.message \|\| 'log not ready'\)\) return;/,
    'an error frame must attempt a retry BEFORE printing "Log unavailable"',
  );
  const errIdx = block.indexOf("scheduleLogRetry(msg.message");
  const printIdx = block.indexOf('Log unavailable');
  assert.ok(errIdx > 0 && errIdx < printIdx, 'the retry must be attempted before the failure is surfaced');
});

test('a transport error is retried too', () => {
  assert.match(streamBlock(), /if \(scheduleLogRetry\('transport error'\)\) return;/);
});

test('the retry budget is bounded and backs off', () => {
  const block = streamBlock();
  const m = /const CLI_LOG_RETRY_DELAYS_MS = \[([^\]]+)\]/.exec(block);
  assert.ok(m, 'the ladder must be a literal array');
  const delays = m[1].split(',').map(v => Number(v.trim()));
  assert.ok(delays.length >= 3 && delays.length <= 10, `unexpected ladder length ${delays.length}`);
  assert.ok(delays.every(Number.isFinite), 'every delay must be numeric');
  assert.ok(delays[0] < delays[delays.length - 1], 'the ladder must back off');
  assert.ok(delays.reduce((a, b) => a + b, 0) >= 5000, 'the window must outlast a spawn/log-create race');
  assert.match(block, /retryIndex >= CLI_LOG_RETRY_DELAYS_MS\.length/, 'the budget must be bounded');
});

// Without this the tab would keep reconnecting to a finished run forever.
test('a terminal frame stops retrying', () => {
  const block = streamBlock();
  assert.match(block, /tabEntry\._cliStreamClosed = true;/);
  assert.match(block, /clearRetry\(\);/);
  assert.match(block, /if \(tabEntry\._cliStreamClosed\) return false;/, 'scheduling must refuse once closed');
});

// A stream that ran healthily for an hour and then drops must not be judged
// against a budget already spent on the startup race.
test('a healthy frame resets the retry budget', () => {
  assert.match(streamBlock(), /if \(msg\.type !== 'error'\) retryIndex = 0;/);
});

test('the closed flag is initialised on every connect', () => {
  const block = streamBlock();
  const connectIdx = block.indexOf('function connectLogStream()');
  assert.ok(block.indexOf('tabEntry._cliStreamClosed = false;', connectIdx) > connectIdx,
    'reconnecting a reused tab must clear the closed flag, or retries stay disabled');
});
