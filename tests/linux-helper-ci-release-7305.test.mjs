// Prompt #7305 — the Linux helper is built in CI from the release commit.
//
// What these tests hold in place:
//   * one packaging program and one contract, never a second copy,
//   * a helper is only ever published for its own version, and
//   * the publish step and the Dispatch panel say the same thing about where
//     the helper has got to.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildHelperReleaseManifest, helperAssetNames } from '../src/linux-helper-release-asset.js';
import {
  HELPER_WORKFLOW_FILE,
  classifyHelperWorkflowRuns,
  describeHelperState,
  judgeReleaseAssets,
} from '../src/linux-helper-release-state.js';

const VERSION = '2.163.40';
const TAG = `v${VERSION}`;
const NAMES = helperAssetNames(VERSION);
const WINDOWS = [
  `Orbit-by-Sivants-Setup-${VERSION}.exe`,
  `Orbit-by-Sivants-Setup-${VERSION}.exe.blockmap`,
  'latest.yml',
];

function read(relative) {
  return readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
}

function run(overrides = {}) {
  return {
    displayTitle: `Linux helper ${TAG}`,
    headBranch: 'master',
    status: 'completed',
    conclusion: 'success',
    url: 'https://example/run/1',
    createdAt: '2026-09-08T00:00:00Z',
    ...overrides,
  };
}

test('a workflow run for this tag is folded into one state', () => {
  assert.equal(classifyHelperWorkflowRuns([], { tag: TAG }).state, 'none');
  assert.equal(classifyHelperWorkflowRuns([run({ status: 'queued', conclusion: null })], { tag: TAG }).state, 'queued');
  assert.equal(classifyHelperWorkflowRuns([run({ status: 'in_progress', conclusion: null })], { tag: TAG }).state, 'building');
  assert.equal(classifyHelperWorkflowRuns([run()], { tag: TAG }).state, 'published');
  assert.equal(classifyHelperWorkflowRuns([run({ conclusion: 'failure' })], { tag: TAG }).state, 'failed');
  assert.equal(classifyHelperWorkflowRuns([run()], { tag: TAG }).url, 'https://example/run/1');
});

test('the attach step reads fields emitted by the release manifest contract', () => {
  const workflow = read('../.github/workflows/linux-helper.yml');
  const attachStep = workflow.slice(workflow.indexOf('          manifest_version='));
  const jqFields = [...attachStep.matchAll(/jq -r '\.([A-Za-z][A-Za-z0-9_]*) \/\/ empty/g)].map((match) => match[1]);
  const manifest = buildHelperReleaseManifest({
    version: VERSION,
    archiveBytes: 1,
    archiveSha256: 'a'.repeat(64),
    packageManifest: {
      applicationVersion: VERSION,
      protocolRange: '^1.0.0',
      supportedDistros: ['ubuntu-22.04'],
      requiredRuntimePackages: [],
      runtimePackagesByDistro: {},
      files: [],
    },
    releaseTag: TAG,
  });

  assert.deepEqual(jqFields, ['applicationVersion', 'releaseTag']);
  for (const field of jqFields) {
    assert.ok(Object.hasOwn(manifest, field), `release manifest is missing workflow field .${field}`);
  }
});

test('another version\'s run never colours this one, and a live retry wins', () => {
  const other = run({ displayTitle: 'Linux helper v2.163.39', conclusion: 'failure', createdAt: '2026-09-09T00:00:00Z' });
  assert.equal(classifyHelperWorkflowRuns([other], { tag: TAG }).state, 'none');
  const retry = run({ status: 'in_progress', conclusion: null, createdAt: '2026-09-07T00:00:00Z', url: 'https://example/run/2' });
  const finished = run({ conclusion: 'failure', createdAt: '2026-09-08T12:00:00Z' });
  const verdict = classifyHelperWorkflowRuns([finished, retry], { tag: TAG });
  assert.equal(verdict.state, 'building');
  assert.equal(verdict.url, 'https://example/run/2');
});

test('historical tag-ref helper runs remain visible', () => {
  const historical = run({ displayTitle: 'Linux helper', headBranch: TAG });
  assert.equal(classifyHelperWorkflowRuns([historical], { tag: TAG }).state, 'published');
});

test('a release is complete only when the Windows installer and this version\'s helper are both attached', () => {
  const complete = judgeReleaseAssets({ version: VERSION, assetNames: [...WINDOWS, NAMES.archive, NAMES.manifest] });
  assert.equal(complete.complete, true);
  assert.equal(complete.helperComplete, true);
  assert.equal(complete.refusal, null);

  const helperOnly = judgeReleaseAssets({ version: VERSION, assetNames: [NAMES.archive, NAMES.manifest] });
  assert.equal(helperOnly.complete, false);
  assert.equal(helperOnly.windowsComplete, false);
  assert.ok(helperOnly.missing.includes(WINDOWS[0]));

  const windowsOnly = judgeReleaseAssets({ version: VERSION, assetNames: WINDOWS });
  assert.equal(windowsOnly.complete, false);
  assert.equal(windowsOnly.helperComplete, false);
  assert.equal(windowsOnly.refusal, null, 'a helper that has not arrived yet is not a refusal');
  assert.ok(windowsOnly.missing.includes(NAMES.archive));
});

test('a helper for another version is refused by name', () => {
  const foreign = helperAssetNames('2.163.39');
  const verdict = judgeReleaseAssets({ version: VERSION, assetNames: [...WINDOWS, foreign.archive, foreign.manifest] });
  assert.equal(verdict.complete, false);
  assert.equal(verdict.refusal.code, 'helper_asset_version_mismatch');
  assert.match(verdict.refusal.message, /2\.163\.39/);
  assert.match(verdict.refusal.message, /2\.163\.40/);
});

test('half a helper pair is refused rather than counted', () => {
  const verdict = judgeReleaseAssets({ version: VERSION, assetNames: [...WINDOWS, NAMES.archive] });
  assert.equal(verdict.refusal.code, 'helper_asset_pair_incomplete');
  assert.match(verdict.refusal.message, /manifest\.json/);
  assert.equal(verdict.complete, false);
});

test('the panel names the helper state and carries the log link', () => {
  const attached = describeHelperState({ version: VERSION, tag: TAG, assetNames: [...WINDOWS, NAMES.archive, NAMES.manifest] });
  assert.equal(attached.state, 'published');
  assert.equal(attached.pass, true);

  const local = describeHelperState({ version: VERSION, tag: TAG, assetNames: WINDOWS, hasLocalAssets: true });
  assert.equal(local.state, 'local');
  assert.match(local.reason, /staged/);

  const building = describeHelperState({ version: VERSION, tag: TAG, assetNames: WINDOWS, runs: [run({ status: 'in_progress', conclusion: null })] });
  assert.equal(building.state, 'building');
  assert.equal(building.url, 'https://example/run/1');

  const failed = describeHelperState({ version: VERSION, tag: TAG, assetNames: WINDOWS, runs: [run({ conclusion: 'failure' })] });
  assert.equal(failed.state, 'failed');
  assert.equal(failed.url, 'https://example/run/1');

  const none = describeHelperState({ version: VERSION, tag: TAG, assetNames: WINDOWS, runs: [] });
  assert.equal(none.state, 'none');
  assert.match(none.reason, new RegExp(HELPER_WORKFLOW_FILE.replace('.', '\\.')));

  // Never blocking: a Windows release is not held up by the helper.
  for (const check of [attached, local, building, failed, none]) {
    assert.equal(check.key, 'linux-helper');
    assert.equal(check.blocking, false);
  }
});

test('the CI job runs the one packaging program on the glibc floor', () => {
  const workflow = read('../.github/workflows/linux-helper.yml');
  assert.match(workflow, /runs-on: ubuntu-22\.04/);
  assert.match(workflow, /node-version: '20\.18\.3'/);
  assert.match(workflow, /package-release-asset\.mjs \\\n\s+--in-distro/);
  // No second builder, no second contract, no second upload discipline.
  assert.doesNotMatch(workflow, /electron-rebuild/);
  assert.doesNotMatch(workflow, /node \S*build-artifact\.mjs/);
  assert.doesNotMatch(workflow, /--clobber/);
  // The helper is only attached from a separate job after trusted-workflow,
  // annotated-tag, protected-branch, and reachable-tag binding;
  // candidate build code never shares a process boundary with the PAT.
  assert.match(workflow, /does not carry Orbit \$package_version/);
  assert.match(workflow, /WORKFLOW_REF.*github\.ref/);
  assert.match(workflow, /refs\/heads\/master/);
  assert.match(workflow, /requires an annotated release tag/);
  assert.match(workflow, /compare\/\$resolved_sha\.\.\.master/);
  assert.doesNotMatch(workflow, /ci-full-suite\/\$resolved_sha/);
  assert.match(workflow, /publish:[\s\S]*ORBIT_RELEASES_TOKEN/);
  assert.doesNotMatch(workflow.slice(workflow.indexOf('  package:'), workflow.indexOf('  publish:')), /ORBIT_RELEASES_TOKEN/);
  assert.match(workflow, /gh release download "\$TAG" --repo "\$REPO" --pattern "\$file" --dir existing-assets/);
  assert.match(workflow, /cmp -s "dist\/\$file" "existing-assets\/\$file"/);
});

test('the packaging script writes the release manifest itself, so any Linux host can finish the job', () => {
  const source = read('../scripts/wsl-node/package-release-asset.mjs');
  assert.match(source, /--built-on/);
  assert.match(source, /buildHelperReleaseManifest\(\{/);
  // Still one contract and one verifier.
  assert.match(source, /from '\.\/package-contract\.mjs'/);
  assert.match(source, /verify-package\.py/);
  assert.match(source, /build_host_glibc_floor/);
  // The manual WSL path stays, documented as the fallback.
  assert.match(source, /MANUAL FALLBACK/);
  assert.match(source, /build_distro_missing/);
});

test('publishing refuses a mismatched helper and starts the CI job when none is local', () => {
  const source = read('../scripts/publish-release.mjs');
  assert.match(source, /judgeReleaseAssets/);
  assert.match(source, /throw new Error\(`\$\{verdict\.refusal\.code\}/);
  assert.match(source, /startHelperBuild\(tag, version\)/);
  assert.match(source, /'workflow', 'run', HELPER_WORKFLOW_FILE/);
  assert.match(source, /'--ref', 'master'/);
  assert.match(source, /`tag=\$\{tag\}`/);
  assert.match(source, /release \$\{tag\} is complete/);
});
