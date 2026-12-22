import { spawnSync } from './instrumented-child-process.js';
import { resolvePublicationDestination } from './completion-publication-destination.js';

const HASH_RE = /^[a-f0-9]{7,64}$/i;
const FULL_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export const CANONICAL_PUBLISH_STATES = Object.freeze({
  PUSHED: 'PUSHED',
  COMMITTED_NOT_PUSHED: 'COMMITTED_NOT_PUSHED',
  PUSH_UNKNOWN: 'PUSH_UNKNOWN',
  POLICY_NOT_REQUIRED: 'POLICY_NOT_REQUIRED',
});

function normalizeResult(result) {
  return {
    status: typeof result?.status === 'number' ? result.status : (typeof result?.code === 'number' ? result.code : -1),
    stdout: String(result?.stdout || '').trim(),
    stderr: String(result?.stderr || result?.error?.message || '').trim(),
    timedOut: result?.error?.code === 'ETIMEDOUT' || /timed?\s*out/i.test(`${result?.stderr || ''} ${result?.error?.message || ''}`),
  };
}

function commitResolutionFailure(result) {
  const detail = `${result?.stderr || ''}`.trim();
  if (result?.timedOut || Number(result?.status) < 0) {
    return { definitive: false, uncertainty: result?.timedOut ? 'git-timeout' : 'repository-unavailable' };
  }
  if (/ambiguous|short object id/i.test(detail)) {
    return { definitive: true, uncertainty: null };
  }
  if (/needed a single revision|unknown revision|bad object|not a valid object name|invalid object name/i.test(detail)) {
    return { definitive: true, uncertainty: null };
  }
  if (/not a git repository|cannot change to|no such file|permission denied|unable to read|could not open|index file corrupt/i.test(detail)) {
    return { definitive: false, uncertainty: 'repository-unavailable' };
  }
  return { definitive: false, uncertainty: 'commit-resolution-error' };
}

export function runLocalReachabilityGit(args, cwd, { timeoutMs = 5_000 } = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/i.test(key)) delete env[key];
  }
  return normalizeResult(spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env,
    maxBuffer: 256 * 1024,
  }));
}

async function run(runGit, registeredRoot, args, timeoutMs) {
  try {
    return normalizeResult(await runGit(args, registeredRoot, { timeoutMs, timeout: timeoutMs }));
  } catch (error) {
    return normalizeResult({ status: -1, error });
  }
}

/**
 * #7187 — reachability is judged against the CONFIGURED publication ref, and the
 * fetched remote tracking ref outranks the local branch. The former resolver
 * read only `settings.worktree.canonicalBranch`, so a project configuring
 * nothing but `gitPublish.branch` fell through to checkout HEAD: on 2026-09-05
 * the canonical checkout was 63 commits behind `origin/main` and work that was
 * demonstrably published read as WORK_NOT_COMMITTED (Cadenze API #47, commit
 * ab7fd5f). Checkout HEAD survives only as the last resort for a project that
 * configures no canonical branch at all.
 */
export async function resolveAuthoritativeLocalRef({
  registeredRoot,
  project = {},
  runGit = (args, cwd, options) => runLocalReachabilityGit(args, cwd, options),
  timeoutMs = 5_000,
  cache = null,
  destination = null,
} = {}) {
  if (!registeredRoot) {
    return { reachable: 'unknown', authoritativeRef: 'registered-primary-checkout:unavailable', reason: 'registered-project-unavailable' };
  }
  const target = destination || resolvePublicationDestination(project);
  // Delivered dependency work is proven against the fetched publication ref.
  // A run baseline and a local branch may legitimately diverge from another
  // merged run; neither can negate remote containment.
  const candidates = target.configured
    ? (target.pushRequired ? target.ancestryRefs : target.integrationRefs).map(ref => ({
      ref,
      label: ref === target.remoteRef
        ? `configured-publication-ref:${ref}`
        : `configured-canonical-branch:${ref}`,
    }))
    : [
      ...target.integrationRefs.map(ref => ({
        ref,
        label: ref === target.remoteRef
          ? `inferred-publication-ref:${ref}`
          : `inferred-canonical-branch:${ref}`,
      })),
      { ref: 'HEAD', label: 'registered-primary-checkout:HEAD' },
    ];
  const publicationDestination = { remote: target.remote, branch: target.branch, branchSource: target.branchSource };
  const cacheKey = ['authoritative-ref', registeredRoot, ...candidates.map(entry => entry.ref)].join(String.fromCharCode(0)).toLowerCase();
  if (cache?.has(cacheKey)) return cache.get(cacheKey);
  let lastFailure = null;
  for (const candidate of candidates) {
    // eslint-disable-next-line no-await-in-loop -- ordered by authority; the first resolvable ref wins
    const resolved = await run(runGit, registeredRoot, ['rev-parse', '--verify', `${candidate.ref}^{commit}`], timeoutMs);
    const tip = resolved.status === 0 ? resolved.stdout.split(/\s+/)[0]?.toLowerCase() : null;
    if (FULL_HASH_RE.test(String(tip || ''))) {
      const result = { reachable: true, authoritativeRef: candidate.label, ref: candidate.ref, tip, reason: null, publicationDestination };
      cache?.set(cacheKey, result);
      return result;
    }
    lastFailure = resolved;
  }
  const unknown = {
    reachable: 'unknown',
    authoritativeRef: candidates[0].label,
    ref: candidates[0].ref,
    tip: null,
    reason: lastFailure?.timedOut ? 'git-timeout' : 'authoritative-ref-unresolvable',
    publicationDestination,
  };
  cache?.set(cacheKey, unknown);
  return unknown;
}

export async function resolveExactAttributedCommit({
  registeredRoot,
  candidates = [],
  runGit = (args, cwd, options) => runLocalReachabilityGit(args, cwd, options),
  timeoutMs = 5_000,
  cache = null,
} = {}) {
  for (const candidate of Array.isArray(candidates) ? candidates : []) {
    const raw = String(candidate?.hash || '').trim().toLowerCase();
    if (!HASH_RE.test(raw) || candidate?.attributed !== true) continue;
    const cacheKey = `exact-commit\u0000${registeredRoot}\u0000${raw}`.toLowerCase();
    if (cache?.has(cacheKey)) {
      const cached = cache.get(cacheKey);
      if (cached?.hash) return { ...cached, source: candidate.source || cached.source || null };
      if (cached?.resolution === 'unknown') {
        return { ...cached, source: candidate.source || cached.source || null };
      }
      continue;
    }
    const resolved = await run(runGit, registeredRoot, ['rev-parse', '--verify', `${raw}^{commit}`], timeoutMs);
    const fullHash = resolved.status === 0 ? resolved.stdout.split(/\s+/)[0]?.toLowerCase() : null;
    if (!FULL_HASH_RE.test(String(fullHash || ''))
        || (FULL_HASH_RE.test(raw) && fullHash !== raw)) {
      const fullHashMismatch = resolved.status === 0 && FULL_HASH_RE.test(String(fullHash || ''))
        && FULL_HASH_RE.test(raw) && fullHash !== raw;
      const failure = fullHashMismatch
        ? { definitive: true, uncertainty: null }
        : commitResolutionFailure(resolved);
      if (!failure.definitive) {
        const unknown = {
          hash: null,
          attributed: false,
          source: candidate.source || null,
          resolution: 'unknown',
          uncertainty: failure.uncertainty,
        };
        cache?.set(cacheKey, unknown);
        return unknown;
      }
      cache?.set(cacheKey, { hash: null, attributed: false, source: null });
      continue;
    }
    const result = { hash: fullHash, attributed: true, source: candidate.source || null, resolution: 'resolved' };
    cache?.set(cacheKey, result);
    return result;
  }
  return { hash: null, attributed: false, source: null, resolution: 'rejected' };
}

export async function resolveLocalCommitReachability({
  registeredRoot,
  project = {},
  candidates = [],
  runGit = (args, cwd, options) => runLocalReachabilityGit(args, cwd, options),
  timeoutMs = 5_000,
  cache = null,
  destination = null,
} = {}) {
  const ref = await resolveAuthoritativeLocalRef({ registeredRoot, project, runGit, timeoutMs, cache, destination });
  if (ref.reachable === 'unknown') {
    return {
      hash: null,
      attributed: false,
      reachable: 'unknown',
      authoritativeRef: ref.authoritativeRef,
      uncertainty: ref.reason,
    };
  }
  const commit = await resolveExactAttributedCommit({ registeredRoot, candidates, runGit, timeoutMs, cache });
  if (commit.resolution === 'unknown') {
    return {
      hash: null,
      attributed: false,
      reachable: 'unknown',
      authoritativeRef: ref.authoritativeRef,
      source: commit.source,
      uncertainty: commit.uncertainty || 'commit-resolution-error',
    };
  }
  if (!commit.attributed) {
    return {
      hash: null,
      attributed: false,
      reachable: false,
      authoritativeRef: ref.authoritativeRef,
      uncertainty: null,
    };
  }
  const cacheKey = `${registeredRoot}\u0000${ref.tip}\u0000${commit.hash}`.toLowerCase();
  if (cache?.has(cacheKey)) return { ...cache.get(cacheKey), source: commit.source };
  const ancestor = await run(runGit, registeredRoot, ['merge-base', '--is-ancestor', commit.hash, ref.tip], timeoutMs);
  const reachable = ancestor.status === 0 ? true : ancestor.status === 1 ? false : 'unknown';
  const result = {
    hash: commit.hash,
    attributed: true,
    reachable,
    authoritativeRef: ref.authoritativeRef,
    source: commit.source,
    uncertainty: reachable === 'unknown' ? (ancestor.timedOut ? 'git-timeout' : 'local-reachability-error') : null,
  };
  cache?.set(cacheKey, result);
  return result;
}

export function isExactReachableAttributedCommit(commitEvidence = {}) {
  return FULL_HASH_RE.test(String(commitEvidence?.hash || '').trim())
    && commitEvidence?.attributed === true
    && commitEvidence?.reachable === true;
}

export function canonicalPublishState(publishEvidence = null) {
  const state = String(publishEvidence?.state || publishEvidence || '').trim().toUpperCase();
  const policyMode = String(publishEvidence?.policy?.mode || publishEvidence?.upstream?.policy?.mode || '').trim();
  if (state === 'SHIPPED' || state === 'PUSHED' || publishEvidence?.upstream?.containsCommit === true) {
    return CANONICAL_PUBLISH_STATES.PUSHED;
  }
  if (state === 'POLICY_NOT_REQUIRED' || state === 'LOCAL_ONLY_COMPLETE'
      || publishEvidence?.upstream?.required === false
      || policyMode === 'commit-only' || policyMode === 'disabled') {
    return CANONICAL_PUBLISH_STATES.POLICY_NOT_REQUIRED;
  }
  if (['COMMITTED_NOT_PUSHED', 'INTEGRATED_NOT_PUSHED', 'INTEGRATED_NOT_PUBLISHED'].includes(state)
      || (publishEvidence?.upstream?.fetchOk === true && publishEvidence?.upstream?.containsCommit === false)) {
    return CANONICAL_PUBLISH_STATES.COMMITTED_NOT_PUSHED;
  }
  return CANONICAL_PUBLISH_STATES.PUSH_UNKNOWN;
}

export function buildCanonicalVerdictResult({
  terminalState,
  commitEvidence = {},
  publishEvidence = null,
  reconciliationUncertainty = null,
} = {}) {
  return {
    terminalState: String(terminalState || '').trim().toUpperCase() || null,
    commitEvidence: {
      hash: commitEvidence?.hash || null,
      attributed: commitEvidence?.attributed === true,
      reachable: commitEvidence?.reachable === 'unknown' ? 'unknown' : commitEvidence?.reachable === true,
      authoritativeRef: commitEvidence?.authoritativeRef || null,
    },
    publishState: canonicalPublishState(publishEvidence),
    ...(reconciliationUncertainty ? { reconciliationUncertainty } : {}),
  };
}

function parseObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function canonicalVerdictResultFromRow(row = {}) {
  const direct = parseObject(row?.canonicalVerdict ?? row?.canonical_verdict);
  if (direct?.terminalState && direct?.commitEvidence && direct?.publishState) return direct;
  const reason = parseObject(row?.terminal_reason ?? row?.terminalReason);
  const fromReason = parseObject(reason?.evidence?.canonicalVerdict);
  if (fromReason?.terminalState && fromReason?.commitEvidence && fromReason?.publishState) return fromReason;
  const metadata = parseObject(row?.metadata);
  const completion = parseObject(metadata?.canonicalCompletionEvidence) || metadata?.canonicalCompletionEvidence;
  if (completion?.terminalState && completion?.commitEvidence && completion?.publishState) {
    return {
      terminalState: completion.terminalState,
      commitEvidence: completion.commitEvidence,
      publishState: completion.publishState,
      ...(completion.reconciliationUncertainty ? { reconciliationUncertainty: completion.reconciliationUncertainty } : {}),
    };
  }
  return null;
}

export function legacyVerdictFromCanonicalResult(result) {
  const state = String(result?.terminalState || '').trim().toUpperCase();
  if (!state) return null;
  if (state === 'SHIPPED') {
    const publishState = canonicalPublishState(result?.publishState);
    return publishState === CANONICAL_PUBLISH_STATES.PUSHED
      || publishState === CANONICAL_PUBLISH_STATES.POLICY_NOT_REQUIRED
      ? 'shipped'
      : 'integrated_not_published';
  }
  if (state === 'INTEGRATED_NOT_PUBLISHED') return 'integrated_not_published';
  if (state === 'LOCAL_REACHABILITY_UNKNOWN' || state === 'EVIDENCE_INCOMPLETE') return 'evidence_incomplete';
  if (state === 'FAILED') return 'failed';
  return 'partial';
}
