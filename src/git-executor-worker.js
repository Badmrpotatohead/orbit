import { resolveGitExecution, withGitExecutionContract } from './git-capability.js';
import { spawn } from './managed-child-process.js';
import { auditKill } from './pid-utils.js';
import { access, copyFile, mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { constants as osConstants, setPriority } from 'node:os';
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path';
import { parentPort } from 'node:worker_threads';

const DEFAULT_MAX_BUFFER = 4 * 1024 * 1024;
let gitSequence = 0;

function permissionFailure(result) {
  return ['EACCES', 'EPERM'].includes(result?.error?.code)
    || /permission denied|access is denied|operation not permitted/i.test(`${result?.stderr || ''} ${result?.error?.message || ''}`);
}

function readOnlyGitEnvironment() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', MEMTRACE_PRECOMMIT: 'off' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR)$/i.test(key)) delete env[key];
  }
  return env;
}

function repositoryIdentityFailure(status, repositoryPath, detail = {}) {
  return {
    ok: false,
    status,
    repositoryPath: repositoryPath || null,
    gitCommonDir: null,
    bare: false,
    ...detail,
  };
}

async function resolveRepositorySerializationIdentityTask(payload, onProgress) {
  const raw = String(payload?.repositoryPath || '').trim();
  if (!raw) return repositoryIdentityFailure('missing-path', null, { reason: 'repository path was not supplied' });
  const root = resolvePath(raw);
  try {
    await access(root);
  } catch (error) {
    if (permissionFailure({ error })) {
      return repositoryIdentityFailure('permission-denied', root, { reason: 'repository path was not readable' });
    }
    return repositoryIdentityFailure('missing-path', root, { reason: 'repository path does not exist' });
  }

  const git = args => runGit({
    cwd: root,
    args,
    options: {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 256 * 1024,
      env: readOnlyGitEnvironment(),
    },
    onProgress,
  });

  onProgress({ event: 'task-phase', phase: 'repository-identity-bare-probe', atMs: Date.now() });
  const bare = await git(['rev-parse', '--is-bare-repository']);
  if (bare.status !== 0) {
    if (permissionFailure(bare)) {
      return repositoryIdentityFailure('permission-denied', root, { reason: 'Git repository identity was not readable' });
    }
    try {
      await access(join(root, '.git'));
    } catch (error) {
      if (permissionFailure({ error })) {
        return repositoryIdentityFailure('permission-denied', root, { reason: 'Git repository marker was not readable' });
      }
      return repositoryIdentityFailure('missing-dot-git', root, { reason: 'path has no .git marker and is not a readable bare repository' });
    }
    return repositoryIdentityFailure('invalid-repository', root, { reason: String(bare.stderr || 'git rev-parse failed').trim() });
  }
  if (String(bare.stdout || '').trim().toLowerCase() === 'true') {
    return repositoryIdentityFailure('bare-repository', root, { bare: true, reason: 'bare repositories are observation-only unsupported in Phase 1' });
  }

  onProgress({ event: 'task-phase', phase: 'repository-identity-common-dir-probe', atMs: Date.now() });
  const common = await git(['rev-parse', '--git-common-dir']);
  if (common.status !== 0) {
    if (permissionFailure(common)) {
      return repositoryIdentityFailure('permission-denied', root, { reason: 'Git common directory was not readable' });
    }
    return repositoryIdentityFailure('invalid-repository', root, { reason: String(common.stderr || 'git common directory resolution failed').trim() });
  }
  const namedCommon = String(common.stdout || '').trim();
  if (!namedCommon) return repositoryIdentityFailure('invalid-repository', root, { reason: 'Git returned an empty common directory' });
  const absoluteCommon = isAbsolute(namedCommon) ? resolvePath(namedCommon) : resolvePath(root, namedCommon);
  let physicalCommon;
  try {
    physicalCommon = await realpath(absoluteCommon);
  } catch (error) {
    if (permissionFailure({ error })) {
      return repositoryIdentityFailure('permission-denied', root, { reason: 'resolved Git common directory was not readable' });
    }
    return repositoryIdentityFailure('invalid-repository', root, { reason: `resolved Git common directory is unavailable: ${error?.message || error}` });
  }
  return {
    ok: true,
    status: 'resolved',
    repositoryPath: root,
    gitCommonDir: physicalCommon,
    bare: false,
  };
}

async function inspectPromptNumberAuthorityEvidenceTask(payload, onProgress) {
  const projectConfig = payload?.projectConfig && typeof payload.projectConfig === 'object'
    ? payload.projectConfig
    : null;
  const projectRoot = String(projectConfig?.path || '').trim();
  try {
    const {
      inspectRepoSharedPromptNumberSources,
      refreshRepoRemoteRefsForPromptNumberBootstrap,
    } = await import('./prompt-number-repo-floor.js');
    let refresh = null;
    if (payload?.refreshRemoteRefs === true) {
      onProgress({ event: 'task-phase', phase: 'prompt-number-authority-refresh', atMs: Date.now() });
      refresh = refreshRepoRemoteRefsForPromptNumberBootstrap(projectConfig);
      if (!refresh?.ok) {
        return {
          ok: false,
          refresh,
          error: {
            code: 'PROMPT_NUMBER_BOOTSTRAP_REFRESH_FAILED',
            message: `Could not refresh remote refs before prompt-number bootstrap for '${refresh?.projectRoot || projectRoot || 'unknown project'}': ${refresh?.error || refresh?.reason || 'unknown fetch failure'}`,
            projectRoot: refresh?.projectRoot || projectRoot || null,
            source: 'git',
          },
        };
      }
    }
    onProgress({ event: 'task-phase', phase: 'prompt-number-authority-inspection', atMs: Date.now() });
    const repo = inspectRepoSharedPromptNumberSources(projectConfig);
    return { ok: true, refresh, repo };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: error?.code || 'PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE',
        message: error?.message || String(error),
        projectRoot: error?.projectRoot || projectRoot || null,
        source: error?.source || null,
      },
    };
  }
}

async function provisionCoordinatorWorktreeTask(payload, onProgress) {
  const projectRoot = resolvePath(String(payload?.projectRoot || '').trim());
  const coordinatorId = String(payload?.coordinatorId || '').trim();
  const subtaskId = String(payload?.subtaskId || '').trim();
  const safeId = /^[a-zA-Z0-9_-]+$/;
  if (!payload?.projectRoot || !safeId.test(coordinatorId) || !safeId.test(subtaskId)) {
    return { ok: false, error: 'coordinator worktree task requires a project root and shell-safe coordinator/subtask ids' };
  }
  const git = async (cwd, args, options = {}) => {
    const result = await runGit({
      cwd,
      args,
      options: {
        encoding: 'utf8',
        windowsHide: true,
        timeout: Math.max(100, Number(options.timeout) || 30_000),
        maxBuffer: Math.max(64 * 1024, Number(options.maxBuffer) || DEFAULT_MAX_BUFFER),
      },
      onProgress,
    });
    return { ...result, ok: result.status === 0 && !result.error };
  };
  try {
    let baseCommit = String(payload?.baseCommit || '').trim();
    if (!baseCommit) {
      onProgress({ event: 'task-phase', phase: 'coordinator-worktree-resolve-head', atMs: Date.now() });
      const head = await git(projectRoot, ['rev-parse', 'HEAD'], { timeout: 5_000 });
      if (!head.ok || !String(head.stdout || '').trim()) {
        return { ok: false, error: 'no base_commit recorded and HEAD could not be read' };
      }
      baseCommit = String(head.stdout).trim();
    }
    const branch = `coord-${coordinatorId}-sub-${subtaskId}`;
    const worktreePath = join(projectRoot, '.worktrees', branch);
    let worktreeExists = true;
    try { await access(worktreePath); } catch { worktreeExists = false; }
    if (worktreeExists) {
      onProgress({ event: 'task-phase', phase: 'coordinator-worktree-cleanup', atMs: Date.now() });
      const { removeOwnedWorktree } = await import('./worktree-removal-authority.js');
      await removeOwnedWorktree({
        projectRoot,
        worktreePath,
        force: true,
        ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
        runGit: git,
        log: message => onProgress({ event: 'task-log', phase: 'coordinator-worktree-cleanup', message: String(message) }),
      });
    } else {
      onProgress({ event: 'task-phase', phase: 'coordinator-worktree-prune', atMs: Date.now() });
      await git(projectRoot, ['worktree', 'prune'], { timeout: 10_000 });
    }
    onProgress({ event: 'task-phase', phase: 'coordinator-worktree-add', atMs: Date.now() });
    const added = await git(projectRoot, ['worktree', 'add', '-B', branch, worktreePath, baseCommit]);
    if (!added.ok) {
      const detail = String(added.stderr || added.stdout || added.error?.message || 'unknown error').trim();
      return { ok: false, error: `git worktree add failed: ${detail}` };
    }
    return { ok: true, path: worktreePath, branch, baseCommit };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function discardCoordinatorWorktreeTask(payload, onProgress) {
  const projectRoot = resolvePath(String(payload?.projectRoot || '').trim());
  const coordinatorId = String(payload?.coordinatorId || '').trim();
  const subtaskId = String(payload?.subtaskId || '').trim();
  const safeId = /^[a-zA-Z0-9_-]+$/;
  if (!payload?.projectRoot || !safeId.test(coordinatorId) || !safeId.test(subtaskId)) {
    return { ok: false, error: 'coordinator worktree discard requires a project root and shell-safe coordinator/subtask ids' };
  }
  const worktreePath = join(projectRoot, '.worktrees', `coord-${coordinatorId}-sub-${subtaskId}`);
  const git = async (cwd, args, options = {}) => {
    const result = await runGit({
      cwd,
      args,
      options: {
        encoding: 'utf8',
        windowsHide: true,
        timeout: Math.max(100, Number(options.timeout) || 30_000),
        maxBuffer: Math.max(64 * 1024, Number(options.maxBuffer) || DEFAULT_MAX_BUFFER),
      },
      onProgress,
    });
    return { ...result, ok: result.status === 0 && !result.error };
  };
  try {
    onProgress({ event: 'task-phase', phase: 'coordinator-worktree-discard', atMs: Date.now() });
    const { removeOwnedWorktree } = await import('./worktree-removal-authority.js');
    const result = await removeOwnedWorktree({
      projectRoot,
      worktreePath,
      force: true,
      ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
      runGit: git,
      log: message => onProgress({ event: 'task-log', phase: 'coordinator-worktree-discard', message: String(message) }),
    });
    return result?.ok ? { ok: true, path: worktreePath } : { ok: false, error: result?.error || result?.reason || 'worktree discard failed' };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function collectCoordinatorReconcileGitFactsTask(payload, onProgress) {
  const rawProjectRoot = String(payload?.projectRoot || '').trim();
  const coordinatorId = String(payload?.coordinatorId || '').trim();
  const subtaskIds = Array.isArray(payload?.subtaskIds) ? payload.subtaskIds.map(String) : [];
  const safeId = /^[a-zA-Z0-9_-]+$/;
  if (!rawProjectRoot || !safeId.test(coordinatorId) || subtaskIds.some(id => !safeId.test(id))) {
    return { ok: false, error: 'coordinator reconcile requires a project root and shell-safe coordinator/subtask ids', facts: [] };
  }
  const projectRoot = resolvePath(rawProjectRoot);
  const git = args => runGit({
    cwd: projectRoot,
    args,
    options: {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      maxBuffer: 256 * 1024,
    },
    onProgress,
  });
  let baseCommit = String(payload?.baseCommit || '').trim() || null;
  let baseResolved = !!baseCommit;
  const facts = [];
  for (const subtaskId of subtaskIds) {
    onProgress({ event: 'task-phase', phase: 'coordinator-reconcile-subtask', subtaskId, atMs: Date.now() });
    const preferred = `coord-${coordinatorId}-sub-${subtaskId}`;
    const legacy = `coord/${coordinatorId}/sub/${subtaskId}`;
    let branch = preferred;
    const preferredVerify = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${preferred}`]);
    if (preferredVerify.status !== 0) {
      const legacyVerify = await git(['rev-parse', '--verify', '--quiet', `refs/heads/${legacy}`]);
      if (legacyVerify.status !== 0) {
        facts.push({ subtaskId: Number(subtaskId), ok: true, committed: false, branch: preferred, commitHash: null, ahead: 0, baseCommit: null, reason: 'branch-missing' });
        continue;
      }
      branch = legacy;
    }
    if (!baseResolved) {
      const head = await git(['rev-parse', 'HEAD']);
      baseCommit = head.status === 0 && String(head.stdout || '').trim() ? String(head.stdout).trim() : null;
      baseResolved = true;
    }
    if (!baseCommit) {
      facts.push({ subtaskId: Number(subtaskId), ok: false, committed: false, branch, commitHash: null, ahead: 0, baseCommit: null, error: 'no base_commit recorded and HEAD could not be read' });
      continue;
    }
    const count = await git(['rev-list', '--count', `${baseCommit}..${branch}`]);
    const ahead = count.status === 0 ? (parseInt(String(count.stdout || '').trim(), 10) || 0) : 0;
    let commitHash = null;
    let commits = [];
    if (ahead > 0) {
      const head = await git(['rev-parse', branch]);
      if (head.status === 0 && String(head.stdout || '').trim()) commitHash = String(head.stdout).trim();
      // #7926d — settlement checks the run's attributed commit against the
      // branch's own commits, not only its tip (a subtask may commit twice).
      const listed = await git(['rev-list', '--max-count=200', `${baseCommit}..${branch}`]);
      if (listed.status === 0) commits = String(listed.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    }
    facts.push({ subtaskId: Number(subtaskId), ok: true, committed: ahead > 0, branch, commitHash, commits, ahead, baseCommit });
  }
  return { ok: true, facts };
}

function coordinatorLifecycleGit(onProgress) {
  return async (cwd, args, options = {}) => {
    const result = await runGit({
      cwd,
      args,
      options: {
        encoding: 'utf8',
        windowsHide: true,
        timeout: Math.max(100, Number(options.timeout) || 30_000),
        maxBuffer: Math.max(64 * 1024, Number(options.maxBuffer) || DEFAULT_MAX_BUFFER),
      },
      onProgress,
    });
    return { ...result, ok: result.status === 0 && !result.error };
  };
}

function safeCoordinatorLifecyclePayload(payload) {
  const projectRoot = resolvePath(String(payload?.projectRoot || '').trim());
  const coordinatorId = String(payload?.coordinatorId || '').trim();
  const safeId = /^[a-zA-Z0-9_-]+$/;
  if (!payload?.projectRoot || !safeId.test(coordinatorId)) return null;
  return { projectRoot, coordinatorId, safeId };
}

function coordinatorWorktreePathIsSafe(projectRoot, candidate) {
  const worktreesRoot = resolvePath(projectRoot, '.worktrees');
  const resolved = resolvePath(String(candidate || ''));
  const rel = relative(worktreesRoot, resolved);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}

async function removeCoordinatorWorktreeInWorker(git, projectRoot, worktreePath, onProgress, phase) {
  if (!worktreePath || !coordinatorWorktreePathIsSafe(projectRoot, worktreePath)) {
    return { ok: false, error: 'unsafe or missing coordinator worktree path' };
  }
  const { removeOwnedWorktree } = await import('./worktree-removal-authority.js');
  return removeOwnedWorktree({
    projectRoot,
    worktreePath: resolvePath(worktreePath),
    force: true,
    ownership: { rowActive: false, ownerPid: null, ownerProcessStartedAt: null },
    runGit: git,
    log: message => onProgress({ event: 'task-log', phase, message: String(message) }),
  });
}

async function removeCoordinatorWorktreeBestEffort(git, projectRoot, worktreePath, onProgress, phase) {
  try {
    const removed = await removeCoordinatorWorktreeInWorker(
      git,
      projectRoot,
      worktreePath,
      onProgress,
      phase,
    );
    if (removed?.ok === false) return removed.error || 'coordinator worktree cleanup failed';
    return null;
  } catch (error) {
    return error?.message || String(error);
  }
}

async function resolveCoordinatorBranchInWorker(git, projectRoot, coordinatorId, subtaskId) {
  const preferred = `coord-${coordinatorId}-sub-${subtaskId}`;
  const legacy = `coord/${coordinatorId}/sub/${subtaskId}`;
  const preferredResult = await git(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${preferred}`], { timeout: 5_000 });
  if (preferredResult.ok) return { branch: preferred, exists: true };
  const legacyResult = await git(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${legacy}`], { timeout: 5_000 });
  return legacyResult.ok ? { branch: legacy, exists: true } : { branch: preferred, exists: false };
}

async function mergeCoordinatorBranchInWorker(git, { worktreePath, branch, message, coordinatorId, context }, onProgress) {
  const merge = await git(worktreePath, ['merge', '--no-ff', '--no-edit', '-m', message, branch], { timeout: 60_000 });
  if (merge.ok) return { ok: true };
  const { tryResolveExemptMergeConflictAsync } = await import('./completion-log-exempt-merge.js');
  const exemptResolve = await tryResolveExemptMergeConflictAsync(
    (args, timeout = 10_000) => git(worktreePath, args, { timeout }),
  );
  if (!exemptResolve.resolved) {
    await git(worktreePath, ['merge', '--abort'], { timeout: 10_000 });
    return { ok: false, error: `merge conflict on ${branch}: ${exemptResolve.conflicts.join(', ') || String(merge.stderr || '').trim() || 'unknown'}` };
  }
  onProgress({ event: 'task-log', phase: context || 'coordinator-merge', message: `coordinator ${coordinatorId} auto-resolved completion-log-only conflict on ${branch}` });
  return { ok: true };
}

// The integration worktree is opened, merged into, and closed as separate
// steps so a Gate 2 rebuild can merge every missing child through ONE checkout
// (#7961). Each open is a full `git worktree add` of the project tree, and the
// close is a list/remove/prune/list sequence; doing both per child multiplied
// the cost of a rebuild by its child count.
async function openIntegrationWorktreeInWorker(git, {
  projectRoot, coordinatorId, baseCommit, integrationBranch: recordedBranch,
}, onProgress) {
  const integrationBranch = recordedBranch || `feature/coordinator-${coordinatorId}`;
  const integrationWorktree = join(projectRoot, '.worktrees', `coord-${coordinatorId}-integration`);
  const verify = await git(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${integrationBranch}`], { timeout: 5_000 });
  if (!verify.ok) {
    const create = await git(projectRoot, ['branch', integrationBranch, baseCommit], { timeout: 10_000 });
    if (!create.ok) {
      return {
        ok: false,
        integrationBranch,
        integrationBranchReady: false,
        error: `create integration branch: ${String(create.stderr || create.stdout || '').trim()}`,
      };
    }
  }
  const integrationBranchReady = true;
  const preCleanupWarning = await removeCoordinatorWorktreeBestEffort(
    git,
    projectRoot,
    integrationWorktree,
    onProgress,
    'coordinator-integration-cleanup',
  );
  if (preCleanupWarning) {
    onProgress({ event: 'task-log', phase: 'coordinator-integration-cleanup', message: preCleanupWarning });
  }
  const added = await git(projectRoot, ['worktree', 'add', integrationWorktree, integrationBranch], { timeout: 30_000 });
  if (!added.ok) {
    return {
      ok: false,
      integrationBranch,
      integrationBranchReady,
      cleanupWarning: preCleanupWarning,
      error: `add integration worktree: ${String(added.stderr || added.stdout || '').trim()}`,
    };
  }
  return { ok: true, projectRoot, integrationBranch, integrationBranchReady, integrationWorktree, cleanupWarning: preCleanupWarning };
}

async function mergeIntoIntegrationWorktreeInWorker(git, opened, { coordinatorId, subtaskId, branch, title }, onProgress) {
  const message = `Coordinator #${coordinatorId} subtask #${subtaskId}${title ? `: ${title}` : ''}`;
  return {
    ...(await mergeCoordinatorBranchInWorker(git, {
      worktreePath: opened.integrationWorktree,
      branch,
      message,
      coordinatorId,
      context: 'coordinator-integration-merge',
    }, onProgress)),
    integrationBranch: opened.integrationBranch,
    integrationBranchReady: opened.integrationBranchReady,
  };
}

async function closeIntegrationWorktreeInWorker(git, opened, onProgress) {
  const warning = await removeCoordinatorWorktreeBestEffort(
    git,
    opened.projectRoot,
    opened.integrationWorktree,
    onProgress,
    'coordinator-integration-cleanup',
  );
  if (warning) onProgress({ event: 'task-log', phase: 'coordinator-integration-cleanup', message: warning });
  return warning;
}

const joinWarnings = (...warnings) => warnings.filter(Boolean).join('; ') || null;

async function mergeSubtaskIntoIntegrationInWorker(git, {
  projectRoot, coordinatorId, subtaskId, branch, baseCommit, title, integrationBranch: recordedBranch,
}, onProgress) {
  const opened = await openIntegrationWorktreeInWorker(git, {
    projectRoot, coordinatorId, baseCommit, integrationBranch: recordedBranch,
  }, onProgress);
  if (!opened.ok) return opened;
  let mergeResult;
  let cleanupWarning = opened.cleanupWarning;
  try {
    mergeResult = await mergeIntoIntegrationWorktreeInWorker(git, opened, { coordinatorId, subtaskId, branch, title }, onProgress);
  } finally {
    cleanupWarning = joinWarnings(cleanupWarning, await closeIntegrationWorktreeInWorker(git, opened, onProgress));
  }
  return cleanupWarning ? { ...mergeResult, cleanupWarning } : mergeResult;
}

async function prepareCoordinatorDependenciesTask(payload, onProgress) {
  const identity = safeCoordinatorLifecyclePayload(payload);
  const childId = String(payload?.childId || '').trim();
  const parents = Array.isArray(payload?.parents) ? payload.parents : [];
  if (!identity || !identity.safeId.test(childId) || parents.some(parent => !identity.safeId.test(String(parent?.id || '')))) {
    return { ok: false, handled: true, mergedParentBranches: [], skippedParentBranches: [], error: 'invalid coordinator dependency task identity' };
  }
  const { projectRoot, coordinatorId } = identity;
  const targetWorktree = resolvePath(String(payload?.targetWorktree || ''));
  if (!payload?.targetWorktree || !coordinatorWorktreePathIsSafe(projectRoot, targetWorktree)) {
    return { ok: false, handled: true, mergedParentBranches: [], skippedParentBranches: [], error: `dependent subtask worktree is missing for q${payload?.queueEntryId}` };
  }
  try { await access(targetWorktree); } catch {
    return { ok: false, handled: true, mergedParentBranches: [], skippedParentBranches: [], error: `dependent subtask worktree is missing for q${payload?.queueEntryId}` };
  }
  const git = coordinatorLifecycleGit(onProgress);
  const out = { ok: true, handled: true, mergedParentBranches: [], skippedParentBranches: [] };
  let baseCommit = String(payload?.baseCommit || '').trim() || null;
  for (const parent of parents) {
    const parentId = String(parent.id);
    const branchInfo = await resolveCoordinatorBranchInWorker(git, projectRoot, coordinatorId, parentId);
    if (!branchInfo.exists) {
      out.skippedParentBranches.push(branchInfo.branch);
      continue;
    }
    if (!baseCommit) {
      const base = await git(projectRoot, ['rev-parse', 'HEAD'], { timeout: 5_000 });
      baseCommit = base.ok && String(base.stdout || '').trim() ? String(base.stdout).trim() : null;
    }
    if (!baseCommit) return { ...out, ok: false, error: `dependency subtask #${parentId} branch check failed: no base_commit recorded and HEAD could not be read` };
    const count = await git(projectRoot, ['rev-list', '--count', `${baseCommit}..${branchInfo.branch}`], { timeout: 5_000 });
    const ahead = count.ok ? (parseInt(String(count.stdout || '').trim(), 10) || 0) : 0;
    if (ahead <= 0) {
      out.skippedParentBranches.push(branchInfo.branch);
      continue;
    }
    const merged = await mergeCoordinatorBranchInWorker(git, {
      worktreePath: targetWorktree,
      branch: branchInfo.branch,
      message: `Coordinator #${coordinatorId} dependency #${parentId} -> subtask #${childId}`,
      coordinatorId,
      context: `coordinator-dependency-pre-spawn-${childId}`,
    }, onProgress);
    if (!merged.ok) return { ...out, ok: false, error: merged.error };
    out.mergedParentBranches.push(branchInfo.branch);
  }
  return { ...out, resolvedBaseCommit: baseCommit };
}

async function finalizeCoordinatorSubtaskTask(payload, onProgress) {
  const identity = safeCoordinatorLifecyclePayload(payload);
  const subtaskId = String(payload?.subtaskId || '').trim();
  const out = {
    ok: true,
    commitHash: null,
    merged: false,
    mergeError: null,
    warning: null,
    cleanupWarning: null,
    integrationBranch: null,
    integrationBranchReady: false,
  };
  if (!identity || (subtaskId && !identity.safeId.test(subtaskId))) return { ...out, ok: false, error: 'invalid coordinator finalization task identity' };
  const { projectRoot, coordinatorId } = identity;
  const worktreePath = resolvePath(String(payload?.worktreePath || ''));
  if (!payload?.worktreePath || !coordinatorWorktreePathIsSafe(projectRoot, worktreePath)) return { ...out, ok: false, error: 'unsafe or missing coordinator worktree path' };
  try { await access(worktreePath); } catch { return { ...out, warning: 'worktree path no longer exists' }; }
  const git = coordinatorLifecycleGit(onProgress);
  let baseCommit = String(payload?.baseCommit || '').trim() || null;
  if (!baseCommit) {
    const base = await git(projectRoot, ['rev-parse', 'HEAD'], { timeout: 5_000 });
    baseCommit = base.ok && String(base.stdout || '').trim() ? String(base.stdout).trim() : null;
  }
  const branchInfo = subtaskId
    ? await resolveCoordinatorBranchInWorker(git, projectRoot, coordinatorId, subtaskId)
    : { branch: null, exists: false };
  try {
    const head = await git(worktreePath, ['rev-parse', 'HEAD'], { timeout: 5_000 });
    if (head.ok && String(head.stdout || '').trim()) out.commitHash = String(head.stdout).trim();
    if (payload?.terminalStatus === 'completed' && payload?.parentCancelled === true) {
      out.warning = `discarded completed output because coordinator #${coordinatorId} is cancelled`;
    } else if (payload?.terminalStatus === 'completed' && branchInfo.branch && baseCommit) {
      const count = await git(projectRoot, ['rev-list', '--count', `${baseCommit}..${branchInfo.branch}`], { timeout: 5_000 });
      const ahead = count.ok ? (parseInt(String(count.stdout || '').trim(), 10) || 0) : 0;
      if (ahead > 0) {
        const merged = await mergeSubtaskIntoIntegrationInWorker(git, {
          projectRoot,
          coordinatorId,
          subtaskId,
          branch: branchInfo.branch,
          baseCommit,
          title: payload?.title || null,
        }, onProgress);
        out.integrationBranch = merged.integrationBranch || null;
        out.integrationBranchReady = merged.integrationBranchReady === true;
        out.cleanupWarning = merged.cleanupWarning || null;
        out.merged = merged.ok === true;
        if (!merged.ok) {
          out.mergeError = merged.error;
          out.warning = `integration merge failed: ${merged.error}`;
        }
      }
    }
  } catch (error) {
    out.warning = `finalize error: ${error?.message || error}`;
  } finally {
    const cleanupWarning = out.mergeError || out.warning?.startsWith('finalize error:') ? null : await removeCoordinatorWorktreeBestEffort(
      git,
      projectRoot,
      worktreePath,
      onProgress,
      'coordinator-subtask-finalize-cleanup',
    );
    if (cleanupWarning) {
      out.cleanupWarning = [out.cleanupWarning, cleanupWarning].filter(Boolean).join('; ');
      onProgress({ event: 'task-log', phase: 'coordinator-subtask-finalize-cleanup', message: cleanupWarning });
    }
  }
  return { ...out, resolvedBaseCommit: baseCommit };
}

async function rebuildCoordinatorIntegrationTask(payload, onProgress) {
  const identity = safeCoordinatorLifecyclePayload(payload);
  if (!identity) {
    return {
      ok: false,
      integrationBranch: null,
      integrationBranchReady: false,
      mergedCount: 0,
      conflicts: [],
      error: 'invalid coordinator integration rebuild identity',
    };
  }
  const { projectRoot, coordinatorId } = identity;
  const git = coordinatorLifecycleGit(onProgress);
  const integrationBranch = `feature/coordinator-${coordinatorId}`;
  const out = {
    ok: false,
    integrationBranch,
    integrationBranchReady: false,
    mergedCount: 0,
    conflicts: [],
    cleanupWarnings: [],
    error: null,
  };
  let baseCommit = String(payload?.baseCommit || '').trim() || null;
  if (!baseCommit) {
    const base = await git(projectRoot, ['rev-parse', 'HEAD'], { timeout: 5_000 });
    baseCommit = base.ok && String(base.stdout || '').trim() ? String(base.stdout).trim() : null;
  }
  if (!baseCommit) return { ...out, error: 'no base_commit recorded and HEAD could not be read' };

  const subtasks = Array.isArray(payload?.subtasks) ? payload.subtasks : [];
  out.requiredChildCommits = [];
  out.integrationBranch = payload?.integrationBranch || out.integrationBranch;
  // One integration checkout serves every child this rebuild merges.
  let session = null;
  try {
    for (const subtask of subtasks) {
      const subtaskId = String(subtask?.id || '').trim();
      if (subtask?.status === 'skipped') continue;
      if (!identity.safeId.test(subtaskId) || subtask?.status !== 'completed') {
        out.conflicts.push(`sub #${subtaskId}: required child is ${subtask?.status || 'unknown'}`);
        continue;
      }
      const branchInfo = await resolveCoordinatorBranchInWorker(git, projectRoot, coordinatorId, subtaskId);
      const evidence = String(subtask.commit_hash || '').trim();
      if (evidence && !/^[a-f0-9]{7,64}$/i.test(evidence)) {
        out.conflicts.push(`sub #${subtaskId}: invalid recorded child commit`); continue;
      }
      if (!evidence && !branchInfo.exists) {
        out.conflicts.push(`sub #${subtaskId}: missing child ref and commit evidence`); continue;
      }
      const resolved = await git(projectRoot, ['rev-parse', '--verify', `${evidence || branchInfo.branch}^{commit}`], { timeout: 5_000 });
      if (!resolved.ok) {
        out.conflicts.push(`sub #${subtaskId}: required child commit is unavailable`); continue;
      }
      const commit = String(resolved.stdout || '').trim();
      out.requiredChildCommits.push({ subtaskId: Number(subtaskId), commit });
      const included = await git(projectRoot, ['merge-base', '--is-ancestor', commit, out.integrationBranch], { timeout: 5_000 });
      if (included.ok) { out.integrationBranchReady = true; continue; }
      let merged;
      try {
        let openWarning = null;
        if (!session) {
          const opened = await openIntegrationWorktreeInWorker(git, {
            projectRoot, coordinatorId, baseCommit, integrationBranch: out.integrationBranch,
          }, onProgress);
          if (opened.ok) { session = opened; openWarning = opened.cleanupWarning; } else merged = opened;
        }
        if (session) {
          merged = await mergeIntoIntegrationWorktreeInWorker(git, session, {
            coordinatorId, subtaskId, branch: commit, title: subtask?.title || null,
          }, onProgress);
          // A failed merge was aborted, but the next child must start from a
          // fresh checkout exactly as it did when every child had its own.
          const closeWarning = merged.ok ? null : await closeIntegrationWorktreeInWorker(git, session, onProgress);
          if (!merged.ok) session = null;
          const cleanupWarning = joinWarnings(openWarning, closeWarning);
          if (cleanupWarning) merged = { ...merged, cleanupWarning };
        }
      } catch (error) {
        merged = {
          ok: false,
          integrationBranch,
          integrationBranchReady: false,
          error: error?.message || String(error),
        };
        if (session) {
          const closeWarning = await closeIntegrationWorktreeInWorker(git, session, onProgress);
          if (closeWarning) merged.cleanupWarning = closeWarning;
          session = null;
        }
      }
      out.integrationBranchReady ||= merged.integrationBranchReady === true;
      if (merged.cleanupWarning) out.cleanupWarnings.push(merged.cleanupWarning);
      const proof = merged.ok ? await git(projectRoot, ['merge-base', '--is-ancestor', commit, out.integrationBranch], { timeout: 5_000 }) : null;
      if (merged.ok && proof.ok) out.mergedCount += 1;
      else out.conflicts.push(`sub #${subtaskId}: ${merged.error || 'integration merge failed'}`);
    }
  } finally {
    if (session) {
      const closeWarning = await closeIntegrationWorktreeInWorker(git, session, onProgress);
      if (closeWarning) out.cleanupWarnings.push(closeWarning);
    }
  }

  if (out.conflicts.length === 0 && out.requiredChildCommits.length > 0 && out.integrationBranchReady) out.ok = true;
  else out.error = `integration reconstruction failed: ${out.conflicts.join('; ')}`;
  return { ...out, resolvedBaseCommit: baseCommit };
}

async function cleanupCoordinatorWorktreesTask(payload, onProgress) {
  const identity = safeCoordinatorLifecyclePayload(payload);
  if (!identity) return { ok: false, error: 'invalid coordinator cleanup task identity' };
  const { projectRoot, coordinatorId } = identity;
  const git = coordinatorLifecycleGit(onProgress);
  const subtasks = Array.isArray(payload?.subtasks) ? payload.subtasks : [];
  const warnings = [];
  for (const subtask of subtasks) {
    if (subtask?.worktree) {
      const warning = await removeCoordinatorWorktreeBestEffort(
        git,
        projectRoot,
        subtask.worktree,
        onProgress,
        'coordinator-terminal-cleanup',
      );
      if (warning) warnings.push(warning);
    }
  }
  const integrationWorktree = join(projectRoot, '.worktrees', `coord-${coordinatorId}-integration`);
  const integrationWarning = await removeCoordinatorWorktreeBestEffort(
    git,
    projectRoot,
    integrationWorktree,
    onProgress,
    'coordinator-terminal-cleanup',
  );
  if (integrationWarning) warnings.push(integrationWarning);
  if (payload?.deleteBranches === true) {
    for (const subtask of subtasks) {
      const subtaskId = String(subtask?.id || '');
      if (!identity.safeId.test(subtaskId)) continue;
      for (const branch of [`coord-${coordinatorId}-sub-${subtaskId}`, `coord/${coordinatorId}/sub/${subtaskId}`]) {
        const result = await git(projectRoot, ['branch', '-D', branch], { timeout: 5_000 });
        const detail = String(result.stderr || '').trim();
        if (!result.ok && detail && !/not found|Cannot delete branch/i.test(detail)) warnings.push(detail);
      }
    }
    const integrationBranch = `feature/coordinator-${coordinatorId}`;
    const removed = await git(projectRoot, ['branch', '-D', integrationBranch], { timeout: 5_000 });
    const detail = String(removed.stderr || '').trim();
    if (!removed.ok && detail && !/not found/i.test(detail)) warnings.push(detail);
  }
  await git(projectRoot, ['worktree', 'prune'], { timeout: 10_000 });
  return { ok: true, warnings };
}

function progress(id, detail) {
  parentPort.postMessage({ id, type: 'progress', progress: detail });
}

function transferableOutput(value) {
  if (!Buffer.isBuffer(value)) return null;
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
}

function postGitResult(id, result) {
  const transfer = [];
  const wireResult = { ...result };
  for (const streamName of ['stdout', 'stderr']) {
    const output = transferableOutput(wireResult[streamName]);
    if (!output) continue;
    wireResult[streamName] = output;
    transfer.push(output);
  }
  parentPort.postMessage({ id, result: wireResult }, transfer);
}

/**
 * Translate a reconciler inspection into the fact shape the abandoned-integration
 * sweep documents. `unintegratedCommits` is only ever populated from a commit the
 * inspection itself proved is not on canonical, and `conflicts` is left null when
 * cleanliness was never established -- the sweep treats unknown as unclean.
 */
function branchFactsFromInspection(inspection, row) {
  const recorded = String(row?.commit_verified_hash || '').trim().toLowerCase() || null;
  if (inspection?.ok && inspection.alreadyLanded) {
    return { exists: true, recordedCommitIntegrated: true, unintegratedCommits: [], conflicts: false };
  }
  if (inspection?.ok) {
    return {
      exists: true,
      unintegratedCommits: [inspection.implementationCommit || recorded].filter(Boolean),
      conflicts: false,
      candidateBranches: [inspection.branch].filter(Boolean),
    };
  }
  switch (inspection?.reason) {
    case 'verified-run-branch-missing':
      return { exists: false, unintegratedCommits: [], conflicts: null };
    case 'recorded-commit-unreachable-equivalent-content':
      return { exists: true, recordedCommitIntegrated: true, unintegratedCommits: [], conflicts: null };
    case 'run-branch-conflict':
    case 'run-branch-overlap':
    case 'run-branch-not-landable':
    case 'verified-run-branch-tip-mismatch':
      return { exists: true, unintegratedCommits: [recorded].filter(Boolean), conflicts: true };
    default:
      // Identity failures (missing/mismatched commit evidence) say nothing about
      // the branch. Unknown facts must not read as clean.
      return null;
  }
}

async function runTask(task, onProgress = () => {}) {
  if (task?.name === 'inspect-git-index-lock') {
    const { inspectGitIndexLock } = await import('./git-index-lock-health.js');
    onProgress({ event: 'task-phase', phase: 'inspect-git-index-lock', atMs: Date.now() });
    return inspectGitIndexLock({ lockPath: task.payload?.lockPath });
  }
  if (task?.name === 'clear-stale-git-index-lock') {
    const { clearStaleGitIndexLock } = await import('./git-index-lock-health.js');
    onProgress({ event: 'task-phase', phase: 'clear-stale-git-index-lock', atMs: Date.now() });
    return clearStaleGitIndexLock({ lockPath: task.payload?.lockPath });
  }
  if (task?.name === 'resolve-repository-serialization-identity') {
    return resolveRepositorySerializationIdentityTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'prompt-number-authority-evidence') {
    return inspectPromptNumberAuthorityEvidenceTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-worktree-provision') {
    return provisionCoordinatorWorktreeTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-worktree-discard') {
    return discardCoordinatorWorktreeTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-reconcile-git-facts') {
    return collectCoordinatorReconcileGitFactsTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-dependency-prepare') {
    return prepareCoordinatorDependenciesTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-subtask-finalize') {
    return finalizeCoordinatorSubtaskTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-integration-rebuild') {
    return rebuildCoordinatorIntegrationTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'coordinator-worktrees-cleanup') {
    return cleanupCoordinatorWorktreesTask(task.payload || {}, onProgress);
  }
  if (task?.name === 'scan-commit-attribution') {
    const payload = task.payload || {};
    const { scanCommitAttribution } = await import('./commit-attribution-reverification.js');
    onProgress({ event: 'task-phase', phase: 'scan-commit-attribution', atMs: Date.now() });
    return scanCommitAttribution({
      projectRoot: payload.projectRoot,
      row: payload.row,
      canonicalBranch: payload.canonicalBranch,
      destination: payload.destination || null,
      launchBoundary: payload.launchBoundary,
      fetchRemote: payload.fetchRemote === true,
    });
  }
  if (task?.name === 'reap-process-tree') {
    const pid = Number(task.payload?.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError('reap-process-tree requires a positive pid');
    onProgress({ event: 'task-phase', phase: 'reap-process-tree', atMs: Date.now() });
    auditKill(`reap-process-tree:${String(task.payload?.label || 'unlabelled')}`, pid);
    return runGit({
      command: 'taskkill.exe',
      cwd: process.cwd(),
      args: ['/F', '/T', '/PID', String(pid)],
      options: { encoding: 'utf8', windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 },
      onProgress,
    });
  }
  // #7188 - 'dependency-tree-fingerprint' no longer lives here. It is a
  // node_modules stat walk, not Git, and holding a Git lane for its 120-second
  // budget starved launch and completion verification. It moved to
  // src/scan-executor.js; only Git work is admitted to these lanes.
  if (task?.name === 'canonical-verdict-git-evidence') {
    const payload = task.payload || {};
    const { resolveCommitEvidenceAtRecord } = await import('./commit-evidence-resolution.js');
    const { runPostPublishAssertions } = await import('./post-publish-assertions.js');
    onProgress({ event: 'task-phase', phase: 'resolve-commit-evidence', atMs: Date.now() });
    const commitResolutionAtRecord = payload.commitCandidate
      ? resolveCommitEvidenceAtRecord({
          projectRoot: payload.projectRoot || payload.assertionInput?.projectRoot || null,
          hash: payload.commitCandidate,
        })
      : null;
    let postPublishAssertions = null;
    // Commit resolution is a local presentation observation; it must not gate
    // the authoritative assertion pass, which can establish canonical remote
    // ancestry even when this checkout has not received the object yet.
    if (payload.assertionInput) {
      onProgress({ event: 'task-phase', phase: 'post-publish-assertions', atMs: Date.now() });
      const runPostPublishGit = async (cwd, args, options = {}) => {
        const env = { ...process.env };
        delete env.GIT_INDEX_FILE;
        delete env.GIT_DIR;
        delete env.GIT_WORK_TREE;
        env.GIT_TERMINAL_PROMPT = '0';
        env.MEMTRACE_PRECOMMIT = 'off';
        Object.assign(env, options.env || {});
        const result = await runGit({
          cwd,
          args,
          options: {
            ...options,
            env,
            encoding: 'utf8',
            windowsHide: true,
            maxBuffer: Math.max(DEFAULT_MAX_BUFFER, Number(options.maxBuffer) || 0),
          },
          onProgress,
        });
        const trimOutput = options.trimOutput !== false;
        const stdout = String(result.stdout || '');
        const stderr = String(result.stderr || '');
        return {
          ...result,
          ok: result.status === 0,
          stdout: trimOutput ? stdout.trim() : stdout,
          stderr: trimOutput ? stderr.trim() : stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      };
      postPublishAssertions = await runPostPublishAssertions({
        ...payload.assertionInput,
        expectsCommit: payload.expectsCommit !== false,
        runGit: runPostPublishGit,
      });
    }
    return { ok: true, commitResolutionAtRecord, postPublishAssertions };
  }
  if (task?.name === 'park-index-janitor') {
    const payload = task.payload || {};
    const root = resolvePath(String(payload.projectRoot || '.'));
    const cleanEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    delete cleanEnv.GIT_INDEX_FILE; delete cleanEnv.GIT_DIR; delete cleanEnv.GIT_WORK_TREE;
    const configCount = Number.parseInt(String(cleanEnv.GIT_CONFIG_COUNT || '0'), 10);
    for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
      delete cleanEnv[`GIT_CONFIG_KEY_${index}`];
      delete cleanEnv[`GIT_CONFIG_VALUE_${index}`];
    }
    delete cleanEnv.GIT_CONFIG_COUNT;
    const git = (args, options = {}) => runGit({
      cwd: root,
      args,
      options: {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        env: { ...cleanEnv, ...(options.env || {}) },
      },
      onProgress,
    });
    const stamp = String(payload.stamp || 'parked').replace(/[:.]/g, '-');
    const retention = Math.max(1, Number(payload.retention) || 20);
    onProgress({ event: 'task-phase', phase: 'read-staged-index', atMs: Date.now() });
    // One subprocess per worker preserves the executor's disk-fanout bound.
    const staged = await git(['diff', '--cached', '--binary', '--full-index', '--no-ext-diff', '--no-color']);
    const indexResult = await git(['rev-parse', '--git-path', 'index']);
    const head = await git(['rev-parse', '--verify', 'HEAD^{commit}']);
    if (staged.status !== 0 || indexResult.status !== 0 || head.status !== 0) {
      return { ok: false, reason: 'park-context-failed' };
    }
    const canonicalIndex = resolvePath(root, String(indexResult.stdout || '').trim());
    try {
      await access(`${canonicalIndex}.lock`);
      return { ok: false, reason: 'index-lock-held' };
    } catch { /* missing lock is the normal path */ }

    const salvageDir = join(root, '.orbit', 'salvage');
    const scratchRoot = join(root, '.orbit', 'tmp');
    await Promise.all([mkdir(salvageDir, { recursive: true }), mkdir(scratchRoot, { recursive: true })]);
    const salvagePath = join(salvageDir, `index-janitor-${stamp}.patch`);
    await writeFile(salvagePath, String(staged.stdout || ''), { encoding: 'utf8', mode: 0o600 });
    const patches = await readdir(salvageDir);
    const patchRows = await Promise.all(patches
      .filter(name => /^index-janitor-.*\.patch$/i.test(name))
      .map(async name => ({ name, mtimeMs: (await stat(join(salvageDir, name))).mtimeMs })));
    patchRows.sort((a, b) => b.mtimeMs - a.mtimeMs);
    await Promise.all(patchRows.slice(retention).map(row => rm(join(salvageDir, row.name), { force: true })));

    const scratch = await mkdtemp(join(scratchRoot, 'index-janitor-'));
    try {
      onProgress({ event: 'task-phase', phase: 'park-staged-tree', atMs: Date.now() });
      const temporaryIndex = join(scratch, 'index');
      await copyFile(canonicalIndex, temporaryIndex);
      const tree = await git(['write-tree'], { env: { GIT_INDEX_FILE: temporaryIndex } });
      if (tree.status !== 0) return { ok: false, reason: 'park-tree-failed', salvagePath };
      const commit = await git([
        'commit-tree', String(tree.stdout || '').trim(),
        '-p', String(head.stdout || '').trim(),
        '-m', 'Orbit index janitor parked state',
      ]);
      if (commit.status !== 0) return { ok: false, reason: 'park-commit-failed', salvagePath };
      const refPrefix = `refs/salvage/index-janitor-${stamp}`;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const refName = attempt === 0 ? refPrefix : `${refPrefix}-${attempt + 1}`;
        const parked = await git([
          'update-ref', refName, String(commit.stdout || '').trim(),
          '0000000000000000000000000000000000000000',
        ]);
        if (parked.status === 0) {
          const secretPattern = /-----BEGIN (?:OPENSSH|RSA|EC|DSA|PGP) PRIVATE KEY-----|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:gh[pousr]_[A-Za-z0-9]{20,})/.test(String(staged.stdout || ''));
          return {
            ok: true,
            salvagePath,
            refName,
            commit: String(commit.stdout || '').trim(),
            secretPattern,
          };
        }
      }
      return { ok: false, reason: 'park-ref-failed', salvagePath };
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
  // #7185 - the preserved run/salvage sweep. reconcileRunBranches performs
  // merge-base, two diffs, cherry and merge-tree PER REF; against Orbit's 97 run
  // branches one call held the event loop for 166.4s (orbit.log 2026-09-05
  // 12:09, "execFileSync:git diff --name-only ... :: sync-subprocess"). The work
  // itself is unchanged and still synchronous - it just runs here instead of on
  // the server thread. Row identity is resolved by the caller and handed over as
  // plain data, so no SQLite connection crosses this boundary.
  if (task?.name === 'reconcile-run-branches') {
    const payload = task.payload || {};
    onProgress({ event: 'task-phase', phase: 'load-reconciler', atMs: Date.now() });
    const { reconcileRunBranches, withRunBranchGitOperationObserver } = await import('./run-branch-reconciler.js');
    onProgress({ event: 'task-phase', phase: 'reconcile-run-branches', atMs: Date.now() });
    return withRunBranchGitOperationObserver(
      detail => onProgress({ ...detail, phase: 'reconcile-run-branches' }),
      () => reconcileRunBranches({
        projectSlug: payload.projectSlug,
        project: payload.project,
        db: null,
        includeReachable: payload.includeReachable === true,
        identities: payload.identities || { rows: [], transactions: [] },
      }),
    );
  }
  if (task?.name === 'land-run-branch') {
    const payload = task.payload || {};
    onProgress({ event: 'task-phase', phase: 'load-reconciler', atMs: Date.now() });
    const { landRunBranch, withRunBranchGitOperationObserver } = await import('./run-branch-reconciler.js');
    onProgress({ event: 'task-phase', phase: 'land-run-branch', atMs: Date.now() });
    try {
      const landed = withRunBranchGitOperationObserver(
        detail => onProgress({ ...detail, phase: 'land-run-branch' }),
        () => landRunBranch({
          projectSlug: payload.projectSlug,
          project: payload.project,
          db: null,
          branch: payload.branch,
          expectedTip: payload.expectedTip || null,
          writeCompletionLog: payload.writeCompletionLog !== false,
          identities: payload.identities || { rows: [], transactions: [] },
        }),
      );
      return { ok: true, landed };
    } catch (error) {
      // The refusals this function raises (overlap, conflict, stale base, tip
      // moved) are decisions the caller must see, not worker transport faults.
      return {
        ok: false,
        error: String(error?.message || error),
        code: error?.code || null,
      };
    }
  }
  if (task?.name === 'list-salvage-refs') {
    const payload = task.payload || {};
    const { listSalvageRefs } = await import('./run-branch-reconciler.js');
    onProgress({ event: 'task-phase', phase: 'list-salvage-refs', atMs: Date.now() });
    return { ok: true, salvageRefs: listSalvageRefs({
      projectSlug: payload.projectSlug,
      project: payload.project,
    }) };
  }
  if (task?.name === 'discard-salvage-ref') {
    const payload = task.payload || {};
    const { discardSalvageRef } = await import('./run-branch-reconciler.js');
    onProgress({ event: 'task-phase', phase: 'discard-salvage-ref', atMs: Date.now() });
    try {
      return { ok: true, discarded: discardSalvageRef({
        projectSlug: payload.projectSlug,
        project: payload.project,
        ref: payload.ref,
      }) };
    } catch (error) {
      return { ok: false, error: String(error?.message || error), code: error?.code || null };
    }
  }
  if (task?.name !== 'land-verified-dead-owner-run-branch') {
    throw new Error(`unsupported git executor task '${String(task?.name || '')}'`);
  }
  onProgress({ event: 'task-phase', phase: 'load-reconciler', atMs: Date.now() });
  const {
    inspectVerifiedDeadOwnerRunBranch,
    landVerifiedDeadOwnerRunBranch,
    withRunBranchGitOperationObserver,
  } = await import('./run-branch-reconciler.js');
  const { decideAbandonedIntegration, isActionable } = await import('./abandoned-integration-sweep.js');
  const payload = task.payload || {};
  const row = payload.row || {};
  // The reconciler needs row identity lookups, not a live SQLite connection.
  // Keep database writes in the parent process while all repository work stays
  // in this worker.
  const db = {
    prepare(sql) {
      const text = String(sql || '');
      if (/sqlite_master/i.test(text)) {
        return { get(name) { return String(name) === 'prompts' ? { present: 1 } : null; } };
      }
      if (/from\s+prompts/i.test(text)) return { all() { return [row]; } };
      return { all() { return []; }, get() { return null; } };
    },
  };
  const inspectionOptions = {
    projectSlug: payload.projectSlug,
    project: payload.project,
    db,
    row,
    ownerProcessGone: true,
  };
  let phase = 'inspect-run-branch';
  const observeGit = detail => onProgress({ ...detail, phase });
  onProgress({ event: 'task-phase', phase, atMs: Date.now() });
  const inspection = withRunBranchGitOperationObserver(
    observeGit,
    () => inspectVerifiedDeadOwnerRunBranch(inspectionOptions),
  );
  // The abandoned-integration sweep is the authority on whether a candidate is
  // ACTIONED. It can only ever veto: an inspection that already refused stays
  // refused, and nothing the sweep says can authorize work the reconciler
  // declined. An `alreadyLanded` row integrates nothing -- canonical already
  // contains the recorded commit and only the receipt is missing -- so it is
  // bookkeeping, not integration, and is not gated on an integrate decision.
  // The sweep veto belongs to the timer-driven abandoned-integration path. The
  // dead-owner settlement route in server.js has always called the reconciler
  // directly, so #7185's move of that call into this worker must not silently
  // add a gate it never had; it passes applySweepDecision:false.
  const applySweepDecision = payload.applySweepDecision !== false;
  const decision = applySweepDecision
    ? decideAbandonedIntegration({
      row: { ...row, status: String(row?.status || '').trim().toLowerCase() },
      ownership: payload.ownership || null,
      branchFacts: branchFactsFromInspection(inspection, row),
    })
    : { decision: 'sweep-decision-not-applied', reason: 'caller owns the integration decision' };
  let result;
  if (!inspection.ok || inspection.alreadyLanded) result = inspection;
  else if (applySweepDecision && !isActionable(decision.decision)) {
    result = { ...inspection, ok: false, reason: decision.decision, error: decision.reason };
  } else {
    phase = 'land-run-branch';
    onProgress({ event: 'task-phase', phase, atMs: Date.now() });
    result = withRunBranchGitOperationObserver(
      observeGit,
      () => landVerifiedDeadOwnerRunBranch({ ...inspectionOptions, inspection }),
    );
  }
  return {
    ok: result.ok === true,
    reason: result.reason || null,
    sweepDecision: decision.decision,
    sweepReason: decision.reason,
    queueRowId: result.queueRowId || Number(row.id),
    branch: result.branch || `run/q${Number(row.id)}`,
    implementationCommit: result.implementationCommit || result.verifiedCommit || null,
    integrationCommit: result.integrationCommit || null,
    canonicalTipBeforeIntegration: result.canonicalTipBeforeIntegration || result.report?.canonicalTip || null,
    canonicalTipAfterIntegration: result.integrationCommit || result.report?.canonicalTip || null,
    alreadyLanded: result.alreadyLanded === true,
    attributionProof: result.attributionProof || null,
    equivalentContent: result.equivalentContent === true,
    conflictingPaths: Array.isArray(result.conflictingPaths) ? result.conflictingPaths : [],
    error: result.error || null,
  };
}

function terminateGitChildTree(child) {
  // #8558 - a child that already exited has no tree to kill, and taskkill /T
  // costs a full Win32_Process WMI enumeration even for a vanished pid.
  if (!child.pid || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } }
    return Promise.resolve();
  }
  // Kill the tree while its root still exists. Killing git.exe first orphans
  // shell aliases, hooks, ssh and credential helpers and loses their ancestry.
  return new Promise(resolveKill => {
    let killer;
    let timer;
    const finish = () => { clearTimeout(timer); resolveKill(); };
    auditKill('git-worker-taskkill', child.pid);
    try {
      killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      });
    } catch { child.kill('SIGKILL'); resolveKill(); return; }
    timer = setTimeout(() => { killer.kill(); child.kill('SIGKILL'); finish(); }, 5_000);
    killer.once('error', () => { child.kill('SIGKILL'); finish(); });
    killer.once('close', finish);
  });
}

function runGit({ command: requestedCommand, cwd, args, options = {}, onProgress = () => {} }) {
  // #8468 — non-git launches share this path so a slow CreateProcess never
  // blocks the main thread; the timeout message names the real program.
  let command = requestedCommand || options.command || 'git';
  const displayName = command === 'git' ? 'git' : (String(command).split(/[\\/]/).pop() || 'command');
  if (command === 'git') {
    const execution = resolveGitExecution(options.env);
    if (!execution.executable) return Promise.resolve({ status: -1, stdout: '', stderr: '',
      error: { code: 'ENOENT', message: 'Git executable is absent.' } });
    command = execution.executable;
    options = { ...options, env: execution.env };
  }
  return new Promise((resolve) => {
    const maxBuffer = Math.max(1024, Number(options.maxBuffer) || DEFAULT_MAX_BUFFER);
    const timeoutMs = Math.max(0, Number(options.timeout) || 0);
    const sequence = ++gitSequence;
    const startedAtMs = Date.now();
    onProgress({ event: 'git-start', sequence, atMs: startedAtMs, cwd, args });
    const child = spawn(command, args, {
      cwd,
      env: options.env || process.env,
      windowsHide: options.windowsHide !== false,
      shell: options.shell === true,
      detached: process.platform !== 'win32',
      stdio: [options.input == null ? 'ignore' : 'pipe', options.discardStdout ? 'ignore' : 'pipe', options.discardStderr ? 'ignore' : 'pipe'],
    });
    // Keep Git at ordinary priority: below-normal helpers can be starved long
    // enough to trip healthy stage budgets on a busy desktop. The Orbit
    // server/UI runs above-normal and still wins acknowledgement scheduling.
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_NORMAL); } catch { /* best-effort */ }
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer = null;
    let aborting = false;
    let childClosed = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      onProgress({ event: 'git-end', sequence, atMs: Date.now(), durationMs: Date.now() - startedAtMs, status: result.status });
      const output = (chunks) => {
        const bytes = Buffer.concat(chunks);
        return options.encoding === 'buffer'
          ? bytes
          : bytes.toString(options.encoding || 'utf8');
      };
      resolve({
        status: Number.isInteger(result.status) ? result.status : -1,
        signal: result.signal || null,
        stdout: output(stdout),
        stderr: output(stderr),
        error: result.error || null,
      });
    };

    const abort = async error => {
      if (aborting || settled) return;
      aborting = true;
      if (timer) clearTimeout(timer);
      await terminateGitChildTree(child);
      if (!childClosed) {
        await new Promise(resolveClose => {
          let closeTimer;
          const closed = () => { clearTimeout(closeTimer); resolveClose(); };
          closeTimer = setTimeout(() => { child.removeListener('close', closed); resolveClose(); }, 1_000);
          child.once('close', closed);
        });
      }
      finish({ status: -1, error: { ...error, childClosed } });
    };

    const collect = (target, chunk, currentBytes, streamName) => {
      if (aborting || settled) return currentBytes;
      const nextBytes = currentBytes + chunk.length;
      if (nextBytes > maxBuffer) {
        void abort({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: `${streamName} exceeded maxBuffer` });
        return currentBytes;
      }
      target.push(chunk);
      return nextBytes;
    };

    child.stdout?.on('data', chunk => { stdoutBytes = collect(stdout, chunk, stdoutBytes, 'stdout'); });
    child.stderr?.on('data', chunk => { stderrBytes = collect(stderr, chunk, stderrBytes, 'stderr'); });
    child.on('error', error => finish({ status: -1, error: { code: error.code || null, message: error.message } }));
    child.on('close', (status, signal) => {
      childClosed = true;
      if (!aborting) finish({ status, signal });
    });

    if (child.stdin) child.stdin.end(options.input);

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        void abort({ code: 'ETIMEDOUT', message: `${displayName} timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

parentPort.on('message', async (message) => {
  const { id, cwd, args, options, task } = message || {};
  try {
    if (!Number.isInteger(id)) throw new Error('missing git executor job id');
    progress(id, { event: 'worker-start', atMs: Date.now() });
    if (task) {
      const result = await withGitExecutionContract(message.gitExecution, () => runTask(task, detail => progress(id, detail)));
      parentPort.postMessage({ id, result });
      return;
    }
    if (!cwd || !Array.isArray(args) || args.some(arg => typeof arg !== 'string')) {
      throw new Error('git executor requires { cwd, args: string[] }');
    }
    const result = await runGit({ cwd, args, options, onProgress: detail => progress(id, detail) });
    postGitResult(id, result);
  } catch (error) {
    if (task) {
      parentPort.postMessage({
        id,
        result: {
          ok: false,
          reason: 'worker-exception',
          error: error?.message || String(error),
        },
      });
      return;
    }
    const emptyOutput = options?.encoding === 'buffer' ? Buffer.alloc(0) : '';
    postGitResult(id, {
      status: -1,
      stdout: emptyOutput,
      stderr: emptyOutput,
      error: { code: error?.code || null, message: error?.message || String(error) },
    });
  }
});
