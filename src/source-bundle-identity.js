// ── Source → bundle identity (#7173) ───────────────────────────────────────
// `orbit-mobile/dist/` is a git-tracked, SERVED build of `orbit-mobile/src/`.
// Before this module the only tie between the two was "did the run also touch
// dist?" (see bundle-freshness.js) and a `revision` field in build.json that
// recorded whatever `git rev-parse HEAD` said at build time — i.e. the revision
// BEFORE the run's own commit existed. Both are proxies, and both failed in
// production: index-B9ycGQnH.js was served for days while #7109 and #7121 sat in
// source, and /mobile/build.json still named 964dc3c1 as if that were the truth.
//
// This module replaces the proxy with a content identity. A source tree is
// fingerprinted as the sha256 of its sorted `<relpath> <git-blob-sha1>` lines.
// Git blob ids are the unit deliberately: the same value is obtainable from a
// working tree (hash the file the way git would) and from any commit
// (`git ls-tree -r`), so a build stamped on one machine is verifiable from a bare
// commit on another. Text content is LF-normalized first because this repo
// checks `.tsx` out with CRLF on Windows while storing LF blobs.
//
// Nothing here talks to git or to the queue. Callers supply either a directory
// (build time, finalization inside a worktree) or `git ls-tree` output
// (finalization and reconciliation against a commit).

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Bump when the digest inputs change so an old manifest reads as unverifiable
// rather than silently comparing across algorithms.
export const SOURCE_IDENTITY_ALGORITHM = 'orbit-src-blob-sha1/sha256-v1';

export const BUILD_MANIFEST_FILENAME = 'build.json';

// Directories that can never be part of a source identity even if they appear
// under a source root (a stray install, an editor cache).
const ALWAYS_SKIPPED_DIRS = new Set(['node_modules', '.git']);

const NUL_SCAN_BYTES = 8000;

/** True when a buffer looks binary by git's own heuristic (a NUL byte early on). */
export function looksBinary(buffer) {
  if (!buffer || typeof buffer.indexOf !== 'function') return false;
  const window = buffer.length > NUL_SCAN_BYTES ? buffer.subarray(0, NUL_SCAN_BYTES) : buffer;
  return window.indexOf(0) !== -1;
}

/**
 * Normalize a working-tree buffer the way git normalizes a text blob on commit
 * (CRLF → LF). Binary content is returned untouched.
 */
export function normalizeForGitBlob(buffer) {
  if (!Buffer.isBuffer(buffer)) return Buffer.alloc(0);
  if (looksBinary(buffer)) return buffer;
  if (buffer.indexOf(0x0d) === -1) return buffer;
  return Buffer.from(buffer.toString('binary').replace(/\r\n/g, '\n'), 'binary');
}

/** The git object id git would store for this content. */
export function gitBlobSha1(buffer) {
  const content = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  return createHash('sha1')
    .update(`blob ${content.length}\0`, 'utf8')
    .update(content)
    .digest('hex');
}

function normalizeRelPath(value) {
  return String(value || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

/**
 * Fold `[{ path, blob }]` into one fingerprint. Sorted by path so directory
 * traversal order, platform, and git output order are all irrelevant. Pure.
 *
 * @param {Array<{path:string, blob:string}>} entries
 * @returns {{ fingerprint:(string|null), fileCount:number, algorithm:string }}
 */
export function fingerprintFromBlobEntries(entries) {
  const rows = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({ path: normalizeRelPath(entry?.path), blob: String(entry?.blob || '').trim().toLowerCase() }))
    .filter((entry) => entry.path && /^[0-9a-f]{40}$/.test(entry.blob))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!rows.length) return { fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM };
  const digest = createHash('sha256');
  for (const row of rows) digest.update(`${row.path} ${row.blob}\n`, 'utf8');
  return { fingerprint: digest.digest('hex'), fileCount: rows.length, algorithm: SOURCE_IDENTITY_ALGORITHM };
}

function walkSourceFiles(absDir, prefix, out, budget) {
  let names;
  try {
    names = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of names.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (out.length >= budget.max) return;
    const name = entry.name;
    if (entry.isDirectory()) {
      if (ALWAYS_SKIPPED_DIRS.has(name) || name.startsWith('.')) continue;
      walkSourceFiles(join(absDir, name), prefix ? `${prefix}/${name}` : name, out, budget);
      continue;
    }
    if (!entry.isFile()) {
      // Follow nothing exotic: a symlink or device node under a source root is
      // not build input we can identify deterministically.
      try {
        if (!statSync(join(absDir, name)).isFile()) continue;
      } catch { continue; }
    }
    out.push({ abs: join(absDir, name), path: prefix ? `${prefix}/${name}` : name });
  }
}

/**
 * Fingerprint a source directory from the filesystem. Used at build time (the
 * bundle stamps what it actually compiled) and by any checker that has a
 * working tree.
 *
 * @param {string} absSrcDir
 * @param {{ maxFiles?:number, readFile?:Function }} [opts]
 * @returns {{ available:boolean, fingerprint:(string|null), fileCount:number, algorithm:string, reason:(string|null) }}
 */
export function fingerprintSourceDir(absSrcDir, { maxFiles = 20_000, readFile = readFileSync } = {}) {
  const base = String(absSrcDir || '');
  if (!base) return { available: false, fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'no-source-dir' };
  let stat = null;
  try { stat = statSync(base); } catch { stat = null; }
  if (!stat?.isDirectory()) {
    return { available: false, fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'source-dir-missing' };
  }
  const files = [];
  walkSourceFiles(base, '', files, { max: maxFiles });
  if (files.length >= maxFiles) {
    return { available: false, fingerprint: null, fileCount: files.length, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'source-tree-too-large' };
  }
  const entries = [];
  for (const file of files) {
    let buffer;
    try { buffer = readFile(file.abs); } catch { return { available: false, fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'source-read-failed' }; }
    entries.push({ path: file.path, blob: gitBlobSha1(normalizeForGitBlob(Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8'))) });
  }
  const folded = fingerprintFromBlobEntries(entries);
  if (!folded.fingerprint) {
    return { available: false, fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'source-dir-empty' };
  }
  return { available: true, ...folded, reason: null };
}

/**
 * Fingerprint a source directory from `git ls-tree -r <rev> -- <srcDir>` output.
 * This is the authoritative form for a committed revision: it needs no working
 * tree, so finalization and reconciliation read the same identity the build
 * stamped without depending on a slot that may already have been recycled.
 *
 * @param {string} lsTreeOutput
 * @param {string} srcDir  repo-relative source dir, used to strip the prefix
 * @returns {{ available:boolean, fingerprint:(string|null), fileCount:number, algorithm:string, reason:(string|null) }}
 */
export function fingerprintFromLsTree(lsTreeOutput, srcDir) {
  const prefix = normalizeRelPath(srcDir).replace(/\/+$/, '');
  const entries = [];
  for (const rawLine of String(lsTreeOutput || '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.trim()) continue;
    // `<mode> <type> <object>\t<path>`
    const tab = line.indexOf('\t');
    if (tab === -1) continue;
    const meta = line.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 3) continue;
    const [, type, object] = meta;
    if (type !== 'blob') continue;
    let path = normalizeRelPath(line.slice(tab + 1).replace(/^"(.*)"$/, '$1'));
    if (prefix) {
      if (path === prefix) continue;
      if (!path.startsWith(`${prefix}/`)) continue;
      path = path.slice(prefix.length + 1);
    }
    entries.push({ path, blob: object });
  }
  const folded = fingerprintFromBlobEntries(entries);
  if (!folded.fingerprint) {
    return { available: false, fingerprint: null, fileCount: 0, algorithm: SOURCE_IDENTITY_ALGORITHM, reason: 'source-absent-at-revision' };
  }
  return { available: true, ...folded, reason: null };
}

/** Parse a build manifest body, tolerating an absent or malformed file. */
export function parseBuildManifest(raw) {
  if (raw == null) return null;
  const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Read `<distDir>/build.json` from disk. Returns null when absent or unparseable. */
export function readBuildManifestFromDir(absDistDir, { readFile = readFileSync } = {}) {
  if (!absDistDir) return null;
  try {
    return parseBuildManifest(readFile(join(String(absDistDir), BUILD_MANIFEST_FILENAME)));
  } catch {
    return null;
  }
}

export const FRESHNESS_STATUS = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  UNKNOWN: 'unknown',
});

/**
 * Compare a source fingerprint against what a bundle manifest claims it was
 * built from. Pure — this is the single predicate every surface uses, so the
 * gate, the reconciler, the server endpoint and the phone cannot disagree.
 *
 * `unknown` is reserved for "we could not read one side". A manifest that simply
 * predates the identity contract is STALE, not unknown: an unverifiable bundle
 * is exactly the state that shipped index-B9ycGQnH.js, and calling it unknown is
 * how it stayed shipped.
 *
 * @param {{ manifest:(object|null), sourceFingerprint:(string|null), sourceAvailable?:boolean, sourceReason?:(string|null) }} input
 * @returns {{ status:string, reason:string, manifestFingerprint:(string|null), sourceFingerprint:(string|null), manifestRevision:(string|null), buildId:(string|null) }}
 */
export function classifyBundleFreshness({ manifest = null, sourceFingerprint = null, sourceAvailable = true, sourceReason = null } = {}) {
  const manifestFingerprint = typeof manifest?.sourceFingerprint === 'string' && manifest.sourceFingerprint.trim()
    ? manifest.sourceFingerprint.trim().toLowerCase()
    : null;
  const manifestAlgorithm = typeof manifest?.sourceFingerprintAlgorithm === 'string' ? manifest.sourceFingerprintAlgorithm.trim() : null;
  const base = {
    manifestFingerprint,
    sourceFingerprint: sourceFingerprint ? String(sourceFingerprint).trim().toLowerCase() : null,
    manifestRevision: typeof manifest?.revision === 'string' ? manifest.revision : null,
    buildId: typeof manifest?.buildId === 'string' ? manifest.buildId : null,
  };
  if (!sourceAvailable || !base.sourceFingerprint) {
    return { ...base, status: FRESHNESS_STATUS.UNKNOWN, reason: sourceReason || 'source-identity-unavailable' };
  }
  if (!manifest) return { ...base, status: FRESHNESS_STATUS.STALE, reason: 'bundle-manifest-missing' };
  if (!manifestFingerprint) return { ...base, status: FRESHNESS_STATUS.STALE, reason: 'bundle-predates-source-identity' };
  if (manifestAlgorithm && manifestAlgorithm !== SOURCE_IDENTITY_ALGORITHM) {
    return { ...base, status: FRESHNESS_STATUS.STALE, reason: 'bundle-identity-algorithm-changed' };
  }
  if (manifestFingerprint !== base.sourceFingerprint) {
    return { ...base, status: FRESHNESS_STATUS.STALE, reason: 'bundle-built-from-older-source' };
  }
  return { ...base, status: FRESHNESS_STATUS.FRESH, reason: 'bundle-matches-source' };
}

/** Plain-English sentence for a classification, safe for the phone and the queue row. */
export function describeFreshnessReason(reason) {
  switch (reason) {
    case 'bundle-matches-source': return 'The deployed bundle was built from the integrated app source.';
    case 'bundle-manifest-missing': return 'The served bundle carries no build identity, so it cannot be matched to the app source.';
    case 'bundle-predates-source-identity': return 'The served bundle was built before builds recorded their source identity, so it cannot be proven current.';
    case 'bundle-identity-algorithm-changed': return 'The served bundle records a source identity this release can no longer verify.';
    case 'bundle-built-from-older-source': return 'The served bundle was built from an older revision of the app source.';
    case 'source-absent-at-revision': return 'The app source is not present at this revision.';
    case 'source-dir-missing': return 'The app source directory is not present in this checkout.';
    default: return 'The served bundle could not be matched to the app source.';
  }
}
