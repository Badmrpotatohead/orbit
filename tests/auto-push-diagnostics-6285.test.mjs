import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { summarizePushStatus } from '../src/completion-log.js';
import {
  classifyPushFailure,
  pushCommitForPolicy,
  redactGitDiagnostic,
} from '../src/git-publish-state.js';
import {
  autoPushFailureAction,
  autoPushFailureCategory,
  shouldRetryAutoPush,
} from '../src/auto-push-retry.js';

function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)));
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function runGitWithoutInjectedHooks(args, cwd, options = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)));
  const result = spawnSync('git', args, {
    cwd,
    env: { ...env, ...(options.env || {}) },
    encoding: 'utf8',
    timeout: options.timeoutMs || options.timeout,
  });
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: result.stdout || '',
    stderr: result.stderr || result.error?.message || '',
    signal: result.signal || null,
    error: result.error || null,
  };
}

test('#6285 real pre-push refusal retains its category, failing check, state context, and action', async () => {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(resolve(scratch, 'auto-push-hook-6285-'));
  const remote = resolve(root, 'remote.git');
  const work = resolve(root, 'work');
  try {
    git(root, ['init', '--bare', '--initial-branch=master', remote]);
    git(root, ['clone', remote, work]);
    git(work, ['config', 'core.hooksPath', '.git/hooks']);
    git(work, ['config', 'user.email', 'orbit-test@example.test']);
    git(work, ['config', 'user.name', 'Orbit Test']);
    writeFileSync(resolve(work, 'tracked.txt'), 'initial\n');
    git(work, ['add', 'tracked.txt']);
    git(work, ['commit', '-m', 'initial']);
    git(work, ['push', '-u', 'origin', 'master']);
    writeFileSync(resolve(work, 'tracked.txt'), 'initial\nblocked\n');
    git(work, ['add', 'tracked.txt']);
    git(work, ['commit', '-m', 'blocked']);

    const hook = resolve(work, '.git/hooks/pre-push');
    writeFileSync(hook, `#!/bin/sh
echo '[pre-push] Route-auth inventory snapshot... FAILED' >&2
echo '  Added routes: 1 (POST /api/example)' >&2
echo '[pre-push] Push blocked. Failing required checks: Route-auth inventory snapshot' >&2
exit 1
`);
    chmodSync(hook, 0o755);

    const commit = git(work, ['rev-parse', 'HEAD']);
    const push = await pushCommitForPolicy({
      cwd: work,
      commit,
      project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      runGit: runGitWithoutInjectedHooks,
      maxTransientRetries: 0,
    });
    const state = 'commit is not on origin/master';
    const message = summarizePushStatus({ status: 'failed', stderr: push.stderrSummary, reason: state });
    const result = { ok: false, push, statusMessage: message };

    assert.equal(push.category, 'hook-refused');
    assert.deepEqual(push.failingChecks, ['Route-auth inventory snapshot']);
    assert.match(push.stderrSummary, /Failing required checks: Route-auth inventory snapshot/);
    assert.match(message, /pre-push hook refused the push; failing checks: Route-auth inventory snapshot/i);
    assert.match(message, /publish state: commit is not on origin\/master/i);
    assert.ok(message.indexOf('pre-push hook refused') < message.indexOf('publish state:'));
    assert.equal(shouldRetryAutoPush(result), false);
    assert.match(autoPushFailureAction(result), /regenerate the Route-auth inventory snapshot baseline, review the diff, commit it, then push again/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6285 truncation preserves a hook failing-check line at the end of verbose stderr', () => {
  const verbose = `${'diagnostic noise\n'.repeat(100)}[pre-push] Push blocked. Failing required checks: Route-auth inventory snapshot`;
  const summary = redactGitDiagnostic(verbose);
  assert.ok(summary.length <= 1_000);
  assert.match(summary, /Failing required checks: Route-auth inventory snapshot/);
});

test('#6285 four push failure kinds remain distinguishable and non-fast-forward recovery stays wired', () => {
  const failures = [
    {
      stderr: '[pre-push] Push blocked. Failing required checks: Route-auth inventory snapshot',
      reason: 'commit is not on origin/master',
    },
    { stderr: '! [rejected] master -> master (non-fast-forward)', reason: 'commit is not on origin/master' },
    { stderr: '', reason: 'publish target unresolved' },
    { stderr: 'fatal: unable to access remote: Could not resolve host', reason: 'remote status unavailable after fetch' },
  ];
  const messages = failures.map(failure => summarizePushStatus({ status: 'failed', ...failure }));
  assert.equal(new Set(messages).size, 4);
  assert.match(messages[0], /hook refused/i);
  assert.match(messages[1], /non-fast-forward/i);
  assert.match(messages[2], /publish target unresolved/i);
  assert.match(messages[3], /Could not resolve host/i);

  assert.equal(classifyPushFailure({ stderr: failures[0].stderr }), 'hook-refused');
  assert.equal(classifyPushFailure({ stderr: failures[1].stderr }), 'non-fast-forward');
  assert.equal(autoPushFailureCategory({ statusMessage: messages[2] }), 'no-upstream');
  assert.equal(classifyPushFailure({ stderr: failures[3].stderr }), 'remote-unavailable');

  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /outcome\.push\?\.category === 'non-fast-forward'[\s\S]*?recoverNonFastForwardPush/);
  assert.match(server, /action=\$\{autoPushFailureAction\(result\)\}/);
});

test('#6285 successful push summaries are unchanged', () => {
  assert.equal(summarizePushStatus({ status: 'pushed', branch: 'master' }), 'Pushed current branch to origin/master');
  assert.equal(
    summarizePushStatus({ status: 'already_up_to_date', branch: 'master' }),
    'Already up to date with origin/master; nothing to push',
  );
});
