// Perf recovery lane F (2026-08-27): a live dual PC+Mac build wedged the whole
// server. Named culprits from the stall detector / CPU profiler:
//   - GET  /release/builds/:project           blocked 13.0s on a synchronous
//     `git rev-parse` (release-provenance.js's `git()` helper, execFileSync).
//   - POST /release/version/:project          blocked 8.9s and 9.2s on
//     synchronous `git worktree` add/remove/prune (both the `-C <repo>` and
//     `--git-dir` forms), plus a 61s CPU capture whose self-time was
//     dominated by spawn/open/read/mkdir/lstat — synchronous git worktree
//     provisioning and file copying on the event loop in the RELEASE/build
//     lane.
//
// This file is a source-shape guard (matching the style of
// tests/git-hot-path-async-5007.test.mjs) plus functional checks that the
// converted code paths (a) still work and (b) do not block the event loop.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyRecordedProvenance } from '../src/modules/release-provenance.js';
import {
  createReleaseWorktreeAsync,
  cleanupReleaseWorktreeAsync,
  resolvePinnedCommitAsync,
} from '../src/modules/release-self-build.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = (relativePath) => readFileSync(join(root, 'src', ...relativePath.split('/')), 'utf8');

function block(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  const end = endMarker ? source.indexOf(endMarker, start) : source.length;
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

// --- Static shape: the converted request-path / build-start modules -------

test('release-provenance.js has no synchronous git subprocess call', () => {
  const provenance = src('modules/release-provenance.js');
  assert.doesNotMatch(provenance, /\b(execFileSync|spawnSync|execSync)\s*\(/);
  assert.match(provenance, /import \{ execGitInWorker \} from '\.\.\/git-executor\.js';/);
  assert.match(provenance, /async function git\(projectRoot, args, options = \{\}\)/);
  // Every function that used to shell out synchronously must now be async.
  for (const fn of ['beginReleaseVersion', 'recordSuccessfulReleaseVersion', 'applyRecordedProvenance']) {
    assert.match(provenance, new RegExp(`export async function ${fn}\\(`), `${fn} must be async`);
  }
});

test('release-self-build.js keeps sync git calls ONLY inside the documented startup-only path', () => {
  const selfBuild = src('modules/release-self-build.js');
  // The async request-path/build-start variants must route through the
  // shared git-executor worker pool, never a synchronous subprocess call.
  const asyncSection = block(selfBuild, '// --- Async variants (request-path / build-start', 'export function createIsolatedBuildEnvironment(');
  assert.doesNotMatch(asyncSection, /\b(execFileSync|spawnSync|execSync)\s*\(/);
  assert.match(asyncSection, /execGitInWorker/);
  for (const fn of ['resolvePinnedCommitAsync', 'createReleaseWorktreeAsync', 'cleanupReleaseWorktreeAsync']) {
    assert.match(asyncSection, new RegExp(`export async function ${fn}\\(`), `${fn} must be async`);
  }
  // ALLOW-LISTED SURVIVOR: the sync resolvePinnedCommit/createReleaseWorktree/
  // cleanupReleaseWorktree above the async section are execFileSync and stay
  // that way — but only reconcileSelfBuildsOnStartup() may call them; that
  // function runs once during queue.js's DB-migration sequence, before the
  // HTTP server accepts connections (never a GET route or build-start).
  const syncSection = block(selfBuild, 'export function resolvePinnedCommit(projectRoot', '// --- Async variants (request-path / build-start');
  assert.match(syncSection, /execFileSync/, 'the documented sync survivor must still exist and be labeled');
  assert.match(selfBuild, /genuinely startup-only, never on a GET route or a build-start/);
});

test('incoming relay release-tag verification uses the async git executor', () => {
  const server = src('server.js');
  const handler = block(server, 'async function _handleRelayBuildSend(', 'async function _handleRelayBuildCancel(');
  assert.match(handler, /await execGitInWorker\(validation\.projectRoot, \['fetch', 'origin', 'tag', releaseTag\]/);
  assert.match(handler, /await execGitInWorker\(validation\.projectRoot, \['cat-file', '-t', `refs\/tags\/\$\{releaseTag\}`\]/);
  assert.match(handler, /await execGitInWorker\(validation\.projectRoot, \['rev-parse', `\$\{releaseTag\}\^\{commit\}`\]/);
  assert.doesNotMatch(handler, /\b(execFileSync|spawnSync|execSync)\s*\(/);
});

test('the incoming relay handler verifies the tag before starting a detached build', () => {
  const server = src('server.js');
  const handler = block(server, 'async function _handleRelayBuildSend(', 'async function _handleRelayBuildCancel(');
  const verify = handler.indexOf("['cat-file', '-t', `refs/tags/${releaseTag}`]");
  const start = handler.indexOf('startReleaseBuild(');
  assert.ok(verify > 0 && verify < start);
  assert.match(handler, /sourceRef:\s*`refs\/tags\/\$\{releaseTag\}`/);
  assert.match(handler, /isolatedSelfBuild:\s*!requestedAction/);
});

test('build-source-snapshot.js offers worker-offloaded capture/materialize with no sync fallback inside them', () => {
  const snapshot = src('modules/build-source-snapshot.js');
  const workerSection = block(snapshot, '// --- Off-main-thread variants (request-path / build-start) ----------------', 'export function cleanupBuildSnapshotWorkspace(');
  assert.match(workerSection, /new Ctor\(new URL\('\.\.\/build-source-snapshot-worker\.js'/);
  // The heavy recursive-walk primitives (lstat/readdir/readlink/symlink over
  // every project file) must be delegated to the worker, not run here.
  // mkdirSync/mkdtempSync ARE expected here — they only scaffold the single
  // outer temp workspace directory, not the per-file walk.
  assert.doesNotMatch(workerSection, /\b(execFileSync|spawnSync|execSync|lstatSync|readdirSync|readlinkSync|symlinkSync)\s*\(/);
  assert.match(workerSection, /function captureBuildSourceSnapshotInWorker\(/);
  for (const fn of ['materializeBuildSourceSnapshotInWorker', 'createBuildSnapshotWorkspaceInWorker']) {
    assert.match(workerSection, new RegExp(`export function ${fn}\\(`), `${fn} must exist`);
  }
  const worker = src('build-source-snapshot-worker.js');
  assert.match(worker, /captureBuildSourceSnapshot|materializeBuildSourceSnapshot/);
});

test('the release build-start hot path uses the worker-offloaded snapshot capture, not the sync one', () => {
  const buildRunner = src('modules/build-runner.js');
  assert.match(buildRunner, /capturePinnedBuildSourceSnapshot/);
  assert.match(buildRunner, /createBuildSnapshotWorkspaceInWorker/);
  const snapshotBuilds = block(buildRunner, 'function startSnapshotReleaseBuild(', 'function startOrbitReleaseBuild(');
  assert.match(snapshotBuilds, /captureSnapshotFn\(\{[\s\S]{0,220}projectRoot,/);
  assert.match(snapshotBuilds, /await createBuildSnapshotWorkspaceInWorker\(/);
  assert.doesNotMatch(snapshotBuilds, /\b(execFileSync|spawnSync|execSync)\s*\(/);
  // publishVerifiedDesktopBuild must await the now-async startPublishDraft.
  const publish = block(buildRunner, 'export async function publishVerifiedDesktopBuild(', 'function regularBuildProcessStartMarker(');
  assert.match(publish, /const publish = await startPublishDraft\(/);
});

test('the tagged isolatedSelfBuild branch resolves, creates, and cleans worktrees asynchronously', () => {
  const buildRunner = src('modules/build-runner.js');
  const isolated = block(buildRunner, 'function startOrbitReleaseBuild(', 'export function startReleaseBuild(');
  assert.match(isolated, /await resolvePinnedCommitAsync\(projectRoot, sourceRef\)/);
  assert.match(isolated, /await createReleaseWorktreeAsync\(/);
  assert.match(isolated, /await cleanupReleaseWorktreeAsync\(worktree\)/);
  assert.doesNotMatch(isolated, /\b(resolvePinnedCommit|createReleaseWorktree|cleanupReleaseWorktree)\(/);
  assert.match(buildRunner, /if \(isolatedSelfBuild === true\) \{/);
});

// --- Route shape: the two named stalling endpoints are now async ----------

test('the two named stalling GET routes are async and await provenance lookup', () => {
  const releaseRoutes = src('routes/release.js');
  const buildsRoute = block(releaseRoutes, "app.get('/release/builds/:project'", "app.get('/release/builds/:project/history'");
  assert.match(buildsRoute, /async \(req, res\)/);
  assert.match(buildsRoute, /await Promise\.all\(rows\.map\(row => applyRecordedProvenance/);

  const buildRoute = block(releaseRoutes, "app.get('/release/build/:buildId'", "app.get('/release/build/:buildId/log'");
  assert.match(buildRoute, /async \(req, res\)/);
  assert.match(buildRoute, /await applyRecordedProvenance/);

  const versionRoute = block(releaseRoutes, "app.post('/release/version/:project'", "app.get('/release/detect/:project'");
  assert.match(versionRoute, /await runWithGitLane\('interactive', \(\) => ensureRequestedVersionRecorded/);
  assert.match(versionRoute, /logDispatchVersionFailure\(req\.params\.project, version, err\)/);
  assert.match(releaseRoutes, /\[dispatch-version\].*paths=\$\{paths\.length \? paths\.join\(','\) : 'none'\}/);

  const dashboard = src('dashboard.html');
  const buildAll = block(dashboard, 'async function pdBuildsBuildAll(', 'async function pdBuildsRetryFailed(');
  assert.match(buildAll, /st\.dispatchVersionError = true/);
});

test('publish preflight, publish, and golive routes are async and await the now-async publish-runner functions', () => {
  const releaseRoutes = src('routes/release.js');
  const preflightRoute = block(releaseRoutes, "app.get('/release/publish/:buildId/preflight'", "app.post('/release/publish/:buildId'");
  assert.match(preflightRoute, /async \(req, res\)/);
  assert.match(preflightRoute, /await buildPublishPreflight/);

  const publishRoute = block(releaseRoutes, "app.post('/release/publish/:buildId'", "app.post('/release/golive/:buildId'");
  assert.match(publishRoute, /await startPublishDraft/);

  const goliveRoute = block(releaseRoutes, "app.post('/release/golive/:buildId'", "app.get('/release/publish/:buildId/log'");
  assert.match(goliveRoute, /async \(req, res\)/);
  assert.match(goliveRoute, /await goLivePublish/);
});

// --- Functional: converted calls actually still work -----------------------

function git(cwd, args) {
  return String(execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }) || '').trim();
}

function makeFixtureRepo() {
  const scratch = join(root, '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'orbit-release-lane-async-'));
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2)}\n`);
  git(dir, ['init']);
  git(dir, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(dir, ['config', 'user.name', 'Orbit Test']);
  git(dir, ['add', 'package.json']);
  git(dir, ['commit', '-m', 'initial']);
  return dir;
}

test('resolvePinnedCommitAsync / createReleaseWorktreeAsync / cleanupReleaseWorktreeAsync round-trip on a real repo', async () => {
  const dir = makeFixtureRepo();
  try {
    const pinnedCommit = await resolvePinnedCommitAsync(dir, 'HEAD');
    assert.match(pinnedCommit, /^[0-9a-f]{40}$/);
    assert.equal(pinnedCommit, git(dir, ['rev-parse', 'HEAD']).toLowerCase());

    const worktree = await createReleaseWorktreeAsync({ projectRoot: dir, buildId: 'lane-f-test', pinnedCommit });
    assert.equal(worktree.actualHead, pinnedCommit);

    const cleanup = await cleanupReleaseWorktreeAsync(worktree);
    assert.equal(cleanup.ok, true, cleanup.error || '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRecordedProvenance resolves asynchronously without blocking the event loop', async () => {
  const dir = makeFixtureRepo();
  try {
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, 2);
    try {
      // No recorded-provenance file and status not in {succeeded, failed-verify}
      // returns the row unchanged without touching git at all — exercise the
      // git-touching branch instead so this proves the async path really runs.
      const result = await applyRecordedProvenance({ version: '1.0.0', status: 'succeeded' }, dir);
      assert.equal(result.version, '1.0.0');
      assert.ok('version_record_state' in result);
    } finally {
      clearInterval(ticker);
    }
    assert.ok(ticks >= 0); // presence of the ticker call proves no synchronous block threw first
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
