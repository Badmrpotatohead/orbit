import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  VERIFICATION_FAILED,
  VERIFICATION_NOT_APPLICABLE,
  VERIFICATION_NOT_RUN,
  VERIFICATION_PASSED,
  applyBuiltInVerification,
  createVerificationOutcome,
  formatVerificationOutcome,
  isVerificationNotRun,
  isVerificationPass,
  normalizeVerificationResult,
  verificationResultLabel,
  worstVerificationResult,
} from '../src/modules/build-verification-result.js';
import {
  MAC_VERIFIER_SUPPORTED_KINDS,
  describeMacVerifierCapability,
  locateMacArtifacts,
  verifyMacBuild,
} from '../src/modules/mac-build-verifier.js';

function tempTree() {
  return mkdtempSync(join(tmpdir(), 'orbit-7508-'));
}

test('#7508 the shared vocabulary is closed and legacy not-run normalizes into it', () => {
  assert.equal(normalizeVerificationResult('passed'), VERIFICATION_PASSED);
  assert.equal(normalizeVerificationResult('PASS'), VERIFICATION_PASSED);
  assert.equal(normalizeVerificationResult('failed'), VERIFICATION_FAILED);
  assert.equal(normalizeVerificationResult('not-run'), VERIFICATION_NOT_RUN);
  assert.equal(normalizeVerificationResult(VERIFICATION_NOT_RUN), VERIFICATION_NOT_RUN);
  assert.equal(normalizeVerificationResult('not-applicable'), VERIFICATION_NOT_APPLICABLE);
  assert.equal(normalizeVerificationResult('something-else'), null);
  assert.equal(normalizeVerificationResult(''), null);
});

test('#7508 not-run is never a pass, in any predicate or label', () => {
  for (const value of ['not-run', VERIFICATION_NOT_RUN, 'not-run:anything']) {
    assert.equal(isVerificationPass(value), false, `${value} must not read as a pass`);
    assert.equal(isVerificationNotRun(value), true);
    assert.match(verificationResultLabel(value), /not verified/);
    assert.doesNotMatch(verificationResultLabel(value), /^verified$/);
  }
  assert.equal(isVerificationPass(VERIFICATION_PASSED), true);
  assert.equal(verificationResultLabel(VERIFICATION_PASSED), 'verified');
});

test('#7508 worst-of ranks failed over not-run over passed', () => {
  assert.equal(worstVerificationResult([VERIFICATION_PASSED, VERIFICATION_NOT_RUN]), VERIFICATION_NOT_RUN);
  assert.equal(worstVerificationResult([VERIFICATION_NOT_RUN, VERIFICATION_FAILED]), VERIFICATION_FAILED);
  assert.equal(worstVerificationResult([VERIFICATION_PASSED, VERIFICATION_NOT_APPLICABLE]), VERIFICATION_PASSED);
  assert.equal(worstVerificationResult(['nonsense', '']), null);
});

test('#7508 a not-run built-in verifier never upgrades an overall result', () => {
  const notRun = createVerificationOutcome({
    verifier: 'mac-build',
    result: VERIFICATION_NOT_RUN,
    reason: 'platform-tooling-unavailable',
    detail: 'this node runs win32',
  });

  // No prior verdict: stays not-run, never becomes passed.
  assert.equal(applyBuiltInVerification(null, notRun).result, VERIFICATION_NOT_RUN);
  assert.equal(applyBuiltInVerification('not-run', notRun).result, VERIFICATION_NOT_RUN);
  // An independent project verifier pass is preserved, and the gap is noted.
  const overPass = applyBuiltInVerification(VERIFICATION_PASSED, notRun);
  assert.equal(overPass.result, VERIFICATION_PASSED);
  assert.match(overPass.note, /not-run:verifier-unavailable \(platform-tooling-unavailable\)/);
  // A failure is never masked.
  assert.equal(applyBuiltInVerification(VERIFICATION_FAILED, notRun).result, VERIFICATION_FAILED);
});

test('#7508 a failing built-in verifier overrides a passing project verifier', () => {
  const failed = createVerificationOutcome({ verifier: 'mac-build', result: VERIFICATION_FAILED, detail: 'codesign verify failed' });
  const folded = applyBuiltInVerification(VERIFICATION_PASSED, failed);
  assert.equal(folded.result, VERIFICATION_FAILED);
  assert.equal(folded.changed, true);
});

test('#7508 a not-applicable outcome changes nothing', () => {
  const na = createVerificationOutcome({ verifier: 'mac-build', result: VERIFICATION_NOT_APPLICABLE });
  assert.equal(applyBuiltInVerification(VERIFICATION_NOT_RUN, na).result, VERIFICATION_NOT_RUN);
  assert.equal(applyBuiltInVerification(null, na).result, null);
  assert.equal(applyBuiltInVerification(VERIFICATION_PASSED, na).changed, false);
});

test('#7508 outcome formatting keeps the verdict and its reason legible', () => {
  const outcome = createVerificationOutcome({
    verifier: 'mac-build',
    result: VERIFICATION_NOT_RUN,
    reason: 'unsupported-artifact-kind',
    detail: 'kind zip is not covered',
  });
  assert.equal(formatVerificationOutcome(outcome), 'mac-build: not-run:verifier-unavailable (unsupported-artifact-kind) — kind zip is not covered');
});

test('#7508 createVerificationOutcome rejects values outside the vocabulary', () => {
  assert.throws(() => createVerificationOutcome({ verifier: 'x', result: 'probably-fine' }), /Unknown verification result/);
});

test('#7508 the Mac verifier declines non-mac targets as not-applicable', () => {
  const outcome = describeMacVerifierCapability({
    project: 'orbit',
    targetConfig: { platform: 'win', kind: 'exe' },
    root: tempTree(),
  }).outcome;
  assert.equal(outcome.result, VERIFICATION_NOT_APPLICABLE);
});

test('#7508 the Mac verifier declines projects whose internals it does not know', () => {
  const outcome = describeMacVerifierCapability({
    project: 'image-studio',
    targetConfig: { platform: 'mac', kind: 'dmg' },
    root: tempTree(),
  }).outcome;
  assert.equal(outcome.result, VERIFICATION_NOT_APPLICABLE);
  assert.match(outcome.detail, /app\.asar/);
});

test('#7508 an artifact kind the script does not cover is a reported gap, not a forced run', () => {
  for (const kind of ['zip', 'pkg', 'package', 'mas']) {
    const outcome = describeMacVerifierCapability({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind },
      root: tempTree(),
    }).outcome;
    assert.equal(outcome.result, VERIFICATION_NOT_RUN, `${kind} must not be forced through`);
    assert.equal(outcome.reason, 'unsupported-artifact-kind');
    assert.equal(isVerificationPass(outcome.result), false);
    assert.match(outcome.detail, /covers dmg only/);
  }
  assert.deepEqual([...MAC_VERIFIER_SUPPORTED_KINDS], ['dmg']);
});

test('#7508 a non-darwin host reports not-run:verifier-unavailable instead of guessing', () => {
  const root = tempTree();
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'verify-mac-build.mjs'), '// stub\n', 'utf8');
    const outcome = describeMacVerifierCapability({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'win32',
    }).outcome;
    assert.equal(outcome.result, VERIFICATION_NOT_RUN);
    assert.equal(outcome.reason, 'platform-tooling-unavailable');
    assert.match(outcome.detail, /macOS host/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 verifyMacBuild on a non-darwin host never spawns a verdict', async () => {
  const root = tempTree();
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    // A script that would exit 0 if it were ever invoked. It must not be.
    writeFileSync(join(root, 'scripts', 'verify-mac-build.mjs'), 'process.exit(0);\n', 'utf8');
    const outcome = await verifyMacBuild({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'linux',
    });
    assert.equal(outcome.result, VERIFICATION_NOT_RUN);
    assert.equal(outcome.passed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 a missing verifier script is reported, not skipped silently', () => {
  const root = tempTree();
  try {
    const outcome = describeMacVerifierCapability({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
      probeTooling: false,
    }).outcome;
    assert.equal(outcome.result, VERIFICATION_NOT_RUN);
    assert.equal(outcome.reason, 'verifier-script-missing');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 missing .app or .dmg is an honest not-run, never a pass', () => {
  const root = tempTree();
  try {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    writeFileSync(join(root, 'scripts', 'verify-mac-build.mjs'), '// stub\n', 'utf8');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'Orbit-1.0.0-arm64.dmg'), 'x', 'utf8');
    const outcome = describeMacVerifierCapability({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
      probeTooling: false,
    }).outcome;
    assert.equal(outcome.result, VERIFICATION_NOT_RUN);
    assert.equal(outcome.reason, 'artifact-not-located');
    assert.match(outcome.detail, /unpacked \.app bundle/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 locateMacArtifacts finds the electron-builder dmg + app layout', () => {
  const root = tempTree();
  try {
    mkdirSync(join(root, 'dist', 'mac-arm64', 'Orbit by Sivants.app', 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(root, 'dist', 'Orbit-1.0.0-x64.dmg'), 'x', 'utf8');
    writeFileSync(join(root, 'dist', 'Orbit-1.0.0-arm64.dmg'), 'x', 'utf8');
    const located = locateMacArtifacts({ root });
    assert.match(located.appPath, /Orbit by Sivants\.app$/);
    assert.match(located.dmgPath, /arm64\.dmg$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 declared manifest artifacts win over dist discovery', () => {
  const root = tempTree();
  try {
    mkdirSync(join(root, 'out', 'Custom.app'), { recursive: true });
    mkdirSync(join(root, 'out'), { recursive: true });
    writeFileSync(join(root, 'out', 'Custom.dmg'), 'x', 'utf8');
    const located = locateMacArtifacts({
      root,
      artifactManifest: [{ path: join(root, 'out', 'Custom.app') }, { path: join(root, 'out', 'Custom.dmg') }],
    });
    assert.match(located.appPath, /Custom\.app$/);
    assert.match(located.dmgPath, /Custom\.dmg$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function macFixture(scriptBody) {
  const root = tempTree();
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'verify-mac-build.mjs'), scriptBody, 'utf8');
  mkdirSync(join(root, 'dist', 'mac-arm64', 'Orbit by Sivants.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(root, 'dist', 'Orbit-1.0.0-arm64.dmg'), 'x', 'utf8');
  return root;
}

test('#7508 a supported dmg build really invokes the script with both artifact paths', async () => {
  const root = macFixture([
    "if (!process.env.ORBIT_MAC_APP?.endsWith('.app')) process.exit(41);",
    "if (!process.env.ORBIT_MAC_DMG?.endsWith('.dmg')) process.exit(42);",
    "console.log('stub verify-mac-build ran');",
    'process.exit(0);',
  ].join('\n'));
  try {
    const outcome = await verifyMacBuild({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
      probeTooling: false,
    });
    assert.equal(outcome.result, VERIFICATION_PASSED, outcome.detail);
    assert.match(outcome.detail, /stub verify-mac-build ran/);
    assert.equal(outcome.artifacts.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 a non-zero script exit is a real failure, not a not-run', async () => {
  const root = macFixture("console.error('FAIL codesign verify');\nprocess.exit(1);\n");
  try {
    const outcome = await verifyMacBuild({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
      probeTooling: false,
    });
    assert.equal(outcome.result, VERIFICATION_FAILED);
    assert.match(outcome.detail, /FAIL codesign verify/);
    assert.equal(applyBuiltInVerification(VERIFICATION_PASSED, outcome).result, VERIFICATION_FAILED);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7508 a host missing codesign/spctl reports not-run, never a pass', { skip: process.platform === 'darwin' ? 'darwin has the tooling' : false }, () => {
  const root = macFixture('process.exit(0);\n');
  try {
    const outcome = describeMacVerifierCapability({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
    }).outcome;
    assert.equal(outcome.result, VERIFICATION_NOT_RUN);
    assert.equal(outcome.reason, 'platform-tooling-unavailable');
    assert.match(outcome.detail, /codesign/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
