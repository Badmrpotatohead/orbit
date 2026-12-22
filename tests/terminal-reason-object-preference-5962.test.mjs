// #5962 — the specific-reason preference, extended to the verdict-resolver's JSON reason.
//
// Two runs on 2026-08-01 both ended on an Orbit deadline (SIGTERM: exit 0, signal 15) and
// both had their accurate, actionable terminal reason replaced by a bare "Failed":
//
//   row 204  blc #1124   finalization deadline 300000ms  reason CONCURRENT_CHANGE_UNATTRIBUTED
//   row 205  orbit #5955 commit guard 60s               reason COMPLETED_NEEDS_SAFE_COMMIT
//                                                          (worktreePreserved: true)
//
// The text contract (terminal-reason-preference.js) already learned that a generic reason
// must never replace a specific one, but only for the `error` text column. The verdict
// resolver writes a structured reason and honoured no such rule. These fixtures assert the
// object-level extension keeps both specific reasons alive against a bare "Failed".

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  isGenericTerminalReasonObject,
  preferSpecificTerminalReasonObject,
} from '../src/terminal-reason-preference.js';
import {
  withOrbitDeadlineContext,
  describeOrbitDeadline,
  ORBIT_DEADLINE_KINDS,
} from '../src/terminal-reason.js';

// The bare default the resolver falls back to (_defaultTerminalReason('failed', …)).
const GENERIC_FAILED = { state: 'FAILED', headline: 'Failed', evidence: { source: 'classifier', detail: null } };
const GENERIC_PARTIAL = { state: 'PARTIAL', headline: 'Partial', evidence: { source: 'classifier', detail: null } };

// row 205 (#5955): the guard-block reason, exactly as routes/agent.js writes it.
const ROW_205 = {
  state: 'COMPLETED_NEEDS_SAFE_COMMIT',
  headline: 'Commit blocked by protected guard — work preserved',
  detail: 'Orbit’s commit safety check hit its 60-second deadline. Your source changes were NOT committed but are preserved in the working tree.',
  evidence: { guardCode: 'GUARD_DEADLINE_EXCEEDED', worktreePreserved: true },
};

// row 204 (#1124): the finalization-deadline kill, classified as concurrent-change.
const ROW_204 = {
  state: 'CONCURRENT_CHANGE_UNATTRIBUTED',
  headline: 'Another change appeared while this task was running. Orbit left it untouched and did not claim it.',
  evidence: { outcome: 'CONCURRENT_CHANGE_UNATTRIBUTED', paths: [] },
};

describe('#5962 — a generic "Failed" must not replace a specific verdict-resolver reason', () => {
  test('row 205: COMPLETED_NEEDS_SAFE_COMMIT survives a bare Failed writer', () => {
    assert.equal(preferSpecificTerminalReasonObject(ROW_205, GENERIC_FAILED), ROW_205);
  });

  test('row 204: CONCURRENT_CHANGE_UNATTRIBUTED survives a bare Failed writer', () => {
    assert.equal(preferSpecificTerminalReasonObject(ROW_204, GENERIC_FAILED), ROW_204);
  });

  test('a bare "Failed" / "Partial" default is generic', () => {
    assert.equal(isGenericTerminalReasonObject(GENERIC_FAILED), true);
    assert.equal(isGenericTerminalReasonObject(GENERIC_PARTIAL), true);
  });

  test('both real reasons are specific', () => {
    assert.equal(isGenericTerminalReasonObject(ROW_205), false);
    assert.equal(isGenericTerminalReasonObject(ROW_204), false);
  });

  test('a generic reason still fills an EMPTY slot — floor, not veto', () => {
    for (const empty of [null, undefined]) {
      assert.equal(preferSpecificTerminalReasonObject(empty, GENERIC_FAILED), GENERIC_FAILED);
    }
  });

  test('a specific INCOMING reason still replaces whatever is there — last-writer-wins', () => {
    assert.equal(preferSpecificTerminalReasonObject(GENERIC_FAILED, ROW_205), ROW_205);
    assert.equal(preferSpecificTerminalReasonObject(ROW_204, ROW_205), ROW_205);
  });

  test('a JSON string reason is parsed and classified like the object', () => {
    assert.equal(isGenericTerminalReasonObject(JSON.stringify(GENERIC_FAILED)), true);
    assert.equal(isGenericTerminalReasonObject(JSON.stringify(ROW_205)), false);
  });

  test('a specific FAILED reason (not the bare default) is not generic and survives', () => {
    const authFailed = { state: 'AUTH_FAILED', headline: 'Sign-in expired — re-auth and re-run', evidence: { provider: 'anthropic' } };
    assert.equal(isGenericTerminalReasonObject(authFailed), false);
    assert.equal(preferSpecificTerminalReasonObject(authFailed, GENERIC_FAILED), authFailed);
  });
});

describe('#5962 — a deadline-killed run names the deadline that ended it', () => {
  test('describeOrbitDeadline names which deadline, its limit, and the work state', () => {
    const sentence = describeOrbitDeadline({
      kind: ORBIT_DEADLINE_KINDS.COMMIT_GUARD,
      limitMs: 60_000,
      workState: 'Your source changes are preserved in the working tree, uncommitted.',
    });
    assert.match(sentence, /commit safety check/i);
    assert.match(sentence, /60s/);
    assert.match(sentence, /preserved/i);
  });

  test('a deadline-stamped reason is never generic, even with a plain headline', () => {
    const stamped = withOrbitDeadlineContext(
      { state: 'FAILED', headline: 'Failed' },
      { kind: ORBIT_DEADLINE_KINDS.FINALIZATION, limitMs: 300_000 },
    );
    assert.equal(isGenericTerminalReasonObject(stamped), false);
    assert.match(stamped.headline, /finalization deadline|300s/i);
    assert.equal(stamped.evidence.orbitDeadline.kind, 'finalization');
    assert.equal(stamped.evidence.orbitDeadline.limitMs, 300_000);
  });

  test('stamping keeps the downstream classification headline, appending — never replacing', () => {
    const stamped = withOrbitDeadlineContext(ROW_205, {
      kind: ORBIT_DEADLINE_KINDS.COMMIT_GUARD,
      limitMs: 60_000,
    });
    assert.match(stamped.headline, /Commit blocked by protected guard/);
    assert.match(stamped.headline, /commit safety check.*60s/i);
    // And the stamped reason still beats a bare Failed.
    assert.equal(preferSpecificTerminalReasonObject(stamped, GENERIC_FAILED), stamped);
  });
});
