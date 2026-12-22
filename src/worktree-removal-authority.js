import { spawnSync } from './instrumented-child-process.js';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  PROCESS_IDENTITY_RESULTS,
  verifyProcessIdentity,
} from './process-identity-authority.js';
import { LINKABLE_DEPENDENCY_DIRS } from './worktree-dependency-policy.js';
import { projectRepositoryBoundary, projectPathInWorktree } from './project-repository-boundary.js';
import { isHardlinkMirrorDirectory } from './worktree-linked-dependencies.js';
import { containedDeleteTarget, removeRunOrPoolTree, removeRunOrPoolTreeAsync } from './worktree-delete-containment.js';
import { withoutAsar } from './no-asar-fs.js';
import { physicalPath, physicalPathKey, samePhysicalPath as samePath } from './physical-path-identity.js';

function defaultRunGit(cwd, argv, { timeout = 30_000 } = {}) {
  const result = spawnSync('git', argv, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: process.platform === 'win32',
  });
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error || null,
  };
}

function isThenable(value) {
  return value != null && typeof value.then === 'function';
}

function gitSucceeded(result) {
  return result?.ok === true || (result?.status === 0 && !result?.error);
}

function gitError(result) {
  return String(result?.stderr || result?.stdout || result?.error?.message || `exit ${result?.status ?? 'unknown'}`).trim();
}

function registrationFromList(result, worktreePath) {
  if (!gitSucceeded(result)) return { known: false, registered: false };
  // Porcelain output is one block per worktree, separated by blank lines.
  for (const block of String(result.stdout || '').split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/);
    const head = lines.find(line => line.startsWith('worktree '));
    if (!head) continue;
    const registeredPath = head.slice('worktree '.length);
    if (samePath(registeredPath, worktreePath)) {
      return { known: true, registered: true, locked: lines.some(line => line === 'locked' || line.startsWith('locked ')) };
    }
  }
  return { known: true, registered: false };
}

// Orbit ownership markers (.orbit-session-owner.json, .orbit-run-owner.json,
// .orbit-pool-owner.json, ...) prove who may remove the worktree. They stay
// until Git removes the shell, so a failed removal can still be retried.
const OWNER_MARKER_RE = /^\.orbit-[a-z0-9-]*owner\.json$/i;

/**
 * Delete a registered worktree's contents, keeping `.git` and owner markers.
 *
 * `git worktree remove` deletes `.git` (the back-pointer) first and drops the
 * administrative entry even when deleting the remaining contents fails part
 * way. On Windows one locked file therefore left a NON-EMPTY directory that Git
 * had disowned: every retry failed with "is not a working tree", and because
 * session worktrees live inside the canonical checkout, git commands run inside
 * the leftover silently acted on the canonical repository (#8026, observed
 * 2026-10-05). Deleting the contents first, while `.git` still exists, means a
 * failure leaves an intact, registered worktree that the next attempt can
 * finish. Git then removes only the near-empty shell.
 *
 * Only called for forced removals of unlocked, registered worktrees, which Git
 * would delete without a cleanliness check anyway. Recursive rm unlinks nested
 * symlinks and junctions without following them.
 *
 * Every entry goes through removeRunOrPoolTree(Async), the run/pool tree
 * delete: canonical-tree containment first, then the delete with Electron's
 * asar shim off. A plain rm inside Orbit's Electron process treats any `.asar`
 * file as an archive and keeps it open, so it can never be deleted until Orbit
 * restarts and every retry fails with ENOTEMPTY. #8038 (q12691, 2026-10-05
 * 23:22) hit this with node_modules/electron/.../default_app.asar; build output
 * such as dist/win-unpacked/resources/app.asar is the same trap (#8045). The
 * async form is one helper process for the whole sweep.
 */
//
// The sweep is check-then-delete, never delete-until-error (observed
// 2026-10-06: a live session running tests lost ~3,000 tracked files before a
// locked file under .orbit/tmp stopped the sweep, and the result still said
// "retained"). Every entry is first RENAMED into one staging directory inside
// the worktree. On Windows a directory rename fails while any descendant is
// open, mapped, or some process's cwd, so the rename pass is an OS-level probe
// of the whole tree. If any rename fails, every staged entry is renamed back
// and nothing has been deleted. Only after every entry is staged does deletion
// start; a failure past that point is reported as `partial`, never as an
// untouched retention.
export const SWEEP_STAGING_PREFIX = '.orbit-sweep-staging-';
export const TRANSIENT_SWEEP_ERROR_CODES = Object.freeze(['EPERM', 'EBUSY', 'EACCES']);
// q13255/q13262 were still locked for two immediate retries but were free
// hours later. These measured Windows holds replace the old 50/100/200/400ms
// loop for content-sweep locks without adding another cleanup controller.
export const TRANSIENT_SWEEP_BACKOFF_MS = Object.freeze([10_000, 60_000, 5 * 60_000, 15 * 60_000]);

function stagingDirectoryName() {
  return `${SWEEP_STAGING_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function sweepFailure(error, contentDeleted, extra = {}) {
  return { ok: false, error, contentDeleted, ...extra };
}

function stageEntries(worktreePath, names, stagingPath) {
  const staged = [];
  for (const name of names) {
    try {
      renameSync(join(worktreePath, name), join(stagingPath, name));
      staged.push(name);
    } catch (error) {
      // Undo every move. The tree is exactly as it was before the sweep.
      const unrestored = [];
      for (const moved of staged.reverse()) {
        try { renameSync(join(stagingPath, moved), join(worktreePath, moved)); }
        catch { unrestored.push(moved); }
      }
      if (!unrestored.length) {
        try { rmdirSync(stagingPath); } catch { /* an empty staging dir is harmless */ }
      }
      return { ok: false, error, blockedEntry: name, unrestored, stagingPath };
    }
  }
  return { ok: true, staged };
}

function assertManagedRemovalPath(worktreePath, managedRoot) {
  if (lstatSync(worktreePath).isSymbolicLink()
      || (managedRoot && containedDeleteTarget(worktreePath, managedRoot) !== resolve(worktreePath))) {
    throw new Error('working-copy path contains a link; destination retained');
  }
}

function sweepWorktreeContents(worktreePath, asyncMode, projectRoot, managedRoot) {
  const kept = name => name === '.git' || OWNER_MARKER_RE.test(name);
  const swept = name => !kept(name);
  const options = { recursive: true, force: true };
  const operation = 'worktree-content-sweep';
  const prepare = names => {
    // Async registration/readdir can yield before this point. Never stage
    // contents through a root that has since been substituted with a link.
    try {
      assertManagedRemovalPath(worktreePath, managedRoot);
    } catch (error) { return sweepFailure(error, 'none'); }
    const entries = names.filter(swept);
    if (!entries.length) return { ok: true, entries, stagingPath: null };
    const stagingPath = join(worktreePath, stagingDirectoryName());
    try { mkdirSync(stagingPath); } catch (error) { return sweepFailure(error, 'none'); }
    const staged = stageEntries(worktreePath, entries, stagingPath);
    if (!staged.ok) {
      // A failed restore is the one case where content is no longer where the
      // owner left it; say so and name where it is.
      return sweepFailure(staged.error, staged.unrestored.length ? 'displaced' : 'none', {
        blockedEntry: staged.blockedEntry,
        ...(staged.unrestored.length ? { unrestored: staged.unrestored, stagingPath } : {}),
      });
    }
    return { ok: true, entries, stagingPath };
  };
  const finishSync = prepared => {
    if (!prepared.ok || !prepared.stagingPath) return prepared.ok ? { ok: true, contentDeleted: 'none' } : prepared;
    try {
      // #8045: one asar-safe, containment-checked removal for everything staged.
      withoutAsar(() => removeRunOrPoolTree(prepared.stagingPath, projectRoot, options, operation));
      return { ok: true, contentDeleted: 'complete' };
    } catch (error) {
      return sweepFailure(error, 'partial', { stagingPath: prepared.stagingPath });
    }
  };
  if (!asyncMode) {
    let prepared;
    try { prepared = prepare(readdirSync(worktreePath)); }
    catch (error) { return sweepFailure(error, 'none'); }
    return finishSync(prepared);
  }
  return readdir(worktreePath)
    .then(prepare, error => sweepFailure(error, 'none'))
    .then(prepared => {
      if (!prepared.ok || !prepared.stagingPath) return prepared.ok ? { ok: true, contentDeleted: 'none' } : prepared;
      // #8045: one helper process removes the whole staging directory, asar-safe.
      return removeRunOrPoolTreeAsync(prepared.stagingPath, projectRoot, options, operation).then(
        () => ({ ok: true, contentDeleted: 'complete' }),
        error => sweepFailure(error, 'partial', { stagingPath: prepared.stagingPath }),
      );
    });
}

function inspectRegistration({ projectRoot, worktreePath, runGit }) {
  const listed = runGit(projectRoot, ['worktree', 'list', '--porcelain'], {
    timeout: 10_000,
    retainFullOutput: true,
  });
  return isThenable(listed)
    ? listed.then(result => registrationFromList(result, worktreePath), () => ({ known: false, registered: false }))
    : registrationFromList(listed, worktreePath);
}

function emitDecision(log, choice, reason, worktreePath, details = {}) {
  const suffix = Object.keys(details).length > 0 ? ` ${JSON.stringify(details)}` : '';
  try { log(`[worktree-removal] ${choice}: ${worktreePath} (${reason})${suffix}`); } catch { /* logging cannot weaken cleanup safety */ }
}

function quarantineResult({ quarantine, log, reason, worktreePath, details = {}, detached = [] }) {
  const result = {
    ok: false,
    removed: false,
    retained: true,
    quarantined: true,
    detached,
    reason,
    worktreePath,
    ...details,
  };
  try { quarantine(result); } catch { /* the refusal remains authoritative */ }
  emitDecision(log, 'quarantined', reason, worktreePath, details);
  return result;
}

function retainedResult({ log, reason, worktreePath, details = {} }) {
  emitDecision(log, 'retained', reason, worktreePath, details);
  return { ok: false, removed: false, retained: true, quarantined: false, reason, worktreePath, ...details };
}

function inspectDependencyLinks({ projectRoot, worktreePath, dependencyModeEffective, quarantine, log }) {
  const verified = [];
  const absentExpectedLinks = [];
  const installLocalDirectories = [];
  const hardlinkMirrors = [];
  for (const name of LINKABLE_DEPENDENCY_DIRS) {
    const candidate = join(worktreePath, name);
    let info;
    try {
      info = lstatSync(candidate);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        // This is the intentional crash-resume shape: the link was safely
        // detached before Git removed the registered worktree. It is not
        // corruption and must never be relinked during recovery.
        if (existsSync(join(projectRoot, name))) absentExpectedLinks.push(name);
        continue;
      }
      return quarantineResult({
        quarantine,
        log,
        reason: 'dependency-lstat-failed',
        worktreePath,
        details: { dependency: name, error: error?.message || String(error) },
      });
    }
    if (!info.isSymbolicLink()) {
      // Install-mode dependencies are deliberately created inside this run
      // worktree. They are not a replacement for a canonical link and Git may
      // remove them with the rest of this explicitly-authorized run tree.
      if (dependencyModeEffective === 'install' && info.isDirectory()) {
        installLocalDirectories.push({ name, candidate });
        continue;
      }
      // A hard-link mirror is a real directory of names that share inodes with
      // the canonical tree. Recursive unlink removes only this worktree's
      // names. A real directory without the mirror marker is still quarantined.
      if (info.isDirectory() && isHardlinkMirrorDirectory(candidate)) {
        hardlinkMirrors.push({ name, candidate });
        continue;
      }
      return quarantineResult({
        quarantine,
        log,
        reason: 'dependency-is-real-directory',
        worktreePath,
        details: { dependency: name, path: candidate },
      });
    }
    const expected = join(projectRoot, name);
    let actualTarget;
    let expectedTarget;
    try {
      actualTarget = realpathSync.native(candidate);
      expectedTarget = realpathSync.native(expected);
    } catch (error) {
      return quarantineResult({
        quarantine,
        log,
        reason: 'dependency-target-unverifiable',
        worktreePath,
        details: { dependency: name, error: error?.message || String(error) },
      });
    }
    if (!samePath(actualTarget, expectedTarget)) {
      return quarantineResult({
        quarantine,
        log,
        reason: 'dependency-target-mismatch',
        worktreePath,
        details: { dependency: name, actualTarget, expectedTarget },
      });
    }
    verified.push({ name, candidate, target: actualTarget });
  }
  return { ok: true, verified, absentExpectedLinks, installLocalDirectories, hardlinkMirrors };
}

function detachVerifiedLinks({ verified, quarantine, log, worktreePath }) {
  const detached = [];
  for (const entry of verified) {
    try {
      try { unlinkSync(entry.candidate); } catch (error) {
        if (process.platform !== 'win32') throw error;
        rmdirSync(entry.candidate);
      }
      detached.push(entry.candidate);
    } catch (error) {
      return quarantineResult({
        quarantine,
        log,
        reason: 'dependency-detach-failed',
        worktreePath,
        detached,
        details: { dependency: entry.name, error: error?.message || String(error) },
      });
    }
  }
  if (detached.length > 0) emitDecision(log, 'detached', 'verified-canonical-dependency-links', worktreePath, { detached });
  return { ok: true, detached };
}

function runRemoval({
  projectRoot,
  worktreePath,
  force,
  attempts,
  initialBackoffMs,
  timeout,
  runGit,
  prune,
  log,
  detached,
  ownership,
  removalReason = null,
  sweep = false,
  asyncMode = false,
  managedRoot = null,
  transientSweepBackoffMs = TRANSIENT_SWEEP_BACKOFF_MS,
  scheduleRetry = ms => new Promise(resolveRetry => setTimeout(resolveRetry, ms)),
  sweepContents = sweepWorktreeContents,
}) {
  // Every attempt's failure is kept: after a partial removal the LAST error is
  // usually a consequence ("is not a working tree"), not the cause.
  const attemptErrors = [];
  // Worst content outcome across attempts: none < partial/displaced < complete.
  // A retained result must say whether the owner's files are still there.
  let contentDeleted = 'none';
  let sweepDetail = null;
  const noteSweep = swept => {
    const rank = { none: 0, displaced: 1, partial: 2, complete: 3 };
    if ((rank[swept?.contentDeleted] ?? 0) > rank[contentDeleted]) contentDeleted = swept.contentDeleted;
    if (!swept?.ok) {
      sweepDetail = {
        ...(swept.blockedEntry ? { blockedEntry: swept.blockedEntry } : {}),
        ...(swept.stagingPath ? { stagingPath: swept.stagingPath } : {}),
        ...(swept.unrestored ? { unrestored: swept.unrestored } : {}),
      };
    }
  };
  const reclaimIfDisowned = registration => {
    if (!existsSync(worktreePath) || !registration?.known || registration.registered) return null;
    return reclaimDisownedOrphan({ target: worktreePath, ownership, log });
  };
  const verifyGone = () => {
    const registration = inspectRegistration({ projectRoot, worktreePath, runGit });
    const finish = reg => {
      const reclaimed = reclaimIfDisowned(reg);
      if (reclaimed) return reclaimed;
      if (existsSync(worktreePath) || !reg.known || reg.registered) {
        const reason = existsSync(worktreePath) ? 'worktree-path-remains' : (!reg.known ? 'worktree-registration-unverifiable' : 'worktree-registration-remains');
        emitDecision(log, 'retained', reason, worktreePath, { detached });
        return { ok: false, removed: false, retained: true, quarantined: false, detached, reason, worktreePath };
      }
      emitDecision(log, 'removed', removalReason || (force ? 'forced-removal-authorized' : 'normal-removal-authorized'), worktreePath, { detached });
      return { ok: true, removed: true, retained: false, quarantined: false, detached, worktreePath };
    };
    return isThenable(registration) ? registration.then(finish) : finish(registration);
  };
  const handleAttempt = (result, attempt) => {
    if (gitSucceeded(result) || !existsSync(worktreePath)) {
      if (!prune) return verifyGone();
      const pruned = runGit(projectRoot, ['worktree', 'prune'], { timeout: 10_000 });
      return isThenable(pruned) ? pruned.then(verifyGone, verifyGone) : verifyGone();
    }
    const error = result?.sweepError
      ? `content sweep failed: ${result.sweepError}`
      : (gitError(result) || 'git worktree removal failed');
    attemptErrors.push(error);
    if (attempt + 1 >= attempts) {
      const retainFailure = () => {
        // Only an untouched tree is "retained". Once the sweep deleted
        // anything, the result says so instead of implying the work survived.
        const untouched = contentDeleted === 'none';
        const reason = untouched
          ? (result?.sweepError ? 'content-sweep-refused' : 'worktree-remove-failed')
          : (contentDeleted === 'complete' ? 'worktree-remove-failed-after-sweep' : 'content-sweep-incomplete');
        const details = { detached, error, attemptErrors, contentDeleted, ...(sweepDetail || {}) };
        emitDecision(log, untouched ? 'retained' : 'partially-removed', reason, worktreePath, details);
        return {
          ok: false,
          removed: false,
          retained: untouched,
          partiallyRemoved: !untouched,
          quarantined: false,
          reason,
          worktreePath,
          ...details,
        };
      };
      const registration = inspectRegistration({ projectRoot, worktreePath, runGit });
      const finishFailure = reg => reclaimIfDisowned(reg) || retainFailure();
      return isThenable(registration)
        ? registration.then(finishFailure, retainFailure)
        : finishFailure(registration);
    }
    const transientSweep = result?.sweepError
      && TRANSIENT_SWEEP_ERROR_CODES.includes(String(result.sweepErrorCode || '').toUpperCase());
    const delayMs = transientSweep
      ? Number(transientSweepBackoffMs[Math.min(attempt, Math.max(0, transientSweepBackoffMs.length - 1))])
      : initialBackoffMs * (2 ** attempt);
    return scheduleRetry(Math.max(0, delayMs || 0)).then(() => attemptRemoval(attempt + 1));
  };
  // Declared (not a const arrow) so the mutual recursion with handleAttempt hoists:
  // handleAttempt's retry path references attemptRemoval above this point.
  function removeShell(attempt) {
    const result = runGit(
      projectRoot,
      ['worktree', 'remove', worktreePath, ...(force ? ['--force'] : [])],
      { timeout },
    );
    return isThenable(result)
      ? result.then(value => handleAttempt(value, attempt), error => handleAttempt({ ok: false, error }, attempt))
      : handleAttempt(result, attempt);
  }
  function attemptRemoval(attempt) {
    if (!sweep || !existsSync(join(worktreePath, '.git'))) return removeShell(attempt);
    const afterSweep = swept => {
      noteSweep(swept);
      return swept.ok
        ? removeShell(attempt)
        : handleAttempt({
            ok: false,
            sweepError: swept.error?.message || String(swept.error),
            sweepErrorCode: swept.error?.code || null,
          }, attempt);
    };
    const swept = sweepContents(worktreePath, asyncMode, projectRoot, managedRoot);
    return isThenable(swept) ? swept.then(afterSweep) : afterSweep(swept);
  }
  return attemptRemoval(0);
}

/**
 * `git worktree remove` deletes a worktree's CONTENTS and its .git back-pointer
 * before removing the directory itself. On Windows that final step can fail after
 * the administrative entry is already gone, leaving an EMPTY directory Git has
 * permanently disowned: `git worktree repair` cannot rebuild it (the back-pointer
 * it reads is gone) and `git worktree remove` refuses it forever as "not a working
 * tree". All three measured directly on 2026-08-20 — including that the orphan is
 * EMPTY, because Git deletes every byte first and only then fails on the directory.
 *
 * TWO independent authorities gate the reclaim, and neither is a judgement call:
 *
 *   PROVENANCE. The durable ownership record must name this exact path. Git
 *   registration is the second identity proof everywhere else in this module, and
 *   this branch runs precisely when that proof is absent — so without provenance
 *   Orbit would quietly acquire a generic "remove any unregistered empty
 *   directory" capability across all sixteen call sites, several of which pass
 *   paths straight out of database columns. A caller that cannot name the path
 *   keeps today's refusal.
 *
 *   EMPTINESS. rmdirSync is NON-RECURSIVE, so the operating system itself refuses
 *   if anything is inside, atomically, at the moment of deletion. It IS the
 *   emptiness check. A readdir beforehand would only open a TOCTOU gap without
 *   adding safety, since rmdir would still refuse a directory that had become
 *   non-empty in between.
 *
 * The reclaim is therefore incapable of destroying contents even if every guard
 * above it is wrong.
 */
function reclaimDisownedOrphan({ target, ownership, log }) {
  const recorded = ownership?.worktreePath;
  if (!recorded || !samePath(String(recorded), target)) return null;
  try {
    rmdirSync(target);
  } catch (error) {
    const code = error?.code || null;
    // Non-empty is the case the registry-missing refusal was actually written
    // for; hand it straight back unchanged.
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return null;
    return retainedResult({
      log,
      reason: 'disowned-orphan-not-removable',
      worktreePath: target,
      details: { code },
    });
  }
  emitDecision(log, 'removed', 'disowned-empty-orphan-reclaimed', target);
  return {
    ok: true,
    removed: true,
    retained: false,
    quarantined: false,
    detached: [],
    reason: 'disowned-empty-orphan-reclaimed',
    worktreePath: target,
  };
}

/**
 * The only sanctioned authority for invoking `git worktree remove`.
 *
 * The return value is synchronous when both injected authorities are synchronous,
 * and a Promise otherwise. Callers may always `await` it.
 */
export function removeOwnedWorktree({
  projectRoot,
  worktreePath,
  force = false,
  prune = true,
  ownership,
  verifyOwner = verifyProcessIdentity,
  runGit = defaultRunGit,
  attempts = 1,
  initialBackoffMs = 50,
  timeout = 30_000,
  log = console.info,
  quarantine = () => {},
  dependencyModeEffective = 'none',
  managedRoot = null,
  transientSweepBackoffMs = TRANSIENT_SWEEP_BACKOFF_MS,
  scheduleRetry = ms => new Promise(resolveRetry => setTimeout(resolveRetry, ms)),
  sweepContents = sweepWorktreeContents,
} = {}) {
  const root = resolve(String(projectRoot || ''));
  const target = resolve(String(worktreePath || ''));
  if (!projectRoot || !worktreePath || samePath(root, target)) {
    return quarantineResult({ quarantine, log, reason: 'invalid-worktree-target', worktreePath: target });
  }
  let authority = null;
  try { authority = existsSync(root) ? projectRepositoryBoundary(root) : null; }
  catch { return quarantineResult({ quarantine, log, reason: 'repository-boundary-unreadable', worktreePath: target }); }
  const physicalTarget = physicalPath(target);
  if (authority && physicalTarget) {
    const targetKey = physicalPathKey(physicalTarget);
    const canonicalKey = physicalPathKey(authority.repositoryRoot);
    const commonKey = physicalPathKey(authority.commonDir);
    if (canonicalKey === targetKey || canonicalKey.startsWith(`${targetKey}/`)
      || targetKey === commonKey || targetKey.startsWith(`${commonKey}/`)) {
      return quarantineResult({ quarantine, log, reason: 'invalid-worktree-target', worktreePath: target });
    }
  }
  if (!ownership || typeof ownership.rowActive !== 'boolean'
      || !Object.prototype.hasOwnProperty.call(ownership, 'ownerPid')) {
    return quarantineResult({ quarantine, log, reason: 'ownership-unverified', worktreePath: target });
  }
  if (ownership.rowActive) {
    return retainedResult({
      log,
      reason: 'ownership-row-active',
      worktreePath: target,
      details: { rowState: ownership.rowState ?? null, ownerPid: ownership.ownerPid ?? null },
    });
  }

  const proceed = () => {
    if (!existsSync(target)) {
      const registration = inspectRegistration({ projectRoot: root, worktreePath: target, runGit });
      const reconcileAbsent = reg => {
        if (!reg.known) return retainedResult({ log, reason: 'worktree-registration-unverifiable', worktreePath: target });
        if (reg.registered) {
          const pruned = runGit(root, ['worktree', 'prune'], { timeout: 10_000 });
          const finish = () => runRemoval({ projectRoot: root, worktreePath: target, force: Boolean(force), attempts: 1, initialBackoffMs: 0, timeout, runGit, prune: false, log, detached: [], ownership });
          return isThenable(pruned) ? pruned.then(finish, finish) : finish();
        }
        emitDecision(log, 'removed', 'already-absent-and-unregistered', target);
        return { ok: true, removed: true, retained: false, quarantined: false, detached: [], reason: 'already-removed', worktreePath: target };
      };
      return isThenable(registration) ? registration.then(reconcileAbsent) : reconcileAbsent(registration);
    }
    if (managedRoot) {
      try { assertManagedRemovalPath(target, managedRoot); }
      catch (error) { return quarantineResult({ quarantine, log, reason: 'worktree-path-is-link', worktreePath: target, details: { error: error.message } }); }
    }
    const effectiveMode = String(dependencyModeEffective || 'none').trim().toLowerCase();
    const projectRelativePath = ownership.projectRelativePath || authority?.projectRelativePath || '';
    const dependencyRoot = authority?.projectRelativePath ? root : projectPathInWorktree(root, { projectRelativePath });
    const inspection = inspectDependencyLinks({ projectRoot: dependencyRoot,
      worktreePath: projectPathInWorktree(target, { projectRelativePath }), dependencyModeEffective: effectiveMode, quarantine, log });
    if (!inspection.ok) return inspection;
    // Never infer registration from a path. A source directory can look like a
    // worktree, while a crashed removal can leave Git metadata without a path.
    const registration = inspectRegistration({ projectRoot: root, worktreePath: target, runGit });
    // A caller with an async git authority gets an async content sweep, so a
    // large tree never blocks the event loop; a sync caller already blocks on
    // spawnSync for the same deletion.
    const asyncMode = isThenable(registration);
    const removeRegistered = reg => {
      if (!reg.known) return retainedResult({ log, reason: 'worktree-registration-unverifiable', worktreePath: target });
      if (!reg.registered) {
        const reclaimed = reclaimDisownedOrphan({ target, ownership, log });
        return reclaimed || retainedResult({ log, reason: 'worktree-registry-entry-missing', worktreePath: target });
      }
      if (managedRoot) {
        try { assertManagedRemovalPath(target, managedRoot); }
        catch (error) { return quarantineResult({ quarantine, log, reason: 'worktree-path-is-link', worktreePath: target, details: { error: error.message } }); }
      }
      if (inspection.absentExpectedLinks.length) {
        emitDecision(log, 'detached', 'recovery-resume-already-detached', target, { dependencies: inspection.absentExpectedLinks });
      }
      const detachment = detachVerifiedLinks({ verified: inspection.verified, quarantine, log, worktreePath: target });
      if (!detachment.ok) return detachment;
      return runRemoval({
        projectRoot: root, worktreePath: target, force: Boolean(force),
        attempts: Math.max(1, Number(attempts) || 1), initialBackoffMs: Math.max(0, Number(initialBackoffMs) || 0),
        timeout: Math.max(1, Number(timeout) || 30_000), runGit, prune: Boolean(prune), log, detached: detachment.detached,
        ownership,
        transientSweepBackoffMs,
        scheduleRetry,
        sweepContents,
        // Forced removal of an unlocked worktree is the case Git deletes without
        // a cleanliness check; only there may Orbit delete the contents first.
        sweep: Boolean(force) && !reg.locked,
        asyncMode,
        managedRoot,
        removalReason: inspection.hardlinkMirrors?.length
          ? 'hardlink-mirror-run-local-dependencies'
          : inspection.installLocalDirectories.length > 0
          ? 'install-mode-run-local-dependencies'
          : null,
      });
    };
    return isThenable(registration) ? registration.then(removeRegistered) : removeRegistered(registration);
  };

  const ownerPid = Number(ownership.ownerPid);
  if (!Number.isInteger(ownerPid) || ownerPid <= 0) return proceed();
  const hasOwnerStartStamp = Boolean(ownership.ownerProcessStartedAt);
  let verification;
  try {
    verification = verifyOwner({
      pid: ownerPid,
      expectedStartedAt: ownership.ownerProcessStartedAt,
      expectedRegistrationToken: ownership.ownerRegistrationToken,
    });
  } catch (error) {
    return retainedResult({ log, reason: 'owner-verification-failed', worktreePath: target, details: { ownerPid, error: error?.message || String(error) } });
  }
  const afterVerification = (identity) => {
    // A missing start stamp prevents us from distinguishing a live owner from
    // an unrelated process that reused its pid, but it does not weaken ESRCH:
    // the OS has still proved that no process owns this pid. Only that DEAD
    // result may cross the unstamped-owner gate; success/EPERM/UNKNOWN retain.
    if (!hasOwnerStartStamp) {
      if (identity !== PROCESS_IDENTITY_RESULTS.DEAD) {
        return retainedResult({
          log,
          reason: 'owner-identity-unverifiable',
          worktreePath: target,
          details: { ownerPid, processIdentity: identity },
        });
      }
      return proceed();
    }
    if (identity !== PROCESS_IDENTITY_RESULTS.DEAD && identity !== PROCESS_IDENTITY_RESULTS.PID_REUSED) {
      return retainedResult({ log, reason: 'owner-live-or-unknown', worktreePath: target, details: { ownerPid, processIdentity: identity } });
    }
    return proceed();
  };
  return isThenable(verification)
    ? verification.then(afterVerification, error => retainedResult({
      log,
      reason: 'owner-verification-failed',
      worktreePath: target,
      details: { ownerPid, error: error?.message || String(error) },
    }))
    : afterVerification(verification);
}
