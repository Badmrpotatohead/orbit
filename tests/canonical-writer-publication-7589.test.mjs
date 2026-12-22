// #7589 — Orbit's own writers never leave commits or edits in the canonical
// checkout.
//
// Measured 2026-09-16/17 in the Orbit canonical checkout (branch master):
// `git reflog show master` showed Orbit committing there (449e8149f,
// "[vercel skip] orbit-reference-delta — curated review …"), and `git status`
// showed COMPLETION_LOG.archive.md modified but uncommitted (+13/−16). Launches
// then found the checkout dirty and/or ahead of origin and could not
// fast-forward it (server.log [dev-launch] warnings 09-13 … 09-17).
//
// Every writer below is exercised against a real repository with a real bare
// origin. The invariant each test asserts is the one the prompt names: after
// the writer runs, the registered checkout has an empty `git status
// --porcelain`, is not ahead of origin, and the change IS on origin.
//
// At HEAD these fail: `commitCompletionLogEdit` writes and commits in the
// registered checkout (HEAD moves, origin does not), and the reference-curation
// writer fast-forwards the checkout and commits on it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { commitCompletionLogEdit } from '../src/completion-git.js';
import { publishReferenceCurationCommit } from '../src/reference-curation-publication.js';
import { publishCanonicalTrackedChange } from '../src/canonical-tracked-publication.js';
import { correctCompletionRowFromAuthority, COMPACT_INDEX_HEADER } from '../src/completion-log.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  // A queued Orbit run injects its run-scoped hooks into EVERY git invocation
  // through GIT_CONFIG_COUNT/KEY/VALUE, so without this the fixture repositories
  // inherit the run's prompt-number commit guard and every fixture commit is
  // refused. Production is unaffected: the push still runs from the registered
  // checkout with that repository real hooks.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * Async git seam shaped like the production one: (cwd, args, options) -> result.
 *
 * #7636: the funnel now stages a change with git plumbing against an isolated
 * GIT_INDEX_FILE it passes via `options.env`. This stub forwards that override
 * (deleting only the GIT_INDEX_FILE/GIT_DIR/GIT_WORK_TREE this test process
 * itself inherited, not ones the funnel deliberately sets) — the old stub
 * discarded `options.env` outright, which would have silently sent every
 * plumbing call at the fixture's REAL index instead of the isolated one.
 */
function asyncGit(cwd, args, options = {}) {
  const overrides = options.env || {};
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!('GIT_INDEX_FILE' in overrides)) delete env.GIT_INDEX_FILE;
  if (!('GIT_DIR' in overrides)) delete env.GIT_DIR;
  if (!('GIT_WORK_TREE' in overrides)) delete env.GIT_WORK_TREE;
  // A queued Orbit run injects its run-scoped hooks into EVERY git invocation
  // through GIT_CONFIG_COUNT/KEY/VALUE, so without this the fixture repositories
  // inherit the run's prompt-number commit guard and every fixture commit is
  // refused. Production is unaffected: the push still runs from the registered
  // checkout with that repository real hooks.
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  Object.assign(env, overrides);
  const result = spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    input: options.input,
    timeout: options.timeout || 120_000,
    windowsHide: process.platform === 'win32',
  });
  return {
    status: result.status,
    ok: result.status === 0,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

const PUSH_PROJECT = Object.freeze({
  gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
});

const MUTATING_GIT = new Set(['add', 'commit', 'merge', 'reset', 'checkout', 'cherry-pick', 'revert', 'stash']);

/** Same seam, plus a record of which working tree each command ran in. */
function recordingGit(calls) {
  const run = (cwd, args, options = {}) => {
    calls.push({ cwd: resolve(cwd), args: [...args] });
    return asyncGit(cwd, args, options);
  };
  return run;
}

/**
 * The rule the prompt states: nothing writes tracked files in, or commits on,
 * the registered checkout. Mutating git work belongs in the publication path;
 * the only thing allowed to move the registered checkout is the fast-forward
 * the existing sync performs.
 *
 * #7636: the funnel no longer builds the commit in a separate worktree — it
 * builds it with git plumbing against the SAME checkout, isolated only by a
 * temporary GIT_INDEX_FILE, so `cwd === fx.canonical` is expected for those
 * calls now. What must still hold is that no porcelain mutation ran there, and
 * that the commit was actually built with plumbing (`read-tree`/`update-index`
 * staged it, `commit-tree` created it) rather than `git commit` touching the
 * checkout's own index.
 */
function assertNoMutationInRegisteredCheckout(fx, calls) {
  const mutatedHere = calls.filter(call => resolve(call.cwd) === resolve(fx.canonical)
    && MUTATING_GIT.has(String(call.args[0] || '')));
  assert.deepEqual(
    mutatedHere.map(call => call.args.join(' ')),
    [],
    'no mutating git command ran inside the registered checkout',
  );
  const builtViaPlumbing = calls.some(call => call.args[0] === 'commit-tree');
  assert.equal(builtViaPlumbing, true, 'the commit was built with git plumbing (commit-tree), not git commit');
  const stagedViaIsolatedIndex = calls.some(call => call.args[0] === 'update-index' || call.args[0] === 'read-tree');
  assert.equal(stagedViaIsolatedIndex, true, 'the change was staged through a temporary index');
}

function fixture(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const canonical = join(root, 'canonical');
  const bare = join(root, 'origin.git');
  mkdirSync(canonical, { recursive: true });
  git(root, ['init', '--bare', '-b', 'master', bare]);
  git(canonical, ['init', '-b', 'master']);
  git(canonical, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(canonical, ['config', 'user.name', 'Orbit Test']);
  git(canonical, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(canonical, 'COMPLETION_LOG.md'), [
    COMPACT_INDEX_HEADER.trimEnd(),
    '',
    '| #5000 | ✅ | earlier work | abc5000 | 2026-08-01 |',
    '',
  ].join('\n'));
  writeFileSync(join(canonical, 'COMPLETION_LOG.archive.md'), [
    '## PROMPT #5000 — earlier work',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-08-01',
    '**Commit:** abc5000',
    '**Notes:** earlier work notes',
    '',
    '---',
    '',
  ].join('\n'));
  writeFileSync(join(canonical, 'README.md'), 'base\n');
  git(canonical, ['add', '-A']);
  git(canonical, ['commit', '-m', 'base']);
  git(canonical, ['remote', 'add', 'origin', bare]);
  git(canonical, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
  return {
    root,
    canonical,
    bare,
    close: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The invariant the prompt names, asserted identically for every writer. */
function assertCanonicalCleanAndPublished(fx, { expectChange = true } = {}) {
  assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), '', 'registered checkout is clean');
  assert.equal(git(fx.canonical, ['rev-list', '--count', 'origin/master..HEAD']), '0', 'registered checkout is not ahead of origin');
  assert.equal(git(fx.canonical, ['rev-list', '--count', 'HEAD..origin/master']), '0', 'registered checkout is not behind origin');
  if (expectChange) {
    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.notEqual(originTip, git(fx.bare, ['rev-list', '--max-parents=0', 'refs/heads/master']).toLowerCase());
  }
}

test('the completion-log edit writer leaves the registered checkout clean and publishes to origin', async () => {
  const fx = fixture('canonical-writer-completion-');
  try {
    const before = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();
    const logPath = join(fx.canonical, 'COMPLETION_LOG.md');
    const calls = [];

    const edited = await commitCompletionLogEdit(fx.canonical, logPath, '5000', {
      status: '✅ Shipped',
      commit: '374ce25796bf40da0320684e27d494f3aeafd397',
      notes: 'corrected by the operator',
    }, { project: { ...PUSH_PROJECT }, runGit: recordingGit(calls) });

    assert.equal(edited.ok, true, JSON.stringify(edited));
    assert.equal(edited.changed, true);
    assertCanonicalCleanAndPublished(fx);
    assertNoMutationInRegisteredCheckout(fx, calls);

    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.notEqual(originTip, before, 'the edit produced a commit on origin');
    const published = git(fx.bare, ['show', `${originTip}:COMPLETION_LOG.archive.md`]);
    assert.match(published, /\*\*Commit:\*\* 374ce25796bf40da0320684e27d494f3aeafd397/);

    // The checkout fast-forwarded to that published commit — the change is
    // visible locally too, without anything having written or committed here.
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase(), originTip);
    assert.match(readFileSync(logPath, 'utf8'), /374ce25796bf40da0320684e27d494f3aeafd397/);
  } finally {
    fx.close();
  }
});

test('the completion-log delete writer leaves the registered checkout clean and publishes to origin', async () => {
  const fx = fixture('canonical-writer-delete-');
  try {
    const logPath = join(fx.canonical, 'COMPLETION_LOG.md');
    const removed = await commitCompletionLogEdit(fx.canonical, logPath, '5000', null, {
      project: { ...PUSH_PROJECT }, runGit: asyncGit,
    });
    assert.equal(removed.ok, true, JSON.stringify(removed));
    assert.equal(removed.changed, true);
    assertCanonicalCleanAndPublished(fx);
    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.doesNotMatch(git(fx.bare, ['show', `${originTip}:COMPLETION_LOG.md`]), /#5000/);
  } finally {
    fx.close();
  }
});

test('a missing completion entry is reported without touching the registered checkout', async () => {
  const fx = fixture('canonical-writer-missing-');
  try {
    const head = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();
    const result = await commitCompletionLogEdit(fx.canonical, join(fx.canonical, 'COMPLETION_LOG.md'), '9999', {
      status: '✅ Shipped', commit: 'abc1234',
    }, { project: { ...PUSH_PROJECT }, runGit: asyncGit });
    assert.equal(result.notFound, true);
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase(), head);
    assertCanonicalCleanAndPublished(fx, { expectChange: false });
  } finally {
    fx.close();
  }
});

test('the reference-curation writer leaves the registered checkout clean and publishes to origin', async () => {
  const fx = fixture('canonical-writer-curation-');
  try {
    const deltaRelative = 'context/core/orbit-reference-delta.md';
    mkdirSync(join(fx.canonical, 'context', 'core'), { recursive: true });
    writeFileSync(join(fx.canonical, 'context', 'core', 'orbit-reference-delta.md'), '# Delta\n\nno entries yet\n');
    git(fx.canonical, ['add', '--', deltaRelative]);
    git(fx.canonical, ['commit', '-m', 'seed delta']);
    git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);
    const before = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();

    let mutated = 0;
    const calls = [];
    const result = await publishReferenceCurationCommit({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      remote: 'origin',
      branch: 'master',
      paths: [deltaRelative],
      message: '[vercel skip] orbit-reference-delta — curated review test',
      runGit: recordingGit(calls),
      mutate: (worktreePath) => {
        mutated += 1;
        // The mutation runs OUTSIDE the registered checkout.
        assert.notEqual(resolve(worktreePath), resolve(fx.canonical));
        const target = join(worktreePath, 'context', 'core', 'orbit-reference-delta.md');
        const current = readFileSync(target, 'utf8');
        writeFileSync(target, `${current}\n### Curated capability\n\nLanded by the curation writer.\n`);
        return { changed: true };
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assert.equal(mutated, 1);
    assertCanonicalCleanAndPublished(fx);
    assertNoMutationInRegisteredCheckout(fx, calls);

    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.notEqual(originTip, before);
    assert.match(git(fx.bare, ['show', `${originTip}:${deltaRelative}`]), /Landed by the curation writer/);
    assert.match(readFileSync(join(fx.canonical, ...deltaRelative.split('/')), 'utf8'), /Landed by the curation writer/);
  } finally {
    fx.close();
  }
});

test('the verdict-correction writer publishes the corrected row instead of editing the checkout', async () => {
  const fx = fixture('canonical-writer-verdict-');
  try {
    // The exact shape the terminal-transition path uses: correct the row's
    // entry and archive block from the authoritative row.
    const row = {
      id: 9999,
      prompt_number: '5000',
      status: 'completed',
      verdict: 'shipped',
      report_status: 'Shipped',
      commit_verified_hash: '374ce25796bf40da0320684e27d494f3aeafd397',
    };
    const result = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
      message: '[orbit skip] completion log authority correction for #5000',
      runGit: asyncGit,
      mutate: (worktreePath) => {
        const correction = correctCompletionRowFromAuthority(join(worktreePath, 'COMPLETION_LOG.md'), row);
        return { changed: correction.changed === true };
      },
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.changed, true);
    assertCanonicalCleanAndPublished(fx);
    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.match(git(fx.bare, ['show', `${originTip}:COMPLETION_LOG.md`]), /\| #5000 \| ✅ \| earlier work \| 374ce25796bf40da0320684e27d494f3aeafd397 \|/);
    assert.match(git(fx.bare, ['show', `${originTip}:COMPLETION_LOG.archive.md`]), /\*\*Commit:\*\* 374ce25796bf40da0320684e27d494f3aeafd397/);
  } finally {
    fx.close();
  }
});

test('the terminal-transition path routes its correction through the publication funnel', () => {
  const queue = readFileSync(resolve('src/queue.js'), 'utf8');
  assert.match(queue, /_publishCompletionRowCorrection\(afterRow, id\)/);
  // #7607 batched these corrections: the funnel entry point is now the batcher.
  assert.match(queue, /enqueueCanonicalTrackedChange\(\{/);
  // The direct "write the registered checkout's log" call is gone.
  assert.doesNotMatch(queue, /correctCompletionRowFromAuthority\(logPath, afterRow\)/);
});

test('a failed publication leaves the registered checkout untouched and reports itself retryable', async () => {
  const fx = fixture('canonical-writer-failure-');
  try {
    const headBefore = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();
    const statusBefore = git(fx.canonical, ['status', '--porcelain=v1']);
    const originBefore = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    // The remote is gone: every publication attempt must fail closed.
    rmSync(fx.bare, { recursive: true, force: true });

    const result = await commitCompletionLogEdit(fx.canonical, join(fx.canonical, 'COMPLETION_LOG.md'), '5000', {
      status: '✅ Shipped',
      commit: '374ce25796bf40da0320684e27d494f3aeafd397',
    }, { project: { ...PUSH_PROJECT }, runGit: asyncGit });

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.retryable, true);
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase(), headBefore, 'no commit was created');
    assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), statusBefore, 'nothing was written to the checkout');
    assert.doesNotMatch(readFileSync(join(fx.canonical, 'COMPLETION_LOG.md'), 'utf8'), /374ce25796bf40da0320684e27d494f3aeafd397/);
    void originBefore;
  } finally {
    fx.close();
  }
});

test('a second writer racing the first rebuilds on the published tip instead of forcing', async () => {
  const fx = fixture('canonical-writer-race-');
  try {
    // A competing writer lands on origin after this process fetched nothing.
    const other = join(fx.root, 'other');
    git(fx.root, ['clone', '-q', fx.bare, other]);
    git(other, ['config', 'user.email', 'other@example.invalid']);
    git(other, ['config', 'user.name', 'Other Writer']);
    writeFileSync(join(other, 'other.txt'), 'competing work\n');
    git(other, ['add', '--', 'other.txt']);
    git(other, ['commit', '-m', 'competing writer lands']);
    git(other, ['push', '-q', '--no-verify', 'origin', 'master']);
    const competingTip = git(other, ['rev-parse', 'HEAD']).toLowerCase();

    const result = await commitCompletionLogEdit(fx.canonical, join(fx.canonical, 'COMPLETION_LOG.md'), '5000', {
      status: '✅ Shipped',
      commit: '374ce25796bf40da0320684e27d494f3aeafd397',
    }, { project: { ...PUSH_PROJECT }, runGit: asyncGit });

    assert.equal(result.ok, true, JSON.stringify(result));
    assertCanonicalCleanAndPublished(fx);
    const originTip = git(fx.bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    // The competing commit is preserved: the writer built on top of it.
    git(fx.bare, ['merge-base', '--is-ancestor', competingTip, originTip]);
    assert.match(readFileSync(join(fx.canonical, 'other.txt'), 'utf8'), /competing work/);
  } finally {
    fx.close();
  }
});
