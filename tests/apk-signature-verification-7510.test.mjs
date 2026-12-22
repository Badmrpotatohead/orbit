// #7510 — real APK signature verification via apksigner.
//
// The unit tests cover capability negotiation and output classification with no
// tooling. The end-to-end test builds a real fixture APK, signs it with a
// throwaway keystore, and proves that unsigned and tampered APKs fail while the
// signed one passes. It skips (loudly) when keytool/apksigner are not
// provisioned, which is exactly the not-run case the module reports.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  VERIFICATION_FAILED,
  VERIFICATION_NOT_APPLICABLE,
  VERIFICATION_NOT_RUN,
  VERIFICATION_PASSED,
  VERIFIER_UNAVAILABLE_REASONS,
  isVerificationPass,
} from '../src/modules/build-verification-result.js';
import {
  APK_VERIFIER_NAME,
  APK_VERIFIER_SUPPORTED_KINDS,
  classifyApksignerRun,
  describeApkVerifierCapability,
  locateApkArtifacts,
  locateApksigner,
  verifyApkSignature,
} from '../src/modules/apk-signature-verifier.js';
import { verifyAndroidAabArtifact } from '../src/modules/android-upload.js';

function tempTree(prefix = 'orbit-7510-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

// ---------------------------------------------------------------- unit tests

test('#7510 a non-android target is not-applicable, and aab stays with the structural verifier', () => {
  const mac = describeApkVerifierCapability({
    targetConfig: { platform: 'mac', kind: 'dmg' },
    root: tempTree(),
    env: {},
  });
  assert.equal(mac.outcome.result, VERIFICATION_NOT_APPLICABLE);

  const aab = describeApkVerifierCapability({
    targetConfig: { platform: 'android', kind: 'aab' },
    root: tempTree(),
    env: {},
  });
  assert.equal(aab.outcome.result, VERIFICATION_NOT_APPLICABLE);
  assert.match(aab.outcome.detail, /Android App Bundle verifier/);
});

test('#7510 an android kind this verifier does not cover is a declared gap, not a pass', () => {
  const capability = describeApkVerifierCapability({
    targetConfig: { platform: 'android', kind: 'apks' },
    root: tempTree(),
    env: {},
  });
  assert.equal(capability.outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(capability.outcome.reason, VERIFIER_UNAVAILABLE_REASONS.UNSUPPORTED_ARTIFACT_KIND);
  assert.equal(isVerificationPass(capability.outcome.result), false);
  assert.deepEqual([...APK_VERIFIER_SUPPORTED_KINDS], ['apk']);
});

test('#7510 no apksigner on the host reports not-run:verifier-unavailable, never a fallback parse', async () => {
  const root = tempTree();
  const outcome = await verifyApkSignature({
    targetConfig: { platform: 'android', kind: 'apk' },
    root,
    env: {},
    platform: 'linux',
  });
  assert.equal(outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(outcome.reason, VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE);
  assert.equal(outcome.verifier, APK_VERIFIER_NAME);
  assert.match(outcome.detail, /no substitute check was performed/);
});

test('#7510 apksigner present but no apk located reports artifact-not-located', () => {
  const sdk = tempTree('orbit-7510-sdk-');
  const jar = join(sdk, 'build-tools', '35.0.0', 'lib');
  mkdirSync(jar, { recursive: true });
  writeFileSync(join(jar, 'apksigner.jar'), 'stub');
  const javaHome = tempTree('orbit-7510-jdk-');
  mkdirSync(join(javaHome, 'bin'), { recursive: true });
  writeFileSync(join(javaHome, 'bin', 'java'), '#!/bin/sh\n');

  const env = { ANDROID_SDK_ROOT: sdk, JAVA_HOME: javaHome };
  const tool = locateApksigner({ env, platform: 'linux' });
  assert.ok(tool, 'the jar under build-tools should be found');
  assert.match(tool.description, /apksigner\.jar$/);

  const capability = describeApkVerifierCapability({
    targetConfig: { platform: 'android', kind: 'apk' },
    root: tempTree(),
    env,
    platform: 'linux',
  });
  assert.equal(capability.outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(capability.outcome.reason, VERIFIER_UNAVAILABLE_REASONS.ARTIFACT_NOT_LOCATED);
});

test('#7510 the newest build-tools version wins', () => {
  const sdk = tempTree('orbit-7510-sdk2-');
  for (const version of ['34.0.0', '36.1.0', '35.0.0']) {
    mkdirSync(join(sdk, 'build-tools', version, 'lib'), { recursive: true });
    writeFileSync(join(sdk, 'build-tools', version, 'lib', 'apksigner.jar'), 'stub');
  }
  const javaHome = tempTree('orbit-7510-jdk2-');
  mkdirSync(join(javaHome, 'bin'), { recursive: true });
  writeFileSync(join(javaHome, 'bin', 'java'), '#!/bin/sh\n');
  const tool = locateApksigner({ env: { ANDROID_HOME: sdk, JAVA_HOME: javaHome }, platform: 'linux' });
  assert.equal(tool.source, 'build-tools/36.1.0');
});

test('#7510 apk artifacts come from the manifest first, then conventional output dirs', () => {
  const root = tempTree();
  const outputs = join(root, 'android', 'app', 'build', 'outputs', 'apk', 'release');
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, 'app-release.apk'), 'x');
  assert.deepEqual(
    locateApkArtifacts({ root }).map(p => p.replace(/.*[\\/]/, '')),
    ['app-release.apk'],
  );

  const declaredDir = join(root, 'dist');
  mkdirSync(declaredDir, { recursive: true });
  writeFileSync(join(declaredDir, 'declared.apk'), 'x');
  const declared = locateApkArtifacts({
    root,
    artifactManifest: [{ path: join(declaredDir, 'declared.apk') }],
  });
  assert.deepEqual(declared.map(p => p.replace(/.*[\\/]/, '')), ['declared.apk']);
});

test('#7510 apksigner output classification never reads an unknown result as a pass', () => {
  assert.equal(classifyApksignerRun({ status: 0, output: 'Verifies\nVerified using v2 scheme' }).result, VERIFICATION_PASSED);
  assert.equal(classifyApksignerRun({ status: 1, output: 'DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF' }).result, VERIFICATION_FAILED);
  assert.equal(classifyApksignerRun({ status: 1, output: 'DOES NOT VERIFY\nERROR: APK integrity check failed' }).result, VERIFICATION_FAILED);
  assert.equal(classifyApksignerRun({ status: 1, output: 'com.android.apksig.apk.ApkFormatException: Malformed APK' }).result, VERIFICATION_FAILED);

  const brokenTool = classifyApksignerRun({ status: 1, output: 'Usage: apksigner ...' });
  assert.equal(brokenTool.result, VERIFICATION_NOT_RUN);
  assert.equal(brokenTool.reason, VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED);

  const strangeZero = classifyApksignerRun({ status: 0, output: 'something unexpected' });
  assert.equal(strangeZero.result, VERIFICATION_NOT_RUN);
  assert.equal(isVerificationPass(strangeZero.result), false);

  const spawnFailure = classifyApksignerRun({ status: null, error: new Error('ENOENT') });
  assert.equal(spawnFailure.result, VERIFICATION_NOT_RUN);
});

test('#7510 the structural AAB verifier is untouched and still owns .aab', () => {
  const result = verifyAndroidAabArtifact([], {});
  assert.equal(result.passed, false);
  assert.match(result.output, /exactly one resolved \.aab artifact/);
});

// ------------------------------------------------------- end-to-end fixtures

function crc32(buffer) {
  let crc = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    crc ^= buffer[index];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
    }
  }
  return (crc ^ -1) >>> 0;
}

// Minimal stored-entry zip writer. Fixture plumbing only: apksigner, not this
// code, is what decides whether a signature is valid.
function writeStoredZip(target, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, contents] of entries) {
    const nameBuffer = Buffer.from(name, 'utf8');
    const data = Buffer.from(contents);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + data.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  writeFileSync(target, Buffer.concat([...locals, centralBuffer, eocd]));
}

function findKeytool(env = process.env) {
  const exe = process.platform === 'win32' ? 'keytool.exe' : 'keytool';
  const javaHome = String(env.JAVA_HOME || '').trim();
  const candidates = [];
  if (javaHome) candidates.push(join(javaHome, 'bin', exe));
  for (const dir of String(env.PATH || env.Path || '').split(process.platform === 'win32' ? ';' : ':')) {
    if (dir.trim()) candidates.push(join(dir.trim(), exe));
  }
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['-help'], { stdio: 'ignore' });
      return candidate;
    } catch (err) {
      if (err?.status != null) return candidate; // ran, exited non-zero
    }
  }
  return null;
}

test('#7510 end-to-end: signed passes, unsigned fails, tampered fails', { timeout: 240_000 }, async (t) => {
  const tool = locateApksigner();
  const keytool = findKeytool();
  if (!tool || !keytool) {
    t.skip(`apksigner/keytool not provisioned on this host (apksigner=${Boolean(tool)}, keytool=${Boolean(keytool)}); the module reports not-run:verifier-unavailable for exactly this case`);
    return;
  }

  const root = tempTree('orbit-7510-e2e-');
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  const unsigned = join(dist, 'app-unsigned.apk');
  writeStoredZip(unsigned, [
    ['AndroidManifest.xml', 'stub-manifest'],
    ['classes.dex', 'stub-classes-payload'],
  ]);

  const keystore = join(root, 'fixture.jks');
  execFileSync(keytool, [
    '-genkeypair', '-keystore', keystore,
    '-storepass', 'orbit7510', '-keypass', 'orbit7510',
    '-alias', 'fixture', '-keyalg', 'RSA', '-keysize', '2048', '-validity', '365',
    '-dname', 'CN=Orbit 7510 Fixture, O=Sivants, C=US',
  ], { stdio: 'ignore' });

  const signedDir = join(root, 'signed', 'dist');
  mkdirSync(signedDir, { recursive: true });
  const signed = join(signedDir, 'app-release.apk');
  copyFileSync(unsigned, signed);
  execFileSync(tool.command, [
    ...tool.prefixArgs, 'sign',
    '--ks', keystore, '--ks-pass', 'pass:orbit7510', '--key-pass', 'pass:orbit7510',
    '--ks-key-alias', 'fixture', '--min-sdk-version', '21',
    signed,
  ], { stdio: 'ignore' });

  const targetConfig = { platform: 'android', kind: 'apk' };
  const signedOutcome = await verifyApkSignature({
    targetConfig,
    root: join(root, 'signed'),
    minSdkVersion: 21,
  });
  assert.equal(signedOutcome.result, VERIFICATION_PASSED, signedOutcome.detail);

  const unsignedOutcome = await verifyApkSignature({ targetConfig, root, minSdkVersion: 21 });
  assert.equal(unsignedOutcome.result, VERIFICATION_FAILED, unsignedOutcome.detail);
  assert.equal(isVerificationPass(unsignedOutcome.result), false);

  // Flip one byte of the signed payload: the signature must no longer cover it.
  const tamperedDir = join(root, 'tampered', 'dist');
  mkdirSync(tamperedDir, { recursive: true });
  const tampered = join(tamperedDir, 'app-release.apk');
  const bytes = readFileSync(signed);
  const payload = bytes.lastIndexOf(Buffer.from('stub-classes-payload'));
  assert.ok(payload > 0, 'fixture payload should be present in the signed apk');
  bytes[payload] = bytes[payload] === 0x73 ? 0x74 : 0x73;
  writeFileSync(tampered, bytes);

  const tamperedOutcome = await verifyApkSignature({
    targetConfig,
    root: join(root, 'tampered'),
    minSdkVersion: 21,
  });
  assert.equal(tamperedOutcome.result, VERIFICATION_FAILED, tamperedOutcome.detail);
  assert.match(tamperedOutcome.detail, /DOES NOT VERIFY/);
});
