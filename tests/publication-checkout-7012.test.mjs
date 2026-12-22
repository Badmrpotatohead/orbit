import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { publishAndInspectCommit } from '../src/git-publish-state.js';
import { pushFromPublicationCheckout } from '../src/publication-checkout.js';

function fixture(t) {
  mkdirSync('.orbit/tmp', { recursive: true });
  const root = mkdtempSync(resolve('.orbit/tmp/publication-7012-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), remote = join(root, 'remote.git');
  mkdirSync(repo);
  const git = (args, cwd = repo) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(['init', '-q', '-b', 'master']); git(['config', 'user.email', 'fixture@example.test']); git(['config', 'user.name', 'Fixture']);
  writeFileSync(join(repo, 'app.txt'), 'base source\n'); git(['add', 'app.txt']); git(['commit', '-qm', 'base']);
  const base = git(['rev-parse', 'HEAD']);
  git(['init', '--bare', '-q', remote]); git(['remote', 'add', 'origin', remote]);
  git(['push', '-q', 'origin', 'master']);
  writeFileSync(join(repo, 'app.txt'), 'integrated source\n'); git(['add', 'app.txt']); git(['commit', '-qm', 'integrated']);
  const tip = git(['rev-parse', 'HEAD']);
  const hook = join(repo, '.git/hooks/pre-push');
  const receipt = join(root, 'hook.txt');
  writeFileSync(hook, `#!/bin/sh\nset -eu\ntest "$(cat app.txt)" = "integrated source"\ngit rev-parse HEAD > '${receipt}'\n`); chmodSync(hook, 0o755);
  git(['switch', '-qc', 'preserved']); writeFileSync(join(repo, 'app.txt'), 'unrelated local work\n');
  git(['add', 'app.txt']); // preserve both the index and an additional unstaged edit
  writeFileSync(join(repo, 'app.txt'), 'operator edits\n');
  const runGit = async (args, cwd, options) => spawnSync('git', args, { cwd, encoding: 'utf8', timeout: options?.timeoutMs });
  return { root, repo, remote, base, tip, receipt, git, runGit };
}

test('normal pre-push hook verifies exact integrated source while operator index and files stay intact', async t => {
  const f = fixture(t); let target;
  const before = f.git(['diff', '--cached']);
  const result = await pushFromPublicationCheckout({ cwd: f.repo, tip: f.tip, args: ['push', 'origin', `${f.tip}:refs/heads/master`], runGit: f.runGit,
    provision: async path => { target = path; assert.equal(f.git(['rev-parse', 'HEAD'], path), f.tip); } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.receipt, 'utf8').trim(), f.tip);
  assert.equal(f.git(['--git-dir', f.remote, 'rev-parse', 'master']), f.tip);
  assert.equal(readFileSync(join(f.repo, 'app.txt'), 'utf8'), 'operator edits\n');
  assert.equal(f.git(['diff', '--cached']), before);
  assert.equal(existsSync(target), false);
});

test('failed hook remains a failed push; a provision failure never attempts publication', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.git/hooks/pre-push'), '#!/bin/sh\necho actual-validation-failure >&2\nexit 1\n');
  const result = await pushFromPublicationCheckout({ cwd: f.repo, tip: f.tip, args: ['push', 'origin', `${f.tip}:refs/heads/master`], runGit: f.runGit, provision: async () => {} });
  assert.notEqual(result.status, 0); assert.match(result.stderr, /actual-validation-failure/);
  await assert.rejects(pushFromPublicationCheckout({ cwd: f.repo, tip: f.tip, args: ['push', 'origin', `${f.tip}:refs/heads/master`], runGit: f.runGit, provision: async () => { throw new Error('dependencies unavailable'); } }), /dependencies unavailable/);
  assert.equal(f.git(['--git-dir', f.remote, 'rev-parse', 'master']), f.base);
});

test('the existing publisher uses exact checkout context with real Git hooks and remote ancestry', async t => {
  const f = fixture(t);
  const result = await publishAndInspectCommit({ cwd: f.repo, commit: f.tip,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' }, settings: { worktree: { isolation: 'required' } } },
    runGit: f.runGit, provisionPublicationCheckout: async () => {}, recoveryDelaysMs: [],
  });
  assert.equal(result.state, 'SHIPPED', JSON.stringify(result.push));
  assert.equal(readFileSync(f.receipt, 'utf8').trim(), f.tip);
  assert.equal(f.git(['--git-dir', f.remote, 'rev-parse', 'master']), f.tip);
  assert.equal(readFileSync(join(f.repo, 'app.txt'), 'utf8'), 'operator edits\n');
});

test('hook failure is not misclassified as non-fast-forward or retried', async t => {
  const f = fixture(t); let attempts = 0;
  writeFileSync(join(f.repo, '.git/hooks/pre-push'), '#!/bin/sh\necho "Test Files 1 failed" >&2\nexit 1\n');
  const result = await publishAndInspectCommit({ cwd: f.repo, commit: f.tip,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' }, settings: { worktree: { isolation: 'required' } } },
    runGit: f.runGit, provisionPublicationCheckout: async () => { attempts += 1; }, recoveryWait: async () => {},
  });
  assert.equal(result.push.category, 'hook-refused');
  assert.equal(attempts, 1);
  assert.match(result.push.stderrSummary, /Test Files 1 failed/);
  assert.equal(f.git(['--git-dir', f.remote, 'rev-parse', 'master']), f.base);
});

test('production Git worker honors the exact checkout and keeps provision failures truthful', async t => {
  const { runGitInWorker, resetGitExecutorForTests } = await import('../src/git-executor.js');
  t.after(resetGitExecutorForTests);
  const f = fixture(t);
  const options = { cwd: f.repo, commit: f.tip,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' }, settings: { worktree: { isolation: 'required' } } },
    runGit: (args, cwd, options) => runGitInWorker(cwd, args, { timeout: options?.timeoutMs }), recoveryDelaysMs: [],
  };
  const failed = await publishAndInspectCommit({ ...options, provisionPublicationCheckout: async () => { throw new Error('typed provision failed'); } });
  assert.equal(failed.push.attempted, false);
  assert.match(failed.push.reason, /typed provision failed/);
  assert.equal(f.git(['--git-dir', f.remote, 'rev-parse', 'master']), f.base);
  const published = await publishAndInspectCommit({ ...options, provisionPublicationCheckout: async () => {} });
  assert.equal(published.state, 'SHIPPED', JSON.stringify(published.push));
  assert.equal(readFileSync(f.receipt, 'utf8').trim(), f.tip);
});

test('configured typed provisioning runs in the owned checkout with no shared dependency link', async t => {
  const f = fixture(t);
  const hook = join(f.repo, '.git/hooks/pre-push');
  writeFileSync(hook, `#!/bin/sh\nset -eu\ntest -f provisioned.txt\ntest "$(cat app.txt)" = "integrated source"\ngit rev-parse HEAD > '${f.receipt}'\n`);
  const result = await publishAndInspectCommit({ cwd: f.repo, commit: f.tip,
    project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' }, settings: { worktree: {
      isolation: 'required', dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: [],
      provision: { command: process.execPath, args: ['-e', "require('fs').writeFileSync('provisioned.txt','owned checkout')"], timeoutMs: 30_000 },
    } } }, runGit: f.runGit, recoveryDelaysMs: [],
  });
  assert.equal(result.state, 'SHIPPED', JSON.stringify(result.push));
  assert.equal(readFileSync(f.receipt, 'utf8').trim(), f.tip);
  assert.equal(existsSync(join(f.repo, 'provisioned.txt')), false);
  assert.equal(existsSync(join(f.repo, 'node_modules')), false);
});
