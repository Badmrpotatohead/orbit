// Startup git sync that cannot destroy an unpushed commit (#6066).
//
// Context: the Desktop launchers run `scripts/git-sync-with-safety.sh` on every
// app start, which fetches and hard-resets this checkout onto origin/<branch>.
// That is deliberate for run-latest dev nodes, but on 2026-08-06 23:07 it moved
// master back over two committed prompts. They survived only because an operator
// happened to look at the reflog — nothing told them the reset had set work aside.
//
// This module owns the decision so it is testable in a scratch clone:
//   1. Never move the branch until anything ahead of the target ref is parked on
//      a real branch (`salvage/startup-reset-<ISO>`). A named branch survives gc.
//   2. Report the exact forward/reset action an operator may take, but never
//      execute it during automated startup. Startup is read-only to the index.
//   3. Every git step is bounded. A slow git must never hang app launch.
//   4. When work is parked, write a durable notice so the dashboard can say so.

import { resolve } from 'node:path';
import { recordSalvageNotice } from './startup-git-salvage-notices.js';

export const DEFAULT_REF = 'origin/master';

export const TIMEOUTS = {
  fetch: 120_000,
  inspect: 15_000,
  salvage: 30_000,
  push: 120_000,
  move: 120_000,
};

/**
 * git refnames cannot contain ':' — keep the ISO shape, swap the illegal chars.
 * `kind` names which preservation path created the branch.
 */
export function salvageBranchName(nowIso, kind = 'startup-reset') {
  const stamp = String(nowIso || '').replace(/[:.]/g, '-');
  const safeKind = String(kind || 'startup-reset').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'startup-reset';
  return `salvage/${safeKind}-${stamp}`;
}

export function parseRemoteRef(ref = DEFAULT_REF) {
  const value = String(ref || '').trim();
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return null;
  return { ref: value, remote: value.slice(0, slash), branch: value.slice(slash + 1) };
}

function comparablePath(value) {
  const normalized = resolve(String(value || '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Resolve only the registered project's explicit publish policy. */
export function resolveStartupPublishPolicy(config = {}, cwd = process.cwd()) {
  const wanted = comparablePath(cwd);
  const project = Object.values(config?.projects || {}).find(candidate => (
    candidate?.path && comparablePath(candidate.path) === wanted
  ));
  return project?.gitPublish && typeof project.gitPublish === 'object'
    ? { ...project.gitPublish }
    : null;
}

export function resolveStartupWorkspacePolicy(config = {}, cwd = process.cwd()) {
  const wanted = comparablePath(cwd);
  const entry = Object.entries(config?.projects || {}).find(([, candidate]) => (
    candidate?.path && comparablePath(candidate.path) === wanted
  ));
  if (!entry) return null;
  const [project, candidate] = entry;
  const workspaceBranch = String(candidate?.settings?.worktree?.workspaceBranch || '').trim().replace(/^refs\/heads\//, '');
  if (!workspaceBranch) return null;
  return {
    project,
    workspaceBranch,
    canonicalBranch: String(candidate?.gitPublish?.branch || '').trim().replace(/^refs\/heads\//, '') || null,
  };
}

function pushTargetFor({ publishPolicy, parsed, currentBranch, remoteReachable }) {
  if (publishPolicy?.mode !== 'push-upstream' || remoteReachable !== true) return null;
  const remote = String(publishPolicy.remote || parsed.remote).trim();
  const branch = String(publishPolicy.branch || '').trim().replace(/^refs\/heads\//, '');
  if (!remote || !branch || remote !== parsed.remote || branch !== parsed.branch || currentBranch !== branch) return null;
  return { remote, branch };
}

/**
 * Pure decision table. Given what git reported, what should we do to the branch?
 *
 *   ahead === 0 && behind === 0 → already there, touch nothing
 *   ahead === 0 && behind  >  0 → fast-forward (no commit can be lost)
 *   ahead  >  0 && clean tree   → salvage, then rebase forward; reset only if rebase fails
 *   ahead  >  0 && dirty tree   → salvage, then reset (a rebase would fight the working tree)
 */
export function planStartupSync({ ahead = 0, behind = 0, dirty = false } = {}) {
  const aheadCount = Number(ahead) || 0;
  const behindCount = Number(behind) || 0;
  if (aheadCount === 0) {
    if (behindCount === 0) return { action: 'noop', salvage: false, reason: 'already at target ref' };
    return { action: 'fast-forward', salvage: false, reason: `behind ${behindCount}` };
  }
  return {
    action: dirty ? 'reset' : 'rebase',
    salvage: true,
    reason: `${aheadCount} unpushed commit(s)${dirty ? ', dirty tree' : ''}`,
  };
}

function countFrom(result) {
  const n = Number.parseInt(String(result?.stdout || '').trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

/**
 * @param {object} opts
 * @param {(args: string[], options: {timeoutMs: number}) => {ok: boolean, stdout: string, stderr: string, timedOut?: boolean}} opts.git
 *   Synchronous git runner. `timedOut` must be true when the bound was hit.
 */
export function runStartupSync({
  git,
  ref = DEFAULT_REF,
  nowIso = new Date().toISOString(),
  log = () => {},
  notify = recordSalvageNotice,
  cwd = process.cwd(),
  publishPolicy = null,
  workspacePolicy = null,
  remoteReachable = true,
  patchPath = null,
} = {}) {
  if (workspacePolicy?.workspaceBranch) {
    log(`[startup-git] configured workspace ${workspacePolicy.workspaceBranch} is managed by the bounded workspace reconciler; launcher push and salvage are skipped`);
    return {
      ok: true,
      action: 'workspace-lifecycle-deferred',
      workspaceBranch: workspacePolicy.workspaceBranch,
      canonicalBranch: workspacePolicy.canonicalBranch || null,
      salvageBranch: null,
      pushAttempt: { attempted: false, ok: false, reason: 'configured-workspace' },
    };
  }
  const parsed = parseRemoteRef(ref);
  if (!parsed) {
    log(`[startup-git] expected a <remote>/<branch> ref, got '${ref}' — skipping sync`);
    return { ok: false, action: 'skip-reset', reason: 'bad-ref' };
  }

  const fetched = git(['fetch', parsed.remote, parsed.branch], { timeoutMs: TIMEOUTS.fetch });
  if (!fetched.ok) {
    // Nothing trustworthy to reset ONTO. Resetting here would trade real local
    // commits for a stale remote ref.
    const why = fetched.timedOut ? `timed out after ${TIMEOUTS.fetch}ms` : (fetched.stderr || 'failed').trim();
    log(`[startup-git] fetch ${parsed.ref} ${why} — skipping sync, leaving this checkout untouched`);
    return { ok: false, action: 'skip-reset', reason: 'fetch-failed' };
  }

  const aheadRes = git(['rev-list', '--count', `${parsed.ref}..HEAD`], { timeoutMs: TIMEOUTS.inspect });
  const behindRes = git(['rev-list', '--count', `HEAD..${parsed.ref}`], { timeoutMs: TIMEOUTS.inspect });
  if (!aheadRes.ok || !behindRes.ok) {
    log('[startup-git] could not count commits against ' + parsed.ref + ' — skipping sync (refusing to move a branch we cannot measure)');
    return { ok: false, action: 'skip-reset', reason: 'inspect-failed' };
  }
  const ahead = countFrom(aheadRes);
  const behind = countFrom(behindRes);

  const statusRes = git(['status', '--porcelain', '--untracked-files=no'], { timeoutMs: TIMEOUTS.inspect });
  const dirty = statusRes.ok ? Boolean(String(statusRes.stdout || '').trim()) : true;
  const branchRes = git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: TIMEOUTS.inspect });
  const localBranch = branchRes.ok ? String(branchRes.stdout || '').trim() : null;

  const plan = planStartupSync({ ahead, behind, dirty });
  if (plan.action === 'noop') {
    log(`[startup-git] already at ${parsed.ref} — nothing to do`);
    return { ok: true, action: 'noop', ahead, behind, salvageBranch: null };
  }

  let pushAttempt = { attempted: false, ok: false, reason: 'ineligible' };
  if (ahead > 0) {
    const pushTarget = pushTargetFor({ publishPolicy, parsed, currentBranch: localBranch, remoteReachable });
    if (pushTarget) {
      const pushed = git(
        ['push', pushTarget.remote, `HEAD:refs/heads/${pushTarget.branch}`],
        { timeoutMs: TIMEOUTS.push },
      );
      pushAttempt = {
        attempted: true,
        ok: pushed.ok,
        remote: pushTarget.remote,
        branch: pushTarget.branch,
        timedOut: Boolean(pushed.timedOut),
      };
      if (pushed.ok) {
        log(`[startup-git] published ${ahead} unpushed commit(s) to ${pushTarget.remote}/${pushTarget.branch} before startup sync; no salvage was needed`);
        return {
          ok: true,
          action: 'pushed',
          ahead,
          behind,
          pushed: true,
          pushAttempt,
          salvageBranch: null,
        };
      }
      const why = pushed.timedOut ? `timed out after ${TIMEOUTS.push}ms` : (pushed.stderr || 'failed').trim();
      log(`[startup-git] push-first failed (${why}) — preserving the existing salvage path`);
    }
  }

  let salvageBranch = null;
  if (plan.salvage) {
    salvageBranch = salvageBranchName(nowIso);
    const created = git(['branch', salvageBranch, 'HEAD'], { timeoutMs: TIMEOUTS.salvage });
    if (!created.ok) {
      // FAILURE CONDITION: never proceed to a move that could orphan a commit.
      const why = created.timedOut ? `timed out after ${TIMEOUTS.salvage}ms` : (created.stderr || 'failed').trim();
      log(`[startup-git] SALVAGE FAILED (${why}) for ${ahead} unpushed commit(s) — skipping sync entirely; this checkout keeps its commits`);
      return { ok: false, action: 'skip-reset', reason: 'salvage-failed', ahead, behind, salvageBranch: null };
    }
    const listed = git(['log', '--oneline', `${parsed.ref}..HEAD`], { timeoutMs: TIMEOUTS.inspect });
    const commitIds = git(['rev-list', '--reverse', `${parsed.ref}..HEAD`], { timeoutMs: TIMEOUTS.inspect });
    log(`[startup-git] preserved ${ahead} unpushed commit(s) on ${salvageBranch}`);
    if (listed.ok && String(listed.stdout || '').trim()) {
      for (const line of String(listed.stdout).trim().split(/\r?\n/)) log(`[startup-git]   ${line}`);
    }
    try {
      notify({
        type: 'startup-git-salvage',
        at: nowIso,
        cwd: String(cwd),
        ref: parsed.ref,
        localBranch,
        salvageBranch,
        commitCount: ahead,
        patchPath: String(patchPath || '').trim() || null,
        commitShas: commitIds.ok ? String(commitIds.stdout || '').trim().split(/\r?\n/).filter(Boolean) : [],
        commits: listed.ok ? String(listed.stdout || '').trim().split(/\r?\n/).filter(Boolean) : [],
      });
    } catch { /* a notice failure must not cost us the salvage */ }
  }

  const command = plan.action === 'fast-forward'
    ? `git merge --ff-only ${parsed.ref}`
    : plan.action === 'rebase'
      ? `git rebase ${parsed.ref}`
      : null;
  const operatorAction = {
    kind: 'startup-sync',
    command,
    steps: command
      ? [command, 'Review git status before resuming automated work']
      : [
          'Review git status and the preserved salvage ref',
          `Choose an explicit merge/rebase/reset strategy for ${parsed.ref}`,
          'Review git status before resuming automated work',
        ],
    targetRef: parsed.ref,
    plannedAction: plan.action,
  };
  log(`[startup-git] ${behind} remote commit(s) available at ${parsed.ref}; automated startup left HEAD, index, and worktree untouched`);
  log(`[startup-git] operator action: ${command || operatorAction.steps.join('; ')}`);
  return {
    ok: true,
    action: 'operator-action-required',
    plannedAction: plan.action,
    ahead,
    behind,
    salvageBranch,
    pushAttempt,
    operatorAction,
  };
}
