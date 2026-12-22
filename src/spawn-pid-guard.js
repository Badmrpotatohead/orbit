/**
 * Fail closed when a CLI/PTY spawn reports Orbit's own PID.  A node-pty
 * wrapper is expected to expose the PTY shell PID; recording the server PID
 * instead makes the launch watchdog observe itself rather than the agent.
 */
export function validateAgentSpawnPid(pid, { orbitPid = process.pid, orbitOwnedPids = [] } = {}) {
  const candidate = Number(pid);
  if (!Number.isSafeInteger(candidate) || candidate <= 0) {
    return { ok: false, reason: 'missing-or-invalid-agent-pid', pid: candidate || null };
  }

  const protectedPids = new Set([Number(orbitPid), ...orbitOwnedPids.map(Number)]);
  if (protectedPids.has(candidate)) {
    return { ok: false, reason: 'orbit-owned-pid', pid: candidate };
  }

  return { ok: true, pid: candidate };
}
