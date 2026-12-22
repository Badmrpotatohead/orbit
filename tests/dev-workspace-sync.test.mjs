import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { resolveDevWorkspaceSyncPolicy, runDevWorkspaceSync } from '../src/dev-workspace-sync.js';

const scratchRoot = resolve('.orbit/tmp');
const roots = new Set();
const env = {
  ...process.env,
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.hooksPath',
  GIT_CONFIG_VALUE_0: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Orbit Dev Sync Test',
  GIT_AUTHOR_EMAIL: 'dev-sync@orbit.test',
  GIT_COMMITTER_NAME: 'Orbit Dev Sync Test',
  GIT_COMMITTER_EMAIL: 'dev-sync@orbit.test',
};

mkdirSync(scratchRoot, { recursive: true });
test.after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', env });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function runner(cwd) {
  return (args, { timeoutMs } = {}) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', env, timeout: timeoutMs });
    return {
      ok: result.status === 0,
      stdout: result.stdout || '',
      stderr: result.stderr || result.error?.message || '',
      timedOut: result.error?.code === 'ETIMEDOUT',
    };
  };
}

function fixture(t, { workspace = true } = {}) {
  const root = mkdtempSync(join(scratchRoot, 'dev-workspace-sync-'));
  roots.add(root);
  t.after(() => {
    roots.delete(root);
    rmSync(root, { recursive: true, force: true });
  });
  const origin = join(root, 'origin.git');
  const upstream = join(root, 'upstream');
  const local = join(root, 'local');
  git(root, ['init', '--quiet', '--bare', '--initial-branch=master', origin]);
  git(root, ['clone', '--quiet', origin, upstream]);
  git(upstream, ['checkout', '--quiet', '-B', 'master']);
  writeFileSync(join(upstream, 'base.txt'), 'base\n');
  git(upstream, ['add', '--', 'base.txt']);
  git(upstream, ['commit', '--quiet', '-m', 'base']);
  git(upstream, ['push', '--quiet', 'origin', 'master']);
  git(root, ['clone', '--quiet', origin, local]);
  if (workspace) {
    git(local, ['switch', '--quiet', '-c', 'orbit/workspace']);
  }
  const policy = {
    remote: 'origin', canonicalBranch: 'master', workspaceBranch: workspace ? 'orbit/workspace' : null,
  };
  const publish = (name) => {
    writeFileSync(join(upstream, `${name}.txt`), `${name}\n`);
    git(upstream, ['add', '--', `${name}.txt`]);
    git(upstream, ['commit', '--quiet', '-m', name]);
    git(upstream, ['push', '--quiet', 'origin', 'master']);
    return git(upstream, ['rev-parse', 'HEAD']);
  };
  return { root, origin, upstream, local, policy, publish };
}

test('dev sync fetches PC changes and advances both local master and orbit/workspace before launch', t => {
  const f = fixture(t);
  const target = f.publish('pc-change');
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'fast-forwarded');
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), target);
  assert.equal(git(f.local, ['rev-parse', 'refs/heads/master']), target);
  assert.equal(git(f.local, ['status', '--porcelain']), '');
});

test('dev sync refuses an overlapping dirty source and identifies the exact blocking file', t => {
  const f = fixture(t);
  const before = git(f.local, ['rev-parse', 'HEAD']);
  writeFileSync(join(f.upstream, 'base.txt'), 'incoming change\n');
  git(f.upstream, ['add', '--', 'base.txt']);
  git(f.upstream, ['commit', '--quiet', '-m', 'incoming base change']);
  git(f.upstream, ['push', '--quiet', 'origin', 'master']);
  writeFileSync(join(f.local, 'base.txt'), 'local dirt\n');
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.reason, 'dirty-overlap');
  assert.equal(result.blockingFile, 'base.txt');
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), before);
  assert.equal(git(f.local, ['rev-parse', 'refs/heads/master']), before);
});

test('dev sync stashes, synchronizes, and exactly restores non-overlapping dirty work', t => {
  const f = fixture(t);
  const target = f.publish('pc-change');
  writeFileSync(join(f.local, 'local-only.txt'), 'preserve me\n');
  const beforeStatus = git(f.local, ['status', '--porcelain=v1', '--untracked-files=all']);
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.preservedLocalChanges, true);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), target);
  assert.equal(git(f.local, ['rev-parse', 'refs/heads/master']), target);
  assert.equal(readFileSync(join(f.local, 'local-only.txt'), 'utf8'), 'preserve me\n');
  assert.equal(git(f.local, ['status', '--porcelain=v1', '--untracked-files=all']), beforeStatus);
});

test('dev sync permits clean ahead-only workspace commits after proving no remote commits are missing', t => {
  const f = fixture(t);
  writeFileSync(join(f.local, 'workspace.txt'), 'local\n');
  git(f.local, ['add', '--', 'workspace.txt']);
  git(f.local, ['commit', '--quiet', '-m', 'local workspace']);
  const localTip = git(f.local, ['rev-parse', 'HEAD']);
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.localAhead, 1);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), localTip);
});

test('dev sync preserves a workspace that diverged from newly fetched PC commits', t => {
  const f = fixture(t);
  writeFileSync(join(f.local, 'workspace.txt'), 'local\n');
  git(f.local, ['add', '--', 'workspace.txt']);
  git(f.local, ['commit', '--quiet', '-m', 'local workspace']);
  const localTip = git(f.local, ['rev-parse', 'HEAD']);
  f.publish('pc-change');
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.reason, 'workspace-diverged');
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), localTip);
});

test('dev sync preserves a diverged local canonical branch and refuses launch', t => {
  const f = fixture(t);
  git(f.local, ['switch', '--quiet', 'master']);
  writeFileSync(join(f.local, 'mac.txt'), 'mac\n');
  git(f.local, ['add', '--', 'mac.txt']);
  git(f.local, ['commit', '--quiet', '-m', 'mac canonical']);
  const localMaster = git(f.local, ['rev-parse', 'HEAD']);
  git(f.local, ['switch', '--quiet', 'orbit/workspace']);
  f.publish('pc-change');
  const result = runDevWorkspaceSync({ git: runner(f.local), policy: f.policy });
  assert.equal(result.reason, 'canonical-diverged');
  assert.equal(git(f.local, ['rev-parse', 'refs/heads/master']), localMaster);
});

test('a fresh unregistered clone on master uses the same clean fast-forward path', t => {
  const f = fixture(t, { workspace: false });
  const target = f.publish('pc-change');
  const policy = resolveDevWorkspaceSyncPolicy({}, f.local);
  const result = runDevWorkspaceSync({ git: runner(f.local), policy });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), target);
});

test('package source-launch lifecycles run synchronization before any generated-file step', () => {
  const packageJson = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
  assert.match(
    packageJson.scripts.prestart,
    /node scripts\/dev-workspace-sync\.mjs && node scripts\/update-sw-cache-version\.mjs/,
  );
  assert.match(
    packageJson.scripts.predev,
    /node scripts\/dev-workspace-sync\.mjs && node scripts\/update-sw-cache-version\.mjs/,
  );
});

import { checkSourceCurrency } from '../src/dev-workspace-sync.js';
import { buildStartupWorkspaceSyncWarning, readStartupWorkspaceSyncState } from '../src/startup-workspace-sync-state.js';
import { sourceRuntimeVersion } from '../src/orbit-runtime-version.js';

function check(f) {
  const stateOptions = { statePath: join(f.root, 'startup-state.json') };
  const result = checkSourceCurrency({ cwd: f.local, git: runner(f.local), config: {}, stateOptions, log: () => {} });
  return { result, warning: buildStartupWorkspaceSyncWarning(readStartupWorkspaceSyncState(stateOptions)) };
}

test('runtime gate fast-forwards clean behind source and labels the actual HEAD', t => {
  const f = fixture(t, { workspace: false });
  const target = f.publish('new-source');
  const { result, warning } = check(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), target);
  assert.equal(warning, null);
  assert.equal(sourceRuntimeVersion(f.local, runner(f.local), '2.163.29'), '2.163.29');
});

for (const diverged of [false, true]) test(`runtime warns for ahead source, diverged=${diverged}`, t => {
  const f = fixture(t, { workspace: false });
  writeFileSync(join(f.local, 'local.txt'), 'local');
  git(f.local, ['add', '.']); git(f.local, ['commit', '-m', 'unpublished source']);
  const before = git(f.local, ['rev-parse', 'HEAD']);
  if (diverged) f.publish('remote-source');
  const { result, warning } = check(f);
  assert.equal(result.ok, false);
  assert.match(warning.title, /started from a stale checkout/);
  assert.ok(warning.reason.includes(`ahead 1, behind ${diverged ? 1 : 0}`));
  assert.match(warning.reason, /reflog:.*unpublished source/);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), before);
});

test('an index at origin with working files at HEAD is stale and preserved', t => {
  const f = fixture(t, { workspace: false });
  const before = git(f.local, ['rev-parse', 'HEAD']);
  f.publish('remote-source');
  git(f.local, ['fetch', 'origin']); git(f.local, ['read-tree', 'origin/master']);
  const { warning } = check(f);
  assert.match(warning.reason, /ahead 0, behind 1, stale index/);
  assert.equal(warning.metadata.staleTree, false);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), before);
  assert.equal(git(f.local, ['write-tree']), git(f.local, ['rev-parse', 'origin/master^{tree}']));
});

test('dirty working files warn even when HEAD equals origin', t => {
  const f = fixture(t, { workspace: false });
  writeFileSync(join(f.local, 'base.txt'), 'operator edit');
  const { warning } = check(f);
  assert.match(warning.reason, /stale tree/);
  assert.equal(readFileSync(join(f.local, 'base.txt'), 'utf8'), 'operator edit');
});

test('failed fetch warns and returns without blocking startup', t => {
  const f = fixture(t, { workspace: false });
  git(f.local, ['remote', 'set-url', 'origin', join(f.root, 'missing.git')]);
  assert.equal(check(f).warning.metadata.reason, 'fetch-failed');
});

test('runtime gate accepts a clean current checkout that is not on master', t => {
  const f = fixture(t);
  const before = git(f.local, ['rev-parse', 'HEAD']);
  assert.equal(git(f.local, ['symbolic-ref', '--short', 'HEAD']), 'orbit/workspace');
  const { result, warning } = check(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'current');
  assert.equal(result.reason, undefined);
  assert.equal(warning, null);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), before);
  assert.equal(git(f.local, ['symbolic-ref', '--short', 'HEAD']), 'orbit/workspace');
});

test('runtime gate fast-forwards a clean behind checkout that is not on master', t => {
  const f = fixture(t);
  const masterBefore = git(f.local, ['rev-parse', 'refs/heads/master']);
  const target = f.publish('workspace-behind');
  const { result, warning } = check(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'fast-forwarded');
  assert.equal(warning, null);
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), target);
  assert.equal(git(f.local, ['symbolic-ref', '--short', 'HEAD']), 'orbit/workspace');
  assert.equal(git(f.local, ['rev-parse', 'refs/heads/master']), masterBefore);
});

test('runtime gate still refuses when the branch changes before the fence', t => {
  const f = fixture(t);
  const before = git(f.local, ['rev-parse', 'HEAD']);
  let branchReads = 0;
  const gitRunner = runner(f.local);
  const wrapped = (args, options) => {
    if (args[0] === 'symbolic-ref' && ++branchReads > 1) return { ok: true, stdout: 'other\n', stderr: '' };
    return gitRunner(args, options);
  };
  const stateOptions = { statePath: join(f.root, 'startup-state.json') };
  const result = checkSourceCurrency({ cwd: f.local, git: wrapped, config: {}, stateOptions, log: () => {} });
  assert.equal(result.reason, 'state-changed-before-sync');
  assert.equal(git(f.local, ['rev-parse', 'HEAD']), before);
  assert.equal(git(f.local, ['symbolic-ref', '--short', 'HEAD']), 'orbit/workspace');
});

test('VBS main and direct server paths enter the shared gate before serving', () => {
  const vbs = readFileSync('launch-orbit.vbs', 'utf8');
  const main = readFileSync('electron/main.js', 'utf8');
  const server = readFileSync('src/server.js', 'utf8');
  assert.match(vbs, /electron\.exe loads package\.json.*electron\/main\.js/);
  assert.ok(main.indexOf('checkSourceCurrency({ cwd: projectRoot })') < main.indexOf('await startServer()'));
  assert.match(server.slice(server.indexOf('export async function startOrbit')), /checkSourceCurrency\(\{ cwd: join\(__dirname, '\.\.'\), log \}\)/);
});
