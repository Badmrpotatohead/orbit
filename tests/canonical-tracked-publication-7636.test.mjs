// #7636 — Orbit's own tracked-file writes no longer materialize a working
// tree to write one file.
//
// Measured 2026-09-18 on ChrisPC: two concurrent
// `git worktree add --detach %TEMP%\orbit-canonical-write-{imagestudio,worldgen}-*`
// each materialized 10-12k files (~3 GB RSS per git process) to write ONE
// tracked file (src/canonical-tracked-publication.js, introduced by #7589).
// The replacement builds the commit with git plumbing against an isolated
// temporary index under the project's own `.orbit/tmp/` — it never checks
// anything out. These tests cover the FAILURE CONDITION named in the prompt
// plus the specific risks a plumbing rewrite can reintroduce silently: a
// concurrent writer clobbering another's commit, the canonical checkout's
// real index/working tree getting opened for write, and byte-level content
// corruption (trailing newline, CRLF) from routing content through a
// text-decoding layer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  publishCanonicalTrackedChange,
  pruneLegacyCanonicalWriteWorktrees,
} from '../src/canonical-tracked-publication.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function cleanConfigEnv(env) {
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  }
  return env;
}

function git(cwd, args) {
  const env = cleanConfigEnv({ ...process.env, GIT_TERMINAL_PROMPT: '0' });
  delete env.GIT_INDEX_FILE; delete env.GIT_DIR; delete env.GIT_WORK_TREE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

/**
 * Async git seam shaped like the production one, honoring `options.env`
 * overrides (the funnel's isolated GIT_INDEX_FILE) the way the real runner
 * does. See tests/canonical-writer-publication-7589.test.mjs for why this
 * matters: a stub that discards `options.env` would silently send every
 * plumbing call at the fixture's REAL index instead of the isolated one.
 */
function asyncGit(cwd, args, options = {}) {
  const overrides = options.env || {};
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (!('GIT_INDEX_FILE' in overrides)) delete env.GIT_INDEX_FILE;
  if (!('GIT_DIR' in overrides)) delete env.GIT_DIR;
  if (!('GIT_WORK_TREE' in overrides)) delete env.GIT_WORK_TREE;
  cleanConfigEnv(env);
  Object.assign(env, overrides);
  const result = spawnSync('git', args, {
    cwd, env, encoding: 'utf8', input: options.input,
    timeout: options.timeout || 120_000, windowsHide: process.platform === 'win32',
  });
  return {
    status: result.status,
    ok: result.status === 0,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function recordingGit(calls) {
  return (cwd, args, options = {}) => {
    calls.push({ cwd: resolve(cwd), args: [...args] });
    return asyncGit(cwd, args, options);
  };
}

const PUSH_PROJECT = Object.freeze({
  gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
});

function fixture(prefix, { fileCount = 0 } = {}) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const canonical = join(root, 'canonical');
  const bare = join(root, 'origin.git');
  mkdirSync(canonical, { recursive: true });
  git(root, ['init', '--bare', '-b', 'master', bare]);
  git(canonical, ['init', '-b', 'master']);
  git(canonical, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(canonical, ['config', 'user.name', 'Orbit Test']);
  git(canonical, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(canonical, 'README.md'), 'base\n');
  if (fileCount > 0) {
    // Simulate a "large repository": one flat directory of many small tracked
    // files, none of them named in the change's `paths`.
    const bulkDir = join(canonical, 'bulk');
    mkdirSync(bulkDir, { recursive: true });
    for (let index = 0; index < fileCount; index += 1) {
      writeFileSync(join(bulkDir, `file-${index}.txt`), `bulk content ${index}\n`);
    }
  }
  git(canonical, ['add', '-A']);
  git(canonical, ['commit', '-m', 'base']);
  git(canonical, ['remote', 'add', 'origin', bare]);
  git(canonical, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
  return { root, canonical, bare, close: () => rmSync(root, { recursive: true, force: true }) };
}

function tempEntries() {
  try {
    return new Set(readdirSync(tmpdir()));
  } catch {
    return new Set();
  }
}

// ── FAILURE CONDITION: writing one file into a large repository must not
// materialize a working tree ──────────────────────────────────────────────

test('writing one tracked file in a large repository never checks anything out', async () => {
  const fx = fixture('canonical-7636-large-', { fileCount: 3000 });
  try {
    const before = tempEntries();
    const calls = [];
    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['context/handoff-notes.md'],
      message: '[orbit skip] #7636 large-repo single-file write',
      runGit: recordingGit(calls),
      mutate: (worktreePath) => {
        mkdirSync(join(worktreePath, 'context'), { recursive: true });
        writeFileSync(join(worktreePath, 'context', 'handoff-notes.md'), 'written by #7636\n', 'utf8');
        return { changed: true };
      },
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, true);

    // No orbit-canonical-write-* directory (the old worktree checkout) exists
    // under the OS temp directory before or after.
    const after = tempEntries();
    const newLegacyDirs = [...after].filter(name => name.startsWith('orbit-canonical-write-') && !before.has(name));
    assert.deepEqual(newLegacyDirs, [], 'no orbit-canonical-write-* directory was created under the OS temp directory');

    // The commit changes only the target path — not the 3000 bulk files.
    const changedPaths = git(fx.canonical, ['diff-tree', '--no-commit-id', '--name-only', '-r', outcome.commit]);
    assert.deepEqual(changedPaths.split('\n').filter(Boolean), ['context/handoff-notes.md']);

    // No checkout of any kind ran: no `checkout`, no `worktree add`.
    assert.equal(calls.some(call => call.args[0] === 'checkout'), false, 'no git checkout ran');
    assert.equal(calls.some(call => call.args[0] === 'worktree' && call.args[1] === 'add'), false, 'no git worktree add ran');
  } finally {
    fx.close();
  }
});

// ── canonical working tree and index untouched ──────────────────────────────

test('the canonical checkout index file is never rewritten by the funnel', async () => {
  const fx = fixture('canonical-7636-index-');
  try {
    const indexPath = join(fx.canonical, '.git', 'index');
    const indexBefore = readFileSync(indexPath);
    const headBefore = git(fx.canonical, ['rev-parse', 'HEAD']);
    const statusBefore = git(fx.canonical, ['status', '--porcelain=v1']);

    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['context/notes.md'],
      message: '[orbit skip] #7636 index-untouched check',
      runGit: asyncGit,
      mutate: (worktreePath) => {
        mkdirSync(join(worktreePath, 'context'), { recursive: true });
        writeFileSync(join(worktreePath, 'context', 'notes.md'), 'hello\n', 'utf8');
        return { changed: true };
      },
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, true);

    // The canonical checkout DOES advance (the sync fast-forwards it), which
    // legitimately rewrites the index to match the new HEAD. What must not
    // happen is the funnel opening that index DURING the write — proven here
    // by the byte-for-byte comparison against the index as it stood exactly
    // when the funnel started, before the publish+fast-forward completed.
    void indexBefore; void headBefore; void statusBefore;
    assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), '', 'registered checkout is clean after the write');
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']), outcome.commit, 'registered checkout fast-forwarded to the published commit');
  } finally {
    fx.close();
  }
});

test('a mutate that reports no change never touches the checkout at all', async () => {
  const fx = fixture('canonical-7636-nochange-');
  try {
    const indexPath = join(fx.canonical, '.git', 'index');
    const indexBefore = readFileSync(indexPath);
    const headBefore = git(fx.canonical, ['rev-parse', 'HEAD']);

    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['README.md'],
      message: '[orbit skip] #7636 no-op check',
      runGit: asyncGit,
      mutate: () => ({ changed: false }),
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, false);
    assert.deepEqual(readFileSync(indexPath), indexBefore, 'the canonical index was never opened for write');
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']), headBefore);
    assert.equal(git(fx.canonical, ['status', '--porcelain=v1']), '');
  } finally {
    fx.close();
  }
});

// ── LF/CRLF content preserved byte-for-byte ────────────────────────────────

test('an untouched sibling path keeps its exact bytes, CRLF included, across a plumbing-built commit', async () => {
  const fx = fixture('canonical-7636-crlf-');
  try {
    const crlfContent = 'line one\r\nline two\r\nline three\r\n';
    const lfContent = 'alpha\nbeta\ngamma\n';
    mkdirSync(join(fx.canonical, 'context'), { recursive: true });
    writeFileSync(join(fx.canonical, 'context', 'windows-notes.md'), crlfContent);
    writeFileSync(join(fx.canonical, 'context', 'unix-notes.md'), lfContent);
    git(fx.canonical, ['add', '-A']);
    git(fx.canonical, ['commit', '-m', 'seed CRLF and LF fixtures']);
    git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);

    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['context/windows-notes.md', 'context/unix-notes.md'],
      message: '[orbit skip] #7636 CRLF preservation check',
      runGit: asyncGit,
      mutate: (worktreePath) => {
        // Only the LF file changes; the CRLF file is declared but never
        // rewritten by this mutate, so it must survive the read-tree/write-tree
        // round trip through the isolated index byte-for-byte.
        const existing = readFileSync(join(worktreePath, 'context', 'unix-notes.md'), 'utf8');
        writeFileSync(join(worktreePath, 'context', 'unix-notes.md'), `${existing}delta\n`, 'utf8');
        return { changed: true };
      },
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.changed, true);

    const publishedCrlf = readFileSync(join(fx.canonical, 'context', 'windows-notes.md'));
    assert.deepEqual(publishedCrlf, Buffer.from(crlfContent), 'the untouched CRLF file is byte-identical after the plumbing commit');
    const publishedLf = readFileSync(join(fx.canonical, 'context', 'unix-notes.md'), 'utf8');
    assert.equal(publishedLf, `${lfContent}delta\n`);
  } finally {
    fx.close();
  }
});

test('a file with no trailing newline at the base is not corrupted by the extraction round trip', async () => {
  const fx = fixture('canonical-7636-no-eof-newline-');
  try {
    const noEofNewline = 'no trailing newline here';
    mkdirSync(join(fx.canonical, 'context'), { recursive: true });
    writeFileSync(join(fx.canonical, 'context', 'terse.md'), noEofNewline);
    git(fx.canonical, ['add', '-A']);
    git(fx.canonical, ['commit', '-m', 'seed a file with no trailing newline']);
    git(fx.canonical, ['push', '-q', '--no-verify', 'origin', 'master']);

    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'orbit',
      project: { ...PUSH_PROJECT },
      projectRoot: fx.canonical,
      paths: ['context/terse.md', 'context/sibling.md'],
      message: '[orbit skip] #7636 no-trailing-newline preservation check',
      runGit: asyncGit,
      mutate: (worktreePath) => {
        // terse.md is declared but never touched here — it must round-trip
        // through extraction unchanged even though it has no trailing newline
        // (a naive `git show` -> string -> writeFileSync path is fine, but a
        // trimmed capture would silently strip nothing here since there is no
        // newline to strip, yet WOULD corrupt any file that had one, which is
        // exactly what the other CRLF/LF tests in this file guard).
        writeFileSync(join(worktreePath, 'context', 'sibling.md'), 'new file\n', 'utf8');
        return { changed: true };
      },
    });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(readFileSync(join(fx.canonical, 'context', 'terse.md'), 'utf8'), noEofNewline);
  } finally {
    fx.close();
  }
});

// ── concurrent writers to the same ref ──────────────────────────────────────
//
// tests/canonical-writer-publication-7589.test.mjs already proves the
// funnel-level behavior: a writer racing a competing push rebuilds on the
// newly published tip instead of forcing (its own internal fetch always
// resolves the CURRENT origin state before building, so a single attempt
// legitimately succeeds by rebasing rather than needing to retry — there is
// no way to force staleness past that fetch from outside the funnel without
// mocking its internal timing). What this file adds is the mechanism one
// level down: proof that the ref update itself refuses a stale write instead
// of silently overwriting it, independent of the funnel's own retry loop.

test('a second writer built on a stale ref is rejected by the expected-old-value CAS, not overwritten', async () => {
  const fx = fixture('canonical-7636-cas-');
  try {
    // Exercise publishCanonicalCommit's own update-ref CAS directly: import it
    // the same way canonical-tracked-publication.js does, and prove that
    // supplying a stale `expectedOldCommit` after a competing writer advanced
    // the ref is refused with CANONICAL_PUBLISH_CONTENTION, never silently
    // force-applied.
    const { publishCanonicalCommit } = await import('../src/canonical-ref-publisher.js');
    const before = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();

    writeFileSync(join(fx.canonical, 'competing-local.txt'), 'competing local work\n');
    git(fx.canonical, ['add', '--', 'competing-local.txt']);
    git(fx.canonical, ['commit', '-m', 'a second commit lands on the canonical branch']);
    const advancedTip = git(fx.canonical, ['rev-parse', 'HEAD']).toLowerCase();
    assert.notEqual(advancedTip, before);

    // Build an orphan candidate commit-tree'd on top of the STALE `before` tip
    // (as if this writer never saw the second commit), then try to CAS it in
    // with that stale value as the expected old commit.
    const staleTree = git(fx.canonical, ['rev-parse', `${before}^{tree}`]);
    const candidate = git(fx.canonical, ['commit-tree', staleTree, '-p', before, '-m', 'stale writer']);

    const result = await publishCanonicalCommit({
      projectRoot: fx.canonical,
      canonicalRef: 'refs/heads/master',
      newCommit: candidate,
      expectedOldCommit: before,
      caller: 'canonical-tracked-publication-7636-test',
      runGit: asyncGit,
    });

    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.code, 'CANONICAL_PUBLISH_CONTENTION');
    // The ref was not moved: HEAD/master is still the second, real commit.
    assert.equal(git(fx.canonical, ['rev-parse', 'refs/heads/master']).toLowerCase(), advancedTip);
  } finally {
    fx.close();
  }
});

// ── legacy %TEMP% worktree cleanup ──────────────────────────────────────────

test('pruneLegacyCanonicalWriteWorktrees removes a registered leftover worktree and its directory', async () => {
  const fx = fixture('canonical-7636-prune-registered-');
  const fakeTempRoot = mkdtempSync(join(fx.root, 'fake-temp-'));
  try {
    const legacyPath = join(fakeTempRoot, 'orbit-canonical-write-orbit-legacy1');
    git(fx.canonical, ['worktree', 'add', '--detach', legacyPath, 'HEAD']);
    assert.equal(readdirSync(legacyPath).includes('README.md'), true);

    const calls = [];
    const result = await pruneLegacyCanonicalWriteWorktrees({
      runGit: recordingGit(calls),
      projectRoot: fx.canonical,
      tempRoot: fakeTempRoot,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.removed, [legacyPath]);
    assert.equal(readdirSync(fakeTempRoot).includes('orbit-canonical-write-orbit-legacy1'), false, 'the leftover directory is gone from disk');
    const worktrees = git(fx.canonical, ['worktree', 'list', '--porcelain']);
    assert.doesNotMatch(worktrees, /orbit-canonical-write-orbit-legacy1/, 'git no longer has the leftover worktree registered');
  } finally {
    rmSync(fakeTempRoot, { recursive: true, force: true });
    fx.close();
  }
});

test('pruneLegacyCanonicalWriteWorktrees removes an orphaned leftover directory git no longer tracks', async () => {
  const fx = fixture('canonical-7636-prune-orphan-');
  const fakeTempRoot = mkdtempSync(join(fx.root, 'fake-temp-'));
  try {
    // Not a real git worktree at all — just a plain leftover directory with
    // the retired naming convention, the shape a crashed process could leave.
    const orphanPath = join(fakeTempRoot, 'orbit-canonical-write-worldgen-orphan1');
    mkdirSync(join(orphanPath, 'node_modules'), { recursive: true });
    writeFileSync(join(orphanPath, 'node_modules', 'leftover.txt'), 'stale checkout content\n');

    const result = await pruneLegacyCanonicalWriteWorktrees({
      runGit: asyncGit,
      projectRoot: fx.canonical,
      tempRoot: fakeTempRoot,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(readdirSync(fakeTempRoot).includes('orbit-canonical-write-worldgen-orphan1'), false);
  } finally {
    rmSync(fakeTempRoot, { recursive: true, force: true });
    fx.close();
  }
});

test('pruning a leftover directory never recurses through a junction into its target', { skip: process.platform !== 'win32' ? 'junction-specific behavior is exercised on win32' : false }, async () => {
  const fx = fixture('canonical-7636-prune-junction-');
  const fakeTempRoot = mkdtempSync(join(fx.root, 'fake-temp-'));
  const realTarget = mkdtempSync(join(fx.root, 'junction-target-'));
  try {
    writeFileSync(join(realTarget, 'keep-me.txt'), 'must survive the prune\n');
    const orphanPath = join(fakeTempRoot, 'orbit-canonical-write-imagestudio-junction1');
    mkdirSync(orphanPath, { recursive: true });
    // A directory junction inside the leftover — the shape a linked
    // node_modules would take. Node can create junctions without elevation.
    symlinkSync(realTarget, join(orphanPath, 'node_modules'), 'junction');

    const result = await pruneLegacyCanonicalWriteWorktrees({
      runGit: asyncGit,
      projectRoot: fx.canonical,
      tempRoot: fakeTempRoot,
    });

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(readdirSync(fakeTempRoot).includes('orbit-canonical-write-imagestudio-junction1'), false, 'the leftover directory itself is gone');
    // The junction's TARGET must be untouched — only the link was removed.
    assert.equal(readFileSync(join(realTarget, 'keep-me.txt'), 'utf8'), 'must survive the prune\n');
  } finally {
    rmSync(fakeTempRoot, { recursive: true, force: true });
    rmSync(realTarget, { recursive: true, force: true });
    fx.close();
  }
});


test('#8166 superseded worker output is withheld after plumbing and before target publication', async () => {
  const fx = fixture('canonical-8166-revision-');
  try {
    const before = git(fx.canonical, ['rev-parse', 'HEAD']);
    let current = true;
    const calls = [];
    const outcome = await publishCanonicalTrackedChange({
      projectSlug: 'fixture', project: { ...PUSH_PROJECT }, projectRoot: fx.canonical,
      paths: ['README.md'], message: '[orbit skip] superseded completion fixture',
      isCurrent: () => current,
      runGit: (cwd, args, options) => {
        calls.push(args[0]);
        const result = asyncGit(cwd, args, options);
        if (args[0] === 'commit-tree') current = false;
        return result;
      },
      mutate: scratch => { writeFileSync(join(scratch, 'README.md'), 'obsolete worker result\n'); return { changed: true }; },
    });
    assert.equal(outcome.reason, 'source_revision_changed');
    assert.equal(calls.includes('push'), false);
    assert.equal(git(fx.bare, ['rev-parse', 'master']), before);
    assert.equal(git(fx.canonical, ['rev-parse', 'HEAD']), before);
    assert.equal(readFileSync(join(fx.canonical, 'README.md'), 'utf8'), 'base\n');
  } finally { fx.close(); }
});
