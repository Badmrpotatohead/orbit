import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnGit } from './helpers/git.mjs';

import {
  REDUNDANT_ORBIT_AUTOSTASH_ACTIONS,
  dropRedundantOrbitAutostashSafely,
  reconcileOrphanedPrePullAutostashes,
  _queuePausedReasons,
} from '../src/server.js';

const MARKER_RE = /\[orbit-autostash\b[^\]]*\borigin=pre-pull\b/;

function git(cwd, args, options = {}) {
  const result = spawnGit(cwd, args, { extraEnv: { GIT_TERMINAL_PROMPT: '0' }, spawnOpts: options });
  return {
    status: result.status ?? -1,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
  };
}

function mustGit(cwd, args) {
  const result = git(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function tempRepo(name) {
  const root = mkdtempSync(join(tmpdir(), `orbit-safe-drop-${name}-`));
  mustGit(root, ['init']);
  mustGit(root, ['config', 'user.email', 'orbit-test@example.com']);
  mustGit(root, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'file.txt'), 'base\n', 'utf8');
  mustGit(root, ['add', 'file.txt']);
  mustGit(root, ['commit', '-m', 'base']);
  return root;
}

async function runGit(args, projectRoot) {
  return git(projectRoot, args);
}

async function isRedundantInHead(slug, projectRoot, sha) {
  const pathsResult = await runGit(['diff', '--name-only', `${sha}^1`, sha], projectRoot);
  if (pathsResult.status !== 0) {
    return { redundant: false, checked: 0, total: 0, status: 'FAILURE', error: pathsResult.stderr || pathsResult.stdout };
  }

  const paths = pathsResult.stdout.split(/\r?\n/).filter(Boolean);
  let checked = 0;
  for (const path of paths) {
    const stashBlob = await runGit(['rev-parse', `${sha}:${path}`], projectRoot);
    const headBlob = await runGit(['rev-parse', `HEAD:${path}`], projectRoot);
    if (stashBlob.status !== 0 || headBlob.status !== 0) {
      return { redundant: false, checked, total: paths.length, status: 'FAILURE', error: path };
    }
    if (stashBlob.stdout.trim() !== headBlob.stdout.trim()) {
      return { redundant: false, checked, total: paths.length };
    }
    checked += 1;
  }
  return { redundant: true, checked, total: paths.length };
}

function createRedundantPrePullStash(root, message = '[orbit-autostash queue=1 prompt=1 origin=pre-pull] redundant') {
  writeFileSync(join(root, 'file.txt'), 'applied\n', 'utf8');
  mustGit(root, ['stash', 'push', '-m', message]);
  const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
  mustGit(root, ['stash', 'apply', 'stash@{0}']);
  mustGit(root, ['add', 'file.txt']);
  mustGit(root, ['commit', '-m', 'apply stash content']);
  return sha;
}

function writeShippedCompletionArchive(root, promptNumber, commit) {
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), [
    `## PROMPT #${promptNumber} — Test prompt`,
    '**Status:** ✅ Shipped',
    `**Commit:** ${commit}`,
    '**Files changed:** file.txt',
    '**Notes:** test',
    '',
  ].join('\n'), 'utf8');
}

test('redundant Orbit pre-pull stash is dropped and queue pause is not created', async () => {
  const slug = 'safe-drop-redundant';
  const root = tempRepo('redundant');
  _queuePausedReasons.delete(slug);
  try {
    const sha = createRedundantPrePullStash(root);

    const result = await dropRedundantOrbitAutostashSafely({
      slug,
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.DROPPED);
    assert.equal(result.status, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.DROPPED);
    assert.equal(mustGit(root, ['stash', 'list']), '');
    assert.equal(_queuePausedReasons.has(slug), false);
  } finally {
    _queuePausedReasons.delete(slug);
    rmSync(root, { recursive: true, force: true });
  }
});

test('pre-pull stash superseded by later shipped commit for same prompt is dropped', async () => {
  const root = tempRepo('superseded');
  try {
    writeFileSync(join(root, 'file.txt'), 'abandoned attempt\n', 'utf8');
    mustGit(root, ['stash', 'push', '-m', '[orbit-autostash queue=10 prompt=10 origin=pre-pull] superseded']);
    const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
    writeFileSync(join(root, 'file.txt'), 'successful later implementation\n', 'utf8');
    mustGit(root, ['add', 'file.txt']);
    mustGit(root, ['commit', '-m', '[Orbit] Prompt #10 — successful implementation']);
    const commit = mustGit(root, ['rev-parse', 'HEAD']);
    writeShippedCompletionArchive(root, 10, commit);

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-superseded',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.DROPPED);
    assert.equal(result.redundancy.supersededByLaterSuccessfulCommit, true);
    assert.equal(result.redundancy.promptNumber, 10);
    assert.deepEqual(result.redundancy.files, ['file.txt']);
    assert.equal(result.redundancy.commits[0]?.hash, commit);
    assert.equal(mustGit(root, ['stash', 'list']), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pre-pull stash with files never touched by a later shipped commit is preserved', async () => {
  const root = tempRepo('not-touched');
  try {
    writeFileSync(join(root, 'file.txt'), 'stash-only\n', 'utf8');
    mustGit(root, ['stash', 'push', '-m', '[orbit-autostash queue=11 prompt=11 origin=pre-pull] keep']);
    const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
    writeFileSync(join(root, 'other.txt'), 'later unrelated\n', 'utf8');
    mustGit(root, ['add', 'other.txt']);
    mustGit(root, ['commit', '-m', '[Orbit] Prompt #11 — unrelated implementation']);
    const commit = mustGit(root, ['rev-parse', 'HEAD']);
    writeShippedCompletionArchive(root, 11, commit);

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-not-touched',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.NOT_REDUNDANT);
    assert.match(mustGit(root, ['stash', 'list']), /\[orbit-autostash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pre-pull stash with mixed superseded and non-superseded files is preserved', async () => {
  const root = tempRepo('mixed');
  try {
    writeFileSync(join(root, 'extra.txt'), 'base\n', 'utf8');
    mustGit(root, ['add', 'extra.txt']);
    mustGit(root, ['commit', '-m', 'add extra']);
    writeFileSync(join(root, 'file.txt'), 'stash file\n', 'utf8');
    writeFileSync(join(root, 'extra.txt'), 'stash extra\n', 'utf8');
    mustGit(root, ['stash', 'push', '-m', '[orbit-autostash queue=12 prompt=12 origin=pre-pull] mixed']);
    const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
    writeFileSync(join(root, 'file.txt'), 'later file only\n', 'utf8');
    mustGit(root, ['add', 'file.txt']);
    mustGit(root, ['commit', '-m', '[Orbit] Prompt #12 — partial implementation']);
    const commit = mustGit(root, ['rev-parse', 'HEAD']);
    writeShippedCompletionArchive(root, 12, commit);

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-mixed',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.NOT_REDUNDANT);
    assert.match(mustGit(root, ['stash', 'list']), /\[orbit-autostash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pre-pull stash without prompt number is preserved even when a later commit touches the file', async () => {
  const root = tempRepo('missing-prompt');
  try {
    writeFileSync(join(root, 'file.txt'), 'stash content\n', 'utf8');
    mustGit(root, ['stash', 'push', '-m', '[orbit-autostash queue=13 prompt=? origin=pre-pull] missing prompt']);
    const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
    writeFileSync(join(root, 'file.txt'), 'later content\n', 'utf8');
    mustGit(root, ['add', 'file.txt']);
    mustGit(root, ['commit', '-m', '[Orbit] Prompt #13 — later implementation']);
    const commit = mustGit(root, ['rev-parse', 'HEAD']);
    writeShippedCompletionArchive(root, 13, commit);

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-missing-prompt',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.NOT_REDUNDANT);
    assert.match(mustGit(root, ['stash', 'list']), /\[orbit-autostash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-redundant Orbit pre-pull stash is preserved for pause handling', async () => {
  const root = tempRepo('nonredundant');
  try {
    writeFileSync(join(root, 'file.txt'), 'stash-only\n', 'utf8');
    mustGit(root, ['stash', 'push', '-m', '[orbit-autostash queue=2 prompt=2 origin=pre-pull] keep']);
    const sha = mustGit(root, ['rev-parse', '--verify', 'stash@{0}^{commit}']);
    writeFileSync(join(root, 'file.txt'), 'head-different\n', 'utf8');
    mustGit(root, ['add', 'file.txt']);
    mustGit(root, ['commit', '-m', 'different head']);

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-nonredundant',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.NOT_REDUNDANT);
    assert.match(mustGit(root, ['stash', 'list']), /\[orbit-autostash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pop-conflict rollback path can drop an already-applied redundant stash without leaving a stale pause', async () => {
  const slug = 'safe-drop-pop-conflict';
  const root = tempRepo('rollback');
  _queuePausedReasons.delete(slug);
  try {
    const sha = createRedundantPrePullStash(root, '[orbit-autostash queue=3 prompt=3 origin=pre-pull] rollback');
    writeFileSync(join(root, 'file.txt'), '<<<<<<< HEAD\napplied\n=======\napplied\n>>>>>>> stash\n', 'utf8');
    mustGit(root, ['reset', '--hard', 'HEAD']);

    const result = await dropRedundantOrbitAutostashSafely({
      slug,
      projectRoot: root,
      candidateRef: sha,
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.DROPPED);
    assert.equal(mustGit(root, ['stash', 'list']), '');
    assert.equal(_queuePausedReasons.has(slug), false);
  } finally {
    _queuePausedReasons.delete(slug);
    rmSync(root, { recursive: true, force: true });
  }
});

test('git failures return FAILURE and preserve the stash', async () => {
  const root = tempRepo('failure');
  try {
    const sha = createRedundantPrePullStash(root, '[orbit-autostash queue=4 prompt=4 origin=pre-pull] failure');
    async function failingRunGit(args, projectRoot) {
      if (args[0] === 'stash' && args[1] === 'list') {
        return { status: 128, stdout: '', stderr: 'fatal: simulated lock failure' };
      }
      return runGit(args, projectRoot);
    }

    const result = await dropRedundantOrbitAutostashSafely({
      slug: 'safe-drop-failure',
      projectRoot: root,
      candidateRef: 'stash@{0}',
      expectedSha: sha,
      markerRe: MARKER_RE,
      runGit: failingRunGit,
      isRedundantInHead,
      logFn: () => {},
    });

    assert.equal(result.status, 'FAILURE');
    assert.equal(result.action, REDUNDANT_ORBIT_AUTOSTASH_ACTIONS.REF_MISSING);
    assert.match(mustGit(root, ['stash', 'list']), /\[orbit-autostash/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('orphaned pre-pull reconciliation falls back to rev-parse and drops redundant stash', async () => {
  const slug = 'safe-drop-fallback';
  const root = tempRepo('fallback');
  _queuePausedReasons.delete(slug);
  try {
    createRedundantPrePullStash(root, '[orbit-autostash queue=5 prompt=5 origin=pre-pull] fallback');
    const gitCalls = [];

    async function trackedRunGit(args, projectRoot) {
      gitCalls.push([...args]);
      return runGit(args, projectRoot);
    }

    await reconcileOrphanedPrePullAutostashes({
      slug,
      projectRoot: root,
      resolveSha: async () => null,
      runGit: trackedRunGit,
      isRedundantInHead,
      surfacePreserved: () => {},
      logFn: () => {},
    });

    assert.equal(mustGit(root, ['stash', 'list']), '');
    assert.equal(_queuePausedReasons.has(slug), false);
    assert.ok(gitCalls.some(args => args[0] === 'rev-parse' && args[1] === 'stash@{0}'));
  } finally {
    _queuePausedReasons.delete(slug);
    rmSync(root, { recursive: true, force: true });
  }
});
