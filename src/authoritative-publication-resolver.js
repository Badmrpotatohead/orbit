// Read-only authority for deciding whether a candidate commit is published.
//
// A checked-out canonical branch is an operator workspace and may legitimately
// lag its configured remote. Publication therefore resolves the remote branch
// directly with ls-remote and proves ancestry against that advertised OID. No
// checkout, merge, reset, stash, clean, or user-file mutation is permitted.

export const AUTHORITATIVE_PUBLICATION_VERDICTS = Object.freeze({
  SHIPPED: 'shipped',
  NOT_INTEGRATED: 'not_integrated',
  INDETERMINATE: 'indeterminate',
});

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const FULL_COMMIT_RE = /^[0-9a-f]{40,64}$/i;

function normalized(value) {
  return String(value || '').trim();
}

function canonicalBranchName(value) {
  const branch = normalized(value);
  return branch.toUpperCase() === 'HEAD' ? '' : branch;
}

function statusOf(result) {
  if (Number.isInteger(result?.status)) return result.status;
  if (Number.isInteger(result?.code)) return result.code;
  return result?.ok === true ? 0 : null;
}

function succeeded(result) {
  return result?.ok === true || statusOf(result) === 0;
}

function stdoutOf(result) {
  return String(result?.stdout || '').trim();
}

async function safelyRun(runGit, projectRoot, args, timeout, options = {}) {
  try {
    return await runGit(projectRoot, args, { timeout, timeoutMs: timeout, ...options });
  } catch (error) {
    return { ok: false, status: null, stdout: '', stderr: '', error: error?.message || String(error) };
  }
}

function canonicalTarget({ canonicalRef = null, policy = null, remote = null, branch = null } = {}) {
  const configuredRef = normalized(canonicalRef);
  const remoteMatch = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(configuredRef);
  const localMatch = /^refs\/heads\/(.+)$/.exec(configuredRef);
  const shortRef = configuredRef && !configuredRef.startsWith('refs/') ? configuredRef : null;
  const canonicalBranch = canonicalBranchName(branch || policy?.branch || remoteMatch?.[2] || localMatch?.[1] || shortRef);
  const canonicalRemote = normalized(remote || policy?.remote || remoteMatch?.[1] || 'origin');
  if (!canonicalBranch) return { branch: null, remote: canonicalRemote, localRef: null, remoteRef: null, remoteTrackingRef: null };
  return {
    branch: canonicalBranch,
    remote: canonicalRemote,
    localRef: `refs/heads/${canonicalBranch}`,
    remoteRef: `refs/heads/${canonicalBranch}`,
    remoteTrackingRef: `refs/remotes/${canonicalRemote}/${canonicalBranch}`,
  };
}

function branchFromRemoteHead(value) {
  const text = normalized(value);
  const symbolic = text.match(/^ref:\s+refs\/heads\/(.+?)\s+HEAD$/m)?.[1];
  if (symbolic) return normalized(symbolic);
  const tracking = text.match(/^(?:refs\/remotes\/)?[^/]+\/(.+)$/)?.[1];
  return normalized(tracking);
}

async function resolveCanonicalTarget({ projectRoot, canonicalRef, policy, remote, branch, runGit, timeoutMs }) {
  const configured = canonicalTarget({ canonicalRef, policy, remote, branch });
  if (configured.branch) return { ...configured, source: 'configured' };

  const trackingHead = await safelyRun(
    runGit,
    projectRoot,
    ['symbolic-ref', '--quiet', '--short', `refs/remotes/${configured.remote}/HEAD`],
    timeoutMs,
  );
  const trackingBranch = succeeded(trackingHead) ? branchFromRemoteHead(stdoutOf(trackingHead)) : null;
  if (trackingBranch) return { ...canonicalTarget({ remote: configured.remote, branch: trackingBranch }), source: 'remote-tracking-head' };

  const advertisedHead = await safelyRun(runGit, projectRoot, ['ls-remote', '--symref', configured.remote, 'HEAD'], timeoutMs);
  const advertisedBranch = succeeded(advertisedHead) ? branchFromRemoteHead(stdoutOf(advertisedHead)) : null;
  if (advertisedBranch) return { ...canonicalTarget({ remote: configured.remote, branch: advertisedBranch }), source: 'remote-advertised-head' };

  const localHead = await safelyRun(runGit, projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], timeoutMs);
  const localBranch = succeeded(localHead) ? normalized(stdoutOf(localHead)).replace(/^refs\/heads\//, '') : null;
  if (localBranch && !/^(?:run|salvage)\//.test(localBranch)) {
    return { ...canonicalTarget({ remote: configured.remote, branch: localBranch }), source: 'attached-head' };
  }

  return { ...configured, source: 'unresolved' };
}

function remoteLookup(result, requestedRef) {
  const status = statusOf(result);
  const rows = stdoutOf(result).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const oids = [...new Set(rows.map(line => line.split(/\s+/)[0]?.toLowerCase()).filter(value => FULL_COMMIT_RE.test(value || '')))];
  return {
    ok: succeeded(result) && oids.length === 1,
    status,
    requestedRef,
    matchCount: rows.length,
    oidCount: oids.length,
    oid: oids.length === 1 ? oids[0] : null,
    outcome: !succeeded(result)
      ? 'unavailable'
      : oids.length === 0
        ? 'missing'
        : oids.length === 1
          ? 'resolved'
          : 'ambiguous',
  };
}

function verdictForAncestry(ancestry, reasonPrefix = 'authoritative') {
  if (ancestry?.status === 0) {
    return { verdict: AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED, confirmed: true, retryable: false, reason: `${reasonPrefix}-ancestry-confirmed` };
  }
  if (ancestry?.status === 1) {
    return { verdict: AUTHORITATIVE_PUBLICATION_VERDICTS.NOT_INTEGRATED, confirmed: false, retryable: false, reason: `${reasonPrefix}-ancestry-negative` };
  }
  return { verdict: AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE, confirmed: false, retryable: true, reason: `${reasonPrefix}-ancestry-unavailable` };
}

function indeterminate(candidateCommit, evidence, reason) {
  return {
    verdict: AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE,
    confirmed: false,
    retryable: true,
    reason,
    candidateCommit,
    evidence,
  };
}

function resolvedCommitObjects(inputs, result) {
  if (!succeeded(result)) return null;
  const lines = String(result?.stdout || '').trim().split(/\r?\n/);
  if (inputs.length === 0) return new Map();
  if (lines.length !== inputs.length) return null;
  const resolved = new Map();
  inputs.forEach((input, index) => {
    const match = /^([0-9a-f]{40,64})\s+commit$/i.exec(lines[index]?.trim() || '');
    resolved.set(input, match?.[1]?.toLowerCase() || null);
  });
  return resolved;
}

async function resolveCommitObjects(runGit, projectRoot, inputs, timeoutMs) {
  const uniqueInputs = [...new Set(inputs.filter(Boolean))];
  if (uniqueInputs.length === 0) return new Map();
  const result = await safelyRun(
    runGit,
    projectRoot,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    timeoutMs,
    { input: `${uniqueInputs.join('\n')}\n` },
  );
  return resolvedCommitObjects(uniqueInputs, result);
}

async function missingFromTip(runGit, projectRoot, candidateOids, tipOid, timeoutMs) {
  const commits = [...new Set(candidateOids.filter(Boolean))];
  if (!tipOid || commits.length === 0) return tipOid ? new Set() : null;
  const result = await safelyRun(
    runGit,
    projectRoot,
    ['rev-list', '--no-walk', ...commits, '--not', tipOid],
    timeoutMs,
  );
  if (!succeeded(result)) return null;
  return new Set(stdoutOf(result).split(/\r?\n/).map(value => value.toLowerCase()).filter(Boolean));
}

function ancestryFromMissing(missing, oid) {
  if (!oid || missing === null) return { status: null, outcome: 'unavailable' };
  return missing.has(oid)
    ? { status: 1, outcome: 'not-ancestor' }
    : { status: 0, outcome: 'ancestor' };
}

/**
 * Resolve several candidates against one canonical target. Target lookup,
 * object resolution, and ancestry checks are shared so callers can audit many
 * rows without repeatedly querying Git or the remote.
 */
export async function resolveAuthoritativePublications({
  projectRoot,
  candidateCommits = [],
  canonicalRef = null,
  policy = null,
  remote = null,
  branch = null,
  publicationRequired = null,
  runGit,
  timeoutMs = 15_000,
  observeDirtyState = true,
} = {}) {
  if (typeof runGit !== 'function') throw new TypeError('resolveAuthoritativePublications requires a runGit runner');
  const candidates = [...new Set(candidateCommits.map(value => normalized(value).toLowerCase()).filter(Boolean))];
  const target = await resolveCanonicalTarget({
    projectRoot, canonicalRef, policy, remote, branch, runGit, timeoutMs,
  });
  const requiresRemote = publicationRequired == null
    ? normalized(policy?.mode).toLowerCase() === 'push-upstream'
    : publicationRequired === true;

  if (!target.branch) {
    const evidence = {
      canonicalRef: null,
      localCanonicalOid: null,
      remoteCanonicalOid: null,
      remote: target.remote,
      remoteRef: null,
      remoteTrackingRef: null,
      lookupResult: { canonicalTarget: { outcome: 'unavailable', source: target.source } },
      dirtyState: null,
      authority: requiresRemote ? 'remote-canonical' : 'local-canonical',
    };
    return {
      target,
      publicationRequired: requiresRemote,
      results: candidates.map(candidate => indeterminate(candidate, { ...evidence, candidateCommit: candidate }, 'canonical-target-unavailable')),
    };
  }

  const dirtyResult = observeDirtyState
    ? await safelyRun(runGit, projectRoot, ['status', '--porcelain=v1', '--untracked-files=all'], timeoutMs)
    : null;
  const dirtyEntries = succeeded(dirtyResult) ? stdoutOf(dirtyResult).split(/\r?\n/).filter(Boolean) : [];
  const dirtyState = observeDirtyState
    ? {
      lookup: succeeded(dirtyResult) ? 'resolved' : 'unavailable',
      dirty: succeeded(dirtyResult) ? dirtyEntries.length > 0 : null,
      entryCount: succeeded(dirtyResult) ? dirtyEntries.length : null,
    }
    : { lookup: 'not-requested', dirty: null, entryCount: null };

  const remoteConfiguredResult = requiresRemote
    ? await safelyRun(runGit, projectRoot, ['remote', 'get-url', '--all', target.remote], timeoutMs)
    : null;
  const remoteConfigured = !requiresRemote || (succeeded(remoteConfiguredResult) && Boolean(stdoutOf(remoteConfiguredResult)));
  const firstLookupResult = requiresRemote && remoteConfigured
    ? await safelyRun(runGit, projectRoot, ['ls-remote', '--exit-code', '--refs', target.remote, target.remoteRef], timeoutMs)
    : null;
  const firstLookup = requiresRemote && remoteConfigured
    ? remoteLookup(firstLookupResult, target.remoteRef)
    : null;

  const localExpression = `${target.localRef}^{commit}`;
  const remoteExpression = firstLookup?.ok ? `${firstLookup.oid}^{commit}` : null;
  const candidateExpressions = candidates
    .filter(candidate => COMMIT_RE.test(candidate))
    .map(candidate => `${candidate}^{commit}`);
  const resolvedObjects = await resolveCommitObjects(
    runGit,
    projectRoot,
    [localExpression, ...candidateExpressions, remoteExpression],
    timeoutMs,
  );
  const localCanonicalOid = resolvedObjects?.get(localExpression) || null;

  const candidateState = new Map();
  for (const candidate of candidates) {
    if (!COMMIT_RE.test(candidate)) continue;
    const oid = resolvedObjects?.get(`${candidate}^{commit}`) || null;
    candidateState.set(candidate, { oid, exists: Boolean(oid), existsStatus: oid ? 0 : null, localAncestry: null });
  }
  let existingOids = [...new Set([...candidateState.values()].map(state => state.oid).filter(Boolean))];
  let missingFromLocal = await missingFromTip(runGit, projectRoot, existingOids, localCanonicalOid, timeoutMs);
  for (const state of candidateState.values()) {
    state.localAncestry = ancestryFromMissing(missingFromLocal, state.oid);
  }

  const sharedEvidence = {
    canonicalRef: target.localRef,
    localCanonicalOid,
    remoteCanonicalOid: null,
    remote: requiresRemote ? target.remote : null,
    remoteRef: requiresRemote ? target.remoteRef : null,
    remoteTrackingRef: requiresRemote ? target.remoteTrackingRef : null,
    lookupResult: {
      localCanonical: { status: localCanonicalOid ? 0 : null, outcome: localCanonicalOid ? 'resolved' : 'unavailable' },
      remoteConfigured: requiresRemote ? {
        status: statusOf(remoteConfiguredResult),
        outcome: remoteConfigured ? 'resolved' : 'unavailable',
        urlCount: succeeded(remoteConfiguredResult) ? stdoutOf(remoteConfiguredResult).split(/\r?\n/).filter(Boolean).length : 0,
      } : null,
      firstRemote: firstLookup,
      objectFetch: { attempted: false, status: null, outcome: 'not-needed' },
      secondRemote: null,
    },
    dirtyState,
    authority: requiresRemote ? 'remote-canonical' : 'local-canonical',
  };

  if (!requiresRemote) {
    const results = candidates.map(candidate => {
      const state = candidateState.get(candidate);
      const evidence = {
        ...sharedEvidence,
        candidateCommit: candidate,
        ancestryResult: { local: state?.localAncestry || { status: null, outcome: 'unavailable' }, authoritative: state?.localAncestry || { status: null, outcome: 'unavailable' } },
      };
      if (!COMMIT_RE.test(candidate)) return indeterminate(candidate, evidence, 'invalid-candidate-commit');
      if (!state?.exists) return indeterminate(candidate, evidence, 'candidate-commit-unavailable');
      if (!localCanonicalOid) return indeterminate(candidate, evidence, 'local-canonical-unavailable');
      return { ...verdictForAncestry(state.localAncestry, 'local-canonical'), candidateCommit: candidate, evidence };
    });
    return { target, publicationRequired: false, results };
  }

  if (!remoteConfigured) {
    return {
      target,
      publicationRequired: true,
      results: candidates.map(candidate => indeterminate(candidate, {
        ...sharedEvidence,
        candidateCommit: candidate,
        ancestryResult: { local: candidateState.get(candidate)?.localAncestry || { status: null, outcome: 'unavailable' }, authoritative: { status: null, outcome: 'unavailable' } },
      }, 'configured-remote-unavailable')),
    };
  }

  sharedEvidence.remoteCanonicalOid = firstLookup.oid;
  if (!firstLookup.ok) {
    return {
      target,
      publicationRequired: true,
      results: candidates.map(candidate => indeterminate(candidate, {
        ...sharedEvidence,
        candidateCommit: candidate,
        ancestryResult: { local: candidateState.get(candidate)?.localAncestry || { status: null, outcome: 'unavailable' }, authoritative: { status: null, outcome: 'unavailable' } },
      }, firstLookup.outcome === 'ambiguous' ? 'remote-canonical-ambiguous' : 'remote-canonical-unavailable')),
    };
  }

  let remoteObjectAvailable = Boolean(resolvedObjects?.get(remoteExpression));
  if (!remoteObjectAvailable) {
    const fetchResult = await safelyRun(
      runGit,
      projectRoot,
      ['fetch', '--quiet', '--no-tags', '--no-write-fetch-head', target.remote, target.remoteRef],
      timeoutMs,
    );
    sharedEvidence.lookupResult.objectFetch = {
      attempted: true,
      status: statusOf(fetchResult),
      outcome: succeeded(fetchResult) ? 'fetched' : 'unavailable',
    };
    if (succeeded(fetchResult)) {
      const postFetchObjects = await resolveCommitObjects(
        runGit,
        projectRoot,
        [...candidateExpressions, remoteExpression],
        timeoutMs,
      );
      remoteObjectAvailable = Boolean(postFetchObjects?.get(remoteExpression));
      for (const [candidate, state] of candidateState) {
        if (state.exists) continue;
        const oid = postFetchObjects?.get(`${candidate}^{commit}`) || null;
        state.oid = oid;
        state.exists = Boolean(oid);
        state.existsStatus = oid ? 0 : null;
      }
      existingOids = [...new Set([...candidateState.values()].map(state => state.oid).filter(Boolean))];
      missingFromLocal = await missingFromTip(runGit, projectRoot, existingOids, localCanonicalOid, timeoutMs);
      for (const state of candidateState.values()) {
        state.localAncestry = ancestryFromMissing(missingFromLocal, state.oid);
      }
    }
  }
  if (!remoteObjectAvailable) {
    return {
      target,
      publicationRequired: true,
      results: candidates.map(candidate => indeterminate(candidate, {
        ...sharedEvidence,
        candidateCommit: candidate,
        ancestryResult: { local: candidateState.get(candidate)?.localAncestry || { status: null, outcome: 'unavailable' }, authoritative: { status: null, outcome: 'unavailable' } },
      }, 'remote-canonical-object-unavailable')),
    };
  }

  // Ancestry is a pure function of immutable commit objects, so when the
  // advertised remote tip IS the local canonical tip the local answer above
  // (taken over this exact candidate set, after any object fetch) is already
  // the remote answer. Asking Git again only re-spawns the identical query.
  // The second ls-remote below still re-checks that the remote did not move.
  const missingFromRemote = missingFromLocal !== null && localCanonicalOid && firstLookup.oid === localCanonicalOid
    ? missingFromLocal
    : await missingFromTip(runGit, projectRoot, existingOids, firstLookup.oid, timeoutMs);
  const authoritativeAncestry = new Map(candidates.map(candidate => {
    const state = candidateState.get(candidate);
    return [candidate, ancestryFromMissing(missingFromRemote, state?.oid || null)];
  }));

  const secondLookupResult = await safelyRun(runGit, projectRoot, ['ls-remote', '--exit-code', '--refs', target.remote, target.remoteRef], timeoutMs);
  const secondLookup = remoteLookup(secondLookupResult, target.remoteRef);
  sharedEvidence.lookupResult.secondRemote = secondLookup;
  const remoteStable = secondLookup.ok && secondLookup.oid === firstLookup.oid;

  const results = candidates.map(candidate => {
    const state = candidateState.get(candidate);
    const authoritative = authoritativeAncestry.get(candidate) || { status: null, outcome: 'unavailable' };
    const evidence = {
      ...sharedEvidence,
      candidateCommit: candidate,
      ancestryResult: {
        local: state?.localAncestry || { status: null, outcome: 'unavailable' },
        authoritative,
      },
    };
    if (!COMMIT_RE.test(candidate)) return indeterminate(candidate, evidence, 'invalid-candidate-commit');
    if (!state?.exists) return indeterminate(candidate, evidence, 'candidate-commit-unavailable');
    if (!remoteStable) {
      return indeterminate(candidate, evidence, secondLookup.ok ? 'remote-moved-during-verification' : 'remote-recheck-unavailable');
    }
    return { ...verdictForAncestry(authoritative, 'remote-canonical'), candidateCommit: candidate, evidence };
  });
  return { target, publicationRequired: true, results };
}

export async function resolveAuthoritativePublication(options = {}) {
  const candidateCommit = normalized(options.candidateCommit).toLowerCase();
  const batch = await resolveAuthoritativePublications({
    ...options,
    candidateCommits: [candidateCommit],
  });
  return batch.results[0] || indeterminate(candidateCommit, {
    candidateCommit,
    canonicalRef: null,
    localCanonicalOid: null,
    remoteCanonicalOid: null,
    remote: null,
    remoteRef: null,
    lookupResult: null,
    ancestryResult: null,
    dirtyState: null,
  }, 'candidate-commit-unavailable');
}

/**
 * Stored push objects are transport receipts, not publication truth. Confirm
 * only explicit proof or the shared resolver's authoritative ancestry verdict.
 */
export function publicationConfirmationFromEvidence({
  result = null,
  publicationVerdict = null,
  publicationRequired = true,
  candidateCommit = null,
} = {}) {
  if (!publicationRequired) return { confirmed: true, source: 'publication-not-required' };
  if (result?.confirmed === true) return { confirmed: true, source: 'explicit-confirmation' };
  const expectedCommit = normalized(candidateCommit).toLowerCase();
  const resultCommit = normalized(
    result?.commit || result?.publishState?.commit || result?.remoteConfirmation?.commit,
  ).toLowerCase();
  const resultCommitMatches = !expectedCommit || resultCommit === expectedCommit;
  if (resultCommitMatches && (result?.upstream?.containsCommit === true || result?.publishState?.upstream?.containsCommit === true
      || result?.remoteConfirmation?.publishState?.upstream?.containsCommit === true)) {
    return { confirmed: true, source: 'upstream-containment' };
  }
  const verdict = publicationVerdict || result?.publicationVerdict || result?.publication_verdict || null;
  const verdictCommit = normalized(verdict?.candidateCommit).toLowerCase();
  if (verdict?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED
      && verdict?.evidence?.ancestryResult?.authoritative?.outcome === 'ancestor'
      && (!expectedCommit || verdictCommit === expectedCommit)) {
    return { confirmed: true, source: 'authoritative-remote-ancestry' };
  }
  return { confirmed: false, source: 'publication-unconfirmed' };
}
