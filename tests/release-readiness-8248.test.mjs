import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';

import { analyzeReleaseSourceMaster, mountReleaseRoutes, releaseReadiness, syncReleaseSourceMaster } from '../src/routes/release.js';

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
  writeFileSync(join(root, 'package.json'), JSON.stringify({ version: '1.2.2' }));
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


function snapshot(root) {
  return {
    head: git(root, ['rev-parse', 'HEAD']),
    index: git(root, ['write-tree']),
    status: git(root, ['status', '--porcelain=v1']),
    refs: git(root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags', 'refs/orbit']),
    common: readFileSync(join(root, 'common.txt'), 'utf8'),
  };
}

for (const scenario of ['current', 'behind', 'overlap', 'ahead', 'other branch', 'detached']) {
  test(`configured workspace uses the canonical publication checks: ${scenario}`, async () => {
    const repo = fixture();
    const config = { ...sourceConfig, settings: { worktree: { workspaceBranch: 'orbit/workspace' } } };
    git(repo.root, ['switch', '-c', 'orbit/workspace']);
    if (scenario === 'behind') commitUpstream(repo, 'upstream.txt', 'remote\n');
    if (scenario === 'overlap') {
      writeFileSync(join(repo.root, 'common.txt'), 'local work\n');
      git(repo.root, ['add', 'common.txt']);
      commitUpstream(repo, 'common.txt', 'incoming\n');
    }
    if (scenario === 'ahead') {
      writeFileSync(join(repo.root, 'local.txt'), 'unpublished\n');
      git(repo.root, ['add', 'local.txt']);
      const tree = git(repo.root, ['write-tree']);
      const tip = git(repo.root, ['commit-tree', tree, '-p', git(repo.root, ['rev-parse', 'HEAD']), '-m', 'unpublished workspace work']);
      git(repo.root, ['update-ref', 'refs/heads/orbit/workspace', tip]);
    }
    if (scenario === 'other branch') git(repo.root, ['switch', '-c', 'unregistered-workspace']);
    if (scenario === 'detached') git(repo.root, ['switch', '--detach']);
    const before = snapshot(repo.root);
    const analysis = await analyzeReleaseSourceMaster(repo.root, config);
    const readiness = await releaseReadiness({ projectRoot: repo.root, projectConfig: config, project: 'demo', version: '1.2.3' });
    assert.deepEqual(snapshot(repo.root), before, 'inspection preserves staged work and local refs');
    // #8454: behind and overlapping edits are not blockers; Build fast-forwards and pins origin.
    const expected = { current: null, behind: null, overlap: null, ahead: 'release_source_ahead',
      'other branch': 'release_branch_mismatch', detached: 'release_branch_mismatch' }[scenario];
    assert.deepEqual(readiness.blockers.map(blocker => blocker.code), expected ? [expected] : []);
    if (scenario === 'overlap') assert.deepEqual(readiness.warnings.find(warning => warning.code === 'release_checkout_edits').files, ['common.txt']);
    const synced = await syncReleaseSourceMaster(repo.root, config);
    if (scenario === 'behind') {
      assert.equal(synced.ok, true);
      assert.equal(synced.head, git(repo.writer, ['rev-parse', 'HEAD']));
      assert.equal(git(repo.root, ['branch', '--show-current']), 'orbit/workspace');
      assert.equal((await analyzeReleaseSourceMaster(repo.root, config)).result.behindBefore, 0);
    } else {
      assert.deepEqual(synced, analysis.result);
      assert.deepEqual(snapshot(repo.root), before);
    }
  });
}

for (const scenario of ['current', 'behind', 'overlap', 'ahead', 'wrong branch', 'reserved', 'published']) {
  test(`shared analysis, readiness route and Sync master: ${scenario}`, async () => {
    const repo = fixture();
    if (scenario === 'behind') commitUpstream(repo, 'upstream.txt', 'remote\n');
    if (scenario === 'overlap') {
      writeFileSync(join(repo.root, 'common.txt'), 'dirty\n');
      commitUpstream(repo, 'common.txt', 'incoming\n');
    }
    if (scenario === 'ahead') commitLocal(repo, 'local.txt', 'local\n');
    if (scenario === 'wrong branch') git(repo.root, ['checkout', '-b', 'feature']);
    if (scenario === 'reserved') {
      commitLocal(repo, 'package.json', JSON.stringify({ version: '1.2.3' }));
      git(repo.root, ['update-ref', 'refs/orbit/release-versions/v1.2.3', git(repo.root, ['rev-parse', 'HEAD'])]);
      // The reservation is a valid version record at an older source revision.
      commitLocal(repo, 'new.txt', 'new source\n');
      gitBare(repo.origin, ['fetch', repo.root, 'master:master']);
      git(repo.root, ['update-ref', 'refs/orbit/release-versions/v1.2.4', git(repo.root, ['rev-parse', 'HEAD'])]);
    }
    if (scenario === 'published') {
      git(repo.writer, ['tag', '-a', 'v1.2.3', '-m', 'published']);
      git(repo.writer, ['tag', '-a', 'v1.2.4', '-m', 'also used']);
      gitBare(repo.origin, ['fetch', repo.writer, 'refs/tags/v1.2.3:refs/tags/v1.2.3', 'refs/tags/v1.2.4:refs/tags/v1.2.4']);
    }
    const before = snapshot(repo.root);
    const analysis = await analyzeReleaseSourceMaster(repo.root, sourceConfig);
    assert.deepEqual(snapshot(repo.root), before, 'analysis preserves release refs, checkout and index');
    const app = express();
    let guards = 0;
    mountReleaseRoutes({ app, config: { projects: { demo: { path: repo.root, ...sourceConfig } } },
      requireLocalhost: (_req, _res, next) => { guards++; next(); } });
    const server = app.listen(0);
    let body;
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/release/readiness/demo?version=1.2.3`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      body = await response.json();
      assert.equal(guards, 1);
    } finally { await new Promise(done => server.close(done)); }
    const expected = { current: null, behind: null, overlap: null, ahead: 'release_source_ahead',
      'wrong branch': 'release_branch_mismatch', reserved: 'version_record_failed', published: 'version_already_published' }[scenario];
    assert.equal(body.ready, !expected, JSON.stringify(body));
    assert.deepEqual(body.blockers.map(blocker => blocker.code), expected ? [expected] : []);
    if (scenario === 'overlap') {
      const edits = body.warnings.find(warning => warning.code === 'release_checkout_edits');
      assert.deepEqual(edits.files, ['common.txt']);
      assert.match(edits.message, /common\.txt do not change what gets built/);
    }
    if (scenario === 'ahead') assert.match(body.blockers[0].message, /1 commit not on origin\/master/);
    if (['reserved', 'published'].includes(scenario)) assert.equal(body.blockers[0].action.version, '1.2.5');
    assert.deepEqual(snapshot(repo.root), before, 'readiness does not record versions or change checkout');
    const synced = await syncReleaseSourceMaster(repo.root, sourceConfig);
    if (scenario === 'behind') {
      assert.equal(synced.ok, true);
      assert.equal(synced.behindBefore, 1);
      assert.equal(synced.head, git(repo.writer, ['rev-parse', 'HEAD']));
    } else {
      assert.deepEqual(synced, analysis.result, 'Sync master retains its response contract');
      assert.deepEqual(snapshot(repo.root), before);
    }
  });
}

test('published history uses the requested version and suggests an unused patch', async () => {
  const repo = fixture();
  const db = { prepare: sql => ({
    get: (_project, version) => sql.includes("publish_state = 'published'") && version === '1.2.3' ? { version } : null,
    all: () => [{ version: '1.2.4' }],
  }) };
  const body = await releaseReadiness({ projectRoot: repo.root, projectConfig: sourceConfig, releaseConfig: { targets: { win: {} } }, project: 'demo', version: '1.2.3', db });
  assert.equal(body.ready, false);
  assert.equal(body.blockers[0].code, 'version_already_published');
  assert.equal(body.blockers[0].action.version, '1.2.5');
});

test('#8454 Build fast-forwards a checkout that is only behind, then pins the origin tip', async () => {
  const repo = fixture();
  commitUpstream(repo, 'upstream.txt', 'remote\n');
  const tip = git(repo.writer, ['rev-parse', 'HEAD']);
  // An edited file the version commit does not write must not matter.
  writeFileSync(join(repo.root, 'untouched.txt'), 'operator edit\n');
  // Without a version command the package.json setter runs; the edit to the release config is another non-version file.
  writeFileSync(join(repo.root, 'orbit-release.json'), JSON.stringify({ displayName: 'Demo', platforms: { win: { buildCommand: 'node scripts/build.mjs', artifacts: ['dist/*.zip'] } } }));
  const app = express();
  mountReleaseRoutes({ app, config: { projects: { demo: { path: repo.root, ...sourceConfig } } }, requireLocalhost: (_req, _res, next) => next() });
  const server = app.listen(0);
  try {
    const readiness = await (await fetch(`http://127.0.0.1:${server.address().port}/release/readiness/demo?version=1.2.4`)).json();
    assert.deepEqual(readiness.blockers.map(blocker => blocker.code), []);
    assert.deepEqual(readiness.warnings.find(warning => warning.code === 'release_checkout_edits').files.sort(), ['orbit-release.json', 'untouched.txt']);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release/version/demo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: '1.2.4' }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(git(repo.root, ['rev-parse', `${body.versionCommit}^`]), tip, 'the version commit is pinned on the origin tip');
    assert.equal(gitBare(repo.origin, ['rev-parse', 'master']), body.versionCommit);
    assert.equal(git(repo.root, ['rev-parse', 'HEAD']), body.versionCommit, 'this checkout was fast-forwarded');
    assert.equal(readFileSync(join(repo.root, 'untouched.txt'), 'utf8'), 'operator edit\n');
  } finally { await new Promise(done => server.close(done)); }
});

test('#8454 unpushed commits on the release branch still block Build', async () => {
  const repo = fixture();
  commitLocal(repo, 'local.txt', 'local\n');
  const readiness = await releaseReadiness({ projectRoot: repo.root, projectConfig: sourceConfig, project: 'demo', version: '1.2.4' });
  assert.deepEqual(readiness.blockers.map(blocker => blocker.code), ['release_source_ahead']);
});

test('#8454 edits to a file the version commit writes block Build, naming the file', async () => {
  const repo = fixture();
  writeFileSync(join(repo.root, 'package.json'), JSON.stringify({ version: '1.2.2', edited: true }));
  const readiness = await releaseReadiness({ projectRoot: repo.root, projectConfig: sourceConfig, project: 'demo', version: '1.2.4' });
  assert.deepEqual(readiness.blockers.map(blocker => [blocker.code, blocker.files]), [['release_checkout_dirty', ['package.json']]]);
});

test('#8454 an edited context/core/orbit-reference-delta.md does not disable Build; version and tag record', async () => {
  const repo = fixture();
  const delta = 'context/core/orbit-reference-delta.md';
  mkdirSync(join(repo.writer, 'context', 'core'), { recursive: true });
  commitUpstream(repo, delta, 'curated\n');
  git(repo.root, ['fetch', 'origin']);
  git(repo.root, ['merge', '--ff-only', 'origin/master']);
  writeFileSync(join(repo.root, delta), 'stale copy\n');
  writeFileSync(join(repo.root, 'orbit-release.json'), JSON.stringify({ displayName: 'Demo', platforms: { win: { buildCommand: 'node scripts/build.mjs', artifacts: ['dist/*.zip'] } } }));
  git(repo.root, ['update-index', '--assume-unchanged', 'orbit-release.json']);
  const app = express();
  mountReleaseRoutes({ app, config: { projects: { demo: { path: repo.root, ...sourceConfig } } }, requireLocalhost: (_req, _res, next) => next() });
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/release`;
    const readiness = await (await fetch(`${base}/readiness/demo?version=1.2.4`)).json();
    assert.deepEqual(readiness.blockers.map(blocker => blocker.code), []);
    assert.deepEqual(readiness.warnings.find(warning => warning.code === 'release_checkout_edits').files, [delta]);
    const body = await (await fetch(`${base}/version/demo`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ version: '1.2.4' }) })).json();
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(gitBare(repo.origin, ['rev-parse', 'refs/tags/v1.2.4^{commit}']), body.versionCommit);
    assert.equal(JSON.parse(git(repo.root, ['show', `${body.versionCommit}:package.json`])).version, '1.2.4');
    assert.equal(readFileSync(join(repo.root, delta), 'utf8'), 'stale copy\n');
  } finally { await new Promise(done => server.close(done)); }
});
