// #8735 — a canonical tracked write refused by a working-tree pre-push hook.
//
// Measured 2026-12-15 on ChrisPC: Reach's `.githooks/pre-push` (df583931)
// refuses any pushed ref that is not the checked-out HEAD. The funnel pushed
// its plumbing-built commit from the registered checkout, Git reported only
// `failed to push some refs`, `isContention` read that as a race, and every
// turn rebuilt and re-pushed three times — 30 completion-log self-heals and 40
// refused pushes in one 3h11m log, none of which ever landed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { publishCanonicalTrackedChange } from '../src/canonical-tracked-publication.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function gitEnv(overrides = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (/^GIT_CONFIG(_|$)/.test(key)) delete env[key];
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE']) if (!(key in overrides)) delete env[key];
  return Object.assign(env, overrides);
}

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function recordingGit(calls) {
  return (cwd, args, options = {}) => {
    calls.push([...args]);
    const result = spawnSync('git', args, {
      cwd, env: gitEnv(options.env || {}), encoding: 'utf8', input: options.input,
      timeout: options.timeout || 120_000, windowsHide: true,
    });
    return { status: result.status, ok: result.status === 0, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  };
}

// The same check Reach's hook makes before its test gate.
const HEAD_ONLY_HOOK = `#!/bin/sh
head_sha=$(git rev-parse HEAD)
while read -r local_ref local_sha remote_ref remote_sha; do
  if [ "$local_sha" != "$head_sha" ]; then
    echo "pre-push: $local_ref ($local_sha) is not the checked-out HEAD ($head_sha)."
    exit 1
  fi
done
exit 0
`;

function fixture(prefix, hook) {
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
  writeFileSync(join(canonical, '.gitignore'), '.orbit/\n');
  git(canonical, ['add', '-A']);
  git(canonical, ['commit', '-m', 'base']);
  git(canonical, ['remote', 'add', 'origin', bare]);
  git(canonical, ['push', '-q', '-u', 'origin', 'master']);
  const hookPath = join(canonical, '.git', 'hooks', 'pre-push');
  writeFileSync(hookPath, hook);
  chmodSync(hookPath, 0o755);
  // The registered checkout carries operator edits, as Reach's does.
  writeFileSync(join(canonical, 'README.md'), 'operator edit\n');
  return { root, canonical, bare, close: () => rmSync(root, { recursive: true, force: true }) };
}

function project(isolation) {
  return {
    gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' },
    settings: { worktree: { isolation, dependencyMode: 'none' } },
  };
}

function publish(fx, projectConfig, calls, logs = []) {
  let mutations = 0;
  return publishCanonicalTrackedChange({
    projectSlug: 'hook-refusal',
    project: projectConfig,
    projectRoot: fx.canonical,
    paths: ['COMPLETION_LOG.md'],
    message: '[orbit skip] #8735 completion-log projection',
    runGit: recordingGit(calls),
    log: line => logs.push(line),
    mutate: (worktreePath) => {
      mutations += 1;
      writeFileSync(join(worktreePath, 'COMPLETION_LOG.md'), '## PROMPT #1 — test\n', 'utf8');
      return { changed: true };
    },
  }).then(outcome => ({ outcome, mutations: () => mutations }));
}

const pushCount = calls => calls.filter(args => args.includes('push')).length;

test('a working-tree hook refusal publishes from a publication checkout at the exact commit', async () => {
  const fx = fixture('hook-refusal-8735-required-', HEAD_ONLY_HOOK);
  try {
    const calls = [];
    const logs = [];
    const { outcome, mutations } = await publish(fx, project('required'), calls, logs);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(outcome.attempts, 1, 'the change is built once, not rebuilt per refused push');
    assert.equal(mutations(), 1);
    assert.equal(git(fx.bare, ['rev-parse', 'refs/heads/master']), outcome.commit, 'the remote received the built commit');
    assert.equal(pushCount(calls), 2, 'one refused direct push, then one push from the publication checkout');
    assert.ok(calls.some(args => args[0] === 'worktree' && args[1] === 'add'), 'a publication checkout was created');
    assert.ok(calls.some(args => args[0] === 'worktree' && args[1] === 'remove'), 'and removed');
    assert.ok(logs.some(line => /refused before reaching the remote/.test(line)), logs.join('\n'));
    assert.equal(git(fx.canonical, ['status', '--porcelain', '--untracked-files=no']), 'M README.md', 'operator edits untouched');
  } finally {
    fx.close();
  }
});

test('without required isolation a hook refusal is reported once, not retried as contention', async () => {
  const fx = fixture('hook-refusal-8735-shared-', HEAD_ONLY_HOOK);
  try {
    const calls = [];
    const before = git(fx.bare, ['rev-parse', 'refs/heads/master']);
    const { outcome, mutations } = await publish(fx, project('shared'), calls);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.reason, 'push_failed');
    assert.equal(outcome.contention, false, 'a hook refusal is not a race');
    assert.equal(outcome.attempts, 1, 'no rebuild-and-repush loop');
    assert.equal(mutations(), 1);
    assert.equal(pushCount(calls), 1);
    assert.equal(calls.some(args => args[0] === 'worktree' && args[1] === 'add'), false, 'no checkout for a shared-isolation project');
    assert.equal(git(fx.bare, ['rev-parse', 'refs/heads/master']), before, 'nothing was published');
  } finally {
    fx.close();
  }
});

test('a hook that accepts the direct push never creates a publication checkout', async () => {
  const fx = fixture('hook-refusal-8735-accepts-', '#!/bin/sh\nexit 0\n');
  try {
    const calls = [];
    const { outcome } = await publish(fx, project('required'), calls);
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(pushCount(calls), 1);
    assert.equal(calls.some(args => args[0] === 'worktree' && args[1] === 'add'), false);
  } finally {
    fx.close();
  }
});
