import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';

import { mountReleaseRoutes, syncReleaseSourceMaster } from '../src/routes/release.js';

const scratch = mkdtempSync(join(tmpdir(), 'orbit-release-sync-master-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

function git(cwd, args) {
  return String(execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }) || '').trim();
}

function gitBare(gitDir, args) {
  return String(execFileSync('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8' }) || '').trim();
}

function commitIndex(cwd, message, parent = null) {
  const tree = git(cwd, ['write-tree']);
  const args = ['commit-tree', tree];
  if (parent) args.push('-p', parent);
  args.push('-m', message);
  const commit = git(cwd, args);
  git(cwd, ['update-ref', 'refs/heads/master', commit]);
  return commit;
}

function writeReleaseConfig(root) {
  writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({
    displayName: 'Demo',
    platforms: { win: { buildCommand: 'node scripts/build.mjs', artifacts: ['dist/*.zip'] } },
    verifyCommand: 'node scripts/verify.mjs',
    releaseNotesCommand: 'node scripts/notes.mjs',
    versionCommand: 'node scripts/version.mjs',
    publish: { provider: 'github', repo: 'example/demo', draft: true },
  }, null, 2), 'utf8');
}

function fixture() {
  const root = mkdtempSync(join(scratch, 'repo-'));
  const origin = `${root}-origin.git`;
  const writer = `${root}-writer`;
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'common.txt'), 'base\n');
  writeFileSync(join(root, 'untouched.txt'), 'base\n');
  writeReleaseConfig(root);
  git(root, ['init', '--initial-branch=master']);
  mkdirSync(join(root, '.test-hooks'));
  git(root, ['config', 'core.hooksPath', '.test-hooks']);
  git(root, ['config', 'user.name', 'Orbit test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['add', '.']);
  commitIndex(root, 'initial');
  execFileSync('git', ['clone', '--bare', root, origin], { encoding: 'utf8' });
  git(root, ['remote', 'add', 'origin', origin]);
  execFileSync('git', ['clone', origin, writer], { encoding: 'utf8' });
  mkdirSync(join(writer, '.test-hooks'));
  git(writer, ['config', 'core.hooksPath', '.test-hooks']);
  git(writer, ['config', 'user.name', 'Orbit writer']);
  git(writer, ['config', 'user.email', 'writer@example.invalid']);
  return { root, origin, writer };
}

function commitUpstream({ writer, origin }, path, body) {
  writeFileSync(join(writer, path), body);
  git(writer, ['add', path]);
  commitIndex(writer, `upstream ${path}`, git(writer, ['rev-parse', 'HEAD']));
  gitBare(origin, ['fetch', writer, 'master:master']);
}

function commitLocal({ root }, path, body) {
  writeFileSync(join(root, path), body);
  git(root, ['add', path]);
  commitIndex(root, `local ${path}`, git(root, ['rev-parse', 'HEAD']));
}

const sourceConfig = { git: { remote: 'origin', branch: 'master' } };

test('Sync master reports an already current checkout without a write', { concurrency: true }, async () => {
  const repo = fixture();
  const headBefore = git(repo.root, ['rev-parse', 'HEAD']);
  const result = await syncReleaseSourceMaster(repo.root, sourceConfig);
  assert.deepEqual(result, { ok: true, behindBefore: 0, aheadBefore: 0, head: headBefore, refusedFiles: [] });
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), headBefore);
});

test('Sync master fast-forwards a clean checkout that is behind', { concurrency: true }, async () => {
  const repo = fixture();
  commitUpstream(repo, 'upstream.txt', 'remote\n');
  const result = await syncReleaseSourceMaster(repo.root, sourceConfig);
  assert.equal(result.ok, true);
  assert.equal(result.behindBefore, 1);
  assert.equal(result.aheadBefore, 0);
  assert.equal(readFileSync(join(repo.root, 'upstream.txt'), 'utf8').replace(/\r\n/g, '\n'), 'remote\n');
  assert.equal(result.head, git(repo.root, ['rev-parse', 'refs/remotes/origin/master']));
});

test('Sync master preserves an unrelated dirty file byte-for-byte', { concurrency: true }, async () => {
  const repo = fixture();
  const dirty = 'local change that upstream does not touch\n';
  writeFileSync(join(repo.root, 'local-only.txt'), dirty);
  commitUpstream(repo, 'upstream.txt', 'remote\n');
  const result = await syncReleaseSourceMaster(repo.root, sourceConfig);
  assert.equal(result.ok, true);
  assert.equal(readFileSync(join(repo.root, 'local-only.txt'), 'utf8'), dirty);
  assert.equal(readFileSync(join(repo.root, 'upstream.txt'), 'utf8').replace(/\r\n/g, '\n'), 'remote\n');
});

test('Sync master refuses an upstream-overwritten dirty file without changing HEAD or worktree', { concurrency: true }, async () => {
  const repo = fixture();
  writeFileSync(join(repo.root, 'common.txt'), 'local dirty\n');
  commitUpstream(repo, 'common.txt', 'remote change\n');
  const headBefore = git(repo.root, ['rev-parse', 'HEAD']);
  const statusBefore = git(repo.root, ['status', '--porcelain=v1']);
  const result = await syncReleaseSourceMaster(repo.root, sourceConfig);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'release_checkout_dirty');
  assert.deepEqual(result.refusedFiles, ['common.txt']);
  assert.equal(git(repo.root, ['rev-parse', 'HEAD']), headBefore);
  assert.equal(git(repo.root, ['status', '--porcelain=v1']), statusBefore);
  assert.equal(readFileSync(join(repo.root, 'common.txt'), 'utf8'), 'local dirty\n');
});

test('Sync master refuses an ahead checkout', { concurrency: true }, async () => {
  const ahead = fixture();
  commitLocal(ahead, 'local.txt', 'ahead\n');
  const aheadResult = await syncReleaseSourceMaster(ahead.root, sourceConfig);
  assert.equal(aheadResult.ok, false);
  assert.equal(aheadResult.aheadBefore, 1);
  assert.match(aheadResult.error, /haven't been shared/);
});

test('Sync master refuses a diverged checkout', { concurrency: true }, async () => {
  const diverged = fixture();
  commitLocal(diverged, 'local.txt', 'ahead\n');
  commitUpstream(diverged, 'upstream.txt', 'behind\n');
  const divergedResult = await syncReleaseSourceMaster(diverged.root, sourceConfig);
  assert.equal(divergedResult.ok, false);
  assert.equal(divergedResult.aheadBefore, 1);
  assert.equal(divergedResult.behindBefore, 1);
});

test('Sync master endpoint uses the shared pre-pull guard without Git writes', { concurrency: true }, async () => {
  const repo = fixture();
  commitUpstream(repo, 'upstream.txt', 'remote\n');
  const prePullProjects = new Set(['demo']);
  const app = express();
  let guardCalls = 0;
  mountReleaseRoutes({
    app,
    config: { projects: { demo: { path: repo.root, git: sourceConfig.git } } },
    requireLocalhost: (_req, _res, next) => { guardCalls += 1; next(); },
    prePullProjects,
  });
  const beforeHead = git(repo.root, ['rev-parse', 'HEAD']);
  const beforeRemote = git(repo.root, ['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/master']);
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release/sync-master/demo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.code, 'project_sync_in_progress');
    assert.equal(guardCalls, 1);
    assert.equal(git(repo.root, ['rev-parse', 'HEAD']), beforeHead);
    assert.equal(git(repo.root, ['for-each-ref', '--format=%(objectname)', 'refs/remotes/origin/master']), beforeRemote);
  } finally {
    await new Promise(resolveServer => server.close(resolveServer));
  }
});

test('Dispatch exposes header and stale-source Sync master actions with plain result copy', { concurrency: true }, () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(dashboard, /const syncMasterButton = _pbBtn\(/);
  assert.match(dashboard, /\$\{buildAllButton\}\$\{syncMasterButton\}/);
  assert.match(dashboard, /st\.dispatchVersionErrorCode === 'source_not_current'/);
  assert.match(dashboard, /data-dispatch-sync-master-result/);
  assert.match(dashboard, /Master is up to date/);
  assert.match(dashboard, /Synced \$\{result\.behindBefore\} commits/);
});
