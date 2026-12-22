// Regression guard for the false-ship short-circuit (2026-07-21, #5655).
//
// inspectRetryRecoveryWork decides whether a RETRY should run at all. When it
// finds a commit tagged with the prompt's #NNNN it returns 'recover_commit', and
// server.js (~28333) then marks the row SHIPPED/completed and never launches the
// agent — "Work already present — recover, don't re-run".
//
// The entire test was: does a non-chore commit subject contain #NNNN.
//
// What that closed as done: a hand-authored salvage commit titled
// "[Orbit] Prompt #5655 — self-build durable artifact staging: schema columns",
// containing 16 lines of table definition. Its body said "PARTIAL: only the
// schema landed" and named the follow-up. #5655 is an eight-part high-complexity
// prompt (freeze the artifact set, staging-attempt identity, build-scoped CAS
// lease, ownership file, manifest, cancellation hook, transactional transitions).
// None of it exists — staging_attempt_id has zero consumers anywhere in src/.
// The card went green.
//
// Two defects, both fixed:
//   1. git log fetched only %s, so a body admitting "PARTIAL" was unreadable.
//   2. A commit that declares itself unfinished was still accepted as proof.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitDeclaresIncompleteWork, findRetryCommit, inspectRetryRecoveryWork } from '../src/retry-recovery.js';

const REAL_5655_SUBJECT = '[Orbit] Prompt #5655 — self-build durable artifact staging: schema columns';
const REAL_5655_BODY = [
  'Salvaged from the q9897 run (same stalled-rebase cause). PARTIAL: only the',
  'schema landed. The crash-recovery logic that consumes these columns is NOT here',
  'and #5655 still needs a follow-up run; the columns are additive and inert.',
].join('\n');

/** Build the exact stdout shape the new --format produces. */
const gitLog = (...commits) => commits
  .map(([hash, subject, body = '']) => `${hash}\x1f${subject}\x1f${body}\x1e`)
  .join('\n');

const fakeGit = (stdout) => () => ({ ok: true, stdout });
const row = { prompt_number: '5655', retries: 1 };

test('the commit that caused the false ship is recognised as incomplete', () => {
  assert.equal(commitDeclaresIncompleteWork(`${REAL_5655_SUBJECT}\n${REAL_5655_BODY}`), true);
});

test('ordinary commit messages are NOT flagged incomplete', () => {
  for (const message of [
    'fix(queue): treat an already-recorded verdict transition as success',
    '[Orbit] Prompt #5649 — guard evidence ladder: baseline patch authorizes',
    'perf(boot): stop the project watcher descending into worktrees',
    'feat: add durable artifact staging with attempt-owned lease and manifest',
  ]) {
    assert.equal(commitDeclaresIncompleteWork(message), false, `false positive on: ${message}`);
  }
});

test('a self-declared partial commit does not short-circuit the retry', () => {
  const found = findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog(['a'.repeat(40), REAL_5655_SUBJECT, REAL_5655_BODY])),
  });
  assert.equal(found, null, 'must not be accepted as proof the prompt shipped');

  const decision = inspectRetryRecoveryWork({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog(['a'.repeat(40), REAL_5655_SUBJECT, REAL_5655_BODY])),
  });
  assert.equal(decision.action, 'execute', 'the agent must actually run instead of being closed as COMPLETED');
});

test('a genuine implementation commit is still recovered', () => {
  const hash = 'b'.repeat(40);
  const found = findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog([hash, '[Orbit] Prompt #5655 — durable artifact staging', 'Implements the staging lease and manifest.'])),
  });
  assert.equal(found?.hash, hash, 'the short-circuit must still work for real completed work');
  assert.equal(found?.kind, 'commit');
});

test('a partial commit does not mask a real one further down', () => {
  const real = 'c'.repeat(40);
  const found = findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog(
      ['d'.repeat(40), REAL_5655_SUBJECT, REAL_5655_BODY],
      [real, '[Orbit] Prompt #5655 — durable artifact staging', 'Full implementation.'],
    )),
  });
  assert.equal(found?.hash, real, 'scanning must continue past the partial commit');
});

test('chore completion-log commits are still skipped (#5443 canary)', () => {
  const found = findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog(['e'.repeat(40), 'chore: completion log for prompt #5655 [orbit-auto]', ''])),
  });
  assert.equal(found, null);
});

test('multi-line bodies do not corrupt record parsing', () => {
  const hash = 'f'.repeat(40);
  const body = 'Line one.\n\nLine two with a blank line above.\nLine three.';
  const found = findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: fakeGit(gitLog([hash, '[Orbit] Prompt #5655 — real work', body])),
  });
  assert.equal(found?.hash, hash, 'the %x1e record separator must survive multi-line bodies');
});

test('the git format actually requests the body', () => {
  let captured = null;
  findRetryCommit({
    projectRoot: 'C:/repo',
    row,
    runGit: (_root, args) => { captured = args; return { ok: true, stdout: '' }; },
  });
  const format = captured.find(a => String(a).startsWith('--format='));
  assert.ok(format?.includes('%b'), 'without %b the body is invisible and this bug returns');
  assert.ok(format?.includes('%x1e'), 'a record separator is required once bodies can span lines');
});
