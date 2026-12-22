// #6119 — bounded non-fast-forward recovery for automatic publication.
//
// Orbit's canonical integration convention is a merge commit: rebases are
// confined to isolated run branches. Publication recovery follows that rule so
// the attributed commit keeps its identity and remains reachable from the local
// canonical ref (#6112). Publication builds any required merge commit directly
// from immutable refs. Checkout dirt is consulted only when worktree metadata
// says that canonical ref is attached; ref-only recovery never inspects an
// unrelated workspace checkout. Every argument is constructed here; force push
// and reset are absent.

import {
  formatBoundedPathList,
  formatBoundedPathPreview,
} from './bounded-status-path-list.js';

export const DEFAULT_DIVERGENCE_RECOVERY_DELAYS_MS = Object.freeze([1_000, 3_000]);
const DEFAULT_RECOVERY_PUSH_TIMEOUT_MS = 45_000;
const COMMIT_RE = /^[0-9a-f]{7,64}$/i;
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function safeBranchName(value) {
  const branch = String(value || '');
  return Boolean(branch)
    && !branch.startsWith('-')
    && !branch.startsWith('.')
    && !branch.endsWith('.')
    && !branch.endsWith('/')
    && !branch.endsWith('.lock')
    && !branch.includes('..')
    && !/[\s~^:?*[\\]/.test(branch);
}

function assertRecoveryGitArgsSafe(args) {
  const parts = Array.isArray(args) ? args.map(String) : [];
  const command = parts[0] === '-C' ? parts[2] : parts[0];
  if (['reset', 'rebase', 'checkout', 'restore', 'stash', 'cherry-pick'].includes(command)) {
    throw new Error(`Unsafe divergence recovery command: git ${command}`);
  }
  if (command === 'push' && parts.some(part => part === '-f' || /^--force(?:-with-lease)?(?:=|$)/.test(part))) {
    throw new Error('Unsafe divergence recovery command: forced push');
  }
}

function statusOf(result) {
  if (typeof result?.status === 'number') return result.status;
  if (typeof result?.code === 'number') return result.code;
  return result?.ok === true ? 0 : 1;
}

function textOf(result) {
  return `${result?.stderr || ''}\n${result?.stdout || ''}`.trim();
}

function firstErrorLine(value) {
  return String(value || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || null;
}

function failedGateEvidence(gate, phase) {
  const failed = gate?.checks?.find(check => !check.ok) || null;
  return {
    gateName: failed?.name || `${phase}-safety-gate`,
    gatePhase: phase,
    firstErrorLine: failed?.errorLine || firstErrorLine(failed?.detail) || 'gate returned false without detail',
  };
}

function safetyGateFailureReason(gate, phase, { commit, publishTip } = {}) {
  const failedNames = gate?.checks?.filter(check => !check.ok).map(check => check.name) || [];
  if (failedNames.includes('attributed-commit-reachable')) {
    return phase === 'pre-integration'
      ? `Integration never landed attributed commit ${commit} on publish tip ${publishTip}; publication did not attempt a push.`
      : `Remote reconciliation did not preserve attributed commit ${commit} on publish tip ${publishTip}; publication did not attempt a push.`;
  }
  const stage = phase === 'pre-integration' ? 'before' : 'after';
  return `Publication safety checks failed ${stage} remote reconciliation: ${failedNames.join(', ')}`;
}

function categoryOf(result) {
  const text = textOf(result).toLowerCase();
  if (result?.timedOut || result?.error?.code === 'ETIMEDOUT' || /timed?\s*out/.test(text)) return 'timeout';
  if (/failing required checks?|test files[^\n]*failed|(?:^|\n)\s*(?:fail|✖)\s|hook (?:refused|declined)|publication checkout verification failed/.test(text)) return 'hook-refused';
  if (/non-fast-forward|fetch first|rejected.*behind|failed to push some refs/.test(text)) return 'non-fast-forward';
  if (/authentication failed|permission denied|could not read username|invalid credentials|access denied/.test(text)) return 'auth-failed';
  if (/protected branch|pre-receive hook declined|branch is protected/.test(text)) return 'branch-protected';
  if (/timed?\s*out/.test(text)) return 'timeout';
  if (/could not resolve host|network is unreachable|connection (?:refused|reset)|remote end hung up|temporary failure/.test(text)) return 'remote-unavailable';
  return 'unknown';
}

function countPair(value) {
  const [ahead, behind] = String(value || '').trim().split(/\s+/).map(part => Number.parseInt(part, 10) || 0);
  return { ahead: ahead || 0, behind: behind || 0 };
}

function remoteHeadFromLsRemote(result, targetRef) {
  if (statusOf(result) !== 0) return null;
  for (const line of String(result?.stdout || '').split(/\r?\n/)) {
    const [commit, ref] = line.trim().split(/\s+/);
    if (ref === targetRef && /^[0-9a-f]{40}$/i.test(commit || '')) return commit.toLowerCase();
  }
  return null;
}

async function callGit(runGit, args, timeoutMs) {
  try {
    assertRecoveryGitArgsSafe(args);
    return await runGit(args, { timeoutMs, timeout: timeoutMs });
  } catch (error) {
    return { status: -1, stderr: error?.message || String(error) };
  }
}

function mergeTreeConflictPaths(result) {
  const paths = [];
  for (const line of textOf(result).split(/\r?\n/)) {
    const match = /CONFLICT \([^)]*\): .*? in (.+)$/i.exec(line.trim());
    if (match?.[1] && !paths.includes(match[1])) paths.push(match[1]);
  }
  return paths;
}

function porcelainDirtyPaths(value) {
  const records = String(value || '').split('\0');
  const paths = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    const path = record.slice(3);
    if (path && !paths.includes(path)) paths.push(path);
    // In -z porcelain output a rename/copy's original path is the next record.
    if ((status.includes('R') || status.includes('C')) && records[index + 1]) {
      const originalPath = records[index + 1];
      if (!paths.includes(originalPath)) paths.push(originalPath);
      index += 1;
    }
  }
  return paths;
}

function attachedWorktreeForRef(value, targetRef) {
  let current = null;
  for (const line of String(value || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      current = { path: line.slice('worktree '.length), branch: null };
      continue;
    }
    if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
      if (current.branch === targetRef) return current;
    }
    if (!line) current = null;
  }
  return null;
}

async function advanceLocalRefIfSafe({ runGit, branch, localTip, publishTip }) {
  const localRef = `refs/heads/${branch}`;
  const ancestor = await callGit(runGit, ['merge-base', '--is-ancestor', localTip, publishTip], 15_000);
  if (statusOf(ancestor) !== 0) {
    return { advanced: false, reason: 'local branch is not an ancestor of the published tip', blockingDirtyPaths: [] };
  }

  const worktrees = await callGit(runGit, ['worktree', 'list', '--porcelain'], 15_000);
  if (statusOf(worktrees) !== 0) {
    return { advanced: false, reason: `could not resolve local branch attachment: ${firstErrorLine(textOf(worktrees)) || 'git worktree list failed'}`, blockingDirtyPaths: [] };
  }
  const attached = attachedWorktreeForRef(worktrees.stdout, localRef);
  if (attached) {
    const status = await callGit(runGit, ['-C', attached.path, 'status', '--porcelain=v1', '-z'], 15_000);
    if (statusOf(status) !== 0) {
      return { advanced: false, reason: `could not inspect attached worktree ${attached.path}: ${firstErrorLine(textOf(status)) || 'git status failed'}`, blockingDirtyPaths: [] };
    }
    const dirtyPaths = porcelainDirtyPaths(status.stdout);
    if (dirtyPaths.length) {
      return {
        advanced: false,
        reason: `This project's checkout is dirty and cannot advance. Attached worktree: ${attached.path}.`,
        attachedWorktreePath: attached.path,
        blockingDirtyPaths: dirtyPaths,
      };
    }

    // Do not move an attached branch ref behind Git's back. A clean fast-forward
    // updates both the ref and the attached checkout, preventing a stale tree
    // from masquerading as an uncommitted reverse overlay.
    const fastForward = await callGit(runGit, ['-C', attached.path, 'merge', '--ff-only', publishTip], 30_000);
    if (statusOf(fastForward) !== 0) {
      return {
        advanced: false,
        reason: `could not advance attached worktree ${attached.path} to the published tip: ${firstErrorLine(textOf(fastForward)) || 'git merge --ff-only failed'}`,
        blockingDirtyPaths: [],
      };
    }
    return { advanced: true, reason: null, blockingDirtyPaths: [] };
  }

  const updated = await callGit(runGit, ['update-ref', localRef, publishTip, localTip], 15_000);
  if (statusOf(updated) !== 0) {
    return { advanced: false, reason: `local branch ref did not advance: ${firstErrorLine(textOf(updated)) || 'git update-ref failed'}`, blockingDirtyPaths: [] };
  }
  return { advanced: true, reason: null, blockingDirtyPaths: [] };
}

export function describeAutoPushRecoveryCondition(recovery = {}) {
  const ahead = Number(recovery.ahead) || 0;
  const behind = Number(recovery.behind) || 0;
  const conflictingPaths = Array.isArray(recovery.conflictingPaths) ? recovery.conflictingPaths.filter(Boolean) : [];
  const blockingDirtyPaths = Array.isArray(recovery.localRefAdvance?.blockingDirtyPaths)
    ? recovery.localRefAdvance.blockingDirtyPaths.filter(Boolean)
    : [];

  if (recovery.gateName === 'attributed-commit-reachable') {
    return {
      whatHappened: 'Integration never landed the attributed run commit on the publish branch.',
      actionLabel: 'Return this publication to integration; do not retry the push until the commit is integrated.',
    };
  }

  if (blockingDirtyPaths.length) {
    const preview = formatBoundedPathPreview(blockingDirtyPaths);
    return {
      whatHappened: 'Orbit published the recovered commit but could not safely advance the local branch ref.',
      actionLabel: `This project's checkout is dirty and cannot advance. Commit or discard changes to the dirty path${blockingDirtyPaths.length === 1 ? '' : 's'}${preview ? ` ${preview}` : ''}, then update the branch from the remote.`,
    };
  }
  if (behind > 0 && ahead === 0) {
    return {
      whatHappened: 'The local branch is out of date with its remote.',
      actionLabel: 'Update the branch from the remote, then push again if local commits remain.',
    };
  }
  if (ahead > 0 && behind === 0) {
    return {
      whatHappened: 'The local branch has unpublished commits.',
      actionLabel: 'Push the unpublished commits to the remote.',
    };
  }
  if (ahead > 0 && behind > 0 && conflictingPaths.length === 0) {
    return {
      whatHappened: 'Both the local branch and remote branch moved, but no conflicting paths were detected.',
      actionLabel: 'Merge the remote branch into the local branch, then push again.',
    };
  }
  if (conflictingPaths.length) {
    // This action may only refer to named conflicting paths when it lists them.
    const preview = formatBoundedPathPreview(conflictingPaths);
    return {
      whatHappened: 'Both the local branch and remote branch moved with conflicting paths.',
      actionLabel: `Resolve the conflicting path${conflictingPaths.length === 1 ? '' : 's'}: ${preview}, then push again.`,
    };
  }
  return {
    whatHappened: 'Orbit could not publish local commits after auto-push recovery.',
    actionLabel: 'Review the recorded publication error, then push again.',
  };
}

async function safetyGate({ runGit, commit, publishTip, upstreamRef, requireUpstreamIntegrated }) {
  const checks = [];
  const publishTipExists = await callGit(runGit, ['cat-file', '-e', `${publishTip}^{commit}`], 10_000);
  checks.push({ name: 'publish-tip-exists', ok: statusOf(publishTipExists) === 0, detail: publishTip, errorLine: firstErrorLine(textOf(publishTipExists)) });

  const commitExists = await callGit(runGit, ['cat-file', '-e', `${commit}^{commit}`], 10_000);
  checks.push({ name: 'attributed-commit-exists', ok: statusOf(commitExists) === 0, detail: commit, errorLine: firstErrorLine(textOf(commitExists)) });

  const reachable = await callGit(runGit, ['merge-base', '--is-ancestor', commit, publishTip], 15_000);
  checks.push({ name: 'attributed-commit-reachable', ok: statusOf(reachable) === 0, detail: commit, errorLine: firstErrorLine(textOf(reachable)) });

  if (requireUpstreamIntegrated) {
    const integrated = await callGit(runGit, ['merge-base', '--is-ancestor', upstreamRef, publishTip], 15_000);
    checks.push({ name: 'fetched-upstream-integrated', ok: statusOf(integrated) === 0, detail: upstreamRef, errorLine: firstErrorLine(textOf(integrated)) });
  }
  return { ok: checks.every(check => check.ok), checks };
}

export async function recoverNonFastForwardPush({
  runGit,
  commit,
  publishTip: suppliedPublishTip = null,
  advanceLocalRef = true,
  remote,
  branch,
  upstreamRef,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  delaysMs = DEFAULT_DIVERGENCE_RECOVERY_DELAYS_MS,
  pushTimeoutMs = DEFAULT_RECOVERY_PUSH_TIMEOUT_MS,
  pushCommit = null,
  now = () => new Date().toISOString(),
  log = () => {},
} = {}) {
  if (typeof runGit !== 'function') throw new TypeError('runGit is required');
  if (!COMMIT_RE.test(String(commit || '')) || !REMOTE_RE.test(String(remote || '')) || !safeBranchName(branch) || upstreamRef !== `${remote}/${branch}`) {
    return { ok: false, category: 'unsafe-target', attempts: 0, ahead: null, behind: null, conflictingPaths: [], reason: 'publish target is incomplete' };
  }

  const delays = Array.isArray(delaysMs) ? delaysMs.map(Number).filter(ms => Number.isFinite(ms) && ms >= 0) : [...DEFAULT_DIVERGENCE_RECOVERY_DELAYS_MS];
  const pushTimeout = Math.max(1, Number(pushTimeoutMs) || DEFAULT_RECOVERY_PUSH_TIMEOUT_MS);
  const maxAttempts = delays.length + 1;
  let latestCounts = { ahead: null, behind: null };
  let integrated = false;
  let integrationStrategy = null;
  let pushAttempted = false;
  const localTipResult = await callGit(runGit, ['rev-parse', '--verify', `refs/heads/${branch}`], 10_000);
  let publishTip = suppliedPublishTip == null
    ? String(localTipResult.stdout || '').trim()
    : String(suppliedPublishTip || '').trim();
  if (suppliedPublishTip != null) {
    const suppliedTip = await callGit(runGit, ['rev-parse', '--verify', `${publishTip}^{commit}`], 10_000);
    publishTip = String(suppliedTip.stdout || '').trim();
    if (statusOf(suppliedTip) !== 0 || !COMMIT_RE.test(publishTip)) {
      return { ok: false, category: 'safety-gate-failed', attempts: 0, ahead: null, behind: null, conflictingPaths: [], pushAttempted, integrationStrategy, reason: textOf(suppliedTip) || 'supplied publish tip is unavailable' };
    }
  }
  if (statusOf(localTipResult) !== 0 || !COMMIT_RE.test(publishTip)) {
    return { ok: false, category: 'safety-gate-failed', attempts: 0, ahead: null, behind: null, conflictingPaths: [], pushAttempted, integrationStrategy, reason: textOf(localTipResult) || 'local publish tip is unavailable' };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const fetched = await callGit(runGit, ['fetch', '--quiet', '--no-tags', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`], 30_000);
    if (statusOf(fetched) !== 0) {
      const category = categoryOf(fetched);
      if (attempt < maxAttempts && ['timeout', 'remote-unavailable'].includes(category)) {
        await wait(delays[attempt - 1]);
        continue;
      }
      return { ok: false, category, attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, reason: textOf(fetched) || 'fetch failed' };
    }

    const fetchedHeadResult = await callGit(runGit, ['rev-parse', '--verify', upstreamRef], 10_000);
    const expectedRemoteHead = String(fetchedHeadResult.stdout || '').trim().toLowerCase();
    if (statusOf(fetchedHeadResult) !== 0 || !/^[0-9a-f]{40}$/.test(expectedRemoteHead)) {
      return { ok: false, category: 'safety-gate-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, reason: textOf(fetchedHeadResult) || 'fetched remote head is unavailable' };
    }

    const counts = await callGit(runGit, ['rev-list', '--left-right', '--count', `${publishTip}...${upstreamRef}`], 15_000);
    if (statusOf(counts) !== 0) {
      return { ok: false, category: 'safety-gate-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, reason: textOf(counts) || 'divergence count failed' };
    }
    latestCounts = countPair(counts.stdout);

    const before = await safetyGate({ runGit, commit, publishTip, upstreamRef, requireUpstreamIntegrated: false });
    if (!before.ok) {
      const gateFailure = failedGateEvidence(before, 'pre-integration');
      return { ok: false, category: 'safety-gate-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, safetyGates: { before }, ...gateFailure, reason: safetyGateFailureReason(before, 'pre-integration', { commit, publishTip }) };
    }

    if (latestCounts.behind > 0) {
      // A stale checkout has no local-only commits, so preserve linear history
      // with a fast-forward. Once both sides have commits, the canonical Orbit
      // convention remains an explicit merge (never rebase/reset/force-push).
      const purelyBehind = latestCounts.ahead === 0;
      if (purelyBehind) {
        publishTip = expectedRemoteHead;
      } else {
        const mergeTree = await callGit(runGit, ['merge-tree', '--write-tree', publishTip, upstreamRef], 120_000);
        const treeHash = String(mergeTree.stdout || '').split(/\r?\n/).map(line => line.trim()).find(line => COMMIT_RE.test(line)) || '';
        if (statusOf(mergeTree) !== 0 || !COMMIT_RE.test(treeHash)) {
          return {
            ok: false,
            category: 'integration-conflict',
            attempts: attempt,
            ...latestCounts,
            conflictingPaths: mergeTreeConflictPaths(mergeTree),
            pushAttempted,
            integrationStrategy: 'ref-merge',
            localCommitsIntact: true,
            reason: textOf(mergeTree) || 'ref merge conflict',
          };
        }
        const mergeCommit = await callGit(runGit, [
          'commit-tree', treeHash,
          '-p', publishTip,
          '-p', upstreamRef,
          '-m', `[Orbit auto-push] integrate ${upstreamRef}`,
        ], 30_000);
        const mergeCommitHash = String(mergeCommit.stdout || '').trim();
        if (statusOf(mergeCommit) !== 0 || !COMMIT_RE.test(mergeCommitHash)) {
          return { ok: false, category: 'safety-gate-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy: 'ref-merge', reason: textOf(mergeCommit) || 'could not create ref-only merge commit' };
        }
        publishTip = mergeCommitHash;
      }
      integrated = true;
      integrationStrategy = purelyBehind ? 'fast-forward' : 'ref-merge';
    }

    // These gates intentionally rerun after remote integration and immediately
    // before push. The ordinary push also runs the repository's pre-push hook;
    // no --no-verify escape is used.
    const after = await safetyGate({ runGit, commit, publishTip, upstreamRef, requireUpstreamIntegrated: true });
    if (!after.ok) {
      const gateFailure = failedGateEvidence(after, 'post-integration');
      return { ok: false, category: 'safety-gate-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, safetyGates: { before, after }, ...gateFailure, reason: safetyGateFailureReason(after, 'post-integration', { commit, publishTip }) };
    }


    // Product publication authority requires an explicit remote-head CAS.
    // The fetch above establishes the expected head; this direct remote read is
    // immediately before push and refuses the turn if another publisher moved
    // the target in between. Ordinary fast-forward rejection remains a second
    // server-side guard, not the primary proof.
    const targetRef = `refs/heads/${branch}`;
    const beforePushProbe = await callGit(runGit, ['ls-remote', '--exit-code', '--heads', remote, targetRef], 15_000);
    const observedBeforePush = remoteHeadFromLsRemote(beforePushProbe, targetRef);
    const remoteHeadCas = {
      fetchedImmediatelyBeforePush: true,
      expectedRemoteHead,
      observedBefore: observedBeforePush,
      observedAfter: null,
      staleRejected: true,
      verified: false,
    };
    if (!observedBeforePush) {
      return { ok: false, category: 'remote-head-unavailable', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, remoteHeadCas, reason: textOf(beforePushProbe) || 'remote head could not be observed immediately before push' };
    }
    if (observedBeforePush !== expectedRemoteHead) {
      return { ok: false, category: 'stale-remote-head', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, remoteHeadCas, reason: `remote head changed after fetch: expected ${expectedRemoteHead}, observed ${observedBeforePush}` };
    }

    const pushArgs = ['push', '--porcelain', remote, `${publishTip}:refs/heads/${branch}`];
    const pushed = pushCommit
      ? await pushCommit({ tip: publishTip, args: pushArgs, timeoutMs: pushTimeout })
      : await callGit(runGit, pushArgs, pushTimeout);
    pushAttempted = pushed?.attempted !== false;
    if (statusOf(pushed) === 0) {
      const afterPushProbe = await callGit(runGit, ['ls-remote', '--exit-code', '--heads', remote, targetRef], 15_000);
      const observedAfterPush = remoteHeadFromLsRemote(afterPushProbe, targetRef);
      remoteHeadCas.observedAfter = observedAfterPush;
      if (observedAfterPush !== publishTip.toLowerCase()) {
        return { ok: false, category: 'remote-verification-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, remoteHeadCas, reason: textOf(afterPushProbe) || `remote head ${observedAfterPush || 'missing'} does not equal published tip ${publishTip}` };
      }
      const exactReachability = await callGit(runGit, ['merge-base', '--is-ancestor', commit, observedAfterPush], 15_000);
      if (statusOf(exactReachability) !== 0) {
        return { ok: false, category: 'remote-verification-failed', attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, remoteHeadCas, reason: `integrated commit ${commit} is not reachable from verified remote head ${observedAfterPush}` };
      }
      remoteHeadCas.verified = true;
      const localRefAdvance = advanceLocalRef
        ? await advanceLocalRefIfSafe({ runGit, branch, localTip: String(localTipResult.stdout || '').trim(), publishTip })
        : { advanced: false, reason: 'detached-publish-tip-preserved-operator-checkout' };
      return {
        ok: true,
        category: null,
        attempts: attempt,
        ...latestCounts,
        conflictingPaths: [],
        integrated,
        integrationStrategy,
        pushAttempted,
        localRefAdvance,
        publishedAt: now(),
        safetyGates: { before, after },
        remoteHeadCas,
        integratedReachability: {
          verified: true,
          remote,
          ref: targetRef,
          observedRemoteHead: observedAfterPush,
          containsCommit: commit,
          integratedCommit: commit,
        },
        push: {
          attempted: true,
          exitCode: 0,
          category: null,
          remote,
          branch,
          refspec: `${publishTip}:refs/heads/${branch}`,
          stderrSummary: '',
          recoveryAttempt: attempt,
        },
      };
    }

    const category = categoryOf(pushed);
    log(`[auto-push-recovery] attempt=${attempt}/${maxAttempts} branch=${branch} ahead=${latestCounts.ahead} behind=${latestCounts.behind} category=${category}`);
    if (category !== 'non-fast-forward' || attempt >= maxAttempts) {
      return { ok: false, category, attempts: attempt, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, reason: `${category}: ${textOf(pushed) || 'push failed'}` };
    }
    await wait(delays[attempt - 1]);
  }

  return { ok: false, category: 'attempts-exhausted', attempts: maxAttempts, ...latestCounts, conflictingPaths: [], pushAttempted, integrationStrategy, reason: 'bounded recovery attempts exhausted' };
}

function publishedDirtyCheckoutSummary(recovery, localRefAdvance) {
  const bounded = formatBoundedPathList(localRefAdvance?.blockingDirtyPaths);
  const worktree = localRefAdvance?.attachedWorktreePath
    || (/\bAttached worktree:\s*(.+?)\.?$/.exec(String(localRefAdvance?.reason || ''))?.[1] || '').trim();
  const lead = "This project's checkout is dirty and cannot advance.";
  const action = 'Commit, discard, or gitignore the uncommitted files, then update the branch from the remote.';
  const published = `Published at ${recovery.publishedAt} after ${recovery.attempts}-attempt recovery; the local branch ref was not advanced.`;
  const where = worktree ? ` Attached worktree: ${worktree}.` : '';
  const pathPart = bounded.preview ? ` Paths: ${bounded.preview}.` : '';
  return `${lead} ${action} ${published}${where}${pathPart}`;
}

export function buildAutoPushRecoveryRecord(recovery, { branch = null, upstream = null } = {}) {
  if (recovery?.ok) {
    const localRefAdvance = recovery.localRefAdvance || null;
    const dirtyBlocked = localRefAdvance?.advanced === false
      && Array.isArray(localRefAdvance.blockingDirtyPaths)
      && localRefAdvance.blockingDirtyPaths.filter(Boolean).length > 0;
    return {
      status: 'published', strategy: recovery.integrationStrategy || 'direct', branch, upstream,
      ahead: recovery.ahead, behind: recovery.behind, attempts: recovery.attempts,
      publishedAt: recovery.publishedAt,
      localRefAdvance,
      summary: dirtyBlocked
        ? publishedDirtyCheckoutSummary(recovery, localRefAdvance)
        : localRefAdvance?.advanced === false
          ? `Published at ${recovery.publishedAt} after ${recovery.attempts}-attempt recovery; local branch ref was not advanced: ${localRefAdvance.reason || 'safety gate did not permit it'}.`
          : `Shipped locally, published at ${recovery.publishedAt} after ${recovery.attempts}-attempt recovery.`,
    };
  }
  if (recovery?.gateName === 'attributed-commit-reachable') {
    return {
      status: 'alarm', strategy: recovery?.integrationStrategy || 'direct', branch, upstream,
      ahead: recovery?.ahead ?? null, behind: recovery?.behind ?? null,
      attempts: recovery?.attempts || 1,
      conflictingPaths: recovery?.conflictingPaths || [],
      category: recovery?.category || 'safety-gate-failed',
      gateName: recovery.gateName,
      gatePhase: recovery?.gatePhase || null,
      firstErrorLine: recovery?.firstErrorLine || firstErrorLine(recovery?.reason),
      summary: 'Integration never landed the attributed run commit on the publish branch; publication must return to integration before any push retry.',
    };
  }
  if (Number(recovery?.ahead) === 0 && Number(recovery?.behind) === 0 && !(recovery?.conflictingPaths || []).length) {
    return {
      status: 'info', strategy: recovery?.integrationStrategy || 'direct', branch, upstream,
      ahead: 0, behind: 0, attempts: recovery?.attempts || 1,
      conflictingPaths: [], category: recovery?.category || 'already-in-sync',
      summary: `Already in sync with ${upstream || 'the tracked upstream'}; no divergence needs action.`,
    };
  }
  return {
    status: 'alarm', strategy: recovery?.integrationStrategy || 'direct', branch, upstream,
    ahead: recovery?.ahead ?? null, behind: recovery?.behind ?? null,
    attempts: recovery?.attempts || 1,
    conflictingPaths: recovery?.conflictingPaths || [],
    category: recovery?.category || 'unknown',
    gateName: recovery?.gateName || null,
    gatePhase: recovery?.gatePhase || null,
    firstErrorLine: recovery?.firstErrorLine || firstErrorLine(recovery?.reason),
    summary: recovery?.gateName
      ? `Publication recovery stopped at ${recovery.gateName}: ${recovery.firstErrorLine || 'gate returned false without detail'}`
      : `Publication recovery stopped after ${recovery?.attempts || 1} attempt(s); local commits preserved.`,
  };
}

export function persistAutoPushRecoveryRecord(db, queueRowId, record) {
  const rowId = Number(queueRowId);
  if (!Number.isSafeInteger(rowId) || rowId <= 0) return false;
  const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(rowId);
  if (!row) return false;
  let metadata = {};
  try { metadata = JSON.parse(row.metadata || '{}') || {}; } catch { metadata = {}; }
  metadata.autoPushRecovery = record;
  const changed = db.prepare('UPDATE prompts SET metadata = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(JSON.stringify(metadata), rowId);
  return Number(changed.changes || 0) === 1;
}

export const _internal = { advanceLocalRefIfSafe, assertRecoveryGitArgsSafe, attachedWorktreeForRef, categoryOf, countPair, porcelainDirtyPaths, safetyGate, safeBranchName, statusOf };
