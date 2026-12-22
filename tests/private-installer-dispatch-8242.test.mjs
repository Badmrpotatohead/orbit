import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { capturePinnedBuildSourceSnapshot, computeBuildSnapshotDigest, packBuildSourceSnapshot } from '../src/modules/build-source-snapshot.js';
import { decodePrivateBuildSource, assertPrivateBuildRequest, privateBuildConfig } from '../src/modules/private-build-source.js';
import { retainBuildArtifactManifest } from '../src/modules/build-runner.js';

const desktop = { platform: 'win', kind: 'installer' };
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true,
  env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).trim();

test('pinned capture skips tracked ignored blobs before reading them and ignores live edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'private-source-8242-'));
  try {
    git(root, ['init', '--initial-branch=main']);
    git(root, ['config', 'core.hooksPath', join(root, 'no-hooks')]);
    mkdirSync(join(root, 'results'));
    writeFileSync(join(root, 'results', 'large.bin'), Buffer.alloc(4096));
    writeFileSync(join(root, '.orbitignore'), '/results/\n');
    writeFileSync(join(root, 'app.js'), 'committed');
    git(root, ['add', '-f', '.']); git(root, ['commit', '-m', 'fixture']);
    const pinnedCommit = git(root, ['rev-parse', 'HEAD']);
    const before = git(root, ['worktree', 'list', '--porcelain']);
    writeFileSync(join(root, 'app.js'), 'dirty');
    const snapshot = await capturePinnedBuildSourceSnapshot({ projectRoot: root, pinnedCommit, maxBase64Bytes: 512 });
    assert.equal(snapshot.entries.some(e => e.path.startsWith('results')), false);
    assert.equal(Buffer.from(snapshot.entries.find(e => e.path === 'app.js').content, 'base64').toString(), 'committed');
    assert.equal(git(root, ['worktree', 'list', '--porcelain']), before);
    const source = { sourceCommit: pinnedCommit, digest: snapshot.digest, payload: packBuildSourceSnapshot(snapshot) };
    assert.equal(decodePrivateBuildSource(source).digest, snapshot.digest);
    assert.throws(() => decodePrivateBuildSource({ ...source, digest: 'f'.repeat(64) }), /mismatch/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('private builds reject publication and mobile routes while leaving input config untouched', () => {
  assert.doesNotThrow(() => assertPrivateBuildRequest({ buildMode: 'private' }, desktop));
  for (const body of [{ version: '1.2.3' }, { uploadIntent: 'upload' }, { releaseGroupId: 'group-a' }]) {
    assert.throws(() => assertPrivateBuildRequest(body, desktop), /cannot publish/);
  }
  assert.throws(() => assertPrivateBuildRequest({}, { platform: 'ios', kind: 'ipa' }), /desktop/);
  const config = { publish: { provider: 'github', autoTargets: ['win'] } };
  assert.equal(privateBuildConfig(config).publish, null);
  assert.equal(config.publish.provider, 'github');
});

test('private source rejects cross-platform collisions and symlink-parent writes', () => {
  for (const entries of [
    [{ path: 'A', type: 'file', content: '' }, { path: 'a', type: 'file', content: '' }],
    [{ path: 'a', type: 'symlink', target: 'b' }, { path: 'a/file', type: 'file', content: '' }],
    [{ path: 'C:/escape', type: 'file', content: '' }],
    [{ path: 'aux.txt', type: 'file', content: '' }],
    [{ path: '.git/config', type: 'file', content: '' }],
  ]) {
    const snapshot = { schemaVersion: 1, entries, sourceCommit: 'a'.repeat(40), digest: computeBuildSnapshotDigest(entries) };
    assert.throws(() => decodePrivateBuildSource({ ...snapshot, payload: packBuildSourceSnapshot(snapshot) }), /unsafe|collid|parent|reserved/);
  }
});

test('retained desktop bytes survive source cleanup and corrupt source checksums fail closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'private-artifact-8242-'));
  const path = join(root, 'installer.exe');
  writeFileSync(path, 'verified-installer');
  let retained;
  try {
    await assert.rejects(retainBuildArtifactManifest({ project: 'fixture-8242', buildId: process.pid + '-bad', manifest: [{ path, sha512: 'bad' }] }), /changed/);
    retained = await retainBuildArtifactManifest({ project: 'fixture-8242', buildId: process.pid + '-good', manifest: [{ path }] });
    rmSync(root, { recursive: true, force: true });
    assert.equal(readFileSync(retained[0].path, 'utf8'), 'verified-installer');
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (retained) rmSync(retained[0].path, { force: true });
  }
});
