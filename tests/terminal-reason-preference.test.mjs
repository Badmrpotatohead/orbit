// Category 12 of the terminal-verdict audit: a specific terminal reason overwritten by a
// generic one. See context/audits/terminal-verdict-finalization.md.
//
// The strings below are verbatim from BLC #1012 (row 24) and #1008 (row 20). Both runs
// captured an accurate explanation and then destroyed it one second later.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  isGenericTerminalReason,
  preferSpecificTerminalReason,
} from '../src/terminal-reason-preference.js';

const SPECIFIC_1012 = 'Session killed: exceeded 30-minute maximum runtime (ran 30 min)';
const GENERIC_1012 = 'Process terminated by signal 9';
const SPECIFIC_1008 = '[agent-pty] idle 3min after completion marker — killing PTY';
const GENERIC_1008 = 'Process terminated by signal 15';

describe('category 12 — a later generic reason must not replace a specific one', () => {
  test('#1012: the 30-minute-cap explanation survives the SIGKILL that followed it', () => {
    assert.equal(preferSpecificTerminalReason(SPECIFIC_1012, GENERIC_1012), SPECIFIC_1012);
  });

  test('#1008: the idle-killer explanation survives the SIGTERM that followed it', () => {
    assert.equal(preferSpecificTerminalReason(SPECIFIC_1008, GENERIC_1008), SPECIFIC_1008);
  });

  test('a generic reason still fills an EMPTY one — this is a floor, not a veto', () => {
    for (const empty of [null, undefined, '', '   ']) {
      assert.equal(preferSpecificTerminalReason(empty, GENERIC_1012), GENERIC_1012);
    }
  });

  test('a specific reason always replaces a generic one, whichever arrives first', () => {
    assert.equal(preferSpecificTerminalReason(GENERIC_1012, SPECIFIC_1012), SPECIFIC_1012);
  });

  test('two specific reasons keep last-writer-wins — this rule adds no other stickiness', () => {
    assert.equal(preferSpecificTerminalReason(SPECIFIC_1008, SPECIFIC_1012), SPECIFIC_1012);
  });

  test('two generic reasons keep last-writer-wins', () => {
    assert.equal(preferSpecificTerminalReason(GENERIC_1008, GENERIC_1012), GENERIC_1012);
  });
});

describe('what counts as generic', () => {
  for (const generic of [
    'Process terminated by signal 9',
    'Process was terminated by signal 15',
    'killed by signal SIGKILL',
    'SIGTERM',
    'Process exited with code 1',
    'Command failed with exit code 137',
    'exited with status 2',
    'exit code 1',
    'non-zero exit',
    'Process ended',
    'unknown error',
    '  Process terminated by signal 9.  ',
  ]) {
    test(`generic: ${JSON.stringify(generic)}`, () => {
      assert.equal(isGenericTerminalReason(generic), true);
    });
  }

  // The dangerous false positive. A reason that MENTIONS a signal while also explaining
  // the decision is the most valuable kind there is — misclassifying it would discard
  // exactly what this fix exists to protect.
  for (const specific of [
    SPECIFIC_1012,
    SPECIFIC_1008,
    'idle 3min after completion marker — killing PTY (SIGTERM)',
    'Process terminated by signal 9 after the worktree lock could not be acquired',
    'Session killed: exceeded 30-minute maximum runtime',
    'agent reported STATUS: Failed — tests did not pass',
    'exit code 1 from `npm test`: 3 suites failing',
  ]) {
    test(`specific: ${JSON.stringify(specific.slice(0, 48))}`, () => {
      assert.equal(isGenericTerminalReason(specific), false);
    });
  }

  test('an empty reason is not "generic" — it is absent, and absent loses to anything', () => {
    for (const empty of [null, undefined, '', '   ']) {
      assert.equal(isGenericTerminalReason(empty), false);
    }
  });
});
