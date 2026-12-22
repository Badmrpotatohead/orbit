// ── Rebuild reconciliation for an already-integrated source change (#7173) ──
// The finalization gate can only speak for a run it finalizes. Source reaches
// canonical by other routes too — a settlement that finds the commits already
// reachable, a recovered run adopted after its slot died, a hand merge from
// another node. In every one of those the mobile source lands and no finalizer
// ever asks whether the served bundle followed it. That is the shape of the
// production failure: #7109 and #7121 were integrated, nothing was left to
// finalize, and index-B9ycGQnH.js stayed on the phone.
//
// This reconciler asks the question about the CHECKOUT rather than about a run:
// does the committed source under each bundle pair still match the identity its
// served bundle recorded? When it does not, exactly one rebuild request exists.
//
// "Exactly one" is structural, not locked. A request's id is derived from the
// project, the bundle pair, and the source fingerprint that needs building, so
// two reconcilers (two sweeps, two nodes, a sweep racing an operator) that see
// the same drift compute the same id and write the same record. There is no
// counter to double-increment and no queue to double-append: a competing
// rebuild is not prevented, it is unrepresentable.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

import { bundlePairKey, bundleRecoveryAction, resolveBuiltBundlePairs } from './bundle-freshness.js';
import { bundleIdentityInWorkingTree } from './bundle-freshness-evidence.js';
import { mobileRebuildRequestsPath } from './paths.js';
import { FRESHNESS_STATUS, describeFreshnessReason } from './source-bundle-identity.js';

export const REBUILD_REQUEST_STATUS = Object.freeze({
  PENDING: 'pending',
  SATISFIED: 'satisfied',
});

function requestKey(projectSlug, pair) {
  return `${String(projectSlug || 'unknown')}::${bundlePairKey(pair)}`;
}

/**
 * Deterministic id for "this pair needs a build of this exact source". Two
 * reconcilers observing the same drift produce the same id, which is what makes
 * a duplicate rebuild impossible rather than merely unlikely.
 */
export function rebuildRequestId({ projectSlug, pair, sourceFingerprint }) {
  return createHash('sha256')
    .update(`${requestKey(projectSlug, pair)}::${String(sourceFingerprint || '')}`, 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function readStore(storePath) {
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.requests && typeof parsed.requests === 'object'
      ? parsed
      : { version: 1, requests: {} };
  } catch {
    return { version: 1, requests: {} };
  }
}

function writeStore(storePath, store) {
  const dir = dirname(storePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const temp = `${storePath}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(store, null, 2), 'utf8');
  renameSync(temp, storePath);
}

/**
 * Reconcile one checkout's served bundles against their committed source.
 *
 * Pure with respect to the repository — it builds nothing and commits nothing.
 * It records the single outstanding rebuild so the dashboard, the phone, and a
 * follow-up prompt all read one request instead of each inventing their own.
 *
 * @param {object} opts
 * @param {string} opts.repoRoot          checkout to judge (the served one)
 * @param {string} [opts.projectSlug]
 * @param {object|null} [opts.projectMeta]
 * @param {string} [opts.storePath]
 * @param {Function} [opts.identityFor]   injectable for tests
 * @param {() => number} [opts.now]
 * @returns {{ checked:number, pending:Array, satisfied:Array, requests:Array }}
 */
export function reconcileBundleRebuilds({
  repoRoot,
  projectSlug = 'orbit',
  projectMeta = null,
  storePath = mobileRebuildRequestsPath,
  identityFor = bundleIdentityInWorkingTree,
  now = () => Date.now(),
} = {}) {
  const pairs = resolveBuiltBundlePairs(projectMeta);
  const store = readStore(storePath);
  const pending = [];
  const satisfied = [];
  let checked = 0;
  let mutated = false;

  for (const pair of pairs) {
    const identity = identityFor({ repoRoot, pair });
    if (!identity) continue;
    checked += 1;
    const key = requestKey(projectSlug, pair);
    const existing = store.requests[key] || null;

    if (identity.status !== FRESHNESS_STATUS.STALE) {
      // Fresh or unverifiable: never hold a request open on a bundle we cannot
      // prove is behind. Clearing is idempotent — a second reconciler finds it
      // already gone and changes nothing.
      if (existing) {
        satisfied.push({ ...existing, status: REBUILD_REQUEST_STATUS.SATISFIED, satisfiedAt: new Date(now()).toISOString() });
        delete store.requests[key];
        mutated = true;
      }
      continue;
    }

    const recovery = bundleRecoveryAction(pair);
    const id = rebuildRequestId({ projectSlug, pair, sourceFingerprint: identity.sourceFingerprint });
    const record = {
      id,
      projectSlug,
      key,
      label: pair.label,
      srcDir: pair.srcDir,
      distDir: pair.distDir,
      buildDir: pair.buildDir,
      buildCommand: pair.buildCommand,
      command: recovery.command,
      instruction: recovery.instruction,
      reason: identity.reason,
      detail: describeFreshnessReason(identity.reason),
      sourceFingerprint: identity.sourceFingerprint,
      bundleFingerprint: identity.manifestFingerprint,
      bundleBuildId: identity.buildId,
      bundleRevision: identity.manifestRevision,
      status: REBUILD_REQUEST_STATUS.PENDING,
      // The first observation of THIS source is the request's birth. A later
      // sweep of the same drift must not restamp it, or "one request" degrades
      // into a stream of look-alike requests.
      detectedAt: existing?.id === id ? existing.detectedAt : new Date(now()).toISOString(),
      observedAt: new Date(now()).toISOString(),
    };
    if (!existing || existing.id !== id || existing.reason !== record.reason) {
      store.requests[key] = record;
      mutated = true;
    } else {
      store.requests[key] = { ...existing, observedAt: record.observedAt };
      mutated = true;
    }
    pending.push(store.requests[key]);
  }

  if (mutated) {
    try { writeStore(storePath, store); } catch { /* the request is advisory; a read-only home dir must not break a sweep */ }
  }
  return { checked, pending, satisfied, requests: Object.values(store.requests) };
}

/** Every outstanding rebuild request, for the dashboard and the freshness route. */
export function listBundleRebuildRequests({ storePath = mobileRebuildRequestsPath, projectSlug = null } = {}) {
  const store = readStore(storePath);
  const all = Object.values(store.requests);
  return projectSlug ? all.filter((request) => request.projectSlug === projectSlug) : all;
}
