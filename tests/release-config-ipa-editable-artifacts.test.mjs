import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEditableReleaseConfig, validateReleaseConfig } from '../src/modules/release-config.js';

// An ipa target declares no artifacts: buildCommand is forbidden for kind 'ipa'
// because Orbit runs the native Fastlane build and owns the output path. The read
// path (validateTargetSpec) has always exempted artifacts for ipa; the save path
// did not, so opening Build Settings and saving rejected the very iOS targets the
// read path had just accepted.

const config = (targets) => ({ schemaVersion: 2, displayName: 'HereForIt', targets });

const iosTargets = () => ({
  'ios-archive': { label: 'iOS Archive', platform: 'ios', kind: 'ipa' },
  'ios-testflight': {
    label: 'iOS TestFlight',
    platform: 'ios',
    kind: 'ipa',
    autoUpload: true,
    uploadLane: 'orbit_testflight',
    uploadBranch: 'master',
  },
});

const detailsOf = result => result.details ?? [];
const artifactErrors = result => detailsOf(result).filter(d => /\.artifacts/.test(d));

test('the save path accepts ipa targets that declare no artifacts', () => {
  const result = validateEditableReleaseConfig(config(iosTargets()));
  assert.deepEqual(artifactErrors(result), []);
});

test('the read path and the save path agree on ipa artifacts', () => {
  assert.deepEqual(artifactErrors(validateReleaseConfig(config(iosTargets()))), []);
  assert.deepEqual(artifactErrors(validateEditableReleaseConfig(config(iosTargets()))), []);
});

test('a non-ipa target still requires a non-empty artifacts array', () => {
  const result = validateEditableReleaseConfig(config({
    'android-debug': { label: 'Debug APK', platform: 'android', kind: 'apk', buildCommand: 'npm run build' },
  }));
  assert.ok(
    detailsOf(result).some(d => /artifacts must be a non-empty array/.test(d)),
    JSON.stringify(detailsOf(result)),
  );
});

test('an ipa target that does declare artifacts is still validated', () => {
  const result = validateEditableReleaseConfig(config({
    'ios-archive': { label: 'iOS Archive', platform: 'ios', kind: 'ipa', artifacts: [''] },
  }));
  assert.ok(
    detailsOf(result).some(d => /artifacts\[0\]/.test(d)),
    JSON.stringify(detailsOf(result)),
  );
});

test('buildCommand stays forbidden on an ipa target', () => {
  const result = validateEditableReleaseConfig(config({
    'ios-archive': { label: 'iOS Archive', platform: 'ios', kind: 'ipa', buildCommand: 'npm run ios' },
  }));
  assert.ok(
    detailsOf(result).some(d => /buildCommand is forbidden/.test(d)),
    JSON.stringify(detailsOf(result)),
  );
});
