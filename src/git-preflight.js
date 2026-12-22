import { existsSync, writeFileSync, unlinkSync, realpathSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import { spawnAgent } from './spawn-helpers.js';
import { log } from './logger.js';
import { isWslNodeMode } from './runtime-mode.js';

export function withGitPreflightDeadline(operation, {
  timeoutMs = 6_000,
  label = 'git-preflight-operation',
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const boundedMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(1, Math.floor(Number(timeoutMs)))
    : 6_000;
  const operationPromise = Promise.resolve().then(operation);
  operationPromise.catch(() => {});
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimer(() => {
      const error = new Error(`${label} timed out after ${boundedMs}ms.`);
      error.code = 'GIT_PREFLIGHT_OPERATION_TIMEOUT';
      error.label = label;
      error.timeoutMs = boundedMs;
      reject(error);
    }, boundedMs);
  });
  return Promise.race([operationPromise, timeoutPromise])
    .finally(() => {
      if (timer != null) clearTimer(timer);
    });
}

function extractDenyAclLines(stdout = '') {
  return String(stdout)
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.includes('(DENY)') || line.includes(':(N)'));
}

function sidFromAclLine(line = '') {
  return String(line).match(/S-\d-\d+(?:-\d+)+/)?.[0] || null;
}

async function getCurrentWindowsTokenSids(spawn, projectRoot) {
  if (process.platform !== 'win32') return [];
  try {
    const [userRes, groupRes] = await Promise.all([
      spawn({
        cmd: 'whoami',
        args: ['/user', '/fo', 'csv', '/nh'],
        cwd: projectRoot,
        projectRoot,
        timeoutMs: 5000,
        windowsHide: true,
        label: 'git-index-preflight-user'
      }),
      spawn({
        cmd: 'whoami',
        args: ['/groups', '/fo', 'csv', '/nh'],
        cwd: projectRoot,
        projectRoot,
        timeoutMs: 5000,
        windowsHide: true,
        label: 'git-index-preflight-groups'
      })
    ]);
    return [
      ...String(userRes.stdout || '').matchAll(/S-\d-\d+(?:-\d+)+/g),
      ...String(groupRes.stdout || '').matchAll(/S-\d-\d+(?:-\d+)+/g)
    ].map(match => match[0]);
  } catch (err) {
    log(`[git-preflight] token SID lookup failed: ${err.message}`);
    return [];
  }
}

async function getCurrentWslUid(spawn, projectRoot) {
  const response = await spawn({
    cmd: '/usr/bin/id',
    args: ['-u'],
    cwd: projectRoot,
    projectRoot,
    timeoutMs: 5000,
    maxOutputBytes: 128,
    windowsHide: false,
    label: 'git-index-preflight-linux-uid'
  });
  const stdout = String(response?.stdout ?? '');
  if (response?.code !== 0 || !/^[0-9]+\n?$/.test(stdout)) {
    throw new Error('Linux service UID lookup returned an invalid result.');
  }
  const uid = Number(stdout.trim());
  if (!Number.isSafeInteger(uid) || uid < 0 || uid > 0xffffffff) {
    throw new Error('Linux service UID lookup returned an out-of-range value.');
  }
  return uid;
}

/**
 * Git index preflight check.
 * Verifies that the .git directory exists (if git project), that no index.lock exists,
 * and that the process has write permissions to create a lock-like file in .git.
 * On Windows, it also checks for explicit Deny ACLs.
 *
 * @param {string} projectRoot
 * @param {object} deps - optional dependencies for testing
 * @returns {Promise<{ ok: boolean, isGit: boolean, error?: string, details: string[] }>}
 */
export async function runGitIndexPreflight(projectRoot, deps = {}) {
  const {
    exists = existsSync,
    write = writeFileSync,
    unlink = unlinkSync,
    spawn = spawnAgent,
    realpath = realpathSync.native,
    stat = statSync,
    userInfo = os.userInfo,
    currentSids = null,
    wslNodeMode = isWslNodeMode(),
    sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
    indexLockRetryDelays = [250, 500, 1000],
    operationDeadlineMs = 6_000,
    includeAclDiagnostics = true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = deps;
  const boundedOperation = (label, operation) => withGitPreflightDeadline(operation, {
    timeoutMs: operationDeadlineMs,
    label,
    setTimer,
    clearTimer,
  });
  const boundedSpawn = (options) => boundedOperation(
    options?.label || 'git-preflight-child',
    () => spawn(options),
  );

  const gitDir = join(projectRoot, '.git');
  // Resolve real gitdir for worktrees: in a Git worktree, .git is a file
  // containing "gitdir: /real/path/.git/worktrees/<name>"
  let resolvedGitDir = gitDir;
  try {
    if (existsSync(gitDir) && statSync(gitDir).isFile()) {
      const content = readFileSync(gitDir, 'utf8').trim();
      const m = content.match(/^gitdir:\s*(.+)$/m);
      if (m && m[1]) {
        const candidate = m[1].trim();
        // Handle both absolute and relative gitdir paths
        resolvedGitDir = candidate.match(/^([a-zA-Z]:[\\/]|\/)/)
          ? candidate
          : join(projectRoot, candidate);
      }
    }
  } catch { /* leave resolvedGitDir = gitDir on any error */ }
  const lockPath = join(resolvedGitDir, 'index.lock');
  const tempLockPath = join(resolvedGitDir, `orbit-perm-test-${randomBytes(4).toString('hex')}.lock`);
  const processInfo = {};
  try {
    const info = userInfo();
    processInfo.username = info.username;
    processInfo.uid = info.uid;
    processInfo.gid = info.gid;
  } catch (err) {
    processInfo.error = err.message;
  }

  const result = {
    ok: true,
    isGit: true,
    details: [],
    warnings: [],
    diagnostics: {
      process: processInfo,
      projectRoot,
      resolvedProjectRoot: null,
      gitDir,
      lockPath,
      tempLockPath,
      indexLockExists: false,
      tempWriteError: null,
      denyAclLines: [],
      tokenSids: [],
      provenDenyMatches: [],
      linuxServiceUid: null,
      gitDirectoryUid: null
    }
  };

  try {
    result.diagnostics.resolvedProjectRoot = realpath(projectRoot);
  } catch (err) {
    result.diagnostics.realpathError = err.message;
  }

  // 1. Check if .git exists
  if (!exists(gitDir)) {
    result.isGit = false;
    result.details.push('No .git directory found; identifying as non-git project.');
    return result;
  }

  // WSL-node repositories are owned and mutated by the Linux service identity.
  // Numeric UID is the relevant security identity because it is compared with
  // the kernel-reported owner of the effective Git directory.
  if (wslNodeMode) {
    try {
      const linuxServiceUid = await getCurrentWslUid(boundedSpawn, projectRoot);
      const gitDirectoryUid = Number(stat(resolvedGitDir).uid);
      result.diagnostics.linuxServiceUid = linuxServiceUid;
      result.diagnostics.gitDirectoryUid = gitDirectoryUid;
      if (!Number.isSafeInteger(gitDirectoryUid) || gitDirectoryUid < 0 || gitDirectoryUid !== linuxServiceUid) {
        result.ok = false;
        result.details.push(`The Git directory owner UID (${gitDirectoryUid}) does not match the WSL service UID (${linuxServiceUid}).`);
      }
    } catch (err) {
      result.ok = false;
      result.diagnostics.linuxIdentityError = err.message;
      result.details.push(`Could not verify the native Linux service identity: ${err.message}`);
    }
  }

  // 2. Check if .git/index.lock exists. Git creates this lock for short
  // windows during normal status/pull/commit work, so give transient writers
  // a brief chance to finish before treating it as a hard preflight failure.
  let indexLockExists = exists(lockPath);
  if (indexLockExists && Array.isArray(indexLockRetryDelays) && indexLockRetryDelays.length > 0) {
    result.diagnostics.indexLockAttempts = [{ delayMs: 0, exists: true }];
    let waitedMs = 0;
    for (const delayMs of indexLockRetryDelays) {
      await boundedOperation('git-index-lock-retry', () => sleep(delayMs));
      waitedMs += delayMs;
      indexLockExists = exists(lockPath);
      result.diagnostics.indexLockAttempts.push({ delayMs: waitedMs, exists: indexLockExists });
      if (!indexLockExists) {
        result.diagnostics.indexLockClearedAfterMs = waitedMs;
        break;
      }
    }
  }
  if (indexLockExists) {
    result.ok = false;
    result.diagnostics.indexLockExists = true;
    result.details.push(`.git/index.lock already exists at: ${lockPath}`);
  }

  // 3. Try to create and remove a temporary file in .git
  // This verifies that we can create the lock file git needs.
  // Known transient codes (OS-level contention) get one retry after 250ms.
  const TRANSIENT_WRITE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
  let writeErr = null;
  try {
    write(tempLockPath, 'orbit preflight test');
    unlink(tempLockPath);
  } catch (err) {
    writeErr = err;
  }
  if (writeErr && TRANSIENT_WRITE_CODES.has(writeErr.code)) {
    result.diagnostics.tempWriteAttempt1 = { code: writeErr.code, message: writeErr.message };
    await boundedOperation('git-index-write-retry', () => sleep(250));
    try {
      write(tempLockPath, 'orbit preflight test');
      unlink(tempLockPath);
      result.diagnostics.tempWriteAttempt2 = 'ok';
      writeErr = null;
    } catch (retryErr) {
      result.diagnostics.tempWriteAttempt2 = { code: retryErr.code || null, message: retryErr.message };
      writeErr = retryErr;
    }
  }
  if (writeErr) {
    result.ok = false;
    result.diagnostics.tempWriteError = { code: writeErr.code || null, message: writeErr.message };
    result.details.push(`Failed to create and remove a temp Git lock file at ${tempLockPath}: ${writeErr.code ? `${writeErr.code}: ` : ''}${writeErr.message}`);
  }

  // 4. Windows-specific: collect Deny ACL entries as diagnostics. The temp
  // write/delete check above is the authoritative write-capability test.
  if (process.platform === 'win32' && !wslNodeMode && includeAclDiagnostics) {
    try {
      const { stdout } = await boundedSpawn({
        cmd: 'icacls',
        args: [gitDir],
        cwd: projectRoot,
        projectRoot,
        timeoutMs: 5000,
        windowsHide: true,
        label: 'git-index-preflight'
      });
      const denyAclLines = extractDenyAclLines(stdout);
      result.diagnostics.denyAclLines = denyAclLines;
      if (denyAclLines.length > 0) {
        const tokenSids = currentSids || await getCurrentWindowsTokenSids(boundedSpawn, projectRoot);
        const tokenSidSet = new Set(tokenSids);
        result.diagnostics.tokenSids = tokenSids;
        result.diagnostics.provenDenyMatches = denyAclLines.filter(line => {
          const sid = sidFromAclLine(line);
          return sid && tokenSidSet.has(sid);
        });
        const matchCount = result.diagnostics.provenDenyMatches.length;
        result.warnings.push(matchCount > 0
          ? `Deny ACL entries were found on .git and ${matchCount} matched the current process token.`
          : 'Deny ACL entries were found on .git but were not proven to apply to the current process token.');
      }
    } catch (err) {
      // icacls failure is non-fatal if write test succeeded, but we should log it
      log(`[git-preflight] icacls check failed: ${err.message}`);
      result.warnings.push(`Could not inspect .git ACLs: ${err.message}`);
    }
  }

  if (!result.ok) {
    const warningText = result.warnings.length ? ` Warnings: ${result.warnings.join(' ')}` : '';
    result.error = `${result.details.join(' ')}${warningText}`;
  }

  return result;
}

/**
 * Returns manual repair guidance based on preflight result.
 * @param {object} result - result from runGitIndexPreflight
 * @returns {string}
 */
export function getGitPreflightRepairGuidance(result) {
  const guidance = [];
  if (result.details.some(d => d.includes('index.lock already exists'))) {
    guidance.push('Remove .git/index.lock manually if no other git process is running.');
  }
  if (result.details.some(d => d.includes('Failed to create and remove') || d.includes('Failed to write'))) {
    guidance.push('Check whether this process can create files in .git. If your normal shell can write there, compare the runner identity, sandbox restrictions, and Controlled Folder Access settings.');
  }
  if (result.diagnostics?.provenDenyMatches?.length) {
    guidance.push('Deny ACL entries matched the current process token; remove or narrow those Deny rules if the write test is failing.');
  } else if (result.warnings?.some(w => w.includes('Deny ACL'))) {
    guidance.push('Deny ACL entries were observed but were not proven relevant, so they are diagnostic only.');
  }
  return guidance.join(' ');
}

export function buildGitPreflightFailureResponse(projectPath, result) {
  const diagnostics = result?.diagnostics || {};
  const guidance = getGitPreflightRepairGuidance(result);
  const messageParts = ['Git cannot safely write to this repository index.'];
  if (diagnostics.indexLockExists) {
    messageParts.push('A stale .git/index.lock may be blocking Git.');
  }
  if (diagnostics.tempWriteError) {
    messageParts.push('Orbit could not create a temporary lock file in .git.');
  }
  if (guidance) {
    messageParts.push(guidance);
  }

  return {
    ok: false,
    error: messageParts.join(' '),
    message: messageParts.join(' '),
    code: 'GIT_INDEX_PREFLIGHT_FAILED',
    gitPreflight: {
      projectPath,
      resolvedCwd: diagnostics.resolvedProjectRoot || null,
      realpathError: diagnostics.realpathError || null,
      gitPathTested: diagnostics.gitDir || null,
      lockPath: diagnostics.lockPath || null,
      indexLockExists: Boolean(diagnostics.indexLockExists),
      tempWriteFailed: Boolean(diagnostics.tempWriteError),
      tempWriteError: diagnostics.tempWriteError || null,
      processUsername: diagnostics.process?.username || null,
      process: diagnostics.process || null,
      windowsDenyAclLines: diagnostics.denyAclLines || [],
      provenDenyMatches: diagnostics.provenDenyMatches || [],
      warnings: result?.warnings || [],
      details: result?.details || [],
      suggestedRepair: guidance || 'Check repository permissions and retry from the same user context that runs Orbit.'
    }
  };
}
