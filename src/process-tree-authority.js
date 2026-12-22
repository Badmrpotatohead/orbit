// src/process-tree-authority.js
// OS-level ownership of the whole agent execution tree — Prompt #7144
//
// ─────────────────────────────────────────────────────────────────────────────
// WHY THIS EXISTS
//
// Orbit tracked the process it started, never the tree that process started.
// On 2026-09-03 an agent in HereForIt pool slot 1 started Vite (pid 35428),
// which started esbuild (pid 41732), and then exited. Vite did not. Thirty
// hours later it still held the slot's files; provisioning failed with
// `npm ci` exit 4294963248 and Orbit wrote the slot off as `unavailable`.
//
// `agent-reaper` could not catch it: it iterates queue rows and registered
// agent PIDs and correctly refuses anything without an ownership record. A
// grandchild dev server has neither, so it is structurally invisible. That
// refusal is right — path is not authority — so the fix cannot be a wider
// reaper. It has to be real OS authority, established before the agent runs.
//
// ─────────────────────────────────────────────────────────────────────────────
// THE MECHANISM (Windows)
//
// One unnamed Windows Job Object per run, created with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. The agent process is assigned to it; the
// kernel adds every descendant automatically, to unlimited depth. When the last
// handle to the job closes, the kernel terminates every process still in it.
//
// Node exposes no Job Object API and this repository ships no FFI binding, so
// the job lives in a tiny PowerShell holder (src/process-tree-job-holder.ps1)
// that P/Invokes kernel32 directly. See HANDLE LIFETIME below for why that
// placement is what makes kill-on-close actually fire.
//
// ─────────────────────────────────────────────────────────────────────────────
// HANDLE LIFETIME — §2 of the prompt, stated so it can be checked
//
//   * The AUTHORITATIVE handle is held by exactly one process: the holder
//     spawned for that run. Orbit itself never holds a job handle, so nothing
//     in the Orbit process can keep a job alive by accident.
//   * The job is UNNAMED and created with default (NULL) security attributes,
//     so `bInheritHandle` is FALSE and no other process can open it by name.
//     There is no path by which a broker, helper or agent obtains a duplicate.
//   * The holder spawns NO child processes, so no child can inherit anything.
//   * The detached broker holds only the holder's stdin pipe. Closing it is
//     the close signal; the handle itself is never transferred.
//   * NORMAL RUN COMPLETION closes exactly one job — the run's own — because
//     `close(runKey)` ends that holder's stdin and no other.
//   * SERVER LOSS leaves the broker and its holder pipes open; no tree closes.
//   * EXPLICIT APP QUIT asks the broker to closeAll(), ending every holder pipe.
//   * BROKER FORCE-KILL closes its pipes; each holder sees EOF and exits, and
//     the kernel reaps the complete assigned tree. The server never holds a
//     holder pipe or an authoritative job handle. No duplicate job handle is
//     transferred over the authenticated runner protocol.
//
// ─────────────────────────────────────────────────────────────────────────────
// LIFECYCLE BOUNDARY — §4 of the prompt
//
// The job is scoped to the AGENT EXECUTION TREE and nothing else.
//
// Orbit's own post-agent work — completion-report harvesting, verification,
// the commit guard, git finalization, completion projection — runs inside the
// Orbit server process or in children the SERVER spawns. The server is not in
// the job, so its children are not in the job either. Closing a run's job at
// agent exit therefore cannot touch Orbit's finalization work, structurally
// rather than by convention.
//
// The one thing genuinely inside the boundary is a process the AGENT started
// and left running. That is the incident, and killing it is the point.
//
// ─────────────────────────────────────────────────────────────────────────────
// PLATFORM SCOPE — stated plainly, no implied cross-platform guarantee
//
// Windows: the guarantee above.
// macOS / Linux: NO job-object equivalent is installed by this module. It
// reports `required: false`, hands back an inert handle, and EXISTING BEHAVIOUR
// IS PRESERVED UNCHANGED. Orbit already spawns POSIX runners into the server's
// own process group, and nothing here alters that. A POSIX process-group or
// session-based equivalent is future work; this module does not pretend to
// deliver it. Callers must not describe non-Windows runs as tree-owned.

import { defaultAgentPtyBroker } from './agent-pty-broker-client.js';
import { isProcessTreeAuthorityRequired, processTreeDeferral } from './process-tree-job-owner.js';
export {
  PROCESS_TREE_HOLDER_SCRIPT, PROCESS_TREE_AUTHORITY_GATE, PROCESS_TREE_RESULTS,
  PROCESS_TREE_DEFERRAL_RETRY_MS, PROCESS_TREE_DEFERRAL_REASON_PREFIX,
  ProcessTreeAssignmentError, isProcessTreeAuthorityRequired, processTreeDeferral,
} from './process-tree-job-owner.js';

// This facade holds only authenticated broker proxies, never holder stdin.
// The broker's registry replaces the server-owned holder registry.
export function createProcessTreeAuthority({ broker = defaultAgentPtyBroker, platform = process.platform } = {}) {
  return Object.freeze({
    platform,
    required: isProcessTreeAuthorityRequired(platform),
    async acquire(options = {}) {
      const result = await broker.acquireProcessTreeJob(options);
      if (result.ok) return result;
      return { ...result, required: isProcessTreeAuthorityRequired(platform),
        deferral: processTreeDeferral({ ...result, queueRowId: options.queueRowId }) };
    },
    get(runKey) { return broker.getProcessTreeJob(String(runKey)); },
    close(runKey, reason = 'run-end') {
      const job = broker.getProcessTreeJob(String(runKey));
      return job ? job.close(reason) : Promise.resolve({ closed: false, reason, missing: true });
    },
  });
}

let sharedAuthority = null;
export function getProcessTreeAuthority(options = {}) {
  if (!sharedAuthority) sharedAuthority = createProcessTreeAuthority(options);
  return sharedAuthority;
}
export function resetProcessTreeAuthorityForTests() { sharedAuthority = null; }

// ─────────────────────────────────────────────────────────────────────────────
// ORBIT-OWNED SERVICE PROCESSES — Prompt #8546
//
// A long-lived helper the SERVER itself launches (not agent work) is outside
// every run's job by design (see LIFECYCLE BOUNDARY). Its lifetime is bound to
// the server instead: spawned non-detached (on Windows libuv places it in the
// server's own job), told the server pid to exit with, and stopped on shutdown.
// Registering it here is the ownership record cleanup sweeps consult, so a scan
// reports it as Orbit-owned rather than a stray suspect, and an agent launch can
// never be attributed to its pid. Registration grants no kill authority.
const orbitServiceProcesses = new Map();

export function registerOrbitServiceProcess({ pid, label } = {}) {
  const id = Number(pid);
  if (!Number.isSafeInteger(id) || id <= 0) return () => {};
  const entry = Object.freeze({ pid: id, label: String(label || 'orbit-service') });
  orbitServiceProcesses.set(id, entry);
  return () => { if (orbitServiceProcesses.get(id) === entry) orbitServiceProcesses.delete(id); };
}

export function orbitServiceProcessPids() { return [...orbitServiceProcesses.keys()]; }
export function listOrbitServiceProcesses() { return [...orbitServiceProcesses.values()]; }
