// Prompt #7173 — a shipped mobile source change must publish a fresh PWA bundle.
//
// The production failure this pins down: orbit-mobile/src carried #7109 and
// #7121, orbit-mobile/dist still held a bundle compiled before them,
// /mobile/build.json named revision 964dc3c1 as if that settled it, and every
// surface agreed the phone was current. Three separate checks were each looking
// at a proxy — "did the run also touch dist", "does build.json exist", "does the
// running buildId equal the deployed buildId" — and none of them at whether the
// served JavaScript was compiled from the source that is actually integrated.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  bundlePairKey,
  bundlePairsTouchedBySource,
  bundleRecoveryAction,
  combineBundleFreshness,
  DEFAULT_BUILT_BUNDLE_PAIRS,
} from '../src/bundle-freshness.js';
import { bundleIdentityAtRevision, bundleIdentityInWorkingTree } from '../src/bundle-freshness-evidence.js';
import { listBundleRebuildRequests, rebuildRequestId, reconcileBundleRebuilds } from '../src/bundle-rebuild-reconciler.js';
import {
  classifyBundleFreshness,
  fingerprintFromLsTree,
  fingerprintSourceDir,
  gitBlobSha1,
  SOURCE_IDENTITY_ALGORITHM,
} from '../src/source-bundle-identity.js';
import { needsRebuildReason } from '../src/terminal-reason.js';

const MOBILE_PAIR = DEFAULT_BUILT_BUNDLE_PAIRS[0];
const PAIR_KEY = bundlePairKey(MOBILE_PAIR);

function tempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-bundle-freshness-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'user.email', 'test@orbit.invalid');
  git('config', 'user.name', 'Orbit Tests');
  git('config', 'commit.gpgsign', 'false');
  mkdirSync(join(dir, 'orbit-mobile', 'src', 'components'), { recursive: true });
  mkdirSync(join(dir, 'orbit-mobile', 'dist', 'assets'), { recursive: true });
  return { dir, git };
}

function writeSource(dir, name, body) {
  writeFileSync(join(dir, 'orbit-mobile', 'src', name), body, 'utf8');
}

function writeBundle(dir, { sourceFingerprint, buildId = 'test-build', revision = 'deadbeef' }) {
  writeFileSync(join(dir, 'orbit-mobile', 'dist', 'assets', 'index-Test.js'), '// bundle\n', 'utf8');
  writeFileSync(join(dir, 'orbit-mobile', 'dist', 'build.json'), JSON.stringify({
    buildId,
    version: '1.0.0',
    buildTime: '2026-09-05T00:00:00.000Z',
    revision,
    prompt: null,
    ...(sourceFingerprint === undefined ? {} : { sourceFingerprint, sourceFingerprintAlgorithm: SOURCE_IDENTITY_ALGORITHM }),
  }), 'utf8');
}

// A runGit shaped like git-executor's worker transport, so the evidence module
// is exercised through its real interface without spawning a worker.
function syncRunGit(_cwdIgnored) {
  return async (cwd, args) => {
    try {
      const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return { status: 0, stdout, stderr: '' };
    } catch (error) {
      return { status: error.status ?? 1, stdout: '', stderr: String(error.stderr || error.message) };
    }
  };
}

test('the same source identity is obtained from a working tree and from a commit', () => {
  const { dir, git } = tempRepo();
  try {
    // CRLF on purpose: this repo checks .tsx out with CRLF on Windows and stores
    // LF blobs. If the two sides disagreed on normalization every Windows build
    // would report itself stale the moment it was committed.
    writeSource(dir, 'App.tsx', 'export const App = () => null\r\nexport default App\r\n');
    writeSource(dir, join('components', 'Card.tsx'), 'export const Card = () => null\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'source');

    const fromDisk = fingerprintSourceDir(join(dir, 'orbit-mobile', 'src'));
    const lsTree = git('ls-tree', '-r', 'HEAD', '--', 'orbit-mobile/src');
    const fromCommit = fingerprintFromLsTree(lsTree, 'orbit-mobile/src');

    assert.equal(fromDisk.available, true);
    assert.equal(fromCommit.available, true);
    assert.equal(fromDisk.fileCount, 2);
    assert.equal(fromDisk.fingerprint, fromCommit.fingerprint);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gitBlobSha1 reproduces the object id git itself stores', () => {
  const { dir, git } = tempRepo();
  try {
    writeSource(dir, 'App.tsx', 'const value = 1\n');
    const expected = git('hash-object', 'orbit-mobile/src/App.tsx').trim();
    assert.equal(gitBlobSha1(readFileSync(join(dir, 'orbit-mobile', 'src', 'App.tsx'))), expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classifyBundleFreshness names the production failure instead of allowing it', () => {
  const fresh = classifyBundleFreshness({
    manifest: { sourceFingerprint: 'aa', sourceFingerprintAlgorithm: SOURCE_IDENTITY_ALGORITHM },
    sourceFingerprint: 'aa',
  });
  assert.equal(fresh.status, 'fresh');

  const behind = classifyBundleFreshness({
    manifest: { sourceFingerprint: 'aa', sourceFingerprintAlgorithm: SOURCE_IDENTITY_ALGORITHM },
    sourceFingerprint: 'bb',
  });
  assert.equal(behind.status, 'stale');
  assert.equal(behind.reason, 'bundle-built-from-older-source');

  // The exact shape of the shipped bundle: a manifest with a revision and a
  // buildId and no source identity at all. It cannot be proven current, so it is
  // stale — never "unknown", which is how it stayed shipped.
  const legacy = classifyBundleFreshness({
    manifest: { buildId: '1.0.0:964dc3c1:2026-09-04T09:15:55.288Z', revision: '964dc3c1' },
    sourceFingerprint: 'bb',
  });
  assert.equal(legacy.status, 'stale');
  assert.equal(legacy.reason, 'bundle-predates-source-identity');

  assert.equal(classifyBundleFreshness({ manifest: null, sourceFingerprint: 'bb' }).status, 'stale');
  assert.equal(classifyBundleFreshness({ sourceAvailable: false, sourceReason: 'source-dir-missing' }).status, 'unknown');
});

test('bundle identity is readable from a commit, with no working tree involved', async () => {
  const { dir, git } = tempRepo();
  try {
    writeSource(dir, 'App.tsx', 'export const App = () => null\n');
    const fingerprint = fingerprintSourceDir(join(dir, 'orbit-mobile', 'src')).fingerprint;
    writeBundle(dir, { sourceFingerprint: fingerprint });
    git('add', '-A');
    git('commit', '-q', '-m', 'source and matching bundle');
    const matched = git('rev-parse', 'HEAD').trim();

    // Now edit the source and commit WITHOUT rebuilding — the exact shape of a
    // "shipped" mobile change that never reaches the phone.
    writeSource(dir, 'App.tsx', 'export const App = () => "changed"\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'source only');
    const drifted = git('rev-parse', 'HEAD').trim();

    const runGit = syncRunGit();
    const fresh = await bundleIdentityAtRevision({ repoRoot: dir, revision: matched, pair: MOBILE_PAIR, runGit });
    const stale = await bundleIdentityAtRevision({ repoRoot: dir, revision: drifted, pair: MOBILE_PAIR, runGit });

    assert.equal(fresh.status, 'fresh');
    assert.equal(fresh.origin, 'commit');
    assert.equal(stale.status, 'stale');
    assert.equal(stale.reason, 'bundle-built-from-older-source');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a dist committed from source the run then kept editing is still caught', () => {
  // The case the changed-file heuristic can never see: the run DID touch dist,
  // so "did you rebuild?" answers yes, while the bundle holds older source.
  const identities = new Map([[PAIR_KEY, { status: 'stale', reason: 'bundle-built-from-older-source', manifestFingerprint: 'old', sourceFingerprint: 'new' }]]);
  const result = combineBundleFreshness({
    changedFiles: ['orbit-mobile/src/App.tsx', 'orbit-mobile/dist/assets/index-Xy.js', 'orbit-mobile/dist/build.json'],
    identities,
  });
  assert.equal(result.stale, true);
  assert.equal(result.identityChecked, true);
  assert.equal(result.bundles[0].freshnessReason, 'bundle-built-from-older-source');
});

test('a verified-fresh bundle ships even when the run committed no dist bytes', () => {
  // A rebuild that produced byte-identical output is a correct ship. The old
  // heuristic would have called it stale.
  const identities = new Map([[PAIR_KEY, { status: 'fresh', reason: 'bundle-matches-source', manifestFingerprint: 'same', sourceFingerprint: 'same' }]]);
  const result = combineBundleFreshness({ changedFiles: ['orbit-mobile/src/App.tsx'], identities });
  assert.equal(result.stale, false);
  assert.equal(result.verifiedFresh.length, 1);
});

test('without identity evidence the pre-#7173 changed-file heuristic still applies', () => {
  assert.equal(combineBundleFreshness({ changedFiles: ['orbit-mobile/src/App.tsx'] }).stale, true);
  assert.equal(combineBundleFreshness({
    changedFiles: ['orbit-mobile/src/App.tsx', 'orbit-mobile/dist/assets/index-Xy.js'],
  }).stale, false);
});

test('a desktop-only change never asks for a mobile build', () => {
  assert.deepEqual(bundlePairsTouchedBySource({ changedFiles: ['src/server.js', 'src/dashboard.html'] }), []);
  const identities = new Map([[PAIR_KEY, { status: 'stale', reason: 'bundle-built-from-older-source' }]]);
  const result = combineBundleFreshness({ changedFiles: ['src/server.js', 'src/dashboard.html'], identities });
  assert.equal(result.stale, false);
  assert.equal(result.bundles.length, 0);
});

test('NEEDS_REBUILD carries one concrete recovery action', () => {
  const { bundles } = combineBundleFreshness({ changedFiles: ['orbit-mobile/src/App.tsx'] });
  const reason = needsRebuildReason({ bundles, commit: 'abc1234def' });
  assert.equal(reason.state, 'NEEDS_REBUILD');
  assert.equal(reason.nextStep, 'Run `npm run build` in orbit-mobile/ and commit orbit-mobile/dist.');
  assert.equal(reason.evidence.recovery.command, 'cd orbit-mobile && npm run build');
  assert.equal(reason.evidence.commit, 'abc1234def');
  assert.equal(bundleRecoveryAction(MOBILE_PAIR).buildDir, 'orbit-mobile');
});

test('reconciliation exposes exactly one idempotent rebuild for integrated stale source', () => {
  const { dir } = tempRepo();
  const storePath = join(dir, 'requests.json');
  try {
    writeSource(dir, 'App.tsx', 'export const App = () => null\n');
    writeBundle(dir, { sourceFingerprint: 'built-from-something-else' });

    const first = reconcileBundleRebuilds({ repoRoot: dir, projectSlug: 'orbit', storePath });
    assert.equal(first.pending.length, 1);
    const request = first.pending[0];
    assert.equal(request.distDir, 'orbit-mobile/dist');
    assert.equal(request.command, 'cd orbit-mobile && npm run build');
    assert.equal(request.reason, 'bundle-built-from-older-source');

    // A second reconciler over the same drift — another sweep, another node, a
    // recovered run — converges on the SAME request rather than adding one.
    const second = reconcileBundleRebuilds({ repoRoot: dir, projectSlug: 'orbit', storePath });
    assert.equal(second.pending.length, 1);
    assert.equal(second.pending[0].id, request.id);
    assert.equal(second.pending[0].detectedAt, request.detectedAt);
    assert.equal(listBundleRebuildRequests({ storePath }).length, 1);

    // The id is a function of the content that needs building, so it is the same
    // value on every machine that observes the same drift.
    assert.equal(request.id, rebuildRequestId({
      projectSlug: 'orbit',
      pair: MOBILE_PAIR,
      sourceFingerprint: fingerprintSourceDir(join(dir, 'orbit-mobile', 'src')).fingerprint,
    }));

    // Publishing a matching bundle closes the request; nothing else has to.
    writeBundle(dir, { sourceFingerprint: fingerprintSourceDir(join(dir, 'orbit-mobile', 'src')).fingerprint });
    const third = reconcileBundleRebuilds({ repoRoot: dir, projectSlug: 'orbit', storePath });
    assert.equal(third.pending.length, 0);
    assert.equal(third.satisfied.length, 1);
    assert.equal(listBundleRebuildRequests({ storePath }).length, 0);

    // Idempotent when there is nothing to do.
    assert.equal(reconcileBundleRebuilds({ repoRoot: dir, projectSlug: 'orbit', storePath }).pending.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconciliation holds no request open on a bundle it cannot judge', () => {
  const { dir } = tempRepo();
  const storePath = join(dir, 'requests.json');
  try {
    rmSync(join(dir, 'orbit-mobile', 'src'), { recursive: true, force: true });
    const result = reconcileBundleRebuilds({ repoRoot: dir, projectSlug: 'orbit', storePath });
    assert.equal(result.pending.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the working-tree checker reads the identity the server would serve', () => {
  const { dir } = tempRepo();
  try {
    writeSource(dir, 'App.tsx', 'export const App = () => null\n');
    const fingerprint = fingerprintSourceDir(join(dir, 'orbit-mobile', 'src')).fingerprint;
    writeBundle(dir, { sourceFingerprint: fingerprint, buildId: 'served' });
    const identity = bundleIdentityInWorkingTree({ repoRoot: dir, pair: MOBILE_PAIR });
    assert.equal(identity.status, 'fresh');
    assert.equal(identity.buildId, 'served');
    assert.equal(identity.origin, 'working-tree');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
