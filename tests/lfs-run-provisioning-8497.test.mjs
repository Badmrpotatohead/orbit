import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';
import { classifyProvisioningFailure, provisionRunWorktreeAsync } from '../src/worktree-run-isolation.js';

function runGit(cwd, args, options = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1', ...options.env };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout || 30_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status ?? -1,
    stdout: options.trimOutput === false ? String(result.stdout || '') : String(result.stdout || '').trim(),
    stderr: String(result.stderr || result.error?.message || '').trim(),
    error: result.error || null,
  };
}

function checkedGit(cwd, args, options) {
  const result = runGit(cwd, args, options);
  assert.equal(result.ok, true, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-lfs-8497-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  checkedGit(repo, ['init', '-b', 'master']);
  checkedGit(repo, ['config', 'user.name', 'Orbit Test']);
  checkedGit(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  checkedGit(repo, ['lfs', 'install', '--local']);
  writeFileSync(join(repo, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  writeFileSync(join(repo, 'one.bin'), Buffer.alloc(512 * 1024, 0x31));
  writeFileSync(join(repo, 'two.bin'), Buffer.alloc(512 * 1024, 0x32));
  checkedGit(repo, ['add', '.']);
  checkedGit(repo, ['commit', '-m', 'LFS fixture']);
  const baselineCommit = checkedGit(repo, ['rev-parse', 'HEAD']);
  const slowFilter = join(root, 'slow-smudge.cjs');
  writeFileSync(slowFilter, `const {spawnSync}=require('node:child_process');let data=[];process.stdin.on('data',c=>data.push(c));process.stdin.on('end',()=>{data=Buffer.concat(data);if(process.env.GIT_LFS_SKIP_SMUDGE==='1'){process.stdout.write(data);return;}setTimeout(()=>{const env={...process.env};delete env.GIT_LFS_SKIP_SMUDGE;const r=spawnSync('git-lfs',['smudge'],{input:data,env,maxBuffer:16*1024*1024});process.stdout.write(r.stdout);process.stderr.write(r.stderr);process.exitCode=r.status||0;},12000);});\n`);
  runGit(repo, ['config', '--unset', 'filter.lfs.process']);
  checkedGit(repo, ['config', 'filter.lfs.smudge', `"${process.execPath}" "${slowFilter}"`]);
  checkedGit(repo, ['config', 'filter.lfs.required', 'true']);
  const registration = registerManagedWorktreeLocation(repo, {
    projectId: `lfs-8497-${process.pid}-${Math.random().toString(16).slice(2)}`,
    externalRoot: join(root, 'managed'),
  });
  const cleanup = [];
  t.after(() => {
    for (const { path, branch } of cleanup) {
      if (existsSync(path)) runGit(repo, ['worktree', 'remove', path, '--force']);
      runGit(repo, ['branch', '-D', branch]);
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  const ownership = id => {
    const branch = `run/q${id}`;
    const path = join(registration.root, `run-q${id}`);
    cleanup.push({ path, branch });
    return { queueRowId: id, runToken: `run-${id}`, launchAttemptId: `attempt-${id}`,
      runBranch: branch, baselineCommit, worktreePath: path };
  };
  return { root, repo, baselineCommit, ownership };
}

test('LFS run provisioning skips slow smudge and leaves clean pointers for on-demand pull', async t => {
  const f = fixture(t);
  const ownership = f.ownership(849701);
  const provisioningGit = (cwd, args, options = {}) => {
    const result = runGit(cwd, args, options);
    if (result.ok && args[0] === 'worktree' && args[1] === 'add') {
      checkedGit(f.repo, ['lfs', 'install', '--local', '--force']);
    }
    return result;
  };
  const started = performance.now();
  const result = await provisionRunWorktreeAsync({
    projectSlug: 'fixture', projectRoot: f.repo, ownership, runGit: provisioningGit, log() {},
  });
  const elapsedMs = performance.now() - started;
  assert.ok(elapsedMs < 10_000, `slow smudge was not skipped (${elapsedMs}ms)`);
  assert.deepEqual(result.lfsMaterialization, {
    strategy: 'pointer-on-demand',
    files: 2,
    logicalBytes: 1024 * 1024,
    copiedBytes: 0,
    hardlinkedFiles: 0,
    copiedFiles: 0,
    deferredFiles: 2,
    onDemandCommand: 'git lfs pull --include=<repo-relative-path>',
  });
  assert.match(readFileSync(join(ownership.worktreePath, 'one.bin'), 'utf8'), /^version https:\/\/git-lfs\.github\.com\/spec\/v1/m);
  assert.equal(checkedGit(ownership.worktreePath, ['status', '--porcelain', '--untracked-files=no']), '');
});

test('a checkout killed during provisioning is discarded without recovery and remains retryable', async t => {
  const f = fixture(t);
  const ownership = f.ownership(849702);
  let interrupted = false;
  const killedCheckoutGit = (cwd, args, options = {}) => {
    if (!interrupted && args[0] === 'worktree' && args[1] === 'add') {
      interrupted = true;
      const noCheckoutArgs = [...args];
      noCheckoutArgs.splice(2, 0, '--no-checkout');
      const added = runGit(cwd, noCheckoutArgs, options);
      assert.equal(added.ok, true, added.stderr);
      runGit(cwd, ['worktree', 'lock', ownership.worktreePath, '--reason', 'initializing']);
      const gitDir = checkedGit(ownership.worktreePath, ['rev-parse', '--absolute-git-dir']);
      writeFileSync(join(gitDir, 'index.lock'), 'interrupted checkout');
      return { ok: false, status: -1, stdout: '', stderr: 'checkout process was killed', error: Object.assign(new Error('killed'), { code: 'ETIMEDOUT' }) };
    }
    return runGit(cwd, args, options);
  };
  let failure;
  try {
    await provisionRunWorktreeAsync({ projectSlug: 'fixture', projectRoot: f.repo, ownership,
      runGit: killedCheckoutGit, log() {} });
  } catch (error) { failure = error; }
  assert.ok(failure);
  assert.equal(failure.provisioningStep, 'git-worktree-add');
  assert.equal(failure.incompleteProvisionDiscard.ok, true, JSON.stringify(failure.incompleteProvisionDiscard));
  assert.equal(failure.incompleteProvisionDiscard.observation.result, 'clean');
  assert.equal(existsSync(ownership.worktreePath), false);
  assert.equal(runGit(f.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${ownership.runBranch}`]).status, 1);
  assert.equal(checkedGit(f.repo, ['worktree', 'list', '--porcelain']).includes(ownership.worktreePath), false);
  assert.equal(existsSync(join(f.repo, '.orbit', 'recovery')), false);
  const classification = classifyProvisioningFailure('required', failure);
  assert.equal(classification.retryable, true);
  assert.equal(classification.action, 'retry-row');
});
