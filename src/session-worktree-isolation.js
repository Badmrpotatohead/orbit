import { registerManagedWorktreeLocation, managedWorktreeRoot, managedWorktreeRoots, assertExternalWorktreeCreation } from './managed-worktree-locations.js';
// Per-session worktree isolation for operator-facing terminals and external agents.
//
// Queue runs continue to own dependency-pool slots. Session worktrees deliberately
// live beside that pool, never inside it, and have no database slot accounting.
// They reuse the queue isolation layer's canonical-ref resolution, git runner,
// exclusion policy, linked-dependency cleanup, and salvage-ref implementation.

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ensureGitExcludeEntry } from './git-exclude.js';
import { parkWorktreePaths } from './parked-worktree-ref.js';
import { WORKTREE_ROOT_GIT_EXCLUDE_ENTRY } from './project-worktree-scaffolding.js';
import { parseGitStatusPorcelainZ } from './runner-commit.js';
import {
  defaultRunGitAsync,
  resolveCanonicalRefAsync,
} from './worktree-run-isolation.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { linkCanonicalDependenciesInWorker } from './worktree-linked-dependencies.js';
import { assertCanonicalDependencyIntegrity } from './canonical-dependency-integrity.js';
import { isPidAlive } from './pid-utils.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { physicalPathKey, samePhysicalPath } from './physical-path-identity.js';

export const SESSION_WORKTREE_DIRNAME = 'sessions';
export const SESSION_OWNER_MARKER = '.orbit-session-owner.json';
export const SESSION_BRANCH_PREFIX = 'session';
export const SESSION_WORKTREE_ORPHAN_GRACE_MS = 60 * 60 * 1000;

const activeSessions = new Map();
const provisioningSessions = new Map();
const sessionLifecycleTails = new Map();

async function runSessionLifecycleExclusive(key, operation) {
  const previous = sessionLifecycleTails.get(key) || Promise.resolve();
  let releaseTurn;
  const turn = new Promise(resolveTurn => { releaseTurn = resolveTurn; });
  sessionLifecycleTails.set(key, turn);
  await previous;
  try {
    return await operation();
  } finally {
    releaseTurn();
    if (sessionLifecycleTails.get(key) === turn) sessionLifecycleTails.delete(key);
  }
}

function sessionKey(projectRoot, kind, sessionId) {
  return `${physicalPathKey(projectRoot)}\0${String(kind)}\0${String(sessionId)}`;
}

export function withSessionWorktreeLifecycle({ projectRoot, kind, sessionId }, operation) {
  return runSessionLifecycleExclusive(sessionKey(projectRoot, cleanSegment(kind, 'external'), String(sessionId)), operation);
}

function cleanSegment(value, fallback = 'session') {
  const cleaned = String(value || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  return cleaned || fallback;
}

function sessionIdentity(kind, sessionId) {
  const normalizedKind = cleanSegment(kind, 'external');
  const rawId = String(sessionId || '').trim();
  if (!rawId) throw new Error('sessionId is required for session worktree isolation');
  const shortId = cleanSegment(rawId, 'session').slice(0, 18);
  const hash = createHash('sha256').update(`${normalizedKind}\0${rawId}`).digest('hex').slice(0, 10);
  const leaf = `${normalizedKind}-${shortId}-${hash}`;
  return {
    kind: normalizedKind,
    sessionId: rawId,
    leaf,
    branch: `${SESSION_BRANCH_PREFIX}/${normalizedKind}/${shortId}-${hash}`,
  };
}

export function sessionWorktreePath(projectRoot, kind, sessionId) {
  const identity = sessionIdentity(kind, sessionId);
  // Resume a marker-backed legacy session at its recorded location.
  for (const base of managedWorktreeRoots(projectRoot)) {
    const path = join(base, SESSION_WORKTREE_DIRNAME, identity.leaf);
    const owner = readOwnerMarker(path);
    if (owner?.kind === identity.kind && owner?.sessionId === identity.sessionId && owner?.branch === identity.branch) return path;
  }
  return join(managedWorktreeRoot(projectRoot), SESSION_WORKTREE_DIRNAME, identity.leaf);
}

// NUL-delimited and untrimmed. The runner trims by default, which strips the
// leading space of a first ` M path` record and shifts the fixed-width status
// prefix one character into the path.
const SESSION_STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];
const SESSION_STATUS_OPTIONS = { timeout: 30_000, retainFullOutput: true, trimOutput: false };

async function canonicalDirtyWarning(projectRoot, runGit) {
  const status = await runGit(projectRoot, SESSION_STATUS_ARGS, SESSION_STATUS_OPTIONS);
  const unavailable = detail => ({
    warning: true,
    code: 'CANONICAL_STATUS_UNAVAILABLE',
    message: `Orbit could not verify that the integration-owned canonical checkout is clean: ${detail}`,
    paths: [],
  });
  if (!status.ok) return unavailable(status.stderr || status.stdout || 'git status failed');
  let entries;
  try { entries = parseGitStatusPorcelainZ(status.stdout || ''); }
  catch (error) { return unavailable(error.message); }
  const paths = [...new Set(entries.map(entry => entry.path))]
    .filter(path => path !== WORKTREE_ROOT_GIT_EXCLUDE_ENTRY.replace(/\/$/, ''));
  if (!paths.length) return null;
  return {
    warning: true,
    code: 'CANONICAL_DIRTY_OUTSIDE_INTEGRATION',
    message: `The integration-owned canonical checkout is dirty (${paths.length} path${paths.length === 1 ? '' : 's'}). Session tooling will continue in an isolated worktree; inspect the canonical writer.`,
    fileCount: paths.length,
    paths: paths.slice(0, 10),
    truncated: paths.length > 10,
  };
}

async function branchExists(projectRoot, branch, runGit) {
  const result = await runGit(projectRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], {
    timeout: 10_000,
  });
  if (result.ok) return true;
  if (result.status === 1) return false;
  throw new Error(`session branch probe failed: ${result.stderr || result.stdout || `exit ${result.status}`}`);
}

function readOwnerMarker(worktreePath) {
  try {
    return JSON.parse(readFileSync(join(worktreePath, SESSION_OWNER_MARKER), 'utf8'));
  } catch {
    return null;
  }
}

function isSessionOwnerRecord(owner, projectRoot, worktreePath) {
  if (!owner || typeof owner !== 'object') return false;
  const kind = String(owner.kind || '').trim();
  const sessionId = String(owner.sessionId || '').trim();
  if (!kind || !sessionId) return false;
  const identity = sessionIdentity(kind, sessionId);
  return owner.branch === identity.branch
    && samePhysicalPath(worktreePath, sessionWorktreePath(projectRoot, identity.kind, identity.sessionId));
}

function ownerMarkerAgeMs(owner, worktreePath, nowMs) {
  const createdAtMs = Date.parse(String(owner?.createdAt || ''));
  if (Number.isFinite(createdAtMs)) return Math.max(0, nowMs - createdAtMs);
  try { return Math.max(0, nowMs - statSync(worktreePath).birthtimeMs); }
  catch { return 0; }
}

export function isActiveSessionClaim(projectRoot, kind, sessionId) {
  const key = sessionKey(projectRoot, cleanSegment(kind, 'external'), String(sessionId || ''));
  return activeSessions.has(key) || provisioningSessions.has(key);
}

function sanitizedOwnerSummary(owner) {
  return {
    ownerPid: Number.isInteger(Number(owner?.ownerPid)) && Number(owner.ownerPid) > 0
      ? Number(owner.ownerPid)
      : null,
    kind: cleanSegment(owner?.kind, 'external'),
    sessionId: cleanSegment(owner?.sessionId, 'session'),
  };
}

/**
 * Provision or reuse one worktree for an operator-facing session. The pinned
 * baseline is the committed canonical ref, never the canonical working copy.
 */
export async function provisionSessionWorktree(options = {}) {
  if (!options.projectRoot) throw new Error('projectRoot is required for session worktree isolation');
  const root = resolve(String(options.projectRoot || ''));
  if (options.projectId) registerManagedWorktreeLocation(root, { projectId: options.projectId });
  const identity = sessionIdentity(options.kind ?? 'external', options.sessionId);
  const key = sessionKey(root, identity.kind, identity.sessionId);
  return runSessionLifecycleExclusive(key, () => provisionSessionWorktreeUnlocked(options));
}

async function provisionSessionWorktreeUnlocked({
  projectRoot,
  sessionId,
  kind = 'external',
  configuredBranch = null,
  runGit = defaultRunGitAsync,
  linkDependencies = linkCanonicalDependenciesInWorker,
  now = () => new Date().toISOString(),
} = {}) {
  if (!projectRoot) throw new Error('projectRoot is required for session worktree isolation');
  const root = resolve(String(projectRoot || ''));
  assertCanonicalDependencyIntegrity({ projectRoot: root, startMonitor: true });
  const identity = sessionIdentity(kind, sessionId);
  const key = sessionKey(root, identity.kind, identity.sessionId);
  const active = activeSessions.get(key);
  if (active && existsSync(active.worktreePath)) {
    const owner = readOwnerMarker(active.worktreePath);
    const reusable = existsSync(join(active.worktreePath, '.git'))
      && owner?.kind === identity.kind
      && owner?.sessionId === identity.sessionId
      && owner?.branch === identity.branch;
    if (reusable) return { ...active, reused: true };
    activeSessions.delete(key);
  }
  const inFlight = provisioningSessions.get(key);
  if (inFlight) return { ...(await inFlight), reused: true };

  const provisioning = (async () => {
    ensureGitExcludeEntry(root, SESSION_OWNER_MARKER);
    const canonicalWarning = await canonicalDirtyWarning(root, runGit);
    const canonicalRef = await resolveCanonicalRefAsync({ projectRoot: root, configuredBranch, runGit });
    const baseline = await runGit(root, ['rev-parse', '--verify', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (!baseline.ok || !/^[0-9a-f]{40,64}$/i.test(String(baseline.stdout || '').trim())) {
      throw new Error(`session baseline resolution failed for ${canonicalRef}: ${baseline.stderr || baseline.stdout || 'unknown error'}`);
    }
    const baselineCommit = String(baseline.stdout).trim().toLowerCase();
    const worktreePath = sessionWorktreePath(root, identity.kind, identity.sessionId);
    const expectedOwner = { kind: identity.kind, sessionId: identity.sessionId, branch: identity.branch };

    let reused = false;
    if (existsSync(worktreePath)) {
      const owner = readOwnerMarker(worktreePath);
      if (!owner || owner.kind !== expectedOwner.kind || owner.sessionId !== expectedOwner.sessionId || owner.branch !== expectedOwner.branch) {
        throw new Error(`session worktree path is occupied without matching ownership: ${worktreePath}`);
      }
      reused = true;
    } else {
      assertExternalWorktreeCreation(root, worktreePath);
      mkdirSync(dirname(worktreePath), { recursive: true });
      const exists = await branchExists(root, identity.branch, runGit);
      const addArgs = exists
        ? ['worktree', 'add', worktreePath, identity.branch]
        : ['worktree', 'add', '-b', identity.branch, worktreePath, baselineCommit];
      const add = await runGit(root, addArgs, { timeout: 120_000 });
      if (!add.ok) throw new Error(`session worktree add failed: ${add.stderr || add.stdout || `exit ${add.status}`}`);
    }

    const gitDir = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
    const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD'], { timeout: 10_000 });
    if (!gitDir.ok || !head.ok) throw new Error('session worktree verification failed');

    const record = {
      schemaVersion: 1,
      ...expectedOwner,
      projectRoot: root,
      worktreePath,
      canonicalRef,
      baselineCommit,
      headCommit: String(head.stdout || '').trim().toLowerCase(),
      createdAt: now(),
      ownerPid: process.pid,
    };
    writeFileSync(join(worktreePath, SESSION_OWNER_MARKER), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    const dependencyLink = await linkDependencies(root, worktreePath);
    if (dependencyLink.status === 'link_failed') {
      throw new Error(dependencyLink.error);
    }
    const dependenciesLinked = dependencyLink.status === 'linked';
    const result = { ...record, gitDir: String(gitDir.stdout || '').trim(), dependenciesLinked, canonicalWarning, reused };
    activeSessions.set(key, result);
    return result;
  })();
  provisioningSessions.set(key, provisioning);
  try {
    return await provisioning;
  } finally {
    if (provisioningSessions.get(key) === provisioning) provisioningSessions.delete(key);
  }
}

const isOrbitOwnedStatusPath = path => path === SESSION_OWNER_MARKER || path === 'node_modules';

/**
 * Read untrimmed `git status --porcelain=v1 -z` stdout (altered output throws)
 * for session cleanup and the worktree reaper. Both skip the owner marker
 * Orbit writes itself and the dependency tree, which is never a worktree's
 * work. `dirty` names one path per remaining status record. `parkable` is the
 * pathspec for parkWorktreePaths.
 */
export function worktreeStatusPaths(statusZ) {
  const dirty = [];
  const parkable = [];
  for (const entry of parseGitStatusPorcelainZ(String(statusZ || ''))) {
    if (!isOrbitOwnedStatusPath(entry.path)) dirty.push(entry.path);
    // A rename's source must be parked too, or the parked commit (built on a
    // HEAD index) keeps the old path alongside the new one.
    if (entry.origPath) parkable.push(entry.origPath);
    // An index-only addition later deleted from disk (AD, RD, CD) exists in
    // neither HEAD nor the worktree: there is nothing to park, and naming it
    // makes `git add -A -- <path>` fail on an unmatched pathspec.
    if (entry.y === 'D' && (entry.x === 'A' || entry.x === 'R' || entry.x === 'C')) continue;
    parkable.push(entry.path);
  }
  return {
    dirty: [...new Set(dirty)],
    parkable: [...new Set(parkable)].filter(path => !isOrbitOwnedStatusPath(path)),
  };
}

async function dirtySessionPaths(worktreePath, runGit) {
  const status = await runGit(worktreePath, SESSION_STATUS_ARGS, SESSION_STATUS_OPTIONS);
  if (!status.ok) throw new Error(`session status failed: ${status.stderr || status.stdout || `exit ${status.status}`}`);
  return worktreeStatusPaths(status.stdout || '').parkable;
}

/**
 * Why an automatically finalized session must be kept, or null when it is
 * settled: clean, every commit already on the canonical ref or a remote, no
 * process rooted in it, and (when a completion names a commit) wholly
 * contained in that commit. Unverifiable is a refusal.
 */
async function unsettledSessionRefusal({
  root,
  worktreePath,
  owner,
  changedPaths,
  completionCommit,
  requireCompletionCommit,
  runGit,
  detectProcesses,
}) {
  if (changedPaths.length) {
    return { reason: 'session-has-uncommitted-changes', changedPaths: changedPaths.slice(0, 20), changedPathCount: changedPaths.length };
  }
  const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const headCommit = String(head.stdout || '').trim();
  if (!head.ok || !/^[0-9a-f]{40,64}$/i.test(headCommit)) {
    return { reason: 'session-head-unverifiable', error: String(head.stderr || head.stdout || '').trim() || null };
  }
  const integratedRefs = ['--remotes'];
  const canonicalRef = String(owner?.canonicalRef || '').trim();
  if (canonicalRef) {
    const canonical = await runGit(root, ['rev-parse', '--verify', '--quiet', `${canonicalRef}^{commit}`], { timeout: 10_000 });
    if (canonical.ok && String(canonical.stdout || '').trim()) integratedRefs.push(String(canonical.stdout).trim());
  }
  const unintegrated = await runGit(worktreePath, ['rev-list', '--max-count=21', headCommit, '--not', ...integratedRefs], { timeout: 30_000 });
  if (!unintegrated.ok) {
    return { reason: 'session-integration-unverifiable', error: String(unintegrated.stderr || unintegrated.stdout || '').trim() || null };
  }
  const unintegratedCommits = String(unintegrated.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (unintegratedCommits.length) {
    return {
      reason: 'session-has-unintegrated-commits',
      headCommit,
      unintegratedCommits: unintegratedCommits.slice(0, 20),
      unintegratedCommitCountAtLeast: unintegratedCommits.length,
    };
  }
  const commit = String(completionCommit || '').trim();
  if (requireCompletionCommit && !commit) {
    return { reason: 'completion-does-not-name-session-work', headCommit };
  }
  if (commit) {
    if (requireCompletionCommit && owner?.baselineCommit && String(owner.baselineCommit).toLowerCase() === headCommit.toLowerCase()) {
      // A session with no commits of its own cannot be proven to be the work
      // this completion describes.
      return { reason: 'completion-does-not-name-session-work', headCommit };
    }
    const contained = await runGit(worktreePath, ['merge-base', '--is-ancestor', headCommit, commit], { timeout: 15_000 });
    if (!contained.ok) {
      return { reason: 'completion-does-not-contain-session-head', headCommit, completionCommit: commit };
    }
  }
  return sessionProcessesRefusal(worktreePath, detectProcesses);
}

async function sessionProcessesRefusal(worktreePath, detectProcesses) {
  let inspection;
  try {
    inspection = await detectProcesses({ worktreePath, includeCommandLine: true });
  } catch (error) {
    return { reason: 'session-processes-unverifiable', error: error?.message || String(error) };
  }
  if (!inspection || inspection.diagnostics?.length) {
    return { reason: 'session-processes-unverifiable', diagnostics: inspection?.diagnostics };
  }
  if (inspection?.processes?.length) {
    return {
      reason: 'session-processes-live',
      processes: inspection.processes.slice(0, 10).map(row => ({ pid: row.pid, command: row.command ?? null, source: row.source ?? null })),
    };
  }
  return null;
}

function sessionCleanupAllowed(shouldContinue) {
  try { return typeof shouldContinue !== 'function' || shouldContinue() === true; }
  catch { return false; }
}

function sessionCleanupCancelled(worktreePath, phase) {
  return {
    ok: false,
    removed: false,
    retained: true,
    reason: 'session-reactivated',
    phase,
    worktreePath,
  };
}

/**
 * End a session without destroying work. Dirty paths are first committed to a
 * refs/salvage/session-* ref through an alternate index. If parking fails, the
 * worktree is retained for operator recovery.
 */
export async function endSessionWorktree(options = {}) {
  if (!options.projectRoot) throw new Error('projectRoot is required for session worktree isolation');
  const root = resolve(String(options.projectRoot || ''));
  if (options.projectId) registerManagedWorktreeLocation(root, { projectId: options.projectId });
  const identity = sessionIdentity(options.kind ?? 'external', options.sessionId);
  const key = sessionKey(root, identity.kind, identity.sessionId);
  return runSessionLifecycleExclusive(key, async () => {
    const refusal = await options.validateBeforeCleanup?.();
    if (refusal && !refusal.ok) return refusal;
    const result = await endSessionWorktreeUnlocked(options);
    if (result.ok) await options.onCleanupSuccess?.(result);
    return result;
  });
}

/** Read-only identity inventory for an explicitly selected registry record. */
export async function inspectSessionWorktree({ record, runGit = defaultRunGitAsync } = {}) {
  const { projectRoot, worktreePath, kind, workspaceId, branch } = record || {};
  const owner = worktreePath && readOwnerMarker(worktreePath);
  if (!projectRoot || !worktreePath || !existsSync(worktreePath) || !owner
    || owner.kind !== kind || owner.sessionId !== workspaceId || owner.branch !== branch
    || !isSessionOwnerRecord(owner, projectRoot, worktreePath)
    || !samePhysicalPath(owner.projectRoot, projectRoot) || !samePhysicalPath(owner.worktreePath, worktreePath)) {
    return { ok: false, retained: true, reason: 'session-recovery-identity-mismatch' };
  }
  const listed = await runGit(projectRoot, ['worktree', 'list', '--porcelain', '-z'], { timeout: 10_000 });
  const fields = String(listed.stdout || '').split('\0');
  const registrations = [];
  let registration = null;
  for (const field of fields) {
    if (field.startsWith('worktree ')) { registration = { path: field.slice(9) }; registrations.push(registration); }
    else if (registration && field.startsWith('HEAD ')) registration.head = field.slice(5);
    else if (registration && field.startsWith('branch ')) registration.branch = field.slice(7);
  }
  const registered = registrations.find(entry => samePhysicalPath(entry.path, worktreePath));
  const head = await runGit(worktreePath, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const tip = await runGit(projectRoot, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { timeout: 10_000 });
  const gitDir = await runGit(worktreePath, ['rev-parse', '--absolute-git-dir'], { timeout: 10_000 });
  const headCommit = String(head.stdout || '').trim();
  if (!listed.ok || !head.ok || !tip.ok || !gitDir.ok || !/^[0-9a-f]{40,64}$/i.test(headCommit)
    || registered?.branch !== `refs/heads/${branch}` || registered?.head !== headCommit
    || String(tip.stdout || '').trim() !== headCommit) {
    return { ok: false, retained: true, reason: 'session-recovery-git-identity-mismatch' };
  }
  return { ok: true, snapshot: {
    projectRoot, worktreePath, physicalPath: physicalPathKey(worktreePath),
    ownerMarker: owner, branch, head: headCommit, branchHead: String(tip.stdout).trim(),
    gitDirectory: String(gitDir.stdout).trim(), registration: registered,
  } };
}

async function endSessionWorktreeUnlocked({
  projectRoot,
  sessionId,
  kind = 'external',
  runGit = defaultRunGitAsync,
  now = () => new Date().toISOString(),
  shouldContinue = () => true,
  enterDestructive = shouldContinue,
  finalization = null,
  detectProcesses = detectLiveProcessesRootedInWorktree,
  operatorRecovery = false,
  validateBeforeCleanup = null,
  expectedWorktreePath = null,
} = {}) {
  if (!projectRoot) throw new Error('projectRoot is required for session worktree isolation');
  const root = resolve(String(projectRoot || ''));
  const identity = sessionIdentity(kind, sessionId);
  const key = sessionKey(root, identity.kind, identity.sessionId);
  const active = activeSessions.get(key);
  const worktreePath = active?.worktreePath || sessionWorktreePath(root, identity.kind, identity.sessionId);
  if (operatorRecovery && (!expectedWorktreePath || !samePhysicalPath(expectedWorktreePath, worktreePath))) {
    return { ok: false, removed: false, retained: true, reason: 'session-recovery-path-mismatch', worktreePath };
  }
  if (!sessionCleanupAllowed(shouldContinue)) {
    return sessionCleanupCancelled(worktreePath, 'before-inventory');
  }
  const guardedRunGit = async (cwd, args, options = {}) => {
    if (!sessionCleanupAllowed(shouldContinue)) {
      return { ok: false, status: 75, stdout: '', stderr: 'session cleanup invalidated by re-admission' };
    }
    const result = await runGit(cwd, args, options);
    if (!sessionCleanupAllowed(shouldContinue)) {
      return { ok: false, status: 75, stdout: '', stderr: 'session cleanup invalidated by re-admission' };
    }
    return result;
  };
  if (!existsSync(worktreePath)) {
    if (operatorRecovery) return { ok: false, removed: false, retained: true, reason: 'session-recovery-worktree-missing', worktreePath };
    activeSessions.delete(key);
    return { ok: true, removed: false, reason: 'not-found', canonicalWarning: await canonicalDirtyWarning(root, guardedRunGit) };
  }
  const owner = readOwnerMarker(worktreePath);
  if (!owner || owner.kind !== identity.kind || owner.sessionId !== identity.sessionId || owner.branch !== identity.branch) {
    return { ok: false, removed: false, retained: true, reason: 'ownership-mismatch', worktreePath };
  }

  let changedPaths;
  try {
    changedPaths = await dirtySessionPaths(worktreePath, guardedRunGit);
  } catch (error) {
    if (!sessionCleanupAllowed(shouldContinue)) {
      return sessionCleanupCancelled(worktreePath, 'dirty-inventory');
    }
    return { ok: false, removed: false, retained: true, reason: 'dirty-inventory-failed', error: error.message, worktreePath };
  }

  if (!sessionCleanupAllowed(shouldContinue)) {
    return sessionCleanupCancelled(worktreePath, 'before-parking');
  }

  // Automatic finalization (a completion settling a session nobody explicitly
  // asked to end) never parks or removes unsettled work. Every check here runs
  // before anything is written or deleted.
  if (finalization) {
    const refusal = await unsettledSessionRefusal({
      root,
      worktreePath,
      owner,
      changedPaths,
      completionCommit: finalization.completionCommit ?? null,
      requireCompletionCommit: finalization.requireCompletionCommit === true,
      runGit: guardedRunGit,
      detectProcesses,
    });
    if (refusal) return { ok: false, removed: false, retained: true, ...refusal, worktreePath };
  }

  if (operatorRecovery) {
    if (changedPaths.length) return { ok: false, removed: false, retained: true, reason: 'session-has-uncommitted-changes', changedPaths, worktreePath };
    const refusal = await sessionProcessesRefusal(worktreePath, detectProcesses);
    if (refusal) return { ok: false, removed: false, retained: true, ...refusal, worktreePath };
    // Process inspection awaits OS metadata. Recheck the preview and dirty
    // inventory before handing the exact clean tree to the removal authority.
    const revalidated = await validateBeforeCleanup?.();
    if (revalidated && !revalidated.ok) return revalidated;
    const currentPaths = await dirtySessionPaths(worktreePath, guardedRunGit);
    if (currentPaths.length) return { ok: false, retained: true, reason: 'session-has-uncommitted-changes', changedPaths: currentPaths, worktreePath };
  }

  let parked = null;
  if (changedPaths.length) {
    parked = await parkWorktreePaths({
      projectRoot: worktreePath,
      paths: changedPaths,
      namespace: `session-${identity.kind}-${cleanSegment(identity.sessionId)}`,
      message: `Orbit parked ${identity.kind} session ${identity.sessionId}`,
      now,
      runGit: (args, options = {}) => guardedRunGit(options.cwd || worktreePath, args, options),
    });
    if (!parked.ok) {
      return {
        ok: false,
        removed: false,
        retained: true,
        reason: 'parking-failed',
        parking: parked,
        changedPaths,
        worktreePath,
      };
    }
  }

  // This is the session-level critical boundary. A re-admission before this
  // point cancels cleanup and retains the worktree. Once admitted, the MCP
  // request waits on the cleanup lease until removal has fully settled.
  if (!sessionCleanupAllowed(enterDestructive)) {
    return sessionCleanupCancelled(worktreePath, 'before-removal');
  }

  const remove = await removeOwnedWorktree({
    projectRoot: root,
    worktreePath,
    force: !operatorRecovery, // recovery requires a clean tree; ordinary end parks dirty paths
    prune: !operatorRecovery, // an exact recovery must not prune unrelated registrations
    ownership: {
      rowActive: false,
      rowState: 'ending',
      ownerPid: null,
      ownerProcessStartedAt: null,
      worktreePath,
    },
    runGit: guardedRunGit,
    attempts: 5,
    initialBackoffMs: 50,
    timeout: 60_000,
  });
  if (!remove.ok) {
    return {
      ...remove,
      ok: false,
      removed: false,
      // The removal authority says whether the tree is untouched; a partial
      // content sweep must never be reported as a retained worktree.
      retained: remove.retained !== false,
      reason: remove.reason || 'worktree-remove-failed',
      error: remove.error || remove.reason,
      parked,
      worktreePath,
    };
  }
  const branchRef = `refs/heads/${identity.branch}`;
  let branchDeleted = false;
  let branchCleanupReason = 'branch-not-merged';
  const branchTip = await guardedRunGit(root, ['rev-parse', '--verify', `${branchRef}^{commit}`], { timeout: 10_000 });
  if (operatorRecovery) {
    branchCleanupReason = 'operator-recovery-branch-preserved';
  } else if (!branchTip.ok) {
    branchCleanupReason = 'branch-not-found';
  } else {
    const merged = await guardedRunGit(root, ['merge-base', '--is-ancestor', branchTip.stdout, 'HEAD'], { timeout: 15_000 });
    if (merged.ok) {
      const deleted = await guardedRunGit(root, ['update-ref', '-d', branchRef, branchTip.stdout], { timeout: 30_000 });
      branchDeleted = deleted.ok;
      branchCleanupReason = deleted.ok ? 'merged-branch-deleted' : 'merged-branch-delete-failed';
    }
  }
  activeSessions.delete(key);
  return {
    ok: true,
    removed: true,
    worktreePath,
    branch: identity.branch,
    branchDeleted,
    branchCleanupReason,
    changedPaths,
    parked,
    canonicalWarning: await canonicalDirtyWarning(root, guardedRunGit),
  };
}

export async function endAllSessionWorktrees({
  sessionId,
  runGit = defaultRunGitAsync,
  shouldContinue = () => true,
  enterDestructive = shouldContinue,
} = {}) {
  const matches = [...activeSessions.values()].filter(entry => entry.sessionId === String(sessionId || ''));
  return Promise.all(matches.map(entry => endSessionWorktree({
    projectRoot: entry.projectRoot,
    sessionId: entry.sessionId,
    kind: entry.kind,
    runGit,
    shouldContinue,
    enterDestructive,
  })));
}

/**
 * Reclaim abandoned session worktrees after a process restart. Detection is
 * intentionally cheap: one directory enumeration and owner-marker read per
 * pass. Every destructive operation delegates to endSessionWorktree so dirty
 * paths are parked before the owned-worktree removal authority is entered.
 */
export async function sweepOrphanedSessionWorktrees({
  projectRoot,
  runGit = defaultRunGitAsync,
  isOwnerPidAlive = isPidAlive,
  isSessionClaimed = () => false,
  now = () => Date.now(),
  graceMs = SESSION_WORKTREE_ORPHAN_GRACE_MS,
  log = () => {},
} = {}) {
  if (!projectRoot) throw new Error('projectRoot is required for session worktree isolation');
  const root = resolve(String(projectRoot || ''));
  const sessionsRoots = managedWorktreeRoots(root).map(base => join(base, SESSION_WORKTREE_DIRNAME));
  const requestedNowMs = Number(now());
  const sweepNowMs = Number.isFinite(requestedNowMs) ? requestedNowMs : Date.now();
  const entries = [];
  for (const sessionsRoot of sessionsRoots) {
    try {
      entries.push(...readdirSync(sessionsRoot, { withFileTypes: true })
        .map(entry => ({ entry, worktreePath: join(sessionsRoot, entry.name) })));
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  }

  const reclaimed = [];
  const skipped = [];
  for (const { entry, worktreePath } of entries) {
    if (!entry.isDirectory()) continue;
    const owner = readOwnerMarker(worktreePath);
    if (!isSessionOwnerRecord(owner, root, worktreePath)) {
      skipped.push({ worktreePath, reason: 'invalid-owner-marker' });
      continue;
    }
    if (ownerMarkerAgeMs(owner, worktreePath, sweepNowMs) < graceMs) {
      skipped.push({ worktreePath, reason: 'grace-period' });
      continue;
    }
    const ownerPid = Number(owner.ownerPid);
    const claimed = isActiveSessionClaim(root, owner.kind, owner.sessionId)
      || isSessionClaimed(owner.kind, owner.sessionId) === true;
    if (claimed || isOwnerPidAlive(ownerPid)) {
      skipped.push({ worktreePath, reason: claimed ? 'session-claimed' : 'owner-pid-live' });
      continue;
    }

    const stillOrphaned = () => !isActiveSessionClaim(root, owner.kind, owner.sessionId)
      && isSessionClaimed(owner.kind, owner.sessionId) !== true
      && !isOwnerPidAlive(ownerPid);
    const result = await endSessionWorktree({
      projectRoot: root,
      sessionId: owner.sessionId,
      kind: owner.kind,
      runGit,
      shouldContinue: stillOrphaned,
      enterDestructive: stillOrphaned,
    });
    if (result.ok && result.removed) {
      const summary = sanitizedOwnerSummary(owner);
      const parkedRef = result.parked?.refName || 'none';
      log(`[session-worktree-sweep] reclaimed path=${worktreePath} owner=${JSON.stringify(summary)} parked_ref=${parkedRef}`);
      reclaimed.push(result);
    } else {
      skipped.push({ worktreePath, reason: result.reason || 'retained', result });
    }
  }
  return { inspected: entries.filter(({ entry }) => entry.isDirectory()).length, reclaimed, skipped };
}

export function listActiveSessionWorktrees() {
  return [...activeSessions.values()].map(entry => ({ ...entry }));
}

export function activeSessionWorktreeCount() {
  return activeSessions.size;
}
