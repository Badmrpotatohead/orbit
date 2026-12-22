export const MEMTRACE_CAPABILITY_FAILURES_BEFORE_RESTART = 3;
export const MEMTRACE_CAPABILITY_RESTART_WINDOW_MS = 6 * 60 * 60 * 1000;
export const MEMTRACE_CAPABILITY_RESTART_LIMIT = 2;
export const MEMTRACE_CAPABILITY_GRACEFUL_STOP_WAIT_MS = 30_000;
export const MEMTRACE_CAPABILITY_FORCE_KILL_VERIFY_WAIT_MS = 10_000;

// Kept independent of Electron so the safety policy is directly testable.
export function nextMemtraceCapabilityState(previous = {}, {
  alive = false,
  warming = false,
  searchOk = null,
  now = Date.now(),
  autoRestartEnabled = true,
  midInitialIndex = false,
} = {}) {
  const restartTimes = (previous.restartTimes || []).filter(at => now - at < MEMTRACE_CAPABILITY_RESTART_WINDOW_MS);
  if (!alive) return { capability: 'unknown', failures: 0, restartTimes, restart: false, needsAttention: false };
  if (warming || searchOk == null) return { capability: 'unknown', failures: 0, restartTimes, restart: false, needsAttention: false };
  if (searchOk) return { capability: 'ok', failures: 0, restartTimes, restart: false, needsAttention: false };
  const failures = Number(previous.failures || 0) + 1;
  const capped = restartTimes.length >= MEMTRACE_CAPABILITY_RESTART_LIMIT;
  const restart = autoRestartEnabled && !midInitialIndex && !capped && failures >= MEMTRACE_CAPABILITY_FAILURES_BEFORE_RESTART;
  return {
    capability: 'degraded', failures,
    restartTimes: restart ? [...restartTimes, now] : restartTimes,
    restart,
    needsAttention: failures >= MEMTRACE_CAPABILITY_FAILURES_BEFORE_RESTART && (capped || !autoRestartEnabled || midInitialIndex),
  };
}

export function isMemtraceCapabilityForceKillAuthorized({
  capabilityState = {},
  searchProbeFailed = false,
  daemonAlive = false,
  warming = false,
  midInitialIndex = false,
} = {}) {
  return capabilityState?.restart === true
    && capabilityState?.capability === 'degraded'
    && Number(capabilityState?.failures) >= MEMTRACE_CAPABILITY_FAILURES_BEFORE_RESTART
    && searchProbeFailed === true
    && daemonAlive === true
    && warming === false
    && midInitialIndex === false;
}

export async function waitForMemtraceShutdown({
  recordedPid = null,
  isPidAlive = async () => false,
  isPortFree = async () => false,
  sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now(),
  timeoutMs = MEMTRACE_CAPABILITY_GRACEFUL_STOP_WAIT_MS,
  pollMs = 250,
} = {}) {
  const pid = Number(recordedPid);
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  let pidAlive = Number.isInteger(pid) && pid > 0 ? await isPidAlive(pid) : false;
  let portFree = await isPortFree();

  while ((pidAlive || !portFree) && now() < deadline) {
    const remaining = deadline - now();
    await sleep(Math.min(Math.max(1, Number(pollMs) || 1), remaining));
    pidAlive = Number.isInteger(pid) && pid > 0 ? await isPidAlive(pid) : false;
    portFree = await isPortFree();
  }

  return {
    stopped: !pidAlive && portFree,
    pidAlive: !!pidAlive,
    portFree: !!portFree,
  };
}

export async function runMemtraceCapabilityRestart({
  capabilityProof,
  recordedPid,
  gracefulStop,
  waitForStopped,
  forceKillFamily,
  postEscalationHygiene = async () => {},
  start,
  log = () => {},
} = {}) {
  if (!isMemtraceCapabilityForceKillAuthorized(capabilityProof)) {
    throw new Error('Memtrace capability force-kill gate refused: search-probe failure evidence is incomplete');
  }

  await gracefulStop();
  let stopped = await waitForStopped({
    recordedPid,
    timeoutMs: MEMTRACE_CAPABILITY_GRACEFUL_STOP_WAIT_MS,
    phase: 'graceful',
  });
  let escalated = false;

  if (!stopped?.stopped) {
    const pid = Number(recordedPid);
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error('Memtrace capability restart cannot escalate without a recorded daemon pid');
    }
    escalated = true;
    log(`graceful stop stalled; force-killing wedged daemon pid ${pid}`);
    await forceKillFamily(pid);
    stopped = await waitForStopped({
      recordedPid: pid,
      timeoutMs: MEMTRACE_CAPABILITY_FORCE_KILL_VERIFY_WAIT_MS,
      phase: 'force-kill',
    });
    if (!stopped?.stopped) {
      throw new Error(`Memtrace force-kill did not free daemon pid ${pid} and port 3030`);
    }
    await postEscalationHygiene();
  }

  await start();
  return { escalated };
}
