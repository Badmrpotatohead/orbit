import { basename, dirname, resolve, sep } from 'node:path';

function normalizePath(value) {
  const raw = String(value || '').trim().replace(/^["']|["']$/g, '');
  if (!raw) return '';
  try {
    return resolve(raw).toLowerCase();
  } catch {
    return raw.toLowerCase();
  }
}

function normalizeText(value) {
  return String(value || '').toLowerCase();
}

export const MEMTRACE_PORT_CONFLICT_MESSAGE = 'Memtrace could not start because port 3030 is being used by another program. Close that program or change the Memtrace port, then try again.';
export const MEMTRACE_PHANTOM_PORT_MESSAGE = "Memtrace couldn't start due to a stuck network resource. Restarting your computer usually fixes this.";
export const MEMTRACE_RECOVERY_MAX_MS = 90 * 60 * 1000;
export const MEMTRACE_RECOVERY_INACTIVE_MS = 10 * 60 * 1000;
export const MEMTRACE_UNVERIFIED_OWNER_MAX_MS = 2 * 60 * 60 * 1000;
export const MEMTRACE_RUNAWAY_CPU_MIN_PERCENT = 150;
export const MEMTRACE_RUNAWAY_SAMPLE_WINDOW_MS = 30 * 60 * 1000;

// Pure recovery decision: injected process facts let tests cover long repairs
// without sleeping. A CPU increase or growing RSS is progress.
export function evaluateMemtraceRecoveryBudget({
  startedAt,
  lastActiveAt = null,
  now = Date.now(),
  pidAlive = false,
  previousFacts = null,
  facts = null,
  maxMs = MEMTRACE_RECOVERY_MAX_MS,
  inactiveMs = MEMTRACE_RECOVERY_INACTIVE_MS,
} = {}) {
  const started = Number(startedAt);
  const current = Number(now);
  if (!pidAlive) return { state: 'failed', reason: 'pid-dead', active: false, lastActiveAt };
  const cpuActive = Number(facts?.cpuSeconds) > Number(previousFacts?.cpuSeconds);
  const rssGrowing = Number(facts?.rssBytes) > Number(previousFacts?.rssBytes);
  const active = cpuActive || rssGrowing;
  // A probe that came back empty is UNKNOWN, not idle. getProcessFamilyFacts
  // enumerates every process on the box through CIM and times out precisely when
  // the machine is busiest — which is during the recovery we are trying to wait
  // out. Treating those failures as inactivity killed daemons that were burning
  // 20 cores rebuilding an index, and every kill made the next recovery dirtier
  // and longer. Unknown keeps the inactivity clock still; the hard maxMs budget
  // is what bounds a genuinely hung daemon.
  const factsUsable = Number.isFinite(Number(facts?.cpuSeconds)) || Number.isFinite(Number(facts?.rssBytes));
  const hasStartedAt = Number.isFinite(started);
  const priorActivity = Number(lastActiveAt);
  const activityAt = (active || !factsUsable)
    ? current
    : (Number.isFinite(priorActivity) ? priorActivity : (hasStartedAt ? started : current));
  const elapsed = Math.max(0, current - (hasStartedAt ? started : current));
  const inactiveFor = Math.max(0, current - activityAt);
  if (elapsed >= Number(maxMs)) return { state: 'failed', reason: 'recovery-budget-exhausted', active, lastActiveAt: activityAt, elapsed, inactiveFor };
  if (inactiveFor >= Number(inactiveMs)) return { state: 'failed', reason: 'inactive-too-long', active, lastActiveAt: activityAt, elapsed, inactiveFor };
  const reason = active ? 'process-active' : (factsUsable ? 'awaiting-activity' : 'facts-unavailable');
  return { state: 'recovering', reason, active, lastActiveAt: activityAt, elapsed, inactiveFor };
}

function pathContains(parent, child) {
  const normalizedParent = normalizePath(parent);
  const normalizedChild = normalizePath(child);
  return !!normalizedParent
    && !!normalizedChild
    && (normalizedChild === normalizedParent || normalizedChild.startsWith(normalizedParent + sep));
}

function commandLineContainsPath(commandLine, targetPath) {
  const normalizedTarget = normalizePath(targetPath);
  if (!normalizedTarget) return false;
  return normalizeText(commandLine).includes(normalizedTarget);
}

export function isTransientSivantsVaultHttpFailure({ serverState, vaultRouteReady, errorMessage } = {}) {
  const state = String(serverState || '');
  if (vaultRouteReady === true) return false;
  if (state !== 'starting' && state !== 'online' && state !== 'degraded') return false;
  if (vaultRouteReady === false) return true;
  const msg = normalizeText(errorMessage);
  return /fetch failed|econnrefused|econnreset|socket hang up|timeout|aborted|http (?:404|5\d\d)|vault unavailable/.test(msg);
}

// Initial daemon supervision is deliberately independent of capability-restart
// budgets. A checked Enable setting is a standing request for an owner, not a
// five-attempt best effort. Stop/update operations remain temporary suppression
// states; their caller keeps the supervised timer armed for when they finish.
export function shouldScheduleMemtraceAutoStartRetry({
  enabled,
  healthyOrOwned = false,
  stopInProgress = false,
  updateInFlight = false,
} = {}) {
  return enabled === true
    && healthyOrOwned !== true
    && stopInProgress !== true
    && updateInFlight !== true;
}

// This decision deliberately separates a slow, live daemon from a dead one.  A
// listening expected process may be busy applying embeddings or repairing its index;
// a short health timeout is not evidence that it is safe to replace or kill it.
export function classifyMemtraceStartupDecision({
  probeState,
  trackedPidAlive = false,
  ownerIsExpected = false,
  probeEscalationComplete = false,
  portIsFree = false,
} = {}) {
  if (trackedPidAlive) {
    return {
      action: 'started',
      reason: probeState === 'healthy' ? 'tracked-child-healthy' : 'tracked-child-alive',
    };
  }
  if (probeState === 'healthy') return { action: 'started', reason: 'healthy-daemon' };
  if (ownerIsExpected && !probeEscalationComplete) {
    return { action: 'busy', reason: 'expected-daemon-health-pending' };
  }
  if (ownerIsExpected) return { action: 'needs-cleanup', reason: 'expected-daemon-unhealthy' };
  if (portIsFree || probeState === 'free') return { action: 'needs-spawn', reason: 'port-free' };
  return { action: 'needs-cleanup', reason: 'port-owner-unhealthy-or-unknown' };
}

export function shouldBypassMemtraceIdleGateForCrashRecovery({
  recoveryRequestedAt,
  now = Date.now(),
  maxWaitMs,
} = {}) {
  if (recoveryRequestedAt == null || recoveryRequestedAt === '') return false;
  const requestedAt = Number(recoveryRequestedAt);
  const currentTime = Number(now);
  const maxWait = Number(maxWaitMs);
  return Number.isFinite(requestedAt)
    && Number.isFinite(currentTime)
    && Number.isFinite(maxWait)
    && maxWait > 0
    && currentTime - requestedAt >= maxWait;
}

export function shouldBypassMemtraceIdleGateForEnabledAutoStart({
  idle,
  requestedAt,
  crashRecoveryRequestedAt,
  now = Date.now(),
  maxWaitMs,
} = {}) {
  if (idle === true) return false;
  if (crashRecoveryRequestedAt != null && crashRecoveryRequestedAt !== '') return false;
  if (requestedAt == null || requestedAt === '') return false;
  const requestedTime = Number(requestedAt);
  const currentTime = Number(now);
  const maxWait = Number(maxWaitMs);
  return Number.isFinite(requestedTime)
    && Number.isFinite(currentTime)
    && Number.isFinite(maxWait)
    && maxWait > 0
    && currentTime - requestedTime >= maxWait;
}

export function isExpectedMemtraceProcess(processInfo = {}, expected = {}) {
  const executablePath = normalizePath(processInfo.executablePath || processInfo.command || '');
  const commandLine = String(processInfo.commandLine || processInfo.args || '');
  const expectedCommand = normalizePath(expected.command || '');
  const expectedArgs = Array.isArray(expected.args) ? expected.args.map(normalizePath).filter(Boolean) : [];
  const expectedInstallDir = normalizePath(expected.installDir || '');
  const exeBase = basename(executablePath).toLowerCase();

  if (expectedCommand && executablePath === expectedCommand) {
    if (!expectedArgs.length) return true;
    return expectedArgs.some(arg => commandLineContainsPath(commandLine, arg));
  }

  if (expectedCommand && commandLineContainsPath(commandLine, expectedCommand)) {
    if (!expectedArgs.length) return true;
    return expectedArgs.some(arg => commandLineContainsPath(commandLine, arg));
  }

  if (expectedArgs.some(arg => commandLineContainsPath(commandLine, arg))) return true;

  if (expectedInstallDir && pathContains(expectedInstallDir, executablePath)) {
    return exeBase === 'memtrace.exe'
      || exeBase === 'memtrace'
      || exeBase === 'memcore-server.exe'
      || exeBase === 'memcore-server';
  }

  return false;
}

function processPid(processInfo) {
  return Number(processInfo?.pid ?? processInfo?.ProcessId);
}

function processParentPid(processInfo) {
  return Number(processInfo?.parentPid ?? processInfo?.ParentProcessId ?? processInfo?.ppid);
}

function processExecutablePath(processInfo) {
  return normalizePath(processInfo?.executablePath ?? processInfo?.ExecutablePath);
}

// Selects leftover Memtrace-family processes that keep port 3030's inherited listening
// socket alive after the daemon dies. Selection is by executable-path family (the daemon
// AND its helpers memcore-server.exe / memcortex-daemon.exe all live under the Memtrace bin
// dir), plus conhost.exe children of a swept-or-dead Memtrace pid. Orbit's own tracked live
// child and every descendant of it are protected so a healthy daemon's helpers are never swept.
export function selectMemtracePhantomPortSweepPids(processes = [], trackedPid, expected = {}, deadDaemonPids = []) {
  const list = Array.isArray(processes) ? processes : [];
  const tracked = Number(trackedPid);
  const expectedCommand = normalizePath(expected.command || '');
  const expectedInstallDir = normalizePath(expected.installDir || '');
  const deadSet = new Set(
    (Array.isArray(deadDaemonPids) ? deadDaemonPids : [deadDaemonPids])
      .map(Number)
      .filter(pid => Number.isInteger(pid) && pid > 0),
  );

  // The Memtrace binary directory (holds memtrace.exe + every helper). Derive it from the
  // expected memtrace.exe command and/or the known install dir.
  const memtraceDirs = [];
  if (expectedCommand) {
    const exeBase = basename(expectedCommand).toLowerCase();
    if (exeBase === 'memtrace.exe' || exeBase === 'memtrace') {
      memtraceDirs.push(normalizePath(dirname(expectedCommand)));
    }
  }
  if (expectedInstallDir) memtraceDirs.push(expectedInstallDir);
  const underMemtraceDir = executablePath =>
    !!executablePath && memtraceDirs.some(dir => dir && pathContains(dir, executablePath));

  // Protect Orbit's tracked live child and its whole descendant tree — a healthy daemon's
  // own helpers must never be swept. Walk the parent links until the set stops growing.
  const protectedPids = new Set();
  if (Number.isInteger(tracked) && tracked > 0) {
    protectedPids.add(tracked);
    let grew = true;
    while (grew) {
      grew = false;
      for (const processInfo of list) {
        const pid = processPid(processInfo);
        if (!Number.isInteger(pid) || pid <= 0 || protectedPids.has(pid)) continue;
        const parent = processParentPid(processInfo);
        if (Number.isInteger(parent) && protectedPids.has(parent)) {
          protectedPids.add(pid);
          grew = true;
        }
      }
    }
  }

  // First pass: path-based Memtrace family (memtrace.exe, memcore-server.exe, memcortex-daemon.exe, …).
  const selected = new Set();
  for (const processInfo of list) {
    const pid = processPid(processInfo);
    const executablePath = processExecutablePath(processInfo);
    if (!Number.isInteger(pid) || pid <= 0 || protectedPids.has(pid) || !executablePath) continue;
    if (underMemtraceDir(executablePath)) selected.add(pid);
  }

  // Second pass: conhost.exe hosts parented to a selected pid or an already-dead Memtrace daemon.
  let grew = true;
  while (grew) {
    grew = false;
    for (const processInfo of list) {
      const pid = processPid(processInfo);
      if (!Number.isInteger(pid) || pid <= 0 || protectedPids.has(pid) || selected.has(pid)) continue;
      const exeBase = basename(processExecutablePath(processInfo)).toLowerCase();
      if (exeBase !== 'conhost.exe' && exeBase !== 'conhost') continue;
      const parent = processParentPid(processInfo);
      if (Number.isInteger(parent) && (selected.has(parent) || deadSet.has(parent))) {
        selected.add(pid);
        grew = true;
      }
    }
  }

  return [...selected];
}

function sameProcessIdentity(a, b) {
  if (!a || !b) return false;
  return Number(a.pid) === Number(b.pid)
    && String(a.executablePath || '') === String(b.executablePath || '')
    && String(a.commandLine || '') === String(b.commandLine || '')
    && String(a.creationDate || '') === String(b.creationDate || '');
}

export function evaluateMemtracePortOwnerCleanup({
  ownerPid,
  trackedPid,
  processInfo,
  recheckedProcessInfo,
  healthState,
  expected,
} = {}) {
  const pid = Number(ownerPid);
  if (!Number.isInteger(pid) || pid <= 0) return { action: 'error', reason: 'missing-owner-pid' };
  if (Number(trackedPid) === pid) return { action: 'error', reason: 'tracked-orbit-child' };
  if (!processInfo || !isExpectedMemtraceProcess(processInfo, expected)) {
    return { action: 'error', reason: 'unexpected-process' };
  }
  if (healthState === 'healthy') return { action: 'attach', reason: 'healthy-memtrace' };
  if (!sameProcessIdentity(processInfo, recheckedProcessInfo)) {
    return { action: 'error', reason: 'pid-reuse-or-identity-changed' };
  }
  return { action: 'cleanup', reason: 'expected-unhealthy-memtrace' };
}

export function classifyMemtracePortAvailability({
  probeState,
  ownerPid,
  bindAvailable,
} = {}) {
  if (probeState === 'healthy') return { state: 'healthy', reason: 'healthy' };
  if (probeState !== 'free') return { state: probeState || 'busy', reason: 'probe-not-free' };
  if (bindAvailable === true) return { state: 'free', reason: 'bind-confirmed' };
  if (Number.isInteger(Number(ownerPid)) && Number(ownerPid) > 0) {
    return { state: 'occupied', reason: 'owner-pid-present' };
  }
  if (bindAvailable === false) {
    return { state: 'occupied', reason: 'bind-refused' };
  }
  return { state: 'busy', reason: 'bind-not-verified' };
}

// Three-state liveness model for the status poll. The daemon's /api/health endpoint
// BLOCKS for minutes while it indexes/repairs (measured 2026-07-11: no answer in 120s
// while /api/repos answered in <0.2s), so a health timeout must NOT be read as "offline".
// Split the signal: /api/health healthy = full query-ready; else if the cheap /api/repos
// liveness probe answers the daemon is up but busy (warming); only a dead probe is down.
// See context/design-memtrace-first-tier.md.
export function classifyMemtraceLivenessState({ healthHealthy = false, repoProbeAlive = false } = {}) {
  if (healthHealthy === true) return 'query-ready';
  if (repoProbeAlive === true) return 'warming';
  return 'down';
}

export function buildMemtraceAdoptionState({
  existingState = {},
  ownerPid = null,
  livenessState = 'down',
  tracked = false,
  now = new Date().toISOString(),
} = {}) {
  const pid = Number(ownerPid);
  const normalizedPid = Number.isInteger(pid) && pid > 0 ? pid : null;
  const existingPid = Number(existingState?.pid);
  const sameOwner = normalizedPid !== null && existingPid === normalizedPid;
  const protectionStartedAt = sameOwner && existingState?.seizeProtectionStartedAt
    ? existingState.seizeProtectionStartedAt
    : now;
  const healthy = livenessState === 'warming' || livenessState === 'query-ready';

  return {
    pid: normalizedPid,
    ownedBySpawn: tracked === true,
    status: healthy ? 'healthy' : 'adoptable-pending',
    seizeProtectionStartedAt: protectionStartedAt,
  };
}

// A daemon that Orbit has already recorded is an owner candidate, even when it
// was adopted from a CLI rather than spawned by this Electron process.  Its pid
// must still be alive and resolve to the expected Memtrace executable family,
// which prevents a reused pid from inheriting ownership.  Once those checks
// pass, HTTP is intentionally not part of this decision: Memtrace can stop
// answering while it is indexing, and an HTTP timeout is never permission to
// kill a recorded daemon.
export function decideMemtraceRecordedOwnerAction({
  recordedOwnerPid = null,
  portOwnerPid = null,
  recordedOwnerAlive = false,
  recordedOwnerIsExpected = false,
  protectionStartedAt = null,
  now = Date.now(),
  graceMs = 30 * 60 * 1000,
  identityUnverifiedSince = null,
  resourceSamples = [],
  blockedMaxMs = MEMTRACE_UNVERIFIED_OWNER_MAX_MS,
  runawayCpuMinPercent = MEMTRACE_RUNAWAY_CPU_MIN_PERCENT,
  runawaySampleWindowMs = MEMTRACE_RUNAWAY_SAMPLE_WINDOW_MS,
} = {}) {
  const recorded = Number(recordedOwnerPid);
  const owner = Number(portOwnerPid);
  const samePid = Number.isInteger(recorded) && recorded > 0 && recorded === owner;
  if (!samePid) return { action: 'not-recorded-owner', reason: 'port-owner-differs' };
  if (recordedOwnerAlive === true && recordedOwnerIsExpected === true) {
    const startedAt = Date.parse(protectionStartedAt || '');
    const withinGrace = Number.isFinite(startedAt) && now - startedAt < graceMs;
    return {
      action: 'adopt',
      reason: 'recorded-owner-alive',
      withinGrace,
    };
  }
  if (recordedOwnerAlive !== true) return { action: 'seize', reason: 'recorded-owner-dead' };
  const unverifiedAt = Date.parse(identityUnverifiedSince || '');
  const unverifiedForMs = Number.isFinite(unverifiedAt) ? Math.max(0, Number(now) - unverifiedAt) : 0;
  const resourceEvidence = evaluateMemtraceSustainedResourceUse({
    samples: resourceSamples,
    minCpuPercent: runawayCpuMinPercent,
    minWindowMs: runawaySampleWindowMs,
  });
  if (Number.isFinite(unverifiedAt) && unverifiedForMs >= Number(blockedMaxMs)) {
    return {
      action: 'escalate',
      reason: resourceEvidence.sustained
        ? 'recorded-owner-identity-unverified-runaway-evidence'
        : 'recorded-owner-identity-unverified-too-long',
      unverifiedForMs,
      resourceEvidence,
    };
  }
  return {
    action: 'blocked',
    reason: 'recorded-owner-identity-unverified',
    unverifiedForMs,
    resourceEvidence,
  };
}

// CPU evidence is derived from cumulative CPU-time deltas across at least three
// observations and a long wall-clock window. It can never be satisfied by a
// single `ps`/CIM sample (or by two samples taken close together).
export function evaluateMemtraceSustainedResourceUse({
  samples = [],
  minCpuPercent = MEMTRACE_RUNAWAY_CPU_MIN_PERCENT,
  minWindowMs = MEMTRACE_RUNAWAY_SAMPLE_WINDOW_MS,
} = {}) {
  const valid = (Array.isArray(samples) ? samples : [])
    .map(sample => ({ at: Number(sample?.at), cpuSeconds: Number(sample?.cpuSeconds), rssBytes: Number(sample?.rssBytes) }))
    .filter(sample => Number.isFinite(sample.at) && Number.isFinite(sample.cpuSeconds))
    .sort((left, right) => left.at - right.at);
  if (valid.length < 3) return { sustained: false, sampleCount: valid.length, windowMs: 0, averageCpuPercent: null, rssBytes: valid.at(-1)?.rssBytes ?? null };
  const first = valid[0];
  const last = valid.at(-1);
  const windowMs = last.at - first.at;
  if (windowMs < Number(minWindowMs) || windowMs <= 0) {
    return { sustained: false, sampleCount: valid.length, windowMs: Math.max(0, windowMs), averageCpuPercent: null, rssBytes: last.rssBytes ?? null };
  }
  const cpuDelta = last.cpuSeconds - first.cpuSeconds;
  const averageCpuPercent = cpuDelta >= 0 ? (cpuDelta / (windowMs / 1000)) * 100 : null;
  return {
    sustained: Number.isFinite(averageCpuPercent) && averageCpuPercent >= Number(minCpuPercent),
    sampleCount: valid.length,
    windowMs,
    averageCpuPercent: Number.isFinite(averageCpuPercent) ? Math.round(averageCpuPercent * 10) / 10 : null,
    rssBytes: Number.isFinite(last.rssBytes) ? last.rssBytes : null,
  };
}

export function appendMemtraceResourceObservation(existing, { pid, now = Date.now(), facts = null } = {}) {
  const numericPid = Number(pid);
  const samePid = Number(existing?.pid) === numericPid;
  const firstObservedAt = samePid && existing?.firstObservedAt
    ? existing.firstObservedAt
    : new Date(Number(now)).toISOString();
  const samples = samePid && Array.isArray(existing?.resourceSamples) ? [...existing.resourceSamples] : [];
  if (Number.isFinite(Number(facts?.cpuSeconds))) {
    const sample = { at: Number(now), cpuSeconds: Number(facts.cpuSeconds), rssBytes: Number(facts?.rssBytes) || 0 };
    const previous = samples.at(-1);
    if (previous && sample.at - Number(previous.at) < 60_000) samples[samples.length - 1] = sample;
    else samples.push(sample);
  }
  return {
    ...(samePid ? existing : {}),
    pid: numericPid,
    firstObservedAt,
    lastObservedAt: new Date(Number(now)).toISOString(),
    resourceSamples: samples.slice(-288),
  };
}

export function buildMemtraceOwnerEscalationWarning(escalation = {}, { platform = process.platform } = {}) {
  const pid = Number(escalation?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || !escalation?.escalatedAt) return null;
  const durationMs = Math.max(0, Number(escalation.unverifiedForMs) || 0);
  const hours = Math.floor(durationMs / 3_600_000);
  const minutes = Math.floor((durationMs % 3_600_000) / 60_000);
  const duration = hours ? `${hours}h ${minutes}m` : `${minutes}m`;
  const cpu = Number(escalation?.resourceEvidence?.averageCpuPercent);
  const resourceUse = Number.isFinite(cpu)
    ? `${cpu.toFixed(1)}% average CPU over ${Math.round(Number(escalation.resourceEvidence.windowMs || 0) / 60_000)} minutes (${Number(escalation.resourceEvidence.sampleCount || 0)} samples)`
    : 'resource use could not be established from a sustained sample window';
  const killCommand = platform === 'win32' ? `taskkill /PID ${pid} /T` : `kill ${pid}`;
  return {
    key: `memtrace-owner-unverifiable:${pid}`,
    kind: 'memtrace_owner_unverifiable',
    project: 'orbit',
    title: `Memtrace daemon pid ${pid} needs operator review`,
    reason: `Pid ${pid} has been alive but unverifiable for ${duration}. Sustained resource use: ${resourceUse}. Orbit backed off startup retries and did not kill the process. If you confirm it should be stopped, run: ${killCommand}`,
    actions: [{ type: 'ask-apollo', conditionId: 'memtrace-owner-unverifiable' }],
    createdAt: escalation.escalatedAt,
    conditionId: 'memtrace-owner-unverifiable',
    metadata: { ...escalation, duration, resourceUse, killCommand },
  };
}

// Seize-and-own startup decision (Orbit is the single owner of the daemon).
// On startup Orbit ADOPTS a daemon it spawned itself — this session's tracked
// child OR one a prior Orbit session recorded as spawn-owned — even if it is
// mid-index (adopting an in-flight daemon avoids re-embedding the whole workspace
// on every Orbit restart). It SEIZES (kill + respawn) any FOREIGN Memtrace daemon
// so there is never a two-owner tug-of-war (e.g. a CLI `memtrace start`). A live
// NON-Memtrace process on the port is never killed. Returns one of:
//   'spawn'   — port free, start our own
//   'adopt'   — it's Orbit's own daemon; attach, never kill
//   'reown'   — our daemon, but the Orbit that recorded it is gone; attach AND
//               re-record ownership so this Orbit can manage it (see below)
//   'seize'   — foreign/stale Memtrace daemon; kill it and take the port
//   'blocked' — a live non-Memtrace process holds the port; leave it alone
//
// ## Why 'reown' exists
//
// `sharedStateOwnedBySpawn` records that *an* Orbit spawned this daemon — not
// *which* Orbit, and not whether that Orbit is still alive. Those are different
// questions, and conflating them strands a daemon permanently:
//
//   1. Orbit A spawns the daemon and records { pid, ownedBySpawn: true }.
//   2. Orbit A dies without cleaning up. launchd reparents the tree to PPID 1.
//   3. Orbit B starts, reads A's record, sees the pid match, concludes "own
//      daemon" and ADOPTS — but it never spawned it, so it cannot manage it.
//      `Restart daemon` only stops Memtrace-OWNED processes and skips it.
//   4. Every subsequent Orbit repeats step 3, forever.
//
// Observed 2026-07-25: an orphaned tree (PPID 1) held port 3030 for 24 hours
// across multiple Orbit restarts, burning 6.4 CPU-hours in a git-capture loop
// while three projects silently failed to index. No in-app action could reach
// it; the tree had to be killed by hand.
//
// The record already carries `ownerProcessPid` — the Orbit that wrote it — so
// the fix is to consult it. A live recorder means a genuine hand-off (adopt); a
// dead recorder means an orphan, and Orbit must take ownership rather than
// inherit a process it cannot control.
//
// Re-owning rather than seizing is deliberate: the daemon may be mid-index, and
// killing it re-embeds the entire workspace. An orphan is not automatically
// broken — it is merely unmanaged, and that is what needs repairing.
export function decideMemtracePortOwnership({
  portOwnerPid = null,
  portOwnerAlive = false,
  portOwnerIsExpected = false,
  sharedStateOwnedBySpawn = false,
  sharedStatePid = null,
  trackedChildPid = null,
  // Defaults to true so callers that predate this parameter keep their existing
  // behaviour: absent evidence that the recorder died, a record is trusted.
  ownerOrbitAlive = true,
} = {}) {
  const owner = Number(portOwnerPid);
  if (!Number.isInteger(owner) || owner <= 0) return { action: 'spawn', reason: 'port-free' };

  const tracked = Number(trackedChildPid);
  const recorded = Number(sharedStatePid);
  // A tracked child is this process's own spawn — its owner is alive by construction.
  const isTrackedChild = Number.isInteger(tracked) && tracked > 0 && tracked === owner;
  const isRecorded = sharedStateOwnedBySpawn === true
    && Number.isInteger(recorded) && recorded > 0 && recorded === owner;
  const isOwn = isTrackedChild || isRecorded;

  // Our own, alive, and genuinely a Memtrace process → adopt, never restart.
  if (isOwn && portOwnerAlive === true && portOwnerIsExpected === true) {
    // Inherited from an Orbit that is no longer running: attach, but claim it.
    if (!isTrackedChild && isRecorded && ownerOrbitAlive === false) {
      return { action: 'reown', reason: 'orphaned-recorder-dead' };
    }
    return { action: 'adopt', reason: 'own-daemon' };
  }
  // A live Memtrace-family daemon can be rebuilding a large store. Even when
  // unrecorded and HTTP-silent it is pending adoption, never a seize target.
  if (portOwnerIsExpected === true) {
    return portOwnerAlive === true
      ? { action: 'adoptable-pending', reason: 'live-memtrace-pending' }
      : { action: 'seize', reason: 'stale-memtrace' };
  }
  // Dead owner holding the port with no identifiable process (phantom lock) → seize.
  if (portOwnerAlive !== true) {
    return { action: 'seize', reason: 'dead-owner' };
  }
  // A live process that is NOT Memtrace holds the port — do not kill it.
  return { action: 'blocked', reason: 'non-memtrace-owner' };
}

export function classifyMemtraceImmediateExitFailure({
  code,
  signal,
  output,
} = {}) {
  if (code === 0 || (code == null && signal == null)) return null;
  const text = normalizeText(output);
  if (/license.*(expired|invalid|reject|unauthori[sz]ed)|(?:expired|invalid)\s+license/.test(text)) {
    return {
      kind: 'license-invalid',
      message: 'Memtrace rejected the configured license. Attempting OEM fallback when available.',
    };
  }
  if (
    /could not bind|bind.*port|address already in use|eaddrinuse|wsaeaddrinuse|os error 10048|only one usage of each socket address/.test(text)
  ) {
    return {
      kind: 'port-conflict',
      message: MEMTRACE_PORT_CONFLICT_MESSAGE,
    };
  }
  return {
    kind: 'exit',
    message: 'Memtrace could not start. Check the server log.',
  };
}

// #7223 — CPU governor is opt-in via env var at daemon start; Orbit owns the
// toggle and must default it ON (foreground responsiveness beats indexing
// speed on this machine). Pure so the spawn-env unit test doesn't need a real
// daemon or Electron.
export function isMemtraceCpuGovernorEnabled(config) {
  return config?.settings?.memtraceCpuGovernorEnabled !== false;
}

export function applyMemtraceCpuGovernorEnv(env, config) {
  if (isMemtraceCpuGovernorEnabled(config)) env.MEMTRACE_CPU_GOVERNOR = 'on';
  return env;
}

// #7223 — Desktop receipts (native notification toggle) default OFF; Orbit
// owns the setting going forward via the supported `memtrace notifications
// on|off` CLI rather than editing Memtrace's own config files.
export function isMemtraceDesktopReceiptsEnabled(config) {
  return config?.settings?.memtraceDesktopReceiptsEnabled === true;
}

// `memtrace notifications` (queried with no args) prints its current state as
// plain text. Parse defensively: an ambiguous or unrecognized reply means
// "couldn't read it," not "off."
export function parseMemtraceNotificationsState(output) {
  const text = normalizeText(output);
  const hasOn = /\bon\b/.test(text);
  const hasOff = /\boff\b/.test(text);
  if (hasOn && !hasOff) return true;
  if (hasOff && !hasOn) return false;
  return null;
}

// Task 4 sync rule: re-assert only when the CLI could actually be read AND it
// disagrees with Orbit's stored choice. A failed read (real === null) must
// never be treated as a disagreement — that would fire a spurious CLI call
// every time the read is flaky.
export function shouldReassertMemtraceNotifications(desiredEnabled, realEnabled) {
  return realEnabled !== null && realEnabled !== undefined && realEnabled !== !!desiredEnabled;
}
