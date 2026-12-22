import {
  existsSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const LOCKED_REGISTRATION_GRACE_MS = 15 * 60_000;

function resultOk(result) {
  return result?.ok === true || result?.status === 0;
}

function resultText(result) {
  return String(result?.stdout || '').trim();
}

function commonGitDirectory(projectRoot, runGit) {
  const result = runGit(projectRoot, ['rev-parse', '--git-common-dir'], { timeout: 10_000 });
  if (!resultOk(result)) return null;
  const value = resultText(result);
  return value ? resolve(projectRoot, value) : null;
}

function registrationTarget(registrationDir) {
  const gitdirPath = join(registrationDir, 'gitdir');
  if (!existsSync(gitdirPath)) return { gitdirPath: null, targetPath: null };
  const raw = readFileSync(gitdirPath, 'utf8').trim();
  if (!raw) return { gitdirPath: null, targetPath: null };
  const targetGitFile = isAbsolute(raw) ? resolve(raw) : resolve(registrationDir, raw);
  return { gitdirPath: targetGitFile, targetPath: dirname(targetGitFile) };
}

function directoryIsEmpty(path) {
  try { return readdirSync(path).length === 0; } catch { return false; }
}

/**
 * Unlock only registrations Git cannot prune by itself and whose target is
 * conclusively absent. After the grace window an empty target directory with
 * no .git link is equally conclusive and can be removed before pruning.
 */
export function sweepLockedInitializingRegistrations({
  projectRoot,
  runGit,
  now = new Date(),
  graceMs = LOCKED_REGISTRATION_GRACE_MS,
  log = () => {},
} = {}) {
  if (!projectRoot || typeof runGit !== 'function') {
    return { inspected: 0, cleared: [], review: [], errors: ['projectRoot and runGit are required'] };
  }
  const commonDir = commonGitDirectory(projectRoot, runGit);
  const registrationsRoot = commonDir ? join(commonDir, 'worktrees') : null;
  if (!registrationsRoot || !existsSync(registrationsRoot)) {
    return { inspected: 0, cleared: [], review: [], errors: commonDir ? [] : ['git common directory unavailable'] };
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const result = { inspected: 0, cleared: [], review: [], errors: [] };
  for (const name of readdirSync(registrationsRoot)) {
    const registrationDir = join(registrationsRoot, name);
    const lockPath = join(registrationDir, 'locked');
    if (!existsSync(lockPath)) continue;
    let lockReason = '';
    let ageMs = 0;
    try {
      lockReason = readFileSync(lockPath, 'utf8').trim().toLowerCase();
      ageMs = Math.max(0, nowMs - statSync(lockPath).mtimeMs);
    } catch (error) {
      result.errors.push(`${name}: ${error?.message || error}`);
      continue;
    }
    if (!lockReason.includes('initializing')) continue;
    result.inspected += 1;
    const target = registrationTarget(registrationDir);
    const targetExists = Boolean(target.targetPath && existsSync(target.targetPath));
    const targetGitExists = Boolean(target.gitdirPath && existsSync(target.gitdirPath));
    const emptyOrphanAfterGrace = ageMs >= graceMs && targetExists && !targetGitExists && directoryIsEmpty(target.targetPath);
    const conclusivelyStale = !targetExists || emptyOrphanAfterGrace;
    const evidence = {
      registration: name,
      registrationDir,
      targetPath: target.targetPath,
      targetExists,
      targetGitExists,
      lockReason,
      ageMs,
      predicate: !targetExists ? 'target-absent' : emptyOrphanAfterGrace ? 'empty-target-without-gitdir-after-grace' : 'inconclusive',
    };
    if (!conclusivelyStale) {
      result.review.push(evidence);
      log(`[worktree-registration-janitor] review ${JSON.stringify(evidence)}`);
      continue;
    }
    try {
      if (emptyOrphanAfterGrace) rmdirSync(target.targetPath);
      unlinkSync(lockPath);
      const pruned = runGit(projectRoot, ['worktree', 'prune', '--expire', 'now'], { timeout: 15_000 });
      if (!resultOk(pruned) || existsSync(registrationDir)) {
        result.errors.push(`${name}: git worktree prune did not clear the unlocked stale registration`);
        continue;
      }
      result.cleared.push(evidence);
      log(`[worktree-registration-janitor] cleared ${JSON.stringify(evidence)}`);
    } catch (error) {
      result.errors.push(`${name}: ${error?.message || error}`);
    }
  }
  return result;
}

export async function sweepLockedInitializingRegistrationsAsync(options = {}) {
  const { projectRoot, runGit, now = new Date(), graceMs = LOCKED_REGISTRATION_GRACE_MS, log = () => {} } = options;
  if (!projectRoot || typeof runGit !== 'function') {
    return { inspected: 0, cleared: [], review: [], errors: ['projectRoot and runGit are required'] };
  }
  const commonResult = await runGit(projectRoot, ['rev-parse', '--git-common-dir'], { timeout: 10_000 });
  const commonDir = resultOk(commonResult) && resultText(commonResult) ? resolve(projectRoot, resultText(commonResult)) : null;
  const registrationsRoot = commonDir ? join(commonDir, 'worktrees') : null;
  if (!registrationsRoot || !existsSync(registrationsRoot)) {
    return { inspected: 0, cleared: [], review: [], errors: commonDir ? [] : ['git common directory unavailable'] };
  }
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  const result = { inspected: 0, cleared: [], review: [], errors: [] };
  for (const name of readdirSync(registrationsRoot)) {
    const registrationDir = join(registrationsRoot, name);
    const lockPath = join(registrationDir, 'locked');
    if (!existsSync(lockPath)) continue;
    let lockReason;
    let ageMs;
    try {
      lockReason = readFileSync(lockPath, 'utf8').trim().toLowerCase();
      ageMs = Math.max(0, nowMs - statSync(lockPath).mtimeMs);
    } catch (error) {
      result.errors.push(`${name}: ${error?.message || error}`);
      continue;
    }
    if (!lockReason.includes('initializing')) continue;
    result.inspected += 1;
    const target = registrationTarget(registrationDir);
    const targetExists = Boolean(target.targetPath && existsSync(target.targetPath));
    const targetGitExists = Boolean(target.gitdirPath && existsSync(target.gitdirPath));
    const emptyOrphanAfterGrace = ageMs >= graceMs && targetExists && !targetGitExists && directoryIsEmpty(target.targetPath);
    const evidence = {
      registration: name, registrationDir, targetPath: target.targetPath, targetExists, targetGitExists,
      lockReason, ageMs,
      predicate: !targetExists ? 'target-absent' : emptyOrphanAfterGrace ? 'empty-target-without-gitdir-after-grace' : 'inconclusive',
    };
    if (targetExists && !emptyOrphanAfterGrace) {
      result.review.push(evidence);
      log(`[worktree-registration-janitor] review ${JSON.stringify(evidence)}`);
      continue;
    }
    try {
      if (emptyOrphanAfterGrace) rmdirSync(target.targetPath);
      unlinkSync(lockPath);
      const pruned = await runGit(projectRoot, ['worktree', 'prune', '--expire', 'now'], { timeout: 15_000 });
      if (!resultOk(pruned) || existsSync(registrationDir)) {
        result.errors.push(`${name}: git worktree prune did not clear the unlocked stale registration`);
        continue;
      }
      result.cleared.push(evidence);
      log(`[worktree-registration-janitor] cleared ${JSON.stringify(evidence)}`);
    } catch (error) {
      result.errors.push(`${name}: ${error?.message || error}`);
    }
  }
  return result;
}
