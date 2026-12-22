import { runLocalReachabilityGit } from './local-commit-verdict.js';

const FULL_COMMIT_HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

function normalizedHash(value) {
  const hash = String(value || '').trim().toLowerCase();
  // Do not impose a length rule here. Git is the authority for abbreviations;
  // the hex-only check merely keeps the revision argument data-only.
  return /^[a-f0-9]+$/.test(hash) ? hash : null;
}

function recordResult(hash, overrides = {}) {
  const verified = overrides.state === 'verified';
  return {
    schemaVersion: 1,
    hash,
    state: verified ? 'verified' : 'unverified',
    verified,
    accepted: verified,
    recordOnly: !verified,
    resolvedHash: verified ? overrides.resolvedHash : null,
    reason: overrides.reason || null,
    message: verified
      ? `Commit evidence accepted: ${hash} resolves to commit ${overrides.resolvedHash}.`
      : `Commit evidence refused as verified settlement evidence: ${hash || '(missing)'} ${overrides.message || 'does not resolve to a commit in the project repository'}. The terminal outcome was recorded with unverified evidence; the run was not blocked or failed.`,
  };
}

/**
 * Resolve a reported revision to a commit object at the terminal write boundary.
 * A failure is data, never an exception: settlement records the evidence as
 * unverified and continues.
 */
export function resolveCommitEvidenceAtRecord({
  projectRoot,
  hash: value,
  runGit = (args, cwd, options) => runLocalReachabilityGit(args, cwd, options),
  timeoutMs = 5_000,
} = {}) {
  const hash = normalizedHash(value);
  if (!hash) {
    return recordResult(String(value || '').trim().toLowerCase() || null, {
      state: 'unverified',
      reason: 'invalid-commit-spec',
      message: 'is not a hexadecimal Git revision',
    });
  }
  if (!projectRoot) {
    return recordResult(hash, {
      state: 'unverified',
      reason: 'project-repository-unavailable',
      message: 'could not be checked because the registered project repository is unavailable',
    });
  }

  let result;
  try {
    result = runGit(['rev-parse', '--verify', `${hash}^{commit}`], projectRoot, { timeoutMs, timeout: timeoutMs });
  } catch (error) {
    return recordResult(hash, {
      state: 'unverified',
      reason: 'commit-resolution-error',
      message: `could not be checked (${error?.message || error})`,
    });
  }

  const status = typeof result?.status === 'number'
    ? result.status
    : (typeof result?.code === 'number' ? result.code : -1);
  const resolvedHash = String(result?.stdout || '').trim().split(/\s+/)[0]?.toLowerCase() || null;
  if (status === 0 && FULL_COMMIT_HASH_RE.test(String(resolvedHash || ''))) {
    // A full claimed object must resolve to itself. Abbreviations deliberately
    // resolve to the full object and are accepted regardless of their length.
    if (FULL_COMMIT_HASH_RE.test(hash) && hash !== resolvedHash) {
      return recordResult(hash, {
        state: 'unverified',
        reason: 'resolved-object-mismatch',
        message: `resolved to a different commit object (${resolvedHash})`,
      });
    }
    return recordResult(hash, { state: 'verified', resolvedHash });
  }

  const stderr = String(result?.stderr || result?.error?.message || '').trim();
  return recordResult(hash, {
    state: 'unverified',
    reason: result?.timedOut ? 'git-timeout' : status < 0 ? 'repository-unavailable' : 'commit-not-found',
    message: stderr
      ? `does not resolve to a commit in the project repository (${stderr.split(/\r?\n/)[0]})`
      : 'does not resolve to a commit in the project repository',
  });
}

export function commitEvidenceCandidate(...values) {
  for (const value of values) {
    const hash = normalizedHash(value);
    if (hash) return hash;
  }
  return null;
}
