import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ensureIosFastfileCompatibility,
  runIosFastlaneUpload,
} from '../src/fastfile-gen.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
const legacyFixture = readFileSync(new URL('./fixtures/hereforit-legacy-Fastfile', import.meta.url), 'utf8');

function fixtureProject(prefix) {
  mkdirSync(scratchRoot, { recursive: true });
  return mkdtempSync(join(scratchRoot, prefix));
}

function writeFastfile(root, contents) {
  const directory = join(root, 'ios', 'App', 'fastlane');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'Fastfile');
  writeFileSync(path, contents, 'utf8');
  return path;
}

test('missing iOS Fastfile generates the current managed canonical lanes without overwriting on repeat', () => {
  const root = fixtureProject('ios-fastfile-missing-6476-');
  try {
    const first = ensureIosFastfileCompatibility(root);
    const generated = readFileSync(first.fastfilePath, 'utf8');
    const second = ensureIosFastfileCompatibility(root);
    assert.equal(first.state, 'generated');
    assert.equal(second.state, 'compatible');
    assert.equal(readFileSync(first.fastfilePath, 'utf8'), generated);
    assert.match(generated, /lane :orbit_build do[\s\S]*?export_method: "app-store"/);
    assert.match(generated, /lane :orbit_testflight do[\s\S]*?ipa: ENV\['ORBIT_IPA_PATH'\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('realistic HereForIt legacy Fastfile migrates idempotently and launches orbit_build', async () => {
  const root = fixtureProject('ios-fastfile-hereforit-6476-');
  const fastfilePath = writeFastfile(root, legacyFixture);
  const launches = [];
  try {
    const first = ensureIosFastfileCompatibility(root);
    const once = readFileSync(fastfilePath, 'utf8');
    const second = ensureIosFastfileCompatibility(root);
    const twice = readFileSync(fastfilePath, 'utf8');

    assert.equal(first.state, 'legacy-migrated');
    assert.equal(second.state, 'already-migrated');
    assert.equal(twice, once);
    assert.equal((twice.match(/lane :orbit_build\b/g) || []).length, 1);
    assert.match(twice, /lane :hereforit_metadata_check do/);
    assert.match(twice, /lane :build_only do[\s\S]*?export_method: "development"/);
    assert.match(twice, /lane :orbit_build do[\s\S]*?export_method: "app-store"/);

    const result = await runIosFastlaneUpload(root, 'orbit_build', {
      ORBIT_IOS_WORKSPACE: 'App.xcworkspace',
      ORBIT_IOS_SCHEME: 'App',
      ORBIT_IOS_OUTPUT_DIR: 'build',
    }, {
      spawnAgent: async options => {
        launches.push(options);
        return { code: 0, stdout: 'fixture launch only', stderr: '' };
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(launches.length, 1);
    assert.deepEqual(launches[0].args, ['orbit_build']);
    assert.equal(launches[0].cwd, join(root, 'ios', 'App'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom Fastfiles are preserved and missing orbit_build receives exact remediation', () => {
  const root = fixtureProject('ios-fastfile-custom-6476-');
  const custom = `default_platform(:ios)\nplatform :ios do\n  lane :company_release do\n    UI.message("owned")\n  end\nend\n`;
  const fastfilePath = writeFastfile(root, custom);
  try {
    assert.throws(
      () => ensureIosFastfileCompatibility(root),
      /Custom iOS Fastfile.*missing required lane 'orbit_build'.*export_method: "app-store"/,
    );
    assert.equal(readFileSync(fastfilePath, 'utf8'), custom);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('custom Fastfile with its own canonical lane is accepted unchanged', () => {
  const root = fixtureProject('ios-fastfile-owned-lane-6476-');
  const custom = `default_platform(:ios)\nplatform :ios do\n  lane :orbit_build do\n    build_app(export_method: "app-store", output_directory: ENV['ORBIT_IOS_OUTPUT_DIR'])\n  end\n  lane :company_release do\n    UI.message("owned")\n  end\nend\n`;
  const fastfilePath = writeFastfile(root, custom);
  try {
    const result = ensureIosFastfileCompatibility(root);
    assert.equal(result.state, 'compatible');
    assert.equal(readFileSync(fastfilePath, 'utf8'), custom);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('malformed and unwritable legacy Fastfiles fail before Fastlane launch with precise errors', async () => {
  const malformedRoot = fixtureProject('ios-fastfile-malformed-6476-');
  const unwritableRoot = fixtureProject('ios-fastfile-unwritable-6476-');
  const launches = [];
  const unwritablePath = writeFastfile(unwritableRoot, legacyFixture);
  try {
    writeFastfile(malformedRoot, `platform :ios do\n  lane :orbit_build do\n`);
    const malformed = await runIosFastlaneUpload(malformedRoot, 'orbit_build', {}, {
      spawnAgent: async options => { launches.push(options); return { code: 0, stdout: '', stderr: '' }; },
    });
    assert.equal(malformed.exitCode, -1);
    assert.match(malformed.error, /Fastfile.*malformed.*Fix its Ruby syntax/);

    chmodSync(unwritablePath, 0o444);
    assert.throws(() => ensureIosFastfileCompatibility(unwritableRoot), /not writable.*lane 'orbit_build'/);
    assert.equal(launches.length, 0);
  } finally {
    chmodSync(unwritablePath, 0o644);
    rmSync(malformedRoot, { recursive: true, force: true });
    rmSync(unwritableRoot, { recursive: true, force: true });
  }
});

test('both canonical runners share pre-preparation compatibility validation and Mobile Builds renders stored failures', () => {
  const legacyRunner = readFileSync(new URL('../src/build-runner.js', import.meta.url), 'utf8');
  const dispatchRunner = readFileSync(new URL('../src/modules/build-runner.js', import.meta.url), 'utf8');
  const mobileUi = readFileSync(new URL('../orbit-mobile/src/components/ProjectDetail.tsx', import.meta.url), 'utf8');
  const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');

  const legacyCompatibility = legacyRunner.indexOf('ensureIosFastfileCompatibility(this.projectPath, cfg.fastlaneDir)');
  const legacyPreparation = legacyRunner.indexOf('runMobileReleasePipeline({', legacyCompatibility);
  assert.ok(legacyCompatibility > 0 && legacyCompatibility < legacyPreparation);

  const dispatchCompatibility = dispatchRunner.indexOf('(iosFastlane.ensureIosFastfileCompatibility || ensureIosFastfileCompatibility)');
  const dispatchPreparation = dispatchRunner.indexOf('runMobileReleasePipeline({', dispatchCompatibility);
  assert.ok(dispatchCompatibility > 0 && dispatchCompatibility < dispatchPreparation);
  assert.doesNotMatch(dispatchRunner.slice(dispatchPreparation, dispatchRunner.indexOf('shouldUpload,', dispatchPreparation)), /generateIosFastfile/);

  assert.match(legacyRunner, /error_message TEXT/);
  assert.match(legacyRunner, /completeBuild\(this\._buildId, -1, artifactPath, durationMs, this\._errorMessage\)/);
  assert.match(mobileApi, /error_message\?: string \| null/);
  assert.match(mobileApi, /verify_output\?: string \| null/);
  assert.match(mobileUi, /build\.error_message[\s\S]*?build\.verify_output[\s\S]*?return failureDetail/);
});
