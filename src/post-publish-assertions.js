import { resolveCanonicalRefAsync, defaultRunGitAsync } from './worktree-run-isolation.js';
import { verifyExactCommitReachabilityAsync } from './worktree-run-integration.js';
import { applyPromptVerificationVerdictGate } from './completion-report-integrity.js';

export const POST_PUBLISH_ASSERTION_POLICY = Object.freeze({
  defaultBranchScope: 'local',
  observationTarget: 'integrated-commit',
  rationale: 'The integrated commit tree is publication ground truth. Canonical checkout synchronization is enforced by the publication boundary, while settlement assertions remain immutable-commit checks rather than mutable index/worktree checks.',
  // q11069 (2026-08-28): the local canonical checkout is an operator
  // workspace and may legitimately lag its configured remote -- the agent's
  // own fetch -> merge --no-ff -> push can advance origin/<branch> well past
  // the last time anything refreshed refs/heads/<branch> in this checkout.
  // `defaultBranchScope: 'local'` above is still the PRIMARY, cheapest scope
  // (no network I/O) and stays the sole source of truth for a repository with
  // no remote configured. But for a repository WITH a configured remote, a
  // local-only negative is not yet a verdict: it is escalated to a read-only
  // `git ls-remote`/`merge-base --is-ancestor` check against the advertised
  // remote tip before either check below is allowed to fail. A commit proven
  // an ancestor of the remote canonical ref is INTEGRATED regardless of how
  // stale the local ref is; a commit absent from both is an honest failure
  // (see `remote-canonical-ancestry-negative`, mirrored from
  // src/authoritative-publication-resolver.js). No checkout, fetch-and-merge,
  // reset, or ref mutation is ever performed here -- only read-only network
  // probes of the already-configured remote.
  remoteAncestryFallback: true,
});

export const EXPLAINABLE_DIRTY_PATH_RULES = Object.freeze([
  '.orbit/',
  '.orbit-tmp/',
  '.orbit-tmp-*',
  '.tmp/',
  '.tmp-*',
  '.worktrees/',
  '.orbit-sandbox/',
  'COMPLETION_LOG.md',
  'COMPLETION_LOG.archive.md',
  'COMPLETION_LOG.*.md',
  '*.tsbuildinfo',
  '.DS_Store',
]);

const normalizePath = value => String(value || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
const unique = values => [...new Set(values.filter(Boolean))];

async function gitBlob(runGit, projectRoot, spec) {
  const result = await runGit(projectRoot, ['rev-parse', '--verify', spec], { timeout: 10_000 });
  return result.ok ? String(result.stdout || '').trim().toLowerCase() || null : null;
}

async function gitCommit(runGit, projectRoot, spec) {
  if (!spec) return null;
  const result = await runGit(projectRoot, ['rev-parse', '--verify', `${spec}^{commit}`], { timeout: 10_000 });
  return result.ok && /^[a-f0-9]{7,64}$/i.test(String(result.stdout || '').trim())
    ? String(result.stdout).trim().toLowerCase()
    : null;
}

async function gitTree(runGit, projectRoot, commit) {
  if (!commit) return null;
  const result = await runGit(projectRoot, ['rev-parse', '--verify', `${commit}^{tree}`], { timeout: 10_000 });
  return result.ok && /^[a-f0-9]{7,64}$/i.test(String(result.stdout || '').trim())
    ? String(result.stdout).trim().toLowerCase()
    : null;
}

async function isAncestor(runGit, projectRoot, ancestor, descendant) {
  if (!ancestor || !descendant) return false;
  return (await runGit(projectRoot, ['merge-base', '--is-ancestor', ancestor, descendant], { timeout: 10_000 })).ok;
}

// q11069: read-only remote-ancestry escalation for the reachability and
// tree-state checks below. Mirrors the git sequence
// src/authoritative-publication-resolver.js already uses (remote get-url ->
// ls-remote --refs -> fetch-if-missing -> merge-base --is-ancestor) but stays
// async and file-local: post-publish-assertions.js runs through the Git executor
// before the synchronous settlement choke point in queue.js. This performs no
// ref mutation of its own -- `git fetch` here only
// downloads the remote-advertised commit object into the local object store
// when it is not already present, exactly like `git fetch` before any read.
function remoteBranchNameFromCanonicalRef(resolvedCanonicalRef) {
  const match = /^refs\/heads\/(.+)$/.exec(String(resolvedCanonicalRef || '').trim());
  return match ? match[1] : null;
}

async function isRemoteConfigured(runGit, projectRoot, remote) {
  const result = await runGit(projectRoot, ['remote', 'get-url', '--all', remote], { timeout: 10_000 });
  return result.ok && String(result.stdout || '').trim().length > 0;
}

async function resolveRemoteCanonicalOid(runGit, projectRoot, remote, branch) {
  const result = await runGit(projectRoot, ['ls-remote', '--exit-code', '--refs', remote, `refs/heads/${branch}`], { timeout: 15_000 });
  if (!result.ok) return { oid: null, outcome: 'unavailable' };
  const rows = String(result.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const oids = [...new Set(rows.map(line => line.split(/\s+/)[0]?.toLowerCase()).filter(value => /^[a-f0-9]{40,64}$/i.test(value || '')))];
  if (oids.length === 1) return { oid: oids[0], outcome: 'resolved' };
  return { oid: null, outcome: oids.length === 0 ? 'missing' : 'ambiguous' };
}

async function ensureRemoteCommitObject(runGit, projectRoot, remote, branch, oid) {
  if (!oid) return false;
  if ((await runGit(projectRoot, ['cat-file', '-e', `${oid}^{commit}`], { timeout: 10_000 })).ok) return true;
  const fetch = await runGit(projectRoot, [
    'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', remote, `refs/heads/${branch}`,
  ], { timeout: 30_000 });
  if (!fetch.ok) return false;
  return (await runGit(projectRoot, ['cat-file', '-e', `${oid}^{commit}`], { timeout: 10_000 })).ok;
}

// Returns { applicable, remoteConfigured, remote, branch, remoteOid, lookupOutcome,
//   ancestorCommit, checkedCommits } describing whether any of `commits` is an
// ancestor of the advertised remote tip. `applicable: false` means this repo/ref
// shape offers no additional signal beyond the local check already performed
// (remoteless repo, unresolved canonical ref, or a canonicalRef that is
// already a remote-tracking ref) and the caller must leave the local verdict
// exactly as it was — the honest remoteless/indeterminate behavior is
// unchanged by this function's existence.
async function remoteCanonicalAncestry({
  runGit, projectRoot, resolvedCanonicalRef, remote = 'origin', commits = [],
}) {
  const branch = remoteBranchNameFromCanonicalRef(resolvedCanonicalRef);
  if (!projectRoot || !branch) {
    return { applicable: false, remoteConfigured: null, remote, branch: null, remoteOid: null, lookupOutcome: 'not-applicable', ancestorCommit: null, checkedCommits: [] };
  }
  const remoteConfigured = await isRemoteConfigured(runGit, projectRoot, remote);
  if (!remoteConfigured) {
    return { applicable: false, remoteConfigured: false, remote, branch, remoteOid: null, lookupOutcome: 'no-remote-configured', ancestorCommit: null, checkedCommits: [] };
  }
  const { oid: remoteOid, outcome: lookupOutcome } = await resolveRemoteCanonicalOid(runGit, projectRoot, remote, branch);
  if (!remoteOid) {
    // Remote is configured but its tip could not be resolved right now
    // (network hiccup, ambiguous refs, missing branch). This is indeterminate,
    // not negative: the caller must fail closed exactly as it did before this
    // fallback existed, never fabricate a remote-negative reason from it.
    return { applicable: true, remoteConfigured: true, remote, branch, remoteOid: null, lookupOutcome, ancestorCommit: null, checkedCommits: [] };
  }
  if (!await ensureRemoteCommitObject(runGit, projectRoot, remote, branch, remoteOid)) {
    return { applicable: true, remoteConfigured: true, remote, branch, remoteOid, lookupOutcome: 'object-unavailable', ancestorCommit: null, checkedCommits: [] };
  }
  const checkedCommits = unique((Array.isArray(commits) ? commits : [commits]));
  let ancestorCommit = null;
  for (const candidate of checkedCommits) {
    if (await isAncestor(runGit, projectRoot, candidate, remoteOid)) { ancestorCommit = candidate; break; }
  }
  return { applicable: true, remoteConfigured: true, remote, branch, remoteOid, lookupOutcome, ancestorCommit, checkedCommits };
}

// Second instance of the #6565 class, found by auditing callers that consume
// git output as DATA. This is the function behind `stablePatchTwin`, which the
// reachability delivery check now depends on -- so without retainFullOutput any
// commit whose patch exceeds the 64KB clamp would have its patch id computed
// over a truncation marker, the twin check would silently fail, and a fully
// delivered cherry-pick would fall back to being gated as partial again. The
// fix shipped earlier today would have quietly stopped working above 64KB.
//
// A truncated read returns null rather than a confident wrong answer: callers
// treat null as "no patch identity available" and fall through to their stricter
// comparisons, which is the safe direction.
async function stablePatchId(runGit, projectRoot, commit) {
  if (!commit) return null;
  const patch = await runGit(projectRoot, ['show', '--format=', '--binary', commit], {
    timeout: 60_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (patch.stdoutTruncated) return null;
  if (!patch.ok || !String(patch.stdout || '').trim()) return null;
  const result = await runGit(projectRoot, ['patch-id', '--stable'], {
    input: String(patch.stdout),
    timeout: 60_000,
  });
  const patchId = String(result.stdout || '').trim().split(/\s+/)[0] || null;
  return result.ok && /^[a-f0-9]{40,64}$/i.test(String(patchId || ''))
    ? patchId.toLowerCase()
    : null;
}

async function changedPathsForCommits(runGit, projectRoot, commits) {
  const paths = [];
  for (const commit of commits) {
    const result = await runGit(projectRoot, [
      'diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', commit, '--',
    ], { timeout: 20_000, trimOutput: false, retainFullOutput: true });
    if (result.ok) paths.push(...String(result.stdout || '').split('\0').map(normalizePath));
  }
  return unique(paths);
}

function passedCheck(name, detail, extra = {}) {
  return { name, passed: true, status: 'passed', detail, ...extra };
}

function failedCheck(name, detail, extra = {}) {
  return { name, passed: false, status: 'failed', detail, ...extra };
}

function skippedCheck(name, detail, extra = {}) {
  return { name, passed: true, status: 'not-applicable', detail, ...extra };
}

async function runPostPublishAssertionsUnchecked({
  projectRoot,
  canonicalRef = null,
  configuredCanonicalBranch = null,
  runBranch = null,
  runCommits = [],
  attributionSource = 'inferred',
  verificationCommit = null,
  integratedCommit = null,
  integrationMethod = null,
  runWrittenPaths = [],
  baselineCommit = null,
  baselineDirtyPaths: _baselineDirtyPaths = [],
  expectsCommit = true,
  runGit = defaultRunGitAsync,
  now = () => new Date().toISOString(),
  // Read-only remote name probed for the ancestry fallback above. 'origin' is
  // the same default src/authoritative-publication-resolver.js uses when no
  // project policy names a different remote.
  remote = 'origin',
} = {}) {
  const checkedAt = now();
  // Finalization observes Git state; it never refreshes or otherwise writes the
  // canonical index. This also prevents read commands such as `git status`
  // from opportunistically refreshing index stat data.
  const inspectGit = (cwd, args, options = {}) => runGit(cwd, args, {
    ...options,
    env: { ...(options.env || {}), GIT_OPTIONAL_LOCKS: '0' },
  });
  const inspectionReady = Boolean(projectRoot);
  let resolvedCanonicalRef = String(canonicalRef || '').trim() || null;
  if (inspectionReady && !resolvedCanonicalRef) {
    try {
      resolvedCanonicalRef = await resolveCanonicalRefAsync({
        projectRoot,
        configuredBranch: configuredCanonicalBranch,
        runGit: inspectGit,
      });
    } catch { resolvedCanonicalRef = null; }
  }

  let commits = unique((Array.isArray(runCommits) ? runCommits : [runCommits])
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => /^[a-f0-9]{7,64}$/.test(value)));
  let runBranchTip = null;
  if (inspectionReady && runBranch) {
    const branchTip = await inspectGit(projectRoot, ['rev-parse', '--verify', `refs/heads/${String(runBranch).replace(/^refs\/heads\//, '')}^{commit}`], { timeout: 10_000 });
    if (branchTip.ok && /^[a-f0-9]{7,64}$/i.test(String(branchTip.stdout || '').trim())) {
      runBranchTip = String(branchTip.stdout).trim().toLowerCase();
    }
  }
  const normalizedIntegratedCommit = /^[a-f0-9]{7,64}$/i.test(String(integratedCommit || '').trim())
    ? String(integratedCommit).trim().toLowerCase()
    : null;
  const normalizedVerificationCommit = /^[a-f0-9]{7,64}$/i.test(String(verificationCommit || '').trim())
    ? String(verificationCommit).trim().toLowerCase()
    : null;
  // Round 7 (q11207/q11210–11215, 2026-08-29): under Section 1.6 the agent's
  // finalization contract MERGES the moved canonical branch into its own run
  // branch before publishing, so the run branch tip is a merge carrying every
  // teammate's work. It stopped meaning "what this run wrote" the moment that
  // contract shipped, and under `gitPublish: push-upstream` — where canonical
  // actually moves under a live agent — that is the normal case, not the edge.
  // Where GT3 recorded the run's exact SHAs, they are authoritative for the
  // path set and the tree-comparison identity as well as for `commits`; the
  // branch tip may stand in only when nothing better was recorded.
  const recordedAttribution = attributionSource === 'recorded' && commits.length > 0;
  if (attributionSource === 'recorded') {
    // GT3 supplies the exact ordered SHAs written by the run. Do not replace
    // them with a branch tip or a recent-history reconstruction.
  } else if (runBranchTip) {
    // The branch tip represents every commit in a multi-commit run: if the tip
    // is reachable, its run ancestors are reachable too. This also prevents a
    // wrongly selected "primary" commit from hiding a stranded real branch.
    commits = [runBranchTip];
  }
  const explicitPaths = unique((Array.isArray(runWrittenPaths) ? runWrittenPaths : [runWrittenPaths]).map(normalizePath));
  let branchRangePaths = [];
  if (inspectionReady && baselineCommit && runBranchTip && !recordedAttribution) {
    const range = await inspectGit(projectRoot, [
      'diff', '--name-only', '-z', `${baselineCommit}..${runBranchTip}`, '--',
    ], { timeout: 30_000, trimOutput: false, retainFullOutput: true });
    if (range.ok) branchRangePaths = String(range.stdout || '').split('\0').map(normalizePath);
  }
  const writtenPaths = inspectionReady
    ? unique([...explicitPaths, ...branchRangePaths, ...await changedPathsForCommits(inspectGit, projectRoot, commits)])
    : explicitPaths;
  const branchLabel = String(runBranch || '').trim() || '(direct canonical run)';
  const canonicalTip = inspectionReady && resolvedCanonicalRef
    ? await gitCommit(inspectGit, projectRoot, resolvedCanonicalRef)
    : null;
  const assertionCommit = normalizedIntegratedCommit || normalizedVerificationCommit || canonicalTip;
  const expectedRunCommit = recordedAttribution
    ? commits.at(-1)
    : (runBranchTip || commits.at(-1) || null);
  // runCommits remains immutable provenance for the no-self-reversion tree
  // comparison. Reachability is a delivery assertion, so once integration has
  // re-anchored commit_verified_hash it must inspect that canonical identity.
  // Keeping these identities separate is what lets a cherry-pick pass ancestry
  // without turning the run-vs-integrated tree assertion into a self-compare.
  // reachabilityCommits is resolved below, once stable-patch identity is known.
  const rewrittenCommitIdentity = Boolean(expectedRunCommit && assertionCommit && expectedRunCommit !== assertionCommit);
  const expectedRunPatchId = inspectionReady && rewrittenCommitIdentity
    ? await stablePatchId(inspectGit, projectRoot, expectedRunCommit)
    : null;
  const integratedPatchId = inspectionReady && rewrittenCommitIdentity
    ? await stablePatchId(inspectGit, projectRoot, assertionCommit)
    : null;
  // A cherry-pick/rebase legitimately changes every final blob that also
  // received newer canonical work. The integration reconciler identifies that
  // rewritten object by stable patch identity, so use the same immutable proof
  // here before falling back to per-path blobs. Exact patch twins preserve the
  // run's delta even when their parent trees differ (q527/q536); a later commit
  // that removes that delta has a different patch identity and still reaches
  // the strict blob comparison below.
  const stablePatchTwin = Boolean(
    expectedRunPatchId
      && integratedPatchId
      && expectedRunPatchId === integratedPatchId,
  );

  // Integration re-anchors commit_verified_hash to the integrated commit, but
  // that write is a separate step from this assertion: it can land after the
  // assertion runs (q10881 lost the race by 0.8s) and the stalled-sweep
  // settlement path never performs it at all (q10880). Depending on that
  // ordering turned two fully-integrated, pushed cherry-picks into false
  // NEEDS_RECOVERY partials. So when integration recorded a commit that is a
  // PROVEN stable-patch twin of the run result, that commit is the delivery
  // identity — it is still verified against the canonical ref in git below, so
  // a bogus, unrelated or never-published recorded commit fails exactly as
  // before. Without that proof the re-anchored verification commit remains the
  // only accepted identity.
  const deliveryFromIntegration = Boolean(normalizedIntegratedCommit && stablePatchTwin);
  const deliveryCommit = deliveryFromIntegration
    ? normalizedIntegratedCommit
    : normalizedVerificationCommit;
  const deliveryIdentity = deliveryFromIntegration
    ? 'integrated-patch-twin'
    : (normalizedVerificationCommit ? 'verification-commit' : 'run-commits');
  const reachabilityCommits = deliveryCommit ? [deliveryCommit] : commits;

  let reachability;
  if (!expectsCommit && reachabilityCommits.length === 0) {
    reachability = skippedCheck('reachability', 'No commit is required for this run.', {
      branch: branchLabel, canonicalRef: resolvedCanonicalRef, commits: [],
    });
  } else if (!projectRoot) {
    reachability = skippedCheck('reachability', 'Synthetic or legacy row has no project root to inspect.', {
      branch: branchLabel, canonicalRef: resolvedCanonicalRef, commits,
    });
  } else if (reachabilityCommits.length === 0) {
    reachability = failedCheck('reachability', `No run commit was available for ${branchLabel}.`, {
      branch: branchLabel, canonicalRef: resolvedCanonicalRef, commits: reachabilityCommits,
    });
  } else {
    const result = await verifyExactCommitReachabilityAsync({
      projectRoot,
      canonicalRef: resolvedCanonicalRef,
      commits: reachabilityCommits,
      runGit: inspectGit,
    });
    if (result.ok) {
      reachability = passedCheck('reachability', `${result.reachableCommit} is reachable from local ${resolvedCanonicalRef}.`, {
        branch: branchLabel, canonicalRef: resolvedCanonicalRef, canonicalTip: result.canonicalTip,
        commits: reachabilityCommits, reachableCommit: result.reachableCommit,
        deliveryIdentity,
      });
    } else {
      // q11069: the local negative above is an observation about THIS
      // checkout, not about publication. Before failing, escalate to a
      // read-only remote-ancestry check of the same candidate commits against
      // the configured remote's advertised tip.
      const localObservation = {
        canonicalRef: resolvedCanonicalRef, canonicalTip: result.canonicalTip, error: result.error,
      };
      const remoteAncestry = await remoteCanonicalAncestry({
        runGit: inspectGit, projectRoot, resolvedCanonicalRef, remote, commits: reachabilityCommits,
      });
      if (remoteAncestry.ancestorCommit) {
        reachability = passedCheck('reachability', `${remoteAncestry.ancestorCommit} is reachable from remote ${remoteAncestry.remote}/${remoteAncestry.branch} (local ${resolvedCanonicalRef} is stale).`, {
          branch: branchLabel, canonicalRef: resolvedCanonicalRef, canonicalTip: result.canonicalTip,
          commits: reachabilityCommits, reachableCommit: remoteAncestry.ancestorCommit,
          deliveryIdentity,
          localObservation: { ...localObservation, outcome: 'not-ancestor' },
          remoteObservation: {
            remote: remoteAncestry.remote, branch: remoteAncestry.branch, remoteOid: remoteAncestry.remoteOid,
            outcome: 'ancestor', reason: 'remote-canonical-ancestry-confirmed',
          },
        });
      } else {
        // No rescue: either the repo has no remote (remoteless honest
        // failure, unchanged behavior), the remote lookup was indeterminate
        // (fail closed, unchanged behavior), or the remote is configured and
        // reachable but genuinely does not contain any candidate commit
        // (honest failure, same class as q11063's
        // remote-canonical-ancestry-negative).
        reachability = failedCheck('reachability', `${branchLabel} commit(s) are not reachable from local ${resolvedCanonicalRef || '(unresolved default branch)'}${remoteAncestry.applicable ? ` or remote ${remoteAncestry.remote}/${remoteAncestry.branch}` : ''}.`, {
          branch: branchLabel, canonicalRef: resolvedCanonicalRef, canonicalTip: result.canonicalTip,
          commits: reachabilityCommits, unreachableCommits: reachabilityCommits, error: result.error,
          deliveryIdentity,
          localObservation: { ...localObservation, outcome: 'not-ancestor' },
          remoteObservation: remoteAncestry.applicable ? {
            remote: remoteAncestry.remote, branch: remoteAncestry.branch, remoteOid: remoteAncestry.remoteOid,
            outcome: remoteAncestry.remoteOid ? 'not-ancestor' : 'unavailable',
            reason: remoteAncestry.remoteOid ? 'remote-canonical-ancestry-negative' : `remote-canonical-${remoteAncestry.lookupOutcome}`,
          } : { outcome: 'not-applicable', reason: remoteAncestry.remoteConfigured === false ? 'no-remote-configured' : 'canonical-ref-not-local-branch' },
        });
      }
    }
  }

  // OFFICE-MODEL BRAID DIVERGENCE (q11074, 2026-08-28).
  //
  // Under Section 1.6 concurrent agents deliberately edit the same paths and
  // merge each other's work. Once the run's own commit is an ANCESTOR of the
  // integrated result, git has already answered the only question this check
  // exists to ask — was the work lost? It was not: it is in the history. A
  // path whose integrated blob differs from both the run's version AND the
  // pre-run baseline is a teammate's merge sitting on top, which the
  // "preserve every contributor's work" rail makes the agents' business, not
  // Orbit's. Grading it as machinery reverting the agent turned a successful
  // three-way braid into a PARTIAL on work that was fully landed and green.
  //
  // A path returned to its pre-run BASELINE state is still real work loss and
  // still fails, ancestry or not. And when the run commit is NOT an ancestor,
  // ancestry can vouch for nothing, so the strict blob comparison is unchanged.
  const runCommitIsIntegrated = Boolean(
    inspectionReady
      && expectedRunCommit
      && assertionCommit
      && await isAncestor(inspectGit, projectRoot, expectedRunCommit, assertionCommit),
  );
  const selfReversions = [];
  const mergedDivergences = [];
  if (inspectionReady && assertionCommit && expectedRunCommit && !stablePatchTwin) {
    for (const path of writtenPaths) {
      const expectedBlob = await gitBlob(inspectGit, projectRoot, `${expectedRunCommit}:${path}`);
      const integratedBlob = await gitBlob(inspectGit, projectRoot, `${assertionCommit}:${path}`);
      if (expectedBlob === integratedBlob) continue;
      const baselineBlob = baselineCommit
        ? await gitBlob(inspectGit, projectRoot, `${baselineCommit}:${path}`)
        : null;
      const observation = {
        path,
        kind: integratedBlob === baselineBlob ? 'integrated-reversion' : 'integrated-divergence',
        expectedBlob,
        integratedBlob,
        baselineBlob,
        expectedRunCommit,
        integratedCommit: assertionCommit,
      };
      if (runCommitIsIntegrated && observation.kind === 'integrated-divergence') {
        mergedDivergences.push({ ...observation, reason: 'teammate-merge-on-integrated-ancestor' });
        continue;
      }
      selfReversions.push(observation);
    }
  }
  const noSelfReversion = !expectsCommit && commits.length === 0
    ? skippedCheck('no-self-reversion', 'No integrated commit is required for this run.', {
        paths: [], reversions: [], evidenceBasis: 'integrated-commit',
      })
    : !inspectionReady
    ? skippedCheck('no-self-reversion', 'Synthetic or legacy row has no project root to inspect.', {
        paths: [], reversions: [], evidenceBasis: 'integrated-commit',
      })
    : !assertionCommit
      ? failedCheck('no-self-reversion', 'No integrated commit was available for immutable tree inspection.', {
          paths: [], reversions: [], evidenceBasis: 'integrated-commit',
        })
      : !expectedRunCommit && writtenPaths.length
        ? failedCheck('no-self-reversion', 'Run-written paths were recorded but no run result commit was available for comparison.', {
            paths: writtenPaths, reversions: [], evidenceBasis: 'integrated-commit', integratedCommit: assertionCommit,
          })
    : selfReversions.length
      ? failedCheck('no-self-reversion', `Run-written paths differ from the integrated result: ${unique(selfReversions.map(item => item.path)).join(', ')}`, {
          paths: unique(selfReversions.map(item => item.path)), reversions: selfReversions,
          evidenceBasis: 'integrated-commit', integratedCommit: assertionCommit, expectedRunCommit,
        })
      : passedCheck('no-self-reversion', writtenPaths.length
          ? stablePatchTwin
            ? 'The integrated commit is an immutable stable-patch twin of the run result.'
            : mergedDivergences.length
              ? `The run commit is an ancestor of the integrated result; ${unique(mergedDivergences.map(item => item.path)).join(', ')} also carries another contributor's merged work.`
              : 'Every run-written path matches the immutable integrated commit tree.'
          : 'The run recorded no written paths.', {
            paths: [], reversions: [], evidenceBasis: 'integrated-commit',
            integratedCommit: assertionCommit, expectedRunCommit,
            stablePatchTwin, expectedRunPatchId, integratedPatchId,
            runCommitIsIntegrated,
            mergedDivergences,
          });

  const integratedTree = inspectionReady ? await gitTree(inspectGit, projectRoot, assertionCommit) : null;
  const integratedReachableLocally = inspectionReady && assertionCommit && canonicalTip
    ? await isAncestor(inspectGit, projectRoot, assertionCommit, canonicalTip)
    : false;
  // q11069: same escalation as reachability above, scoped to the assertion
  // commit tree-state actually inspects. Only probed when the local check
  // already failed, so a sound local pass never pays for a network call.
  const treeStateRemoteAncestry = inspectionReady && assertionCommit && !integratedReachableLocally
    ? await remoteCanonicalAncestry({
        runGit: inspectGit, projectRoot, resolvedCanonicalRef, remote, commits: [assertionCommit],
      })
    : null;
  const integratedReachable = integratedReachableLocally || Boolean(treeStateRemoteAncestry?.ancestorCommit);
  const treeState = !inspectionReady
    ? skippedCheck('tree-state', 'Synthetic or legacy row has no project root to inspect.', {
        evidenceBasis: 'integrated-commit', integratedCommit: null, tree: null,
      })
    : !integratedTree
      ? failedCheck('tree-state', `Integrated commit ${assertionCommit || '(unavailable)'} has no readable tree.`, {
          evidenceBasis: 'integrated-commit', integratedCommit: assertionCommit, tree: null,
        })
      : !integratedReachable
        ? failedCheck('tree-state', `Integrated commit ${assertionCommit} is not reachable from ${resolvedCanonicalRef || '(unresolved default branch)'}${treeStateRemoteAncestry?.applicable ? ` or remote ${treeStateRemoteAncestry.remote}/${treeStateRemoteAncestry.branch}` : ''}.`, {
            evidenceBasis: 'integrated-commit', integratedCommit: assertionCommit, tree: integratedTree,
            canonicalRef: resolvedCanonicalRef, canonicalTip,
            remoteObservation: treeStateRemoteAncestry?.applicable ? {
              remote: treeStateRemoteAncestry.remote, branch: treeStateRemoteAncestry.branch, remoteOid: treeStateRemoteAncestry.remoteOid,
              outcome: treeStateRemoteAncestry.remoteOid ? 'not-ancestor' : 'unavailable',
              reason: treeStateRemoteAncestry.remoteOid ? 'remote-canonical-ancestry-negative' : `remote-canonical-${treeStateRemoteAncestry.lookupOutcome}`,
            } : null,
          })
        : passedCheck('tree-state', integratedReachableLocally
            ? 'The immutable integrated commit tree is readable and reachable from the canonical ref.'
            : `The immutable integrated commit tree is readable and reachable from remote ${treeStateRemoteAncestry.remote}/${treeStateRemoteAncestry.branch} (local ${resolvedCanonicalRef} is stale).`, {
            evidenceBasis: 'integrated-commit', integratedCommit: assertionCommit, tree: integratedTree,
            canonicalRef: resolvedCanonicalRef, canonicalTip,
            ...(integratedReachableLocally ? {} : {
              remoteObservation: {
                remote: treeStateRemoteAncestry.remote, branch: treeStateRemoteAncestry.branch, remoteOid: treeStateRemoteAncestry.remoteOid,
                outcome: 'ancestor', reason: 'remote-canonical-ancestry-confirmed',
              },
            }),
          });

  const checks = [reachability, noSelfReversion, treeState];
  const firstFailure = checks.find(check => !check.passed) || null;
  return {
    schemaVersion: 2,
    checkedAt,
    policy: POST_PUBLISH_ASSERTION_POLICY,
    observationTarget: 'integrated-commit',
    indexInspection: { readOnly: true, optionalLocksDisabled: true, canonicalWorktreeObserved: false },
    // Compatibility for consumers introduced with #6112. GT2 deliberately
    // performs no index refresh.
    attributionSource,
    indexRefresh: {
      forced: false,
      command: null,
      passed: inspectionReady,
      exitCode: null,
      error: inspectionReady ? null : 'project-root-unavailable',
    },
    branch: { runBranch: branchLabel, canonicalRef: resolvedCanonicalRef },
    runCommits: commits,
    runWrittenPaths: writtenPaths,
    checks,
    passed: !firstFailure,
    firstFailure,
  };
}

function boundedAssertionError(error) {
  const message = error?.message || String(error || 'unknown post-publish assertion error');
  return String(message).replace(/\s+/g, ' ').trim().slice(0, 2_000);
}

/**
 * Fail-closed evidence for an assertion pass that could not complete. This is
 * deliberately a failed assertion, not an unavailable/ignored observation:
 * applySettlementVerdictGates demotes an automatic Shipped claim to Partial /
 * NEEDS_RECOVERY while preserving the error on the verdict evidence.
 */
export function postPublishAssertionExecutionFailure(error, input = {}) {
  let checkedAt = null;
  try { checkedAt = typeof input.now === 'function' ? input.now() : new Date().toISOString(); }
  catch { checkedAt = new Date().toISOString(); }
  const detail = `Post-publish assertions could not complete: ${boundedAssertionError(error)}`;
  const failure = failedCheck('assertion-execution', detail, {
    code: String(error?.code || 'POST_PUBLISH_ASSERTION_EXECUTION_FAILED'),
    retryable: true,
  });
  return {
    schemaVersion: 2,
    checkedAt,
    policy: POST_PUBLISH_ASSERTION_POLICY,
    observationTarget: 'integrated-commit',
    indexInspection: { readOnly: true, optionalLocksDisabled: true, canonicalWorktreeObserved: false },
    attributionSource: String(input.attributionSource || 'inferred'),
    indexRefresh: {
      forced: false,
      command: null,
      passed: false,
      exitCode: null,
      error: failure.code,
    },
    branch: {
      runBranch: String(input.runBranch || '').trim() || '(direct canonical run)',
      canonicalRef: String(input.canonicalRef || '').trim() || null,
    },
    runCommits: unique((Array.isArray(input.runCommits) ? input.runCommits : [input.runCommits])
      .map(value => String(value || '').trim().toLowerCase())
      .filter(value => /^[a-f0-9]{7,64}$/.test(value))),
    runWrittenPaths: unique((Array.isArray(input.runWrittenPaths) ? input.runWrittenPaths : [input.runWrittenPaths]).map(normalizePath)),
    checks: [failure],
    passed: false,
    firstFailure: failure,
  };
}

/**
 * Durable record that no assertion result was prepared. This is deliberately
 * not a check result: infrastructure absence cannot pass or fail an assertion,
 * and therefore cannot participate in the settlement verdict.
 */
export function postPublishAssertionUnavailable(input = {}, {
  code = 'ASYNC_GIT_EVIDENCE_UNAVAILABLE',
  detail = 'Post-publish assertions were not prepared by the asynchronous Git executor.',
} = {}) {
  return {
    schemaVersion: 2,
    checkedAt: null,
    policy: POST_PUBLISH_ASSERTION_POLICY,
    observationTarget: 'integrated-commit',
    availability: 'unavailable',
    unavailable: true,
    unavailableReason: {
      code: String(code || 'ASYNC_GIT_EVIDENCE_UNAVAILABLE'),
      detail: String(detail || 'Post-publish assertions were not prepared.'),
      retryable: true,
    },
    attributionSource: String(input.attributionSource || 'inferred'),
    branch: {
      runBranch: String(input.runBranch || '').trim() || '(direct canonical run)',
      canonicalRef: String(input.canonicalRef || '').trim() || null,
    },
    runCommits: unique((Array.isArray(input.runCommits) ? input.runCommits : [input.runCommits])
      .map(value => String(value || '').trim().toLowerCase())
      .filter(value => /^[a-f0-9]{7,64}$/.test(value))),
    runWrittenPaths: unique((Array.isArray(input.runWrittenPaths) ? input.runWrittenPaths : [input.runWrittenPaths]).map(normalizePath)),
    checks: [],
    passed: null,
    firstFailure: null,
  };
}

export async function runPostPublishAssertions(input = {}) {
  try {
    return await runPostPublishAssertionsUnchecked(input);
  } catch (error) {
    return postPublishAssertionExecutionFailure(error, input);
  }
}

function reasonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value || ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function defaultReasonForVerdict(verdict) {
  const normalized = String(verdict || '').trim().toLowerCase();
  if (normalized === 'shipped') return { state: 'SHIPPED', headline: 'Shipped' };
  if (normalized === 'partial') return { state: 'PARTIAL', headline: 'Partial' };
  if (normalized === 'evidence_incomplete') return { state: 'EVIDENCE_INCOMPLETE', headline: 'Completed, but final evidence was not available' };
  return { state: 'FAILED', headline: 'Failed' };
}

function isLegacyStaleTreeFailure(postPublishAssertions) {
  const failure = postPublishAssertions?.firstFailure;
  if (!failure || !['no-self-reversion', 'tree-state'].includes(failure.name)) return false;
  if (failure.evidenceBasis === 'integrated-commit'
    || postPublishAssertions?.observationTarget === 'integrated-commit') return false;
  if (postPublishAssertions?.observationTarget === 'canonical-worktree') return true;
  const evidenceText = JSON.stringify(failure);
  return /index\/worktree|working[- ]tree|observed index|dirty paths|(?:index|worktree)-(?:deletion|reversion)/i.test(evidenceText);
}

export function applySettlementVerdictGates({
  verdict,
  promptText = '',
  terminalReason = null,
  existingTerminalReason = null,
  report = null,
  rawReport = '',
  postPublishAssertions = null,
  agentReportStatus = null,
  verdictSource = null,
} = {}) {
  const manualVerdict = String(verdictSource || '').trim().toLowerCase() === 'manual';
  const verification = applyPromptVerificationVerdictGate({
    verdict,
    promptText,
    terminalReason,
    existingTerminalReason,
    report,
    rawReport,
  });
  const incomingReason = reasonObject(terminalReason);
  const verificationReason = reasonObject(verification.terminalReason);
  // Verification is record-only. applyPromptVerificationVerdictGate preserves
  // the incoming terminal state while merging the durable checklist, so manual
  // and inferred verdicts can share the same evidence path.
  const supersededReason = manualVerdict && verification.gated
    ? verificationReason
    : null;
  const baseReason = verificationReason
    || incomingReason
    || reasonObject(existingTerminalReason)
    || defaultReasonForVerdict(verdict);
  const authoritativeReason = supersededReason ? {
    ...baseReason,
    evidence: {
      ...(baseReason.evidence || {}),
      supersededReason,
    },
  } : baseReason;
  const withAssertions = postPublishAssertions ? {
    ...authoritativeReason,
    evidence: {
      ...(authoritativeReason.evidence || {}),
      postPublishAssertions,
    },
  } : (manualVerdict ? authoritativeReason : (verification.terminalReason ?? terminalReason));

  const unsoundLegacyOverride = String(verdict || '').toLowerCase() === 'shipped'
    && String(agentReportStatus || '').toLowerCase() === 'shipped'
    && String(verdictSource || '').toLowerCase() === 'inferred'
    && postPublishAssertions?.passed === false
    && isLegacyStaleTreeFailure(postPublishAssertions);
  if (String(verdict || '').toLowerCase() === 'shipped'
      && postPublishAssertions?.passed === false
      && !unsoundLegacyOverride
      && !manualVerdict) {
    const failure = postPublishAssertions.firstFailure;
    const runBranch = postPublishAssertions.branch?.runBranch || '(direct canonical run)';
    const canonicalRef = postPublishAssertions.branch?.canonicalRef || '(unresolved default branch)';
    return {
      verdict: 'partial',
      gated: true,
      gate: 'post-publish-assertions',
      verification,
      postPublishAssertions,
      terminalReason: {
        ...withAssertions,
        state: 'NEEDS_RECOVERY',
        headline: `Needs recovery — ${runBranch} failed ${failure?.name || 'post-publish assertion'} against ${canonicalRef}`,
        evidence: {
          ...(withAssertions?.evidence || {}),
          recoveryBranch: runBranch,
          failingCheck: failure?.name || null,
          failingCheckDetail: failure?.detail || null,
          postPublishAssertions,
        },
      },
    };
  }
  return {
    ...verification,
    verdict: manualVerdict ? verdict : verification.verdict,
    gated: manualVerdict ? false : verification.gated,
    terminalReason: withAssertions,
    postPublishAssertions,
    ignoredUnsoundPostPublishFailure: unsoundLegacyOverride,
    ignoredStaleVerificationFailure: Boolean(supersededReason),
    manualVerdictAuthoritative: manualVerdict,
  };
}
