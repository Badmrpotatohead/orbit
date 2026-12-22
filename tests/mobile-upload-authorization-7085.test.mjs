import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { authorizeMobileUpload } from '../src/mobile-upload-authorization.js';
import { runAndroidPostBuildUpload } from '../src/modules/android-upload.js';

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Upload Authorization Test',
  GIT_AUTHOR_EMAIL: 'upload-authorization@test.local',
  GIT_COMMITTER_NAME: 'Upload Authorization Test',
  GIT_COMMITTER_EMAIL: 'upload-authorization@test.local',
  GIT_TERMINAL_PROMPT: '0',
  MEMTRACE_PRECOMMIT: 'off',
};

function git(root, args) {
  return execFileSync('git', args, { cwd: root, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function writeVersion(root, version) {
  writeFileSync(join(root, 'package.json'), `${JSON.stringify({ name: 'fixture', version }, null, 2)}\n`, 'utf8');
}

function makeRepository(version = '1.2.3') {
  const root = mkdtempSync(join(tmpdir(), 'orbit-upload-authorization-'));
  git(root, ['init', '--initial-branch=master']);
  writeVersion(root, version);
  git(root, ['add', '--', 'package.json']);
  git(root, ['commit', '-m', `record ${version}`]);
  return { root, commit: git(root, ['rev-parse', 'HEAD']) };
}

function authorizationInput(root, sourceCommit, releaseVersion) {
  return {
    projectRoot: root,
    strategy: { autoUpload: true, uploadBranch: 'master' },
    request: { skipUpload: false },
    mobileConfig: { uploadBranch: 'master' },
    sourceCommit,
    versionCommit: sourceCommit,
    releaseVersion,
  };
}

test('detached worktree source reachable from protected branch is authorized', async () => {
  const { root, commit } = makeRepository();
  try {
    git(root, ['checkout', '--detach', commit]);
    const result = await authorizeMobileUpload(authorizationInput(root, commit, '1.2.3'));
    assert.equal(result.allowed, true, result.reason);
    assert.equal(result.sourceCommit, commit);
    assert.equal(result.protectedBranch, 'master');
    assert.equal(result.releaseVersion, '1.2.3');
    assert.match(result.reason, new RegExp(commit));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commit absent from protected branch is refused with named provenance', async () => {
  const { root } = makeRepository();
  try {
    git(root, ['checkout', '-b', 'feature/release']);
    writeVersion(root, '1.2.4');
    git(root, ['add', '--', 'package.json']);
    git(root, ['commit', '-m', 'unmerged release']);
    const commit = git(root, ['rev-parse', 'HEAD']);
    const result = await authorizeMobileUpload(authorizationInput(root, commit, '1.2.4'));
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'source_commit_not_reachable');
    assert.equal(result.outcome, 'refused');
    assert.match(result.reason, new RegExp(commit));
    assert.match(result.reason, /protected branch 'master'/);
    assert.match(result.reason, /outcome=refused/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ship branch commit not yet merged into protected branch is refused', async () => {
  const { root } = makeRepository();
  try {
    git(root, ['checkout', '-b', 'orbit/ship-1.2.4']);
    writeVersion(root, '1.2.4');
    git(root, ['add', '--', 'package.json']);
    git(root, ['commit', '-m', 'ship version']);
    const commit = git(root, ['rev-parse', 'HEAD']);
    const result = await authorizeMobileUpload(authorizationInput(root, commit, '1.2.4'));
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'source_commit_not_reachable');
    assert.equal(result.sourceCommit, commit);
    assert.equal(result.protectedBranch, 'master');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('release version must match the immutable protected-branch commit', async () => {
  const { root, commit } = makeRepository('2.0.0');
  try {
    const result = await authorizeMobileUpload(authorizationInput(root, commit, '2.0.1'));
    assert.equal(result.allowed, false);
    assert.equal(result.code, 'release_version_mismatch');
    assert.match(result.reason, /records release version '2\.0\.0', not '2\.0\.1'/);
    assert.match(result.reason, new RegExp(commit));
    assert.match(result.reason, /protected branch 'master'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Dispatch refusal persists commit, protected branch, reason, and outcome on the artifact record', async () => {
  const commit = 'a'.repeat(40);
  const authorization = {
    allowed: false,
    outcome: 'refused',
    code: 'source_commit_not_reachable',
    sourceCommit: commit,
    protectedBranch: 'master',
    reason: `Upload authorization refused [source_commit_not_reachable]: commit ${commit}; protected branch 'master'; outcome=refused.`,
  };
  let persisted = null;
  const result = await runAndroidPostBuildUpload({
    buildId: 'persist-refusal',
    project: 'fixture',
    projectRoot: process.cwd(),
    projectConfig: { mobile: { android: { upload_branch: 'master' } } },
    targetConfig: { autoUpload: true, uploadBranch: 'master' },
    uploadIntent: 'upload',
    verifyResult: 'passed',
    artifactManifest: [{ path: join(process.cwd(), 'unreachable.aab'), relativePath: 'unreachable.aab' }],
    authorizeUpload: async () => authorization,
    persistUpload: fields => { persisted = fields; },
    getUploadOutcome: () => persisted?.upload_outcome || null,
    getSecretFn: () => { throw new Error('credentials must not be read after authorization refusal'); },
    androidFastlane: {
      resolveAndroidPackageName() { throw new Error('package must not be read after authorization refusal'); },
      async runFastlaneUpload() { throw new Error('upload must not run after authorization refusal'); },
    },
  });
  assert.equal(result.attempted, false);
  assert.equal(persisted.upload_outcome, 'build-only-by-safety-gate');
  assert.match(persisted.upload_message, new RegExp(commit));
  assert.match(persisted.upload_message, /protected branch 'master'/);
  assert.match(persisted.upload_message, /outcome=refused/);
});

test('Dispatch, legacy direct builds, and Ship route upload authorization through the shared function', () => {
  const androidDispatch = readFileSync(new URL('../src/modules/android-upload.js', import.meta.url), 'utf8');
  const dispatchRunner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const legacyRunner = readFileSync(new URL('../src/build-runner.js', import.meta.url), 'utf8');
  const shipRunner = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

  assert.match(androidDispatch, /authorizeUpload\s*=\s*authorizeMobileUpload/);
  assert.match(androidDispatch, /await authorizeUpload\(\{/);
  assert.ok((dispatchRunner.match(/await authorizeMobileUpload\(\{/g) || []).length >= 2);
  assert.ok((legacyRunner.match(/await authorizeMobileUpload\(\{/g) || []).length >= 4);
  assert.match(legacyRunner, /resolveMobileUploadSourceCommit\(this\.projectPath\)/);
  assert.match(legacyRunner, /sourceCommit: this\._uploadSourceCommit \|\| 'unresolved-at-build-start'/);
  assert.match(shipRunner, /const uploadAuthorization = await authorizeMobileUpload\(\{/);
  assert.match(shipRunner, /queueMergeMetadata\(row\.id, \{ uploadAuthorization \}\)/);
  assert.match(shipRunner, /sourceCommit: shipCommit/);
  assert.match(shipRunner, /versionCommit: shipCommit/);
  for (const source of [androidDispatch, dispatchRunner, legacyRunner, shipRunner]) {
    assert.doesNotMatch(source, /shouldAutoUpload\s*\(/);
  }
});
