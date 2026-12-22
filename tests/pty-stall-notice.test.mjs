// Regression: an agent that finished its work but never emitted a
// <completion_report> left the queue row at "running" forever. The idle reaper
// is gated on _sessionHasCompletionMarker, which only that report sets, so the
// one net that should have caught it was waiting on the missing signal. The
// user then hit "No completion entry found for #35" trying to close it by hand.
//
// The fix surfaces the stall; it must NEVER finalize. Closing a row without a
// report previously made prompts vanish outright (#2965a).

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STALL_NOTICE_REASON,
  UNVERIFIED_COMMIT_GRACE_MS,
  UNVERIFIED_COMMIT_REASON,
  buildStalledRunMessage,
  buildUnverifiedCommitMessage,
  shouldNotifyStalledRun,
  shouldNotifyUnverifiedCommit,
} from '../src/pty-stall-notice.js';

test('notifies when idle at a prompt with no completion report', () => {
  assert.equal(shouldNotifyStalledRun({}), true);
});

test('stays silent once the run has closed normally', () => {
  assert.equal(shouldNotifyStalledRun({ completionSignalFired: true }), false);
});

test('stays silent while a completion report is in flight', () => {
  // The marker path owns finalization from here; notifying would be a false alarm.
  assert.equal(shouldNotifyStalledRun({ sessionHasCompletionMarker: true }), false);
});

test('stays silent when the agent is blocked on a question', () => {
  // Already surfaced as needs-input — a second notice would be noise.
  assert.equal(shouldNotifyStalledRun({ pendingQuestion: true }), false);
});

test('notifies at most once per session', () => {
  assert.equal(shouldNotifyStalledRun({ alreadyNotified: true }), false);
});

test('any single suppressing condition is enough', () => {
  const conditions = [
    'completionSignalFired',
    'sessionHasCompletionMarker',
    'alreadyNotified',
    'pendingQuestion',
  ];
  for (const key of conditions) {
    assert.equal(shouldNotifyStalledRun({ [key]: true }), false, `${key} must suppress`);
  }
});

test('the message names the prompt and the concrete next step', () => {
  const msg = buildStalledRunMessage({ promptLabel: '35', idleSeconds: 180 });
  assert.match(msg, /#35/);
  assert.match(msg, /3 min/);
  assert.match(msg, /orbit_register_completion/);
});

test('the message degrades gracefully without a prompt label', () => {
  const msg = buildStalledRunMessage({ idleSeconds: 180 });
  assert.match(msg, /^This prompt/);
  assert.doesNotMatch(msg, /#null|#undefined/);
});

test('idle duration never rounds down to zero minutes', () => {
  assert.match(buildStalledRunMessage({ idleSeconds: 5 }), /1 min/);
  assert.match(buildStalledRunMessage({}), /1 min/);
});

test('the reason string is stable for log matching', () => {
  assert.equal(STALL_NOTICE_REASON, 'pty-idle-without-completion-report');
});

// ── latched report whose commit never verifies ──────────────────────────────
// The verification loop re-arms on backoff forever. A commit made with
// --no-verify skips the prompt-number commit-msg hook, so its subject carries
// no #N tag, it can never be recognised as prompt-owned, and the row sits at
// "running" silently. Surface it; never finalize on an unverified commit.

const STUCK = {
  reportLatched: true,
  verificationReason: 'not-prompt-owned',
  unverifiedForMs: UNVERIFIED_COMMIT_GRACE_MS,
};

test('notifies once the commit has been unverifiable past the grace window', () => {
  assert.equal(shouldNotifyUnverifiedCommit(STUCK), true);
});

test('stays silent inside the grace window (report-before-commit ordering)', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, unverifiedForMs: UNVERIFIED_COMMIT_GRACE_MS - 1 }), false);
});

test('stays silent before any report has latched', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, reportLatched: false }), false);
});

test('stays silent once the commit verifies', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, verificationReason: null }), false);
});

test('stays silent when the run already closed', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, completionSignalFired: true }), false);
});

test('notifies at most once per run', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, alreadyNotified: true }), false);
});

test('the grace window is configurable', () => {
  assert.equal(shouldNotifyUnverifiedCommit({ ...STUCK, unverifiedForMs: 1000, graceMs: 500 }), true);
});

test('the unverified-commit message names the tag, the cause and both exits', () => {
  const msg = buildUnverifiedCommitMessage({ promptLabel: '35', commitHash: 'abcdef1234567890', reason: 'not-prompt-owned' });
  assert.match(msg, /#35/);
  assert.match(msg, /abcdef12/);
  assert.doesNotMatch(msg, /abcdef1234567890/); // short hash only
  assert.match(msg, /not-prompt-owned/);
  assert.match(msg, /--no-verify/);
  assert.match(msg, /amend/);
  assert.match(msg, /orbit_register_completion/);
});

test('the unverified-commit message degrades without label or hash', () => {
  const msg = buildUnverifiedCommitMessage({});
  assert.match(msg, /^This prompt/);
  assert.doesNotMatch(msg, /#null|#undefined|\(null\)|\(undefined\)/);
});

test('the unverified-commit reason string is stable for log matching', () => {
  assert.equal(UNVERIFIED_COMMIT_REASON, 'pty-report-latched-commit-never-verified');
});
