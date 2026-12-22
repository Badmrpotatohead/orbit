import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { planNativeReleaseFileSeeds, seedMobileNativeReleaseFiles } from '../src/modules/build-runner.js';

function makeTempDirs() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-seed-6982-'));
  const canonicalRoot = join(root, 'canonical');
  const worktreeRoot = join(root, 'worktree');
  mkdirSync(canonicalRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  return { root, canonicalRoot, worktreeRoot };
}

function writeFile(path, contents = 'x') {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
}

test('#6982: an untracked file present canonically and absent in the worktree is copied', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'gradlew'), '#!/bin/sh\necho gradlew\n');
    const result = seedMobileNativeReleaseFiles({ canonicalRoot, worktreeRoot });
    assert.equal(result.seeded, 1);
    assert.deepEqual(result.dirs, ['android']);
    const destPath = join(worktreeRoot, 'android', 'gradlew');
    assert.equal(existsSync(destPath), true);
    assert.equal(readFileSync(destPath, 'utf8'), '#!/bin/sh\necho gradlew\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: a file already present in the worktree is never overwritten', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'settings.gradle'), 'canonical-version');
    writeFile(join(worktreeRoot, 'android', 'settings.gradle'), 'git-tracked-version');
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    assert.deepEqual(plan, []);
    const result = seedMobileNativeReleaseFiles({ canonicalRoot, worktreeRoot });
    assert.equal(result.seeded, 0);
    assert.equal(readFileSync(join(worktreeRoot, 'android', 'settings.gradle'), 'utf8'), 'git-tracked-version');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: excluded segments are skipped, including a nested android/app/build/', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'app', 'build', 'outputs', 'leftover.txt'));
    writeFile(join(canonicalRoot, 'android', '.gradle', 'cache.bin'));
    writeFile(join(canonicalRoot, 'android', '.idea', 'workspace.xml'));
    writeFile(join(canonicalRoot, 'ios', 'Pods', 'Manifest.lock'));
    writeFile(join(canonicalRoot, 'ios', 'DerivedData', 'stuff.txt'));
    writeFile(join(canonicalRoot, 'android', 'node_modules', 'leftover.js'));
    writeFile(join(canonicalRoot, 'android', '.git', 'HEAD'));
    writeFile(join(canonicalRoot, 'android', 'module.iml'));
    writeFile(join(canonicalRoot, 'android', 'gradlew'), 'real');
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    assert.deepEqual(plan.map(entry => entry.relativePath), ['android/gradlew']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: nothing outside android/ and ios/ is touched', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'src', 'index.js'), 'untouched');
    writeFile(join(canonicalRoot, 'package.json'), '{}');
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    assert.deepEqual(plan, []);
    const result = seedMobileNativeReleaseFiles({ canonicalRoot, worktreeRoot });
    assert.equal(result.seeded, 0);
    assert.equal(existsSync(join(worktreeRoot, 'src')), false);
    assert.equal(existsSync(join(worktreeRoot, 'package.json')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: the copy produces real files, never symlinks, junctions, or hardlinks', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'keystore.properties'), 'storePassword=secret\n');
    writeFile(join(canonicalRoot, 'android', 'local.properties'), 'sdk.dir=/opt/sdk\n');
    writeFile(join(canonicalRoot, 'android', 'gradle', 'wrapper', 'gradle-wrapper.jar'), 'binary-ish');
    writeFile(join(canonicalRoot, 'ios', 'App', 'AppDelegate.swift'), 'class AppDelegate {}');
    const result = seedMobileNativeReleaseFiles({ canonicalRoot, worktreeRoot });
    assert.equal(result.seeded, 4);
    for (const rel of ['android/keystore.properties', 'android/local.properties', 'android/gradle/wrapper/gradle-wrapper.jar', 'ios/App/AppDelegate.swift']) {
      const destPath = join(worktreeRoot, ...rel.split('/'));
      assert.equal(existsSync(destPath), true);
      assert.equal(lstatSync(destPath).isSymbolicLink(), false, `${rel} must not be a symlink`);
      assert.equal(lstatSync(destPath).isFile(), true, `${rel} must be a real file`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: a missing canonical native directory is a no-op', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    // Neither android/ nor ios/ exists canonically at all.
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    assert.deepEqual(plan, []);
    const result = seedMobileNativeReleaseFiles({ canonicalRoot, worktreeRoot });
    assert.deepEqual(result, { seeded: 0, dirs: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: only android/ is populated when ios/ does not exist canonically', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'gradlew'), 'real');
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    assert.deepEqual(plan.map(entry => entry.relativePath), ['android/gradlew']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: a symlinked source file is never propagated into the worktree as a link', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'real-file.txt'), 'real content');
    mkdirSync(join(canonicalRoot, 'android'), { recursive: true });
    try {
      symlinkSync(join(canonicalRoot, 'android', 'real-file.txt'), join(canonicalRoot, 'android', 'linked-file.txt'));
    } catch (error) {
      // Windows without symlink privilege: skip this assertion rather than fail the suite on
      // an environment limitation unrelated to the seeding logic itself.
      return;
    }
    const plan = planNativeReleaseFileSeeds({ canonicalRoot, worktreeRoot });
    const relPaths = plan.map(entry => entry.relativePath);
    assert.ok(relPaths.includes('android/real-file.txt'));
    assert.equal(relPaths.includes('android/linked-file.txt'), false, 'a symlink entry must never be planned for copy');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#6982: a seeding failure surfaces a clear error rather than swallowing it', () => {
  const { root, canonicalRoot, worktreeRoot } = makeTempDirs();
  try {
    writeFile(join(canonicalRoot, 'android', 'gradlew'), 'real');
    assert.throws(
      () => seedMobileNativeReleaseFiles({
        canonicalRoot,
        worktreeRoot,
        copyFn: () => { throw new Error('disk full'); },
      }),
      /Failed to seed native mobile release file "android\/gradlew".*disk full/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
