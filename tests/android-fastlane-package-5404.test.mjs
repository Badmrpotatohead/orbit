import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { generateFastfile, resolveAndroidPackageName } from '../src/fastfile-gen.js';

test('managed Android Fastfile passes the package name to every Play upload lane', () => {
  const projectRoot = mkdtempSync(join(process.cwd(), '.tmp-android-fastlane-'));
  try {
    const fastfile = readFileSync(generateFastfile(projectRoot), 'utf8');
    // #7175 folded the four lanes into one shared upload helper so approved
    // release notes can be applied in one place. The invariant is unchanged:
    // every Play track uploads with the configured package name.
    const helper = fastfile.match(/def orbit_play_upload\(track\)[\s\S]*?\nend\n/);
    assert.ok(helper, 'the managed Fastfile defines the shared Play upload helper');
    assert.match(helper[0], /package_name: ENV\['ORBIT_ANDROID_PACKAGE'\]/);
    for (const track of ['internal', 'alpha', 'beta', 'production']) {
      assert.match(fastfile, new RegExp(`lane :${track} do\\s+orbit_play_upload\\("${track}"\\)`));
    }
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('Android package resolution prefers config and falls back to Gradle applicationId', () => {
  const projectRoot = mkdtempSync(join(process.cwd(), '.tmp-android-package-'));
  try {
    const appDir = join(projectRoot, 'android', 'app');
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'build.gradle'), 'android { defaultConfig { applicationId "com.sivants.hereforit" } }');

    assert.equal(resolveAndroidPackageName(projectRoot, 'com.config.override'), 'com.config.override');
    assert.equal(resolveAndroidPackageName(projectRoot, null), 'com.sivants.hereforit');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
