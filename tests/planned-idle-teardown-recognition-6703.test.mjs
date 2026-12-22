// Prompt #6703 — planned idle teardown recognition must not be signal-gated.
//
// The post-completion-marker reaper records intent immediately before
// signalling a parked PTY. On Windows the SIGTERM'd shell exits with
// STATUS_CONTROL_C_EXIT and signal=none, so a signal-gated recognition left
// the record unconsumed and the exit fell through to native-process-exit
// (q683, 2026-08-26: Shipped report, reaped 183s later, misclassified).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WINDOWS_CONSOLE_CLOSE_EXIT,
  isPlannedIdleTeardownExit,
} from '../src/exit-attribution.js';

test('#6703 a recorded teardown is recognized by signal OR the Windows console-close code', () => {
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: 'SIGTERM', code: null }), true);
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: null, code: WINDOWS_CONSOLE_CLOSE_EXIT }), true);
  // The q683 specimen shape exactly.
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: null, code: -1073741510 }), true);
});

test('#6703 recognition stays conservative', () => {
  // Never without a recorded intent — an unplanned exit is not a teardown.
  assert.equal(isPlannedIdleTeardownExit({ recorded: false, signal: 'SIGTERM', code: null }), false);
  assert.equal(isPlannedIdleTeardownExit({ recorded: false, signal: null, code: WINDOWS_CONSOLE_CLOSE_EXIT }), false);
  // A recorded row whose wrapper exits with an ordinary code is NOT consumed:
  // that shape is unexplained and must stay visible as native-process-exit.
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: null, code: 1 }), false);
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: null, code: 0 }), false);
  assert.equal(isPlannedIdleTeardownExit({ recorded: true, signal: null, code: null }), false);
});

test('#6703 the server consumes the helper and logs the unconsumed case', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(source, /isPlannedIdleTeardownExit\(\{\s*\n?\s*recorded: _plannedIdleTeardownRecorded/);
  assert.match(source, /planned idle teardown recorded but wrapper exited code=/);
  assert.doesNotMatch(source, /const _plannedIdleTeardown = !!\(observedSignal &&/);
});
