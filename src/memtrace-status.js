import { classifyMemtraceLivenessState } from './memtrace-startup-helpers.js';

function validPid(value) {
  const pid = Number(value);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function staleAt(value, checkedAt) {
  return value || checkedAt;
}

// The dashboard must render a single, explainable snapshot.  In particular, a
// slow query plane must not erase a supervisor record for a daemon that is alive.
export function assembleMemtraceStatus({
  orbitState = null,
  portOwner = null,
  adoptedProcess = null,
  helpers = [],
  repoProbeAlive = false,
  repoProbeAt = null,
  workspacePath = null,
  repoId = null,
  recovery = null,
  killLogLines = [],
  now = new Date().toISOString(),
} = {}) {
  const adoptedPid = validPid(orbitState?.pid);
  const adoptedAlive = adoptedProcess?.alive === true;
  const ownerPid = validPid(portOwner?.pid);
  const liveness = classifyMemtraceLivenessState({ repoProbeAlive });
  // A recorded healthy/adopted process is still valuable supervisor evidence
  // when the inexpensive liveness request timed out.  Render it as stale/busy,
  // never as an invented "unknown" or absent port owner.
  const status = liveness === 'down' && adoptedPid && adoptedAlive ? 'warming' : liveness;
  const isLive = repoProbeAlive === true;
  const lastKnownAt = staleAt(orbitState?.updatedAt || repoProbeAt, now);
  const ownership = orbitState?.ownedBySpawn === true ? 'spawned' : (adoptedPid ? 'adopted' : 'untracked');

  return {
    checkedAt: now,
    status,
    statusStaleAsOf: isLive ? null : lastKnownAt,
    port: {
      value: ownerPid ? 'listening' : (adoptedPid && adoptedAlive ? 'recorded listening' : 'not listening'),
      ownerPid: ownerPid || (adoptedPid && adoptedAlive ? adoptedPid : null),
      ownerProcessName: portOwner?.processName || (adoptedProcess?.processName || null),
      staleAsOf: isLive ? null : lastKnownAt,
    },
    daemon: {
      pid: adoptedPid,
      alive: adoptedAlive,
      ownership,
      startedAt: orbitState?.startedAt || orbitState?.createdAt || null,
      uptimeSeconds: Number.isFinite(Number(adoptedProcess?.uptime)) ? Number(adoptedProcess.uptime) : null,
      staleAsOf: adoptedAlive && !isLive ? lastKnownAt : null,
    },
    helpers: { count: Array.isArray(helpers) ? helpers.length : 0, staleAsOf: isLive ? null : lastKnownAt },
    recovery: { state: recovery?.recoverable ? 'available' : (recovery?.refusalReason || 'not needed'), staleAsOf: isLive ? null : lastKnownAt },
    workspace: { path: workspacePath || orbitState?.workspacePath || null, repoId: repoId || null, staleAsOf: isLive ? null : lastKnownAt },
    killLogLines: Array.isArray(killLogLines) ? killLogLines.slice(-20) : [],
  };
}
