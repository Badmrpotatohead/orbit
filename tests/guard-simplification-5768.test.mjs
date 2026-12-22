import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GUARD_DEADLINE_CODE,
  evaluateFileLevelCommitBoundary,
  isBookkeepingOnlyCommit,
  runGuardValidationWithDeadline,
} from '../src/protected-run.js';

test('bookkeeping allowlist is exact and excludes source paths', () => {
  assert.equal(isBookkeepingOnlyCommit([
    'COMPLETION_LOG.md',
    'COMPLETION_LOG.archive.md',
    'context/audits/guard.md',
    'context/handoffs/session.md',
    'orbit-mobile/dist/assets/app.js',
    '.gitattributes',
  ]), true);
  assert.equal(isBookkeepingOnlyCommit(['context/audits/guard.md', 'src/server.js']), false);
  assert.equal(isBookkeepingOnlyCommit([]), false);
});

test('file-level boundary blocks another active run claim but permits same-file hunk ambiguity without a claim', () => {
  const conflict = evaluateFileLevelCommitBoundary({
    queueRowId: 20,
    candidatePaths: ['src/shared.js'],
    activeStates: [{
      queueRowId: 21,
      attemptState: 'ACTIVE',
      claimedPaths: ['src/shared.js'],
    }],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'STAGED_PATCH_BLOCKED_CONCURRENT');
  assert.deepEqual(conflict.conflictingPaths, ['src/shared.js']);

  const formerlyAmbiguous = evaluateFileLevelCommitBoundary({
    queueRowId: 20,
    candidatePaths: ['src/shared.js'],
    activeStates: [{
      queueRowId: 21,
      attemptState: 'ACTIVE',
      claimedPaths: ['src/other.js'],
      classifications: [{ path: 'src/shared.js', classification: 'SAME_HUNK_OVERLAP' }],
    }],
  });
  assert.equal(formerlyAmbiguous.ok, true);
});

test('bookkeeping validation bypasses heavyweight work and source validation fails closed at its deadline', async () => {
  let calls = 0;
  const bookkeeping = await runGuardValidationWithDeadline({
    candidatePaths: ['COMPLETION_LOG.md', 'context/audits/result.md'],
    deadlineMs: 1,
    validate: async () => { calls += 1; return { ok: false }; },
  });
  assert.equal(bookkeeping.ok, true);
  assert.equal(bookkeeping.bookkeepingFastPath, true);
  assert.equal(calls, 0);

  await assert.rejects(
    runGuardValidationWithDeadline({
      candidatePaths: ['src/server.js'],
      deadlineMs: 10,
      validate: () => new Promise(() => {}),
    }),
    error => error?.code === GUARD_DEADLINE_CODE
      && error?.elapsedMs >= 0
      && error?.retryable === true,
  );
});
