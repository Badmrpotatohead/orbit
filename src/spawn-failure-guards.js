export function isFatalSpawnSetupError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err instanceof ReferenceError || err instanceof TypeError) return true;

  const code = typeof err.code === 'string' ? err.code : '';
  if (code === 'ENOENT') return true;

  const name = typeof err.name === 'string' && err.name ? err.name : err.constructor?.name;
  return name === 'ValidationError';
}

/**
 * Should a launch that failed BEFORE process registration reap the child it
 * spawned? (q11147, parity round 4, 2026-08-29.)
 *
 * spawnClaudeCode's catch block had two branches and only one of them reaped.
 * The ordinary-crash branch called killSpawnOrphan; the LaunchStageTimeoutError
 * branch settled the claim, cleaned up antigravity, and left the child running.
 * Live consequence: a 180s deadline fired during worktree provisioning, the
 * Codex child kept running with its CWD inside `.worktrees/run-q11147`, the
 * worktree could not be removed, and every retry hit
 * `disowned-orphan-not-removable`. One timeout made the prompt unrunnable.
 *
 * The reap is conditional on the claim actually being RELEASED. A timeout that
 * raced a real registration leaves a live, legitimate owner behind, and killing
 * that would destroy a running agent — strictly worse than the leak.
 */
export function reapDecision({ isTimeout = false, claimReleased = false } = {}) {
  if (!isTimeout) return { reap: true, reason: 'crash-before-registration' };
  if (claimReleased) return { reap: true, reason: 'timeout-claim-released' };
  return { reap: false, reason: 'timeout-owner-preserved' };
}

export function killSpawnOrphan(orphan, { label = 'spawn cleanup', kill = process.kill, probe = process.kill, logger = console.error } = {}) {
  const pid = Number(orphan?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    probe(pid, 0);
  } catch (probeErr) {
    if (probeErr?.code !== 'ESRCH') {
      try { logger(`[spawn] orphan probe failed for ${label}:`, probeErr); } catch { /* ignore */ }
    }
    return false;
  }

  try {
    kill(pid, 'SIGTERM');
    return true;
  } catch (killErr) {
    if (killErr?.code !== 'ESRCH') {
      try { logger(`[spawn] orphan cleanup failed for ${label}:`, killErr); } catch { /* ignore */ }
    }
    return false;
  }
}

export async function terminateSpawnOrphanAndWait(orphan, {
  label = 'spawn cleanup',
  isAlive,
  terminate,
} = {}) {
  const pid = Number(orphan?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (typeof isAlive !== 'function' || typeof terminate !== 'function') {
    throw new TypeError('isAlive and terminate callbacks are required.');
  }
  if (!isAlive(pid)) return true;

  let listenerBound = false;
  let resolveExit;
  const exited = new Promise((resolve) => { resolveExit = resolve; });
  const observeExit = () => {
    if (!isAlive(pid)) resolveExit(true);
  };
  for (const event of ['exit', 'close']) {
    try {
      if (typeof orphan.once === 'function') {
        orphan.once(event, observeExit);
        listenerBound = true;
      } else if (typeof orphan.on === 'function') {
        orphan.on(event, observeExit);
        listenerBound = true;
      }
    } catch { /* a non-observable child is handled by the liveness check below */ }
  }

  terminate(pid, orphan, label);
  if (!isAlive(pid)) return true;
  if (!listenerBound) return false;
  await exited;
  return !isAlive(pid);
}
