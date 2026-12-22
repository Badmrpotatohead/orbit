import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import {
  BuildSnapshotTooLargeError,
  captureBuildSourceSnapshotForTests,
  capturePinnedBuildSourceSnapshot,
  cleanupBuildSnapshotWorkspace,
  createBuildSnapshotWorkspace,
  packBuildSourceSnapshot,
  unpackBuildSourceSnapshot,
  validateBuildSourceSnapshot,
} from '../src/modules/build-source-snapshot.js';
import { freezeArtifactRequest } from '../src/modules/artifact-staging.js';
import { withoutAsar } from '../src/no-asar-fs.js';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Build Snapshot Test',
  GIT_AUTHOR_EMAIL: 'build-snapshot@test.local',
  GIT_COMMITTER_NAME: 'Build Snapshot Test',
  GIT_COMMITTER_EMAIL: 'build-snapshot@test.local',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function git(cwd, args) {
  return String(execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, windowsHide: true })).trim();
}

function gitFixture({ trackedName = 'tracked.txt', trackedContent = 'tracked\n' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-pinned-snapshot-test-'));
  git(root, ['init', '--initial-branch=main']);
  git(root, ['config', 'core.hooksPath', join(root, '.no-hooks')]);
  writeFileSync(join(root, trackedName), trackedContent);
  git(root, ['add', '--', trackedName]);
  git(root, ['commit', '-m', 'add tracked source']);
  return { root, commit: git(root, ['rev-parse', 'HEAD']) };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-snapshot-test-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'src', 'index.js'), 'export const current = true;\n');
  writeFileSync(join(root, 'assets', 'logo.txt'), 'asset-bytes');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  return root;
}

function entriesByPath(snapshot) {
  return new Map(snapshot.entries.map(entry => [entry.path, entry]));
}

test('snapshot captures current modified and untracked files without Git metadata', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, 'src', 'index.js'), 'export const current = "modified";\n');
    writeFileSync(join(root, 'new-untracked.txt'), 'not committed anywhere');
    writeFileSync(join(root, 'deleted-before-click.txt'), 'gone');
    rmSync(join(root, 'deleted-before-click.txt'));
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main');

    const snapshot = captureBuildSourceSnapshotForTests(root);
    const entries = entriesByPath(snapshot);
    assert.equal(Buffer.from(entries.get('src/index.js').content, 'base64').toString(), 'export const current = "modified";\n');
    assert.equal(Buffer.from(entries.get('new-untracked.txt').content, 'base64').toString(), 'not committed anywhere');
    assert.equal(entries.has('deleted-before-click.txt'), false);
    assert.equal([...entries.keys()].some(path => path === '.git' || path.startsWith('.git/')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot honors project ignore files and mandatory runtime/output exclusions while retaining source assets', () => {
  const root = fixture();
  try {
    writeFileSync(join(root, '.gitignore'), '*.local\n');
    writeFileSync(join(root, '.orbitignore'), 'private/**\n');
    writeFileSync(join(root, 'ignored.local'), 'ignored');
    mkdirSync(join(root, 'private'), { recursive: true });
    writeFileSync(join(root, 'private', 'secret.txt'), 'ignored');
    for (const directory of ['node_modules', 'dist', '.worktrees', '.orbit']) {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, directory, 'runtime.bin'), directory);
    }
    writeFileSync(join(root, '.orbit-pool-owner.json'), '{}');

    const paths = captureBuildSourceSnapshotForTests(root).entries.map(entry => entry.path);
    assert.equal(paths.includes('ignored.local'), false);
    assert.equal(paths.some(path => path.startsWith('private/')), false);
    assert.equal(paths.some(path => ['node_modules', 'dist', '.worktrees', '.orbit'].some(name => path === name || path.startsWith(`${name}/`))), false);
    assert.equal(paths.includes('.orbit-pool-owner.json'), false);
    assert.equal(paths.includes('src/index.js'), true);
    assert.equal(paths.includes('assets/logo.txt'), true);
    assert.equal(paths.includes('.gitignore'), true);
    assert.equal(paths.includes('.orbitignore'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('.git/info/exclude rules are applied from the repository root', () => {
  const root = fixture();
  try {
    mkdirSync(join(root, '.git', 'info'), { recursive: true });
    mkdirSync(join(root, 'agent-scratch'), { recursive: true });
    writeFileSync(join(root, '.git', 'info', 'exclude'), '/agent-scratch/**\n');
    writeFileSync(join(root, 'agent-scratch', 'ignored.bin'), Buffer.alloc(2048, 1));

    const paths = captureBuildSourceSnapshotForTests(root).entries.map(entry => entry.path);
    assert.equal(paths.includes('agent-scratch/ignored.bin'), false);
    assert.equal(paths.includes('src/index.js'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('local pinned snapshot excludes an untracked oversized project-root file', async () => {
  const { root, commit } = gitFixture();
  const releaseRoot = mkdtempSync(join(tmpdir(), 'orbit-pinned-snapshot-release-'));
  try {
    writeFileSync(join(root, 'untracked-oversized.bin'), Buffer.alloc(4096, 2));
    const snapshot = await capturePinnedBuildSourceSnapshot({
      projectRoot: root,
      pinnedCommit: commit,
      buildId: 'untracked-oversized-regression',
      releaseRoot,
      maxBase64Bytes: 256,
    });
    const paths = snapshot.entries.map(entry => entry.path);
    assert.equal(paths.includes('tracked.txt'), true);
    assert.equal(paths.includes('untracked-oversized.bin'), false);
    assert.equal(snapshot.sourceCommit, commit);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

test('snapshot size cap aborts with a typed error and removes the temporary worktree', async () => {
  const { root, commit } = gitFixture({ trackedName: 'large.bin', trackedContent: Buffer.alloc(4096, 3) });
  const releaseRoot = mkdtempSync(join(tmpdir(), 'orbit-pinned-snapshot-release-'));
  const buildId = 'typed-size-cap-regression';
  try {
    await assert.rejects(
      capturePinnedBuildSourceSnapshot({
        projectRoot: root,
        pinnedCommit: commit,
        buildId,
        releaseRoot,
        maxBase64Bytes: 128,
      }),
      error => {
        assert.equal(error instanceof BuildSnapshotTooLargeError, true);
        assert.equal(error.code, 'BUILD_SNAPSHOT_TOO_LARGE');
        assert.match(error.message, /Build snapshot too large:/);
        assert.match(error.message, /Largest: large\.bin/);
        return true;
      },
    );
    assert.equal(existsSync(join(releaseRoot, buildId)), false);
    assert.doesNotMatch(git(root, ['worktree', 'list', '--porcelain']), new RegExp(buildId));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(releaseRoot, { recursive: true, force: true });
  }
});

test('canonical snapshot digest and packed manifest are stable across independent Windows/Mac delivery inputs', () => {
  const first = fixture();
  const second = fixture();
  try {
    const windowsSnapshot = captureBuildSourceSnapshotForTests(first);
    const macSnapshot = unpackBuildSourceSnapshot(packBuildSourceSnapshot(captureBuildSourceSnapshotForTests(second)));
    assert.equal(macSnapshot.digest, windowsSnapshot.digest);
    assert.deepEqual(macSnapshot.entries, windowsSnapshot.entries);
  } finally {
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test('materialization is isolated, version changes stay in the workspace, and cleanup removes owned data', () => {
  const root = fixture();
  let workspace;
  try {
    const snapshot = captureBuildSourceSnapshotForTests(root);
    workspace = createBuildSnapshotWorkspace(snapshot);
    const copiedPackage = join(workspace.workspacePath, 'package.json');
    writeFileSync(copiedPackage, JSON.stringify({ name: 'fixture', version: '2.0.0' }));
    assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, '1.0.0');
    assert.equal(JSON.parse(readFileSync(copiedPackage, 'utf8')).version, '2.0.0');
    assert.equal(cleanupBuildSnapshotWorkspace(workspace).ok, true);
    assert.equal(existsSync(workspace.buildRoot), false);
    workspace = null;
  } finally {
    if (workspace) cleanupBuildSnapshotWorkspace(workspace);
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot cleanup removes an Electron default_app.asar file under ASAR virtualization', (t) => {
  const repoRoot = resolve('.');
  const electronDir = join(repoRoot, 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  if (!existsSync(pathFile)) return t.skip('Electron runtime fixture is unavailable');
  const electronPath = join(electronDir, 'dist', readFileSync(pathFile, 'utf8').trim());
  const sourceAsar = [
    join(electronDir, 'dist', 'resources', 'default_app.asar'),
    join(electronDir, 'dist', 'Electron.app', 'Contents', 'Resources', 'default_app.asar'),
  ].find(candidate => existsSync(candidate));
  if (!existsSync(electronPath) || !sourceAsar) return t.skip('Electron default_app.asar fixture is unavailable');

  const buildRoot = mkdtempSync(join(tmpdir(), 'orbit-build-snapshot-'));
  const workspacePath = join(buildRoot, 'project');
  const asarPath = join(workspacePath, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Resources', 'default_app.asar');
  const helperPath = join(repoRoot, '.orbit', 'tmp', `snapshot-asar-cleanup-${process.pid}.mjs`);
  mkdirSync(resolve(helperPath, '..'), { recursive: true });
  mkdirSync(resolve(asarPath, '..'), { recursive: true });
  withoutAsar(() => copyFileSync(sourceAsar, asarPath));
  writeFileSync(helperPath, `
    import { existsSync } from 'node:fs';
    import { cleanupBuildSnapshotWorkspace } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src', 'modules', 'build-source-snapshot.js')).href)};
    const [buildRoot, workspacePath] = process.argv.slice(2);
    const result = cleanupBuildSnapshotWorkspace({ buildRoot, workspacePath });
    process.stdout.write('ORBIT_ASAR_CLEANUP=' + JSON.stringify(result));
    if (!result.ok || existsSync(buildRoot)) process.exitCode = 1;
  `, 'utf8');
  try {
    const cleanup = spawnSync(electronPath, [helperPath, buildRoot, workspacePath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    assert.equal(cleanup.status, 0, `${cleanup.stdout || ''}\n${cleanup.stderr || ''}`);
    assert.match(cleanup.stdout, /ORBIT_ASAR_CLEANUP=.*"ok":true/);
    assert.equal(cleanup.error, undefined);
    assert.equal(existsSync(buildRoot), false);
  } finally {
    rmSync(helperPath, { force: true });
    rmSync(buildRoot, { recursive: true, force: true });
  }
});

test('receiver rejects payloads whose canonical manifest no longer matches the digest', () => {
  const root = fixture();
  try {
    const snapshot = captureBuildSourceSnapshotForTests(root);
    const tampered = structuredClone(snapshot);
    const file = tampered.entries.find(entry => entry.type === 'file');
    file.content = Buffer.from('tampered').toString('base64');
    assert.throws(() => validateBuildSourceSnapshot(tampered), /digest does not match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('snapshot refuses links that could reconnect an isolated workspace to live files', (t) => {
  const root = fixture();
  const outside = mkdtempSync(join(tmpdir(), 'orbit-snapshot-outside-'));
  try {
    writeFileSync(join(outside, 'live.txt'), 'live');
    try {
      symlinkSync(join(outside, 'live.txt'), join(root, 'external-link.txt'));
    } catch {
      t.skip('symlink creation is unavailable');
      return;
    }
    assert.throws(() => captureBuildSourceSnapshotForTests(root), /points outside the project/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('artifact requests freeze the same 64-character snapshot identity used by the build record', () => {
  const digest = 'a'.repeat(64);
  const request = freezeArtifactRequest({
    requestedTarget: 'win',
    pinnedCommit: digest,
    artifactSpec: { schema_version: 1, artifacts: [] },
  });
  assert.equal(request.pinned_commit, digest);
});

test('untagged local builds retain snapshots while tagged builds use detached tag worktrees', () => {
  const releaseRoutes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  const relayReceiver = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const remoteClient = readFileSync(new URL('../src/modules/remote-build-client.js', import.meta.url), 'utf8');
  const buildRunner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const localRoute = releaseRoutes.slice(
    releaseRoutes.indexOf("app.post('/release/build/:project'"),
    releaseRoutes.indexOf("app.post('/release/build/:buildId/cancel'"),
  );
  assert.match(localRoute, /snapshotBuild:\s*!versionRecord/);
  assert.match(localRoute, /isolatedSelfBuild:\s*!!versionRecord/);
  assert.match(localRoute, /sourceRef:\s*versionRecord \? `refs\/tags\/\$\{versionRecord\.tag\}`/);
  assert.match(relayReceiver, /\['fetch', 'origin', 'tag', releaseTag\]/);
  assert.match(relayReceiver, /\['cat-file', '-t', `refs\/tags\/\$\{releaseTag\}`\]/);
  assert.match(relayReceiver, /sourceRef:\s*`refs\/tags\/\$\{releaseTag\}`/);
  assert.doesNotMatch(relayReceiver, /msg\.requestedRevision|msg\.sourceUpstreamRef/);
  assert.doesNotMatch(remoteClient, /snapshotDigest|snapshotPayload/);
  assert.match(remoteClient, /releaseTag:\s*exactTag/);
  assert.match(remoteClient, /releaseIntent:/);
  assert.doesNotMatch(relayReceiver, /unpackBuildSourceSnapshot/);
  const snapshotStart = buildRunner.slice(buildRunner.indexOf('function startSnapshotReleaseBuild'), buildRunner.indexOf('function startOrbitReleaseBuild'));
  assert.ok(snapshotStart.indexOf("status: 'preparing'") < snapshotStart.indexOf('captureSnapshotFn({'));
  assert.doesNotMatch(snapshotStart, /captureSnapshotFn\(projectRoot\)/);
  assert.match(buildRunner, /capturePinnedBuildSourceSnapshot/);
  assert.match(snapshotStart, /Preparing a copy of your current project\./);
  assert.match(snapshotStart, /cleanupBuildSnapshotWorkspace/);
  assert.match(buildRunner, /recordReleaseBuildFailure[\s\S]*\[dispatch-error\]/);
});
