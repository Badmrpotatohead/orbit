import { resolve } from 'node:path';
import { spawnSync } from './managed-child-process.js';
import { readFileSync } from 'node:fs';
import { configPath } from './paths.js';
import { clearStartupWorkspaceSyncDegradation, recordStartupWorkspaceSyncDegradation } from './startup-workspace-sync-state.js';

export const DEV_WORKSPACE_SYNC_TIMEOUTS = Object.freeze({
  fetch: 120_000,
  inspect: 20_000,
  updateRef: 20_000,
  fastForward: 120_000,
});

export function sourceCurrencyGit(cwd) {
  return (args, { timeoutMs = DEV_WORKSPACE_SYNC_TIMEOUTS.inspect } = {}) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
    for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) delete env[key];
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, env, windowsHide: true });
    return { ok: result.status === 0 && !result.error, stdout: result.stdout || '', stderr: result.stderr || result.error?.message || '' };
  };
}

// Shared by npm, the desktop main process and direct server preflight.
export function checkSourceCurrency({ cwd = process.cwd(), git = sourceCurrencyGit(cwd), config, stateOptions, log = console.log } = {}) {
  if (!config) { try { config = JSON.parse(readFileSync(configPath, 'utf8')); } catch { config = {}; } }
  const policy = resolveDevWorkspaceSyncPolicy(config, cwd);
  // Source currency is always measured against the published Orbit code.
  policy.remote = 'origin'; policy.canonicalBranch = 'master';
  let outcome;
  try { outcome = runDevWorkspaceSync({ git, policy, strictCurrency: true, log }); }
  catch (error) { outcome = refusal('dev-sync-failed', error.message); }
  if (outcome.ok) clearStartupWorkspaceSyncDegradation(stateOptions);
  else {
    const reflog = git(['reflog', '-n', '1', '--format=%h %gs', 'HEAD']);
    const canonicalReflog = git(['reflog', '-n', '1', '--format=%h %gs', 'refs/heads/master']);
    outcome.reflog = resultText(reflog) || 'reflog unavailable';
    outcome.message += `; latest HEAD reflog: ${outcome.reflog}; master reflog: ${resultText(canonicalReflog) || 'unavailable'}`;
    recordStartupWorkspaceSyncDegradation({ ...outcome, sourceCurrency: true, project: policy.project || 'orbit', cwd }, stateOptions);
    log(`[dev-sync] started from a stale checkout: ${outcome.message}`);
  }
  return outcome;
}




function comparablePath(value) {
  const normalized = resolve(String(value || '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function branchName(value) {
  return String(value || '').trim().replace(/^refs\/heads\//, '');
}

function resultText(result) {
  return String(result?.stdout || '').trim();
}

function resultError(result) {
  return String(result?.stderr || result?.error || 'git command failed').trim();
}

function porcelainText(result) {
  return String(result?.stdout || '').replace(/(?:\r?\n)+$/, '');
}

function parseCounts(result) {
  if (!result?.ok) return null;
  const [ahead, behind] = resultText(result).split(/\s+/).map(Number);
  return Number.isInteger(ahead) && Number.isInteger(behind) ? { ahead, behind } : null;
}

function statusPaths(text) {
  return String(text || '').split(/\r?\n/).filter(Boolean).map((line) => {
    const raw = line.length > 3 ? line.slice(3).trim() : line.trim();
    const renamed = raw.includes(' -> ') ? raw.split(' -> ').at(-1) : raw;
    return renamed.replace(/^"|"$/g, '').replace(/\\/g, '/');
  }).filter(Boolean);
}

function nameOnlyPaths(text) {
  return String(text || '').split(/\r?\n/).map(path => path.trim().replace(/\\/g, '/')).filter(Boolean);
}

function checkedGit(git, args, timeoutMs) {
  return git(args, { timeoutMs });
}

export function resolveDevWorkspaceSyncPolicy(config = {}, cwd = process.cwd()) {
  const wanted = comparablePath(cwd);
  const entry = Object.entries(config?.projects || {}).find(([, project]) => (
    project?.path && comparablePath(project.path) === wanted
  ));
  const project = entry?.[1] || null;
  return {
    project: entry?.[0] || null,
    remote: String(project?.gitPublish?.remote || 'origin').trim() || 'origin',
    canonicalBranch: branchName(
      project?.gitPublish?.branch
      || project?.settings?.worktree?.canonicalBranch
      || 'master',
    ) || 'master',
    workspaceBranch: branchName(project?.settings?.worktree?.workspaceBranch) || null,
  };
}

function refusal(reason, message, extra = {}) {
  return { ok: false, action: 'refused', reason, message, ...extra };
}

/**
 * Synchronize a source checkout before launch. strictCurrency is the shared
 * runtime policy; the legacy dev API retains its dirty-work preservation path.
 *
 * This path is intentionally stricter than the ordinary app-start reconciler:
 * dev startup must never run stale source. It fetches first, fast-forwards
 * clean behind-only history, permits clean ahead-only history that already
 * contains the fetched tip, and refuses every shape that needs judgment.
 */
export function runDevWorkspaceSync({
  git,
  policy,
  log = () => {},
  strictCurrency = false,
} = {}) {
  if (typeof git !== 'function') throw new TypeError('runDevWorkspaceSync requires a git runner');
  const remote = String(policy?.remote || 'origin').trim() || 'origin';
  const canonicalBranch = branchName(policy?.canonicalBranch || 'master') || 'master';
  const workspaceBranch = strictCurrency ? null : branchName(policy?.workspaceBranch) || null;
  const canonicalRef = `refs/heads/${canonicalBranch}`;
  const remoteRef = `refs/remotes/${remote}/${canonicalBranch}`;

  log(`[dev-sync] fetching ${remote}/${canonicalBranch}`);
  const fetched = checkedGit(git, ['fetch', remote, canonicalBranch, '--prune'], DEV_WORKSPACE_SYNC_TIMEOUTS.fetch);
  if (!fetched.ok) {
    return refusal('fetch-failed', `Could not fetch ${remote}/${canonicalBranch}: ${resultError(fetched)}`);
  }

  const branchResult = checkedGit(git, ['symbolic-ref', '--quiet', '--short', 'HEAD'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  if (!branchResult.ok) return refusal('detached-head', 'Dev startup requires a checked-out branch.');
  const currentBranch = resultText(branchResult);
  const expectedBranch = workspaceBranch || canonicalBranch;
  if (!strictCurrency && currentBranch !== expectedBranch) {
    return refusal('unexpected-branch', `Dev startup expected '${expectedBranch}' but found '${currentBranch}'.`, { currentBranch, expectedBranch });
  }

  const status = checkedGit(git, ['status', '--porcelain=v1', '--untracked-files=all'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  if (!status.ok) return refusal('status-unreadable', `Could not inspect the dev checkout: ${resultError(status)}`);
  const initialStatusText = porcelainText(status);
  const dirtyPaths = statusPaths(initialStatusText);

  const remoteTipResult = checkedGit(git, ['rev-parse', '--verify', `${remoteRef}^{commit}`], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const headTipResult = checkedGit(git, ['rev-parse', '--verify', 'HEAD^{commit}'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  if (!remoteTipResult.ok || !headTipResult.ok) {
    return refusal('tip-unreadable', `Could not resolve the fetched or local dev revision: ${resultError(!remoteTipResult.ok ? remoteTipResult : headTipResult)}`);
  }
  const remoteTip = resultText(remoteTipResult).toLowerCase();
  const headTip = resultText(headTipResult).toLowerCase();
  const remoteWorkspaceCounts = parseCounts(checkedGit(
    git,
    ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`],
    DEV_WORKSPACE_SYNC_TIMEOUTS.inspect,
  ));
  if (!remoteWorkspaceCounts) return refusal('workspace-relationship-unreadable', `Could not compare HEAD with ${remote}/${canonicalBranch}.`);
  if (strictCurrency) {
    // Compare each layer with HEAD independently: an index at origin is not
    // evidence that the files being executed are at origin.
    const index = checkedGit(git, ['diff', '--cached', '--name-only', 'HEAD', '--'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    const tree = checkedGit(git, ['diff', '--name-only', 'HEAD', '--'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!index.ok || !tree.ok) return refusal('status-unreadable', 'Could not compare index and working tree with HEAD.');
    const staleIndex = Boolean(resultText(index));
    const staleTree = Boolean(resultText(tree));
    if (remoteWorkspaceCounts.ahead || staleIndex || staleTree || initialStatusText) {
      return refusal('source-currency', `ahead ${remoteWorkspaceCounts.ahead}, behind ${remoteWorkspaceCounts.behind}${staleIndex ? ', stale index' : ''}${staleTree ? ', stale tree' : ''}${initialStatusText && !staleIndex && !staleTree ? ', untracked files' : ''}`, {
        ...remoteWorkspaceCounts, staleIndex, staleTree, dirtyPaths, revision: headTip, remoteRevision: remoteTip,
      });
    }
  }
  if (remoteWorkspaceCounts.ahead > 0 && remoteWorkspaceCounts.behind > 0) {
    return refusal(
      'workspace-diverged',
      `Dev startup preserved ${remoteWorkspaceCounts.ahead} local workspace commit(s) that diverge from ${remote}/${canonicalBranch}.`,
      { ...remoteWorkspaceCounts },
    );
  }

  let canonicalTip = null;
  let canonicalCounts = null;
  let targetTip = remoteTip;
  let targetRef = remoteRef;
  if (workspaceBranch) {
    const canonicalTipResult = checkedGit(git, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!canonicalTipResult.ok) return refusal('canonical-tip-unreadable', `Could not resolve local ${canonicalBranch}: ${resultError(canonicalTipResult)}`);
    canonicalTip = resultText(canonicalTipResult).toLowerCase();
    canonicalCounts = parseCounts(checkedGit(
      git,
      ['rev-list', '--left-right', '--count', `${canonicalRef}...${remoteRef}`],
      DEV_WORKSPACE_SYNC_TIMEOUTS.inspect,
    ));
    if (!canonicalCounts) return refusal('canonical-relationship-unreadable', `Could not compare local ${canonicalBranch} with ${remote}/${canonicalBranch}.`);
    if (canonicalCounts.ahead > 0 && canonicalCounts.behind > 0) {
      return refusal(
        'canonical-diverged',
        `Dev startup preserved ${canonicalCounts.ahead} local ${canonicalBranch} commit(s) that diverge from ${remote}/${canonicalBranch}.`,
        { canonicalAhead: canonicalCounts.ahead, canonicalBehind: canonicalCounts.behind },
      );
    }
    if (canonicalCounts.ahead > 0) {
      // Clean ahead-only canonical work already contains every fetched remote
      // commit. Keep it as the target instead of forcing publication at launch.
      targetTip = canonicalTip;
      targetRef = canonicalRef;
    }
    if (canonicalCounts.behind > 0) {
      const worktrees = checkedGit(git, ['worktree', 'list', '--porcelain'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
      if (!worktrees.ok) return refusal('worktree-list-unreadable', `Could not verify whether ${canonicalBranch} is checked out elsewhere.`);
      if (resultText(worktrees).split(/\r?\n/).includes(`branch ${canonicalRef}`)) {
        return refusal('canonical-checked-out-elsewhere', `Local ${canonicalBranch} is checked out in another worktree and cannot be advanced safely.`);
      }
    }
  }

  const workspaceCounts = targetRef === remoteRef
    ? remoteWorkspaceCounts
    : parseCounts(checkedGit(
      git,
      ['rev-list', '--left-right', '--count', `HEAD...${targetRef}`],
      DEV_WORKSPACE_SYNC_TIMEOUTS.inspect,
    ));
  if (!workspaceCounts) return refusal('workspace-canonical-relationship-unreadable', `Could not compare ${expectedBranch} with local ${canonicalBranch}.`);
  if (workspaceCounts.ahead > 0 && workspaceCounts.behind > 0) {
    return refusal(
      'workspace-canonical-diverged',
      `Dev startup preserved local commits because ${expectedBranch} diverges from local ${canonicalBranch}.`,
      { ...workspaceCounts },
    );
  }

  const needsMovement = workspaceCounts.behind > 0 || Boolean(workspaceBranch && canonicalCounts.behind > 0);
  let stashedDirtyWork = null;
  let stashedDirtyWorkOid = null;
  const restoreDirtyWork = () => {
    if (!stashedDirtyWork) return { ok: true };
    const restored = checkedGit(git, ['-c', 'core.autocrlf=false', 'stash', 'pop', '--index', stashedDirtyWork], DEV_WORKSPACE_SYNC_TIMEOUTS.fastForward);
    if (!restored.ok) {
      return refusal(
        'dirty-restore-failed',
        `The checkout synchronized, but Orbit could not restore the preserved local changes: ${resultError(restored)}`,
        { dirtyPaths, blockingFile: dirtyPaths[0] || null, stashRef: stashedDirtyWork, stashOid: stashedDirtyWorkOid },
      );
    }
    const restoredStatus = checkedGit(git, ['status', '--porcelain=v1', '--untracked-files=all'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!restoredStatus.ok || porcelainText(restoredStatus) !== initialStatusText) {
      return refusal(
        'dirty-restore-verification-failed',
        'The checkout synchronized, but the restored local-change set did not match the pre-sync snapshot.',
        { dirtyPaths, blockingFile: dirtyPaths[0] || null },
      );
    }
    log(`[dev-sync] restored ${dirtyPaths.length} non-overlapping local change${dirtyPaths.length === 1 ? '' : 's'} after synchronization`);
    return { ok: true };
  };

  if (initialStatusText && !needsMovement) {
    log(`[dev-sync] checkout already contains the target revision; preserved ${dirtyPaths.length} local change${dirtyPaths.length === 1 ? '' : 's'}`);
    return {
      ok: true,
      action: 'current-with-local-changes',
      remote,
      canonicalBranch,
      workspaceBranch,
      revision: headTip,
      remoteRevision: remoteTip,
      localAhead: Number(remoteWorkspaceCounts.ahead || 0),
      dirtyPaths,
    };
  }

  if (initialStatusText) {
    const incoming = checkedGit(git, ['diff', '--name-only', 'HEAD', targetRef, '--'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!incoming.ok) {
      return refusal('dirty-overlap-unreadable', 'Could not prove whether local changes overlap the incoming synchronization.', {
        dirtyPaths,
        blockingFile: dirtyPaths[0] || null,
      });
    }
    const incomingPaths = new Set(nameOnlyPaths(resultText(incoming)).map(path => path.toLowerCase()));
    const overlap = dirtyPaths.filter(path => incomingPaths.has(path.toLowerCase()));
    if (overlap.length) {
      return refusal(
        'dirty-overlap',
        `Dev startup cannot synchronize because local file ${overlap[0]} overlaps an incoming change.`,
        { dirtyPaths, incomingPaths: [...incomingPaths], blockingFile: overlap[0] },
      );
    }
    const stashed = checkedGit(
      git,
      ['-c', 'core.autocrlf=false', 'stash', 'push', '--include-untracked', '--message', 'orbit-workspace-sync-preserve'],
      DEV_WORKSPACE_SYNC_TIMEOUTS.fastForward,
    );
    if (!stashed.ok) {
      return refusal('dirty-preservation-failed', `Could not preserve non-overlapping local changes before synchronization: ${resultError(stashed)}`, {
        dirtyPaths,
        blockingFile: dirtyPaths[0] || null,
      });
    }
    stashedDirtyWork = 'stash@{0}';
    const stashRef = checkedGit(git, ['rev-parse', '--verify', 'refs/stash'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!stashRef.ok) {
      const restored = restoreDirtyWork();
      return restored.ok ? refusal('dirty-preservation-unverifiable', 'Git reported a preserved local-change stash, but Orbit could not verify it.', {
        dirtyPaths,
        blockingFile: dirtyPaths[0] || null,
      }) : restored;
    }
    stashedDirtyWorkOid = resultText(stashRef);
    log(`[dev-sync] preserved ${dirtyPaths.length} non-overlapping local change${dirtyPaths.length === 1 ? '' : 's'} at ${stashedDirtyWorkOid.slice(0, 12)}`);
  }

  // Fence every fact immediately before the first mutation. A concurrent edit,
  // checkout switch, fetch, or ref update aborts the launch without moving HEAD.
  // The branch baseline is the pre-check name. Source currency allows a checkout
  // that is not canonical master; a stable name is not a mid-sync change.
  const fenceStatus = checkedGit(git, ['status', '--porcelain=v1', '--untracked-files=all'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const fenceBranch = checkedGit(git, ['symbolic-ref', '--quiet', '--short', 'HEAD'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const fenceHead = checkedGit(git, ['rev-parse', '--verify', 'HEAD^{commit}'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const fenceRemote = checkedGit(git, ['rev-parse', '--verify', `${remoteRef}^{commit}`], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  if (!fenceStatus.ok || porcelainText(fenceStatus) || !fenceBranch.ok || resultText(fenceBranch) !== currentBranch
      || !fenceHead.ok || resultText(fenceHead).toLowerCase() !== headTip
      || !fenceRemote.ok || resultText(fenceRemote).toLowerCase() !== remoteTip) {
    const restored = restoreDirtyWork();
    return restored.ok ? refusal('state-changed-before-sync', 'The checkout changed while dev synchronization was preparing; nothing was advanced.') : restored;
  }
  if (workspaceBranch) {
    const fenceCanonical = checkedGit(git, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
    if (!fenceCanonical.ok || resultText(fenceCanonical).toLowerCase() !== canonicalTip) {
      const restored = restoreDirtyWork();
      return restored.ok ? refusal('canonical-changed-before-sync', `Local ${canonicalBranch} changed while dev synchronization was preparing; nothing was advanced.`) : restored;
    }
  }

  if (workspaceBranch && canonicalCounts.behind > 0) {
    const advancedCanonical = checkedGit(
      git,
      ['update-ref', canonicalRef, remoteTip, canonicalTip],
      DEV_WORKSPACE_SYNC_TIMEOUTS.updateRef,
    );
    if (!advancedCanonical.ok) {
      const restored = restoreDirtyWork();
      return restored.ok ? refusal('canonical-fast-forward-failed', `Could not advance local ${canonicalBranch}: ${resultError(advancedCanonical)}`) : restored;
    }
    log(`[dev-sync] advanced local ${canonicalBranch} by ${canonicalCounts.behind} commit(s)`);
  }

  if (workspaceCounts.behind > 0) {
    const merged = checkedGit(
      git,
      ['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', targetTip],
      DEV_WORKSPACE_SYNC_TIMEOUTS.fastForward,
    );
    if (!merged.ok) {
      const restored = restoreDirtyWork();
      return restored.ok ? refusal('workspace-fast-forward-failed', `Could not fast-forward ${expectedBranch}: ${resultError(merged)}`) : restored;
    }
    log(`[dev-sync] fast-forwarded ${expectedBranch} by ${workspaceCounts.behind} commit(s)`);
  }

  const finalHead = checkedGit(git, ['rev-parse', '--verify', 'HEAD^{commit}'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const finalStatus = checkedGit(git, ['status', '--porcelain=v1', '--untracked-files=all'], DEV_WORKSPACE_SYNC_TIMEOUTS.inspect);
  const finalRemoteCounts = parseCounts(checkedGit(
    git,
    ['rev-list', '--left-right', '--count', `HEAD...${remoteRef}`],
    DEV_WORKSPACE_SYNC_TIMEOUTS.inspect,
  ));
  const finalCanonicalCounts = workspaceBranch
    ? parseCounts(checkedGit(
      git,
      ['rev-list', '--left-right', '--count', `HEAD...${canonicalRef}`],
      DEV_WORKSPACE_SYNC_TIMEOUTS.inspect,
    ))
    : finalRemoteCounts;
  const verified = finalHead.ok
    && finalRemoteCounts?.behind === 0
    && finalCanonicalCounts?.behind === 0
    && finalStatus.ok && !porcelainText(finalStatus);
  if (!verified) {
    const restored = restoreDirtyWork();
    return restored.ok ? refusal('post-sync-verification-failed', 'Dev synchronization did not verify a clean checkout containing every fetched and canonical commit.') : restored;
  }

  const restored = restoreDirtyWork();
  if (!restored.ok) return restored;

  const moved = workspaceCounts.behind > 0 || Boolean(workspaceBranch && canonicalCounts.behind > 0);
  const finalRevision = resultText(finalHead).toLowerCase();
  const localAhead = Number(finalRemoteCounts?.ahead || 0);
  log(`[dev-sync] ready with ${remote}/${canonicalBranch} ${remoteTip.slice(0, 12)}${localAhead ? ` plus ${localAhead} clean local commit(s)` : moved ? '' : ' (already current)'}`);
  return {
    ok: true,
    action: moved ? (stashedDirtyWork ? 'fast-forwarded-with-preserved-local-changes' : 'fast-forwarded') : 'current',
    remote,
    canonicalBranch,
    workspaceBranch,
    revision: finalRevision,
    remoteRevision: remoteTip,
    localAhead,
    workspaceAdvancedBy: workspaceCounts.behind,
    canonicalAdvancedBy: workspaceBranch ? canonicalCounts.behind : workspaceCounts.behind,
    ...(dirtyPaths.length ? { dirtyPaths, preservedLocalChanges: true } : {}),
  };
}
