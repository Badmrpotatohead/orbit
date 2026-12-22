import fsp from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { parseGitStatusPorcelainZ } from './runner-commit.js';
import { planStrandedWorkSalvage, captureStrandedWorkAsync } from './stranded-work-salvage.js';
import { formatGitLockAge } from './git-index-lock-health.js';
import {
  detectLiveProcessesRootedInWorktree,
  _liveWorktreeProcessInternals,
} from './live-worktree-processes.js';
import {
  enumerateWindowsProcessCwdsNative,
  evaluateWindowsCwdObservation,
} from './windows-publication-cwd-observer.js';

export const LAUNCH_STALE_GIT_INDEX_LOCK_AGE_MS = 10 * 60_000;
export const LAUNCH_GIT_INDEX_LOCK_BACKOFF_MS = Object.freeze([5_000, 15_000, 30_000, 60_000]);

function lockIdentity(info) {
  return [Number(info?.dev), Number(info?.ino), Number(info?.size), Number(info?.mtimeMs)].join(':');
}

function isGitProcess(row) {
  const name = String(row?.name || row?.command || '').trim().toLowerCase();
  if (/^git(?:-lfs)?(?:\.exe)?$/.test(name)) return true;
  return /(?:^|[\\/\s"'])git(?:-lfs)?(?:\.exe)?(?:[\s"']|$)/i.test(String(row?.commandLine || ''));
}

export async function inspectRepositoryGitProcesses(projectRoot, {
  platform = process.platform,
  enumerateWindows = enumerateWindowsProcessCwdsNative,
  detectRooted = detectLiveProcessesRootedInWorktree,
} = {}) {
  if (platform === 'win32') {
    let snapshot;
    try {
      snapshot = await enumerateWindows({ processNames: ['git.exe', 'git-lfs.exe'] });
    } catch (error) {
      return { complete: false, processes: [], reason: error?.message || String(error) };
    }
    const observation = evaluateWindowsCwdObservation({
      platform,
      workspacePath: projectRoot,
      snapshot,
      registryEnumerationComplete: true,
    });
    const processes = (snapshot.processes || []).filter(row =>
      observation.rootedProcesses.some(rooted => Number(rooted.pid) === Number(row.pid))
      || _liveWorktreeProcessInternals.commandLineReferencesPath(projectRoot, row.commandLine, platform));
    return {
      complete: observation.complete,
      processes,
      reason: observation.complete ? null : observation.blockers.map(item => item.code).join(', '),
    };
  }

  const observation = await detectRooted({
    worktreePath: projectRoot,
    platform,
    includeCommandLine: true,
  });
  return {
    complete: !observation.diagnostics?.length,
    processes: (observation.processes || []).filter(isGitProcess),
    reason: observation.diagnostics?.map(item => item.error).filter(Boolean).join('; ') || null,
  };
}

function lockBlockedError(lockPath, ageMs, detail) {
  const error = new Error(`Git index lock ${lockPath} (age ${formatGitLockAge(ageMs)}) ${detail}`);
  error.code = 'GIT_INDEX_LOCK_BLOCKED';
  error.retryable = true;
  error.lockPath = lockPath;
  error.lockAgeMs = ageMs;
  return error;
}

async function statIfPresent(path, stat) {
  try { return await stat(path); }
  catch (error) {
    if (String(error?.code || '').toUpperCase() === 'ENOENT') return null;
    throw error;
  }
}

export async function clearLaunchStaleGitIndexLock({
  projectRoot,
  gitRun,
  log = () => {},
  staleAfterMs = LAUNCH_STALE_GIT_INDEX_LOCK_AGE_MS,
  nowMs = () => Date.now(),
  inspectProcesses = inspectRepositoryGitProcesses,
  stat = path => fsp.stat(path),
  unlink = path => fsp.unlink(path),
  sleep = ms => new Promise(resolveSleep => setTimeout(resolveSleep, ms)),
  backoffMs = LAUNCH_GIT_INDEX_LOCK_BACKOFF_MS,
  onWait = () => {},
} = {}) {
  const resolved = await gitRun(['rev-parse', '--git-path', 'index.lock']);
  if (!resolved.ok || !String(resolved.stdout || '').trim()) return { present: false, cleared: false };
  const rawPath = String(resolved.stdout).trim();
  const lockPath = resolve(isAbsolute(rawPath) ? rawPath : resolve(projectRoot, rawPath));
  let before = await statIfPresent(lockPath, stat);
  if (!before) return { present: false, cleared: false, lockPath };

  let ageMs = Math.max(0, Number(nowMs()) - Number(before.mtimeMs));
  let waitIndex = 0;
  while (ageMs < staleAfterMs) {
    const remainingMs = Math.max(1, staleAfterMs - ageMs);
    const requestedMs = Number(backoffMs[Math.min(waitIndex, Math.max(0, backoffMs.length - 1))]) || remainingMs;
    const waitMs = Math.min(requestedMs, remainingMs);
    const detail = {
      lockPath,
      projectRoot,
      ageMs,
      staleAfterMs,
      waitMs,
      message: `Waiting for another git process to finish in ${projectRoot}`,
    };
    onWait(detail);
    log(`[launch-git-lock] ${detail.message}; rechecking in ${formatGitLockAge(waitMs)} (lock age ${formatGitLockAge(ageMs)})`);
    await sleep(waitMs);
    before = await statIfPresent(lockPath, stat);
    if (!before) {
      log(`[launch-git-lock] lock released by its owner; launch is resuming for ${projectRoot}`);
      return { present: false, cleared: false, waited: true, lockPath };
    }
    ageMs = Math.max(0, Number(nowMs()) - Number(before.mtimeMs));
    waitIndex += 1;
  }

  const firstInspection = await inspectProcesses(projectRoot);
  if (!firstInspection?.complete) {
    throw lockBlockedError(lockPath, ageMs, `was left in place because Orbit could not prove Git process ownership (${firstInspection?.reason || 'inspection incomplete'}).`);
  }
  if (firstInspection.processes?.length) {
    const holders = firstInspection.processes.map(row => `${row.name || row.command || 'git'} PID ${row.pid}`).join(', ');
    throw lockBlockedError(lockPath, ageMs, `was left in place because a live repository Git process was found: ${holders}.`);
  }

  const current = await statIfPresent(lockPath, stat);
  if (!current) return { present: false, cleared: false, lockPath };
  if (lockIdentity(current) !== lockIdentity(before)) {
    throw lockBlockedError(lockPath, ageMs, 'changed during stale-lock verification and was left in place.');
  }
  const finalInspection = await inspectProcesses(projectRoot);
  if (!finalInspection?.complete || finalInspection.processes?.length) {
    const detail = finalInspection?.processes?.length
      ? `a live repository Git process appeared: ${finalInspection.processes.map(row => `${row.name || row.command || 'git'} PID ${row.pid}`).join(', ')}`
      : `Git process ownership could not be reverified (${finalInspection?.reason || 'inspection incomplete'})`;
    throw lockBlockedError(lockPath, ageMs, `was left in place because ${detail}.`);
  }

  await unlink(lockPath);
  log(`[launch-git-lock] removed stale Git index lock ${lockPath} (age ${formatGitLockAge(ageMs)}); refreshing index once`);
  await gitRun(['update-index', '--refresh']);
  return { present: true, cleared: true, lockPath, ageMs };
}

export async function captureLaunchStrandedWork({
  projectRoot,
  slug,
  db,
  timeoutMs = 25_000,
  runGit = defaultRunGitAsync,
  inspectProcesses = inspectRepositoryGitProcesses,
  nowMs = () => Date.now(),
  sleep,
  backoffMs,
  onGitLockWait = null,
  candidateRowId = null,
}) {
  const logs = [];
  const log = message => logs.push(message);
  try {
    const gitRun = async (args, options = {}) => {
      const result = await runGit(projectRoot, args, {
        timeout: timeoutMs, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...options,
      });
      if (String(result?.error?.code || '').toUpperCase() === 'ETIMEDOUT') {
        const error = new Error(`launch isolation stranded-work timed out after ${timeoutMs}ms`);
        error.code = 'ISOLATION_PHASE_TIMEOUT';
        error.retryable = true;
        throw error;
      }
      return { ok: result.status === 0, stdout: String(result.stdout || '') };
    };
    const recordGitLockWait = detail => {
      onGitLockWait?.(detail);
      const rowId = Number(candidateRowId);
      if (!Number.isSafeInteger(rowId) || rowId <= 0 || !db?.prepare) return;
      db.prepare(`UPDATE prompts SET metadata = json_set(COALESCE(metadata, '{}'),
        '$.launchGitLockWait', json(?)) WHERE id = ?`).run(JSON.stringify({
          waiting: true,
          project: slug,
          projectRoot,
          lockPath: detail.lockPath,
          lockAgeMs: detail.ageMs,
          staleAfterMs: detail.staleAfterMs,
          nextRecheckMs: detail.waitMs,
          waitingReason: detail.message,
        }), rowId);
    };
    try {
      await clearLaunchStaleGitIndexLock({
        projectRoot, gitRun, log, inspectProcesses, nowMs,
        ...(sleep ? { sleep } : {}),
        ...(backoffMs ? { backoffMs } : {}),
        onWait: recordGitLockWait,
      });
    } finally {
      const rowId = Number(candidateRowId);
      if (Number.isSafeInteger(rowId) && rowId > 0 && db?.prepare) {
        db.prepare(`UPDATE prompts SET metadata = json_remove(COALESCE(metadata, '{}'),
          '$.launchGitLockWait') WHERE id = ?`).run(rowId);
      }
    }
    // NUL-delimited, untrimmed and unclamped: trimming strips the leading space
    // of a first ` M path` record (its X column) so the fixed `XY ` prefix eats
    // a path character, and the 64K clamp would end the records mid-path.
    const status = await gitRun(['status', '--porcelain=v1', '-z', '-uall'], {
      trimOutput: false, retainFullOutput: true,
    });
    if (!status.ok) return { logs };
    // A rename names its source too: the salvage patch (`git diff HEAD`) deletes it.
    const changedPaths = parseGitStatusPorcelainZ(status.stdout)
      .flatMap(entry => (entry.origPath == null ? [entry.path] : [entry.path, entry.origPath]));
    if (!changedPaths.length) return { logs };

    const rows = db.prepare(`
      SELECT id, prompt_number, status, started_at, completed_at,
             commit_verified_hash, reported_commit_hash
        FROM prompts WHERE project = ?
    `).all(slug);

    const plan = planStrandedWorkSalvage({ rows, changedPaths });
    if (!plan.salvage) return { logs };

    await captureStrandedWorkAsync({
      project: slug,
      plan,
      salvageDir: join(projectRoot, '.orbit', 'salvage'),
      log,
      io: {
        git: gitRun,
        mkdir: (dir) => fsp.mkdir(dir, { recursive: true }),
        writeFile: (path, data) => fsp.writeFile(path, data, { encoding: 'utf8', mode: 0o600 }),
        now: () => new Date().toISOString(),
      },
    });
  } catch (err) {
    if (['ISOLATION_PHASE_TIMEOUT', 'GIT_INDEX_LOCK_BLOCKED'].includes(String(err?.code || '').toUpperCase())) throw err;
    // Advisory. A capture failure must never block a launch.
    log(`[stranded-salvage] ${slug}: skipped — ${err?.message || err}`);
  }
  return { logs };
}
