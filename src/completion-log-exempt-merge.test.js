// Run: node --test src/completion-log-exempt-merge.test.js
//
// #4367 — verifies the centralized COMPLETION_LOG conflict/dirty exemption and
// the shared merge auto-resolver used by every git gate (queue dirty-tree gate,
// pre-pull stash-pop, and coordinator/sandbox worktree merge). The three
// required scenarios are asserted for each:
//   1. log-files-only conflict        → never blocks (auto-resolves / exempt)
//   2. real source file + log files   → still blocks (real conflict preserved)
//   3. no log files at all            → unaffected

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPLETION_LOG_AUTOCOMMIT_FILES,
  isCompletionLogExemptFile,
  partitionCompletionLogExemptFiles,
} from './paths.js';
import {
  parseGitWouldOverwriteFiles,
  tryResolveExemptMergeConflict,
} from './completion-log-exempt-merge.js';

// ── Shared exemption list / predicate ───────────────────────────────────────

test('exemption list contains exactly the two completion-log files', () => {
  assert.deepEqual(
    [...COMPLETION_LOG_AUTOCOMMIT_FILES].sort(),
    ['COMPLETION_LOG.archive.md', 'COMPLETION_LOG.md'],
  );
});

test('isCompletionLogExemptFile matches bare, dir-prefixed, and backslash forms', () => {
  assert.equal(isCompletionLogExemptFile('COMPLETION_LOG.md'), true);
  assert.equal(isCompletionLogExemptFile('COMPLETION_LOG.archive.md'), true);
  assert.equal(isCompletionLogExemptFile('sub/dir/COMPLETION_LOG.md'), true);
  assert.equal(isCompletionLogExemptFile('.worktrees\\coord-1\\COMPLETION_LOG.archive.md'), true);
  assert.equal(isCompletionLogExemptFile('./COMPLETION_LOG.md'), true);
  // Non-exempt files
  assert.equal(isCompletionLogExemptFile('src/server.js'), false);
  assert.equal(isCompletionLogExemptFile('COMPLETION_LOG.md.bak'), false);
  assert.equal(isCompletionLogExemptFile(''), false);
  assert.equal(isCompletionLogExemptFile(null), false);
});

// ── partition() — the gate decision shared by dirty-tree + stash-pop paths ───

test('partition: scenario 1 — only completion logs → onlyExempt true', () => {
  const r = partitionCompletionLogExemptFiles(['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
  assert.equal(r.onlyExempt, true);
  assert.deepEqual(r.nonExempt, []);
  assert.deepEqual(r.exempt.sort(), ['COMPLETION_LOG.archive.md', 'COMPLETION_LOG.md']);
});

test('partition: scenario 2 — source file alongside logs → onlyExempt false, real conflict surfaced', () => {
  const r = partitionCompletionLogExemptFiles(['src/server.js', 'COMPLETION_LOG.md']);
  assert.equal(r.onlyExempt, false);
  assert.deepEqual(r.nonExempt, ['src/server.js']);
  assert.deepEqual(r.exempt, ['COMPLETION_LOG.md']);
});

test('partition: scenario 3 — no log files → onlyExempt false, unaffected', () => {
  const r = partitionCompletionLogExemptFiles(['src/queue.js']);
  assert.equal(r.onlyExempt, false);
  assert.deepEqual(r.nonExempt, ['src/queue.js']);
  assert.deepEqual(r.exempt, []);
});

test('partition: empty list is never onlyExempt (nothing to auto-resolve)', () => {
  const r = partitionCompletionLogExemptFiles([]);
  assert.equal(r.onlyExempt, false);
});

test('parseGitWouldOverwriteFiles extracts only file lines from real git prose', () => {
  const output = `error: Your local changes to the following files would be overwritten by merge:
\tCOMPLETION_LOG.archive.md
\tORBIT.md
\tcontext/audits/audit-input-trim.md
Please commit your changes or stash them before you merge.
Aborting
On branch master
The stash entry is kept in case you need it again.`;
  assert.deepEqual(parseGitWouldOverwriteFiles(output), [
    'COMPLETION_LOG.archive.md',
    'ORBIT.md',
    'context/audits/audit-input-trim.md',
  ]);
});

test('parseGitWouldOverwriteFiles handles untracked overwrite blocks without prose leakage', () => {
  const output = `error: The following untracked working tree files would be overwritten by merge:
\tCOMPLETION_LOG.md
Please move or remove them before you merge.
Aborting`;
  assert.deepEqual(parseGitWouldOverwriteFiles(output), ['COMPLETION_LOG.md']);
});

// ── tryResolveExemptMergeConflict — coordinator/sandbox worktree merge path ──

/**
 * Build a scripted git mock. `unmergedSequence` is the list of `git diff
 * --diff-filter=U` stdout values returned on successive calls; every other
 * command returns success. Records all invocations for assertions.
 */
function makeGitMock({ unmergedSequence = [], failOn = null } = {}) {
  const calls = [];
  let diffIdx = 0;
  const git = (args) => {
    calls.push(args.join(' '));
    if (failOn && args.join(' ').startsWith(failOn)) {
      return { status: 1, stdout: '', stderr: 'boom' };
    }
    if (args[0] === 'diff') {
      const stdout = unmergedSequence[diffIdx] ?? '';
      diffIdx += 1;
      return { status: 0, stdout, stderr: '' };
    }
    // checkout / add / commit succeed
    return { status: 0, stdout: '', stderr: '' };
  };
  git.calls = calls;
  return git;
}

test('merge scenario 1 — log-only conflict auto-resolves and commits (never blocks)', () => {
  // First diff: both logs conflicted. Second diff (recheck): clean.
  const git = makeGitMock({ unmergedSequence: ['COMPLETION_LOG.md\nCOMPLETION_LOG.archive.md', ''] });
  const r = tryResolveExemptMergeConflict(git);
  assert.equal(r.resolved, true);
  assert.deepEqual(r.exempt.sort(), ['COMPLETION_LOG.archive.md', 'COMPLETION_LOG.md']);
  // It accepted the destination version and completed the merge commit.
  assert.ok(git.calls.some(c => c.startsWith('checkout --ours --')));
  assert.ok(git.calls.some(c => c === 'commit --no-edit'));
});

test('merge scenario 2 — real source file present → does NOT resolve, no checkout/commit', () => {
  const git = makeGitMock({ unmergedSequence: ['src/server.js\nCOMPLETION_LOG.md'] });
  const r = tryResolveExemptMergeConflict(git);
  assert.equal(r.resolved, false);
  assert.deepEqual(r.nonExempt, ['src/server.js']);
  // The real conflict is never auto-resolved or masked.
  assert.ok(!git.calls.some(c => c.startsWith('checkout --ours')));
  assert.ok(!git.calls.some(c => c === 'commit --no-edit'));
});

test('merge scenario 3 — no log files at all → unaffected (not resolved)', () => {
  const git = makeGitMock({ unmergedSequence: ['src/foo.js'] });
  const r = tryResolveExemptMergeConflict(git);
  assert.equal(r.resolved, false);
  assert.deepEqual(r.nonExempt, ['src/foo.js']);
  assert.ok(!git.calls.some(c => c.startsWith('checkout')));
});

test('merge resolve aborts safely if checkout --ours fails (no false success)', () => {
  const git = makeGitMock({ unmergedSequence: ['COMPLETION_LOG.md'], failOn: 'checkout --ours' });
  const r = tryResolveExemptMergeConflict(git);
  assert.equal(r.resolved, false);
  assert.equal(r.reason, 'checkout_failed');
  assert.ok(!git.calls.some(c => c === 'commit --no-edit'));
});

test('merge resolve does not complete if a non-exempt file remains after staging logs', () => {
  // logs conflicted first; recheck still shows a real file unmerged → must not commit.
  const git = makeGitMock({ unmergedSequence: ['COMPLETION_LOG.md', 'src/late.js'] });
  const r = tryResolveExemptMergeConflict(git);
  assert.equal(r.resolved, false);
  assert.equal(r.reason, 'unresolved_remain');
  assert.ok(!git.calls.some(c => c === 'commit --no-edit'));
});
