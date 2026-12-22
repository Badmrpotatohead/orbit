// ── Where a bundle's freshness evidence comes from (#7173) ──────────────────
// `source-bundle-identity.js` knows how to turn content into an identity and how
// to compare two of them. This module is the only place that goes and gets them:
// from a commit (git, authoritative, needs no working tree) or from a checkout
// (filesystem, what the Orbit server is actually serving right now).
//
// Both forms are deliberately available. Finalization must judge a run by what it
// COMMITTED, which survives slot recycling; the server and the reconciler must
// judge by what is CHECKED OUT, because that is what the phone downloads.

import { join } from 'node:path';

import {
  bundlePairKey,
  resolveBuiltBundlePairs,
} from './bundle-freshness.js';
import { runGitInWorker } from './git-executor.js';
import {
  BUILD_MANIFEST_FILENAME,
  classifyBundleFreshness,
  fingerprintFromLsTree,
  fingerprintSourceDir,
  parseBuildManifest,
  readBuildManifestFromDir,
} from './source-bundle-identity.js';

const GIT_TIMEOUT_MS = 15_000;
const REVISION_RE = /^[A-Za-z0-9._/\-^~]{1,120}$/;

function isUsableRevision(revision) {
  const value = String(revision || '').trim();
  return Boolean(value) && REVISION_RE.test(value);
}

/**
 * Freshness of one bundle pair AS COMMITTED at `revision`. Returns null when git
 * cannot answer, which callers must read as "no evidence" and never as "fresh".
 */
export async function bundleIdentityAtRevision({ repoRoot, revision, pair, runGit = runGitInWorker, timeout = GIT_TIMEOUT_MS } = {}) {
  if (!repoRoot || !pair?.srcDir || !pair?.distDir || !isUsableRevision(revision)) return null;
  const rev = String(revision).trim();
  let sourceResult;
  try {
    sourceResult = await runGit(repoRoot, ['ls-tree', '-r', rev, '--', pair.srcDir], {
      encoding: 'utf8',
      timeout,
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
  } catch {
    return null;
  }
  if (sourceResult?.status !== 0) return null;
  const source = fingerprintFromLsTree(sourceResult.stdout || '', pair.srcDir);

  let manifest = null;
  try {
    const manifestResult = await runGit(repoRoot, ['show', `${rev}:${pair.distDir}/${BUILD_MANIFEST_FILENAME}`], {
      encoding: 'utf8',
      timeout,
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
    // A non-zero status here is the real, meaningful answer "the served bundle
    // has no build identity at this revision" — not a transport failure.
    manifest = manifestResult?.status === 0 ? parseBuildManifest(manifestResult.stdout) : null;
  } catch {
    manifest = null;
  }

  return {
    ...classifyBundleFreshness({
      manifest,
      sourceFingerprint: source.fingerprint,
      sourceAvailable: source.available,
      sourceReason: source.reason,
    }),
    revision: rev,
    origin: 'commit',
    sourceFileCount: source.fileCount,
  };
}

/**
 * Freshness of one bundle pair AS CHECKED OUT under `repoRoot` — the bytes the
 * Orbit server hands to the phone. Synchronous filesystem reads only.
 */
export function bundleIdentityInWorkingTree({ repoRoot, pair } = {}) {
  if (!repoRoot || !pair?.srcDir || !pair?.distDir) return null;
  const source = fingerprintSourceDir(join(repoRoot, ...pair.srcDir.split('/')));
  const manifest = readBuildManifestFromDir(join(repoRoot, ...pair.distDir.split('/')));
  return {
    ...classifyBundleFreshness({
      manifest,
      sourceFingerprint: source.fingerprint,
      sourceAvailable: source.available,
      sourceReason: source.reason,
    }),
    revision: null,
    origin: 'working-tree',
    sourceFileCount: source.fileCount,
  };
}

/**
 * Identity evidence for every configured bundle pair, keyed by `bundlePairKey`
 * so `combineBundleFreshness` can consume it directly.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot
 * @param {string|null} [opts.revision] commit to judge; omit for the working tree
 * @param {object|null} [opts.projectMeta]
 * @param {Array|null} [opts.pairs]
 * @returns {Promise<Map<string, object>>}
 */
export async function collectBundleIdentities({ repoRoot, revision = null, projectMeta = null, pairs = null, runGit = runGitInWorker } = {}) {
  const identities = new Map();
  if (!repoRoot) return identities;
  const effectivePairs = Array.isArray(pairs) ? pairs : resolveBuiltBundlePairs(projectMeta);
  for (const pair of effectivePairs) {
    const identity = revision
      ? await bundleIdentityAtRevision({ repoRoot, revision, pair, runGit })
      : bundleIdentityInWorkingTree({ repoRoot, pair });
    if (identity) identities.set(bundlePairKey(pair), { ...identity, pair });
  }
  return identities;
}
