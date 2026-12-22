// #7509 — real Windows Authenticode verification, split from signer policy.
//
// The unit tests cover capability negotiation, signtool output classification,
// signer-chain parsing and the policy evaluator with no tooling at all. The
// end-to-end tests run the host's real signtool.exe against a genuinely signed
// binary, an unsigned one, and a byte-tampered signed one, and prove that the
// signer-policy check fails a wrong-signer build on its own named check while
// the signature check still passes. They skip (loudly) off Windows or without
// the Windows SDK, which is exactly the not-run case the module reports.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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
  WINDOWS_SIGNATURE_VERIFIER_NAME,
  WINDOWS_SIGNER_POLICY_VERIFIER_NAME,
  WINDOWS_VERIFIER_SUPPORTED_KINDS,
  classifySignToolVerify,
  describeSigningAttempt,
  describeWindowsVerifierCapability,
  evaluateSignerPolicy,
  locateSignTool,
  locateWindowsArtifacts,
  isWindowsPackagingIntermediate,
  parseSignerSubjects,
  readConfiguredSigningProfile,
  resolveWindowsSignerPolicy,
  signerMatchesPolicy,
  verifyWindowsSigning,
} from '../src/modules/windows-authenticode-verifier.js';

function tempTree(prefix = 'orbit-7509-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

const WIN_TARGET = { platform: 'win', kind: 'installer' };

// Real signtool output captured on this host from Windows Kits 10.0.26100.0,
// 2026-09-14. Kept verbatim so the parser is tested against the actual shape.
const SIGNED_OUTPUT = `Verifying: C:\\Program Files\\nodejs\\node.exe

Signature Index: 0 (Primary Signature)
Hash of file (sha256): EF7E4E3FB66D51242616E52C3AC2CB229398BC90095869BAB86ED8D3DC57091B

Signing Certificate Chain:
    Issued to: Microsoft Identity Verification Root Certificate Authority 2020
    Issued by: Microsoft Identity Verification Root Certificate Authority 2020
    Expires:   Sun Apr 16 14:44:40 2045
    SHA1 hash: F40042E2E5F7E8EF8189FED15519AECE42C3BFA2

        Issued to: Microsoft ID Verified Code Signing PCA 2021
        Issued by: Microsoft Identity Verification Root Certificate Authority 2020
        Expires:   Tue Apr 01 16:15:20 2036
        SHA1 hash: 8E750F459DAF9A79D6370DB747AD2226866AD818

            Issued to: OpenJS Foundation
            Issued by: Microsoft ID Verified CS AOC CA 01
            Expires:   Thu Feb 12 18:29:45 2026
            SHA1 hash: 6E33D3961185570E2417E5078F76ADC80FAB42CA

The signature is timestamped: Mon Feb 09 19:15:48 2026
Timestamp Verified by:
    Issued to: Microsoft Identity Verification Root Certificate Authority 2020
    Issued by: Microsoft Identity Verification Root Certificate Authority 2020
    Expires:   Sun Apr 16 14:44:40 2045
    SHA1 hash: F40042E2E5F7E8EF8189FED15519AECE42C3BFA2

        Issued to: Microsoft Public RSA Time Stamping Authority
        Issued by: Microsoft Public RSA Timestamping CA 2020
        Expires:   Thu Jan 07 14:59:05 2027
        SHA1 hash: DAACDA1851DE00EE1916479CD19663E18BA2C24F


Successfully verified: C:\\Program Files\\nodejs\\node.exe

Number of files successfully Verified: 1
Number of warnings: 0
Number of errors: 0`;

const UNSIGNED_OUTPUT = `Verifying: C:\\Windows\\System32\\notepad.exe

Number of files successfully Verified: 0
Number of warnings: 0
Number of errors: 1
SignTool Error: No signature found.`;

const TAMPERED_OUTPUT = `Verifying: tampered.exe

Number of files successfully Verified: 0
Number of warnings: 0
Number of errors: 1
SignTool Error: WinVerifyTrust returned error: 0x80096010
\tThe digital signature of the object did not verify.`;

// ---------------------------------------------------------------- unit tests

test('#7509 signtool output classification maps to the shared vocabulary', () => {
  const signed = classifySignToolVerify({ status: 0, output: SIGNED_OUTPUT });
  assert.equal(signed.result, VERIFICATION_PASSED);
  assert.equal(signed.code, 'verified');

  const unsigned = classifySignToolVerify({ status: 1, output: UNSIGNED_OUTPUT });
  assert.equal(unsigned.result, VERIFICATION_FAILED);
  assert.equal(unsigned.code, 'unsigned');

  const tampered = classifySignToolVerify({ status: 1, output: TAMPERED_OUTPUT });
  assert.equal(tampered.result, VERIFICATION_FAILED);
  assert.equal(tampered.code, 'signature-invalid');

  const unrecognised = classifySignToolVerify({ status: 0, output: 'something else entirely' });
  assert.equal(unrecognised.result, VERIFICATION_NOT_RUN, 'exit 0 without a verdict must never read as a pass');

  const errored = classifySignToolVerify({ status: null, error: new Error('ENOENT') });
  assert.equal(errored.result, VERIFICATION_NOT_RUN);
  assert.equal(errored.reason, VERIFIER_UNAVAILABLE_REASONS.VERIFIER_ERRORED);

  const timedOut = classifySignToolVerify({ status: null, timedOut: true, output: '' });
  assert.equal(timedOut.result, VERIFICATION_FAILED);
});

test('#7509 the signer subject is the chain leaf, never the timestamp authority', () => {
  const subjects = parseSignerSubjects(SIGNED_OUTPUT);
  assert.deepEqual(subjects, ['OpenJS Foundation']);
  assert.ok(
    !subjects.some(subject => /Time Stamping/i.test(subject)),
    'the timestamp chain must not be read as the signer',
  );
  assert.deepEqual(parseSignerSubjects(UNSIGNED_OUTPUT), []);
});

test('#7509 signer matching is exact, not substring', () => {
  assert.ok(signerMatchesPolicy('Sivants LLC', ['Sivants LLC']));
  assert.ok(signerMatchesPolicy('  sivants   llc ', ['Sivants LLC']), 'case and whitespace normalise');
  assert.ok(!signerMatchesPolicy('Sivants LLC Evil', ['Sivants LLC']), 'a suffix must not match');
  assert.ok(!signerMatchesPolicy('Not Sivants LLC', ['Sivants LLC']), 'a prefix must not match');
  assert.ok(!signerMatchesPolicy('', ['Sivants LLC']));
});

test('#7509 capability negotiation refuses to speak where it cannot', () => {
  const root = tempTree();

  const macTarget = describeWindowsVerifierCapability({
    targetConfig: { platform: 'mac', kind: 'dmg' },
    root,
    platform: 'win32',
  });
  assert.equal(macTarget.outcome.result, VERIFICATION_NOT_APPLICABLE);

  const unsupportedKind = describeWindowsVerifierCapability({
    targetConfig: { platform: 'win', kind: 'zip' },
    root,
    platform: 'win32',
  });
  assert.equal(unsupportedKind.outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(unsupportedKind.outcome.reason, VERIFIER_UNAVAILABLE_REASONS.UNSUPPORTED_ARTIFACT_KIND);
  assert.match(unsupportedKind.outcome.detail, /known gaps/);

  const wrongHost = describeWindowsVerifierCapability({
    targetConfig: WIN_TARGET,
    root,
    platform: 'darwin',
  });
  assert.equal(wrongHost.outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(wrongHost.outcome.reason, VERIFIER_UNAVAILABLE_REASONS.PLATFORM_TOOLING_UNAVAILABLE);

  const noTool = describeWindowsVerifierCapability({
    targetConfig: WIN_TARGET,
    root,
    platform: 'win32',
    env: { SIGNTOOL_PATH: join(root, 'nope', 'signtool.exe') },
  });
  assert.equal(noTool.outcome.result, VERIFICATION_NOT_RUN);

  for (const kind of WINDOWS_VERIFIER_SUPPORTED_KINDS) {
    const claimed = describeWindowsVerifierCapability({
      targetConfig: { platform: 'win', kind },
      root,
      platform: 'darwin',
    });
    assert.notEqual(claimed.outcome.result, VERIFICATION_NOT_APPLICABLE, `${kind} must be a claimed kind`);
  }
});

test('#7509 not-run is never a pass, for either check', () => {
  const root = tempTree();
  for (const outcome of [
    describeWindowsVerifierCapability({ targetConfig: WIN_TARGET, root, platform: 'linux' }).outcome,
    evaluateSignerPolicy({ runs: [], policy: resolveWindowsSignerPolicy({ root, env: {} }) }),
  ]) {
    assert.equal(isVerificationPass(outcome.result), false);
  }
});

test('#7509 the artifact search prefers what the build declared', () => {
  const root = tempTree();
  mkdirSync(join(root, 'dist'), { recursive: true });
  writeFileSync(join(root, 'dist', 'Orbit-Setup-1.0.0.exe'), 'MZ');
  writeFileSync(join(root, 'dist', 'latest.yml'), 'version: 1.0.0');

  const found = locateWindowsArtifacts({ root, artifactManifest: [] });
  assert.deepEqual(found.map(path => path.endsWith('Orbit-Setup-1.0.0.exe')), [true]);

  writeFileSync(join(root, 'other.msi'), 'MZ');
  const declared = locateWindowsArtifacts({ root, artifactManifest: [{ path: 'other.msi' }] });
  assert.equal(declared.length, 1);
  assert.ok(declared[0].endsWith('other.msi'), 'the declared manifest wins over the dist sweep');
});

test('#7525 the verifier judges the installer and win-unpacked, not dist/wake-receiver.exe', () => {
  const root = tempTree();
  const dist = join(root, 'dist');
  const unpacked = join(dist, 'win-unpacked');
  mkdirSync(join(unpacked, 'resources'), { recursive: true });
  writeFileSync(join(dist, 'wake-receiver.exe'), 'MZ');
  writeFileSync(join(dist, 'Orbit-by-Sivants-Setup-1.0.0.exe'), 'MZ');
  writeFileSync(join(dist, '__uninstaller-nsis-orbit.exe'), 'MZ');
  writeFileSync(join(unpacked, 'Orbit by Sivants.exe'), 'MZ');
  writeFileSync(join(unpacked, 'resources', 'wake-receiver.exe'), 'MZ');

  assert.equal(isWindowsPackagingIntermediate(join(dist, 'wake-receiver.exe'), root), true);
  assert.equal(isWindowsPackagingIntermediate(join(dist, 'Orbit-by-Sivants-Setup-1.0.0.exe'), root), false);
  assert.equal(isWindowsPackagingIntermediate(join(unpacked, 'resources', 'wake-receiver.exe'), root), false);

  const searched = locateWindowsArtifacts({ root, artifactManifest: [] });
  const searchedNames = searched.map(path => path.replace(/\\/g, '/'));
  assert.ok(searchedNames.some(path => path.endsWith('/Orbit-by-Sivants-Setup-1.0.0.exe')));
  assert.ok(searchedNames.some(path => path.endsWith('/win-unpacked/resources/wake-receiver.exe')));
  assert.ok(!searchedNames.some(path => path.endsWith('/dist/wake-receiver.exe')));
  assert.ok(!searchedNames.some(path => path.endsWith('/__uninstaller-nsis-orbit.exe')));

  const declared = locateWindowsArtifacts({
    root,
    artifactManifest: [
      { path: 'dist/wake-receiver.exe' },
      { path: 'dist/Orbit-by-Sivants-Setup-1.0.0.exe' },
    ],
  });
  const declaredNames = declared.map(path => path.replace(/\\/g, '/'));
  assert.ok(declaredNames.some(path => path.endsWith('/Orbit-by-Sivants-Setup-1.0.0.exe')));
  assert.ok(declaredNames.some(path => path.endsWith('/win-unpacked/resources/wake-receiver.exe')),
    'declared dist/*.exe still picks up the packaged extraResources copy');
  assert.ok(!declaredNames.some(path => path.endsWith('/dist/wake-receiver.exe')),
    'the pkg intermediate must not be verified as if it shipped');
});

// --------------------------------------------------- signer policy behaviour

test('#7509 this repository configures no expected Windows signer today', () => {
  const policy = resolveWindowsSignerPolicy({ root: process.cwd(), env: {} });
  assert.equal(
    policy.configured,
    false,
    'if this starts failing, package.json build.win.publisherName was set — update the module docs and this assertion together',
  );

  // The Azure Trusted Signing profile IS configured, and is deliberately not
  // used as a subject match.
  const profile = readConfiguredSigningProfile({ root: process.cwd() });
  assert.ok(profile, 'build/artifact-signing-metadata.json should still be present');
  assert.ok(profile.profile, 'the certificate profile name should be readable for reporting');
});

test('#7509 an unset policy is a named gap, not a pass and not a failure', () => {
  const root = tempTree();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: {} } }));

  const outcome = evaluateSignerPolicy({
    runs: [{ artifact: 'a.exe', result: VERIFICATION_PASSED, subjects: ['Some Other Org'] }],
    policy: resolveWindowsSignerPolicy({ root, env: {} }),
    artifacts: ['a.exe'],
  });
  assert.equal(outcome.verifier, WINDOWS_SIGNER_POLICY_VERIFIER_NAME);
  assert.equal(outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(outcome.reason, VERIFIER_UNAVAILABLE_REASONS.SIGNER_POLICY_NOT_CONFIGURED);
  assert.match(outcome.detail, /publisherName/);
  assert.match(outcome.detail, /Some Other Org/, 'the signer that WAS presented is still reported');
});

test('#7509 electron-builder publisherName is the traced policy source', () => {
  const root = tempTree();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: { publisherName: 'Sivants LLC' } } }));

  const policy = resolveWindowsSignerPolicy({ root, env: {} });
  assert.equal(policy.configured, true);
  assert.equal(policy.source, 'package.json build.win.publisherName');
  assert.deepEqual(policy.expected, ['Sivants LLC']);

  const override = resolveWindowsSignerPolicy({ root, env: { ORBIT_WINDOWS_EXPECTED_SIGNER: 'Other Org' } });
  assert.equal(override.source, 'ORBIT_WINDOWS_EXPECTED_SIGNER', 'the operator override wins');
});

test('#8297 electron-builder 26 nested publisher policy takes precedence over legacy config', () => {
  const root = tempTree();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: {
    publisherName: 'Legacy', signtoolOptions: { publisherName: 'Sivants LLC' },
  } } }));
  const policy = resolveWindowsSignerPolicy({ root, env: {} });
  assert.equal(policy.configured, true);
  assert.equal(policy.source, 'package.json build.win.signtoolOptions.publisherName');
  assert.deepEqual(policy.expected, ['Sivants LLC']);
});

test('#7509 a wrong signer fails policy even when the signature is valid', () => {
  const root = tempTree();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: { publisherName: 'Sivants LLC' } } }));
  const policy = resolveWindowsSignerPolicy({ root, env: {} });

  const mismatch = evaluateSignerPolicy({
    runs: [{ artifact: 'setup.exe', result: VERIFICATION_PASSED, subjects: ['OpenJS Foundation'] }],
    policy,
    artifacts: ['setup.exe'],
  });
  assert.equal(mismatch.result, VERIFICATION_FAILED);
  assert.match(mismatch.detail, /OpenJS Foundation/);
  assert.match(mismatch.detail, /Sivants LLC/);

  const match = evaluateSignerPolicy({
    runs: [{ artifact: 'setup.exe', result: VERIFICATION_PASSED, subjects: ['Sivants LLC'] }],
    policy,
    artifacts: ['setup.exe'],
  });
  assert.equal(match.result, VERIFICATION_PASSED);
});

test('#7509 with a policy but no valid signature, policy is not-run, not failed', () => {
  const root = tempTree();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: { publisherName: 'Sivants LLC' } } }));
  const outcome = evaluateSignerPolicy({
    runs: [{ artifact: 'setup.exe', result: VERIFICATION_FAILED, subjects: [] }],
    policy: resolveWindowsSignerPolicy({ root, env: {} }),
    artifacts: ['setup.exe'],
  });
  assert.equal(outcome.result, VERIFICATION_NOT_RUN);
  assert.equal(outcome.reason, VERIFIER_UNAVAILABLE_REASONS.NO_SIGNER_PRESENTED);
});

// -------------------------------------------- the build's own signing policy

test('#7509 an unsigned artifact from a build that never attempted signing is not-run', () => {
  const root = tempTree();
  const reportPath = join(root, 'build.log.signing.json');
  writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1,
    platform: 'win',
    signer: { kind: 'label', value: 'Azure Trusted Signing' },
    files: [{ path: 'dist/win-unpacked/Orbit.exe', outcome: 'unsigned_credentials_unavailable' }],
  }));
  const skipped = describeSigningAttempt({ signingReportPath: reportPath });
  assert.equal(skipped.attempted, false);

  writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1,
    platform: 'win',
    files: [{ path: 'dist/win-unpacked/Orbit.exe', outcome: 'signed' }],
  }));
  assert.equal(describeSigningAttempt({ signingReportPath: reportPath }).attempted, true);

  assert.equal(
    describeSigningAttempt({ signingReportPath: join(root, 'missing.json') }).attempted,
    true,
    'with no evidence the strict reading is the default',
  );
});

// ----------------------------------------------------------- end-to-end (win)

const signTool = process.platform === 'win32' ? locateSignTool({}) : null;
const E2E = Boolean(signTool);
const skipReason = process.platform !== 'win32'
  ? 'skipped: Authenticode verification requires a Windows host'
  : 'skipped: no signtool.exe provisioned (SIGNTOOL_PATH or Windows Kits 10)';

// A binary that really is embedded-signed by a third party. It doubles as the
// wrong-signer fixture: node.exe is signed by the OpenJS Foundation, which is
// not the signer this project would configure.
// The mandated Electron runner's execPath is Electron, which may be unsigned.
// Resolve the host Node binary explicitly; the real verification below must
// still prove its signature rather than treating this path as trusted.
const SIGNED_FIXTURE = process.platform === 'win32'
  ? execFileSync('where.exe', ['node.exe'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/)[0]
  : process.execPath;

test('#7509 end-to-end: signed, unsigned and tampered Windows artifacts', { skip: E2E ? false : skipReason }, async () => {
  const root = tempTree('orbit-7509-e2e-');
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });

  // 1. genuinely signed
  const signedPath = join(dist, 'Signed-Setup.exe');
  copyFileSync(SIGNED_FIXTURE, signedPath);
  assert.ok(existsSync(signedPath));

  const signed = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Signed-Setup.exe' }],
  });
  assert.equal(signed.signature.verifier, WINDOWS_SIGNATURE_VERIFIER_NAME);
  assert.equal(signed.signature.result, VERIFICATION_PASSED, signed.signature.detail);
  assert.match(signed.signature.detail, /signed by /);

  // 2. byte-tampered signed binary — the signature exists and does not verify
  const tamperedPath = join(dist, 'Tampered-Setup.exe');
  const bytes = readFileSync(SIGNED_FIXTURE);
  bytes[0x2000] ^= 0xff;
  writeFileSync(tamperedPath, bytes);

  const tampered = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Tampered-Setup.exe' }],
  });
  assert.equal(tampered.signature.result, VERIFICATION_FAILED, tampered.signature.detail);
  assert.match(tampered.signature.detail, /WinVerifyTrust|did not verify/i);

  // 3. genuinely unsigned, from a build that DID attempt signing
  const unsignedPath = join(dist, 'Unsigned-Setup.exe');
  writeFileSync(unsignedPath, readFileSync(join(root, 'dist', 'Signed-Setup.exe')).subarray(0, 1024));

  const reportPath = join(root, 'build.log.signing.json');
  writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1,
    platform: 'win',
    files: [{ path: 'dist/Signed-Setup.exe', outcome: 'signed' }],
  }));
  const unsigned = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Unsigned-Setup.exe' }],
    signingReportPath: reportPath,
  });
  assert.equal(unsigned.signature.result, VERIFICATION_FAILED, unsigned.signature.detail);

  // 3b. the same unsigned artifact, from a build that never attempted signing
  writeFileSync(reportPath, JSON.stringify({
    schemaVersion: 1,
    platform: 'win',
    files: [{ path: 'dist/Unsigned-Setup.exe', outcome: 'unsigned_credentials_unavailable' }],
  }));
  const unattempted = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Unsigned-Setup.exe' }],
    signingReportPath: reportPath,
  });
  assert.equal(unattempted.signature.result, VERIFICATION_NOT_RUN, unattempted.signature.detail);
  assert.equal(unattempted.signature.reason, VERIFIER_UNAVAILABLE_REASONS.SIGNING_NOT_ATTEMPTED);
  assert.equal(isVerificationPass(unattempted.signature.result), false, 'not-run is never a pass');
});

test('#7509 end-to-end: a wrong-signer build fails the policy check on its own', { skip: E2E ? false : skipReason }, async () => {
  const root = tempTree('orbit-7509-policy-');
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  copyFileSync(SIGNED_FIXTURE, join(dist, 'Wrong-Signer-Setup.exe'));
  // A configured expected signer that this artifact demonstrably is not.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ build: { win: { publisherName: 'Sivants LLC' } } }));

  const { signature, signerPolicy } = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Wrong-Signer-Setup.exe' }],
  });

  // The two checks disagree, which is the whole point of splitting them.
  assert.equal(signature.result, VERIFICATION_PASSED, signature.detail);
  assert.equal(signerPolicy.verifier, WINDOWS_SIGNER_POLICY_VERIFIER_NAME);
  assert.equal(signerPolicy.result, VERIFICATION_FAILED, signerPolicy.detail);
  assert.match(signerPolicy.detail, /Sivants LLC/);
  assert.notEqual(signature.verifier, signerPolicy.verifier);
});

test('#7509 end-to-end: the signer policy gap is reported when nothing configures one', { skip: E2E ? false : skipReason }, async () => {
  const root = tempTree('orbit-7509-nopolicy-');
  const dist = join(root, 'dist');
  mkdirSync(dist, { recursive: true });
  copyFileSync(SIGNED_FIXTURE, join(dist, 'Setup.exe'));

  const { signature, signerPolicy } = await verifyWindowsSigning({
    targetConfig: WIN_TARGET,
    root,
    artifactManifest: [{ path: 'dist/Setup.exe' }],
  });
  assert.equal(signature.result, VERIFICATION_PASSED, signature.detail);
  assert.equal(signerPolicy.result, VERIFICATION_NOT_RUN);
  assert.equal(signerPolicy.reason, VERIFIER_UNAVAILABLE_REASONS.SIGNER_POLICY_NOT_CONFIGURED);
});

// --------------------------------------------------- verify-asar independence

test('#7509 the asar archive-integrity check is untouched and separate', async () => {
  const asar = readFileSync(new URL('../scripts/verify-asar.mjs', import.meta.url), 'utf8');
  assert.ok(
    !/signtool|Authenticode|WinVerifyTrust/i.test(asar),
    'verify-asar.mjs must remain an archive-integrity check with no signature logic',
  );
  const verifier = readFileSync(new URL('../src/modules/windows-authenticode-verifier.js', import.meta.url), 'utf8');
  assert.ok(
    !/verify-asar\.mjs['"`]\s*\)/.test(verifier),
    'the Authenticode verifier must not invoke or wrap verify-asar.mjs',
  );
});
