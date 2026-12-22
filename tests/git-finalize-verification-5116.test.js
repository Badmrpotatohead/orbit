import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git as sanitizedGit, spawnGit } from './helpers/git.mjs';

import {
  finalizeSuccessfulPush,
  isNoopGitPushOutput,
} from '../src/git-finalize-verification.js';

const EMPTY_HOOKS_PATH = join(tmpdir(), 'orbit-test-empty-hooks-5116');
mkdirSync(EMPTY_HOOKS_PATH, { recursive: true });

function git(cwd, args) {
  return sanitizedGit(cwd, ['-c', `core.hooksPath=${EMPTY_HOOKS_PATH}`, ...args], { GIT_TERMINAL_PROMPT: '0' });
}

function gitResult(cwd, args, timeout = 10000) {
  const result = spawnGit(cwd, ['-c', `core.hooksPath=${EMPTY_HOOKS_PATH}`, ...args], {
    extraEnv: { GIT_TERMINAL_PROMPT: '0' },
    spawnOpts: { timeout },
  });
  return { status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function makeFixture(prefix) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const remote = join(base, 'remote.git');
  git(base, ['init', '--bare', remote]);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const local = join(base, 'local');
  const hooks = join(base, 'empty-hooks');
  mkdirSync(local, { recursive: true });
  mkdirSync(hooks, { recursive: true });
  git(local, ['init', '-b', 'main']);
  git(local, ['config', 'core.hooksPath', hooks]);
  git(local, ['config', 'user.email', 'test@example.com']);
  git(local, ['config', 'user.name', 'Orbit Test']);
  git(local, ['remote', 'add', 'origin', remote]);
  writeFileSync(join(local, 'initial.txt'), 'initial\n');
  git(local, ['add', 'initial.txt']);
  git(local, ['commit', '-m', 'initial']);
  git(local, ['push', '-u', 'origin', 'main']);
  return { base, local, remote };
}

test('Everything up-to-date is classified as a no-op, never a push', () => {
  assert.equal(isNoopGitPushOutput({ status: 0, stderr: 'Everything up-to-date\n' }), true);
  assert.equal(isNoopGitPushOutput({ status: 0, stdout: '=\trefs/heads/main:refs/heads/main\t[up to date]\n' }), true);
  assert.equal(isNoopGitPushOutput({ status: 0, stderr: 'main -> main\n' }), false);
});

test('detached-work drift is corrected by one fast-forward-only commit push', async () => {
  const fixture = makeFixture('orbit-finalize-drift-');
  try {
    git(fixture.local, ['checkout', '--detach']);
    writeFileSync(join(fixture.local, 'drift.txt'), 'detached work\n');
    git(fixture.local, ['add', 'drift.txt']);
    git(fixture.local, ['commit', '-m', 'detached work']);
    const attributedCommit = git(fixture.local, ['rev-parse', 'HEAD']).trim();
    git(fixture.local, ['checkout', 'main']);

    const commands = [];
    const runGit = async (args, opts = {}) => {
      commands.push(args);
      return gitResult(fixture.local, args, opts.timeout);
    };
    const initialPushResult = gitResult(fixture.local, ['push', '--porcelain', 'origin', 'main']);
    assert.equal(isNoopGitPushOutput(initialPushResult), true);

    const result = await finalizeSuccessfulPush({
      runGit,
      initialPushResult,
      attributedCommit,
      branch: 'main',
      remote: 'origin',
      remoteBranch: 'main',
      noVerify: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, 'pushed');
    assert.equal(result.correctiveAttempted, true);
    assert.equal(result.remoteConfirmation.confirmed, true);
    assert.equal(git(fixture.local, ['merge-base', '--is-ancestor', attributedCommit, 'origin/main']), '');
    const correctivePushes = commands.filter(args => args[0] === 'push');
    assert.equal(correctivePushes.length, 1);
    assert.ok(correctivePushes[0].includes('--porcelain'));
    assert.ok(correctivePushes[0].includes(`${attributedCommit}:refs/heads/main`));
    assert.equal(commands.flat().some(arg => /force|rebase/i.test(arg)), false);
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test('normal fast-forward remains pushed and an equal branch reports already up to date', async () => {
  const fixture = makeFixture('orbit-finalize-normal-');
  try {
    writeFileSync(join(fixture.local, 'normal.txt'), 'normal work\n');
    git(fixture.local, ['add', 'normal.txt']);
    git(fixture.local, ['commit', '-m', 'normal work']);
    const attributedCommit = git(fixture.local, ['rev-parse', 'HEAD']).trim();
    const runGit = async (args, opts = {}) => gitResult(fixture.local, args, opts.timeout);

    const pushed = await finalizeSuccessfulPush({
      runGit,
      initialPushResult: gitResult(fixture.local, ['push', '--porcelain', 'origin', 'main']),
      attributedCommit,
      branch: 'main',
      remote: 'origin',
      remoteBranch: 'main',
    });
    assert.equal(pushed.ok, true);
    assert.equal(pushed.status, 'pushed');
    assert.equal(pushed.remoteConfirmation.confirmed, true);

    const noOp = await finalizeSuccessfulPush({
      runGit,
      initialPushResult: gitResult(fixture.local, ['push', '--porcelain', 'origin', 'main']),
      branch: 'main',
      remote: 'origin',
      remoteBranch: 'main',
    });
    assert.equal(noOp.ok, true);
    assert.equal(noOp.status, 'already_up_to_date');
    assert.equal(noOp.skipped, true);
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test('a divergent attributed commit fails without any corrective push', async () => {
  const fixture = makeFixture('orbit-finalize-divergent-');
  try {
    git(fixture.local, ['checkout', '--orphan', 'unrelated']);
    git(fixture.local, ['rm', '-rf', '.']);
    writeFileSync(join(fixture.local, 'unrelated.txt'), 'unrelated history\n');
    git(fixture.local, ['add', 'unrelated.txt']);
    git(fixture.local, ['commit', '-m', 'unrelated work']);
    const attributedCommit = git(fixture.local, ['rev-parse', 'HEAD']).trim();
    git(fixture.local, ['checkout', 'main']);

    const commands = [];
    const runGit = async (args, opts = {}) => {
      commands.push(args);
      return gitResult(fixture.local, args, opts.timeout);
    };
    const result = await finalizeSuccessfulPush({
      runGit,
      initialPushResult: gitResult(fixture.local, ['push', '--porcelain', 'origin', 'main']),
      attributedCommit,
      branch: 'main',
      remote: 'origin',
      remoteBranch: 'main',
    });

    assert.equal(result.ok, false);
    assert.match(result.reason, /not an ancestor.*corrective push was not attempted/i);
    assert.equal(commands.filter(args => args[0] === 'push').length, 0);
  } finally {
    rmSync(fixture.base, { recursive: true, force: true });
  }
});

test('an unreadable remote fails verification without a blind corrective push', async () => {
  const commands = [];
  const result = await finalizeSuccessfulPush({
    runGit: async (args) => {
      commands.push(args);
      if (args[0] === 'ls-remote') return { status: 128, stdout: '', stderr: 'network unavailable' };
      return { status: 0, stdout: '', stderr: '' };
    },
    initialPushResult: { status: 0, stdout: '', stderr: 'Everything up-to-date\n' },
    attributedCommit: 'a'.repeat(40),
    branch: 'main',
    remote: 'origin',
    remoteBranch: 'main',
  });

  assert.equal(result.ok, false);
  assert.match(result.reason, /remote absence was not confirmed/);
  assert.equal(commands.filter(args => args[0] === 'push').length, 0);
});
