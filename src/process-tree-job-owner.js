// Broker-only OS implementation. The server imports the remote facade.
import { spawn } from './managed-child-process.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { toUnpackedPath } from './asar-unpacked.js';
import { commandLineForLog } from './process-command-sanitizer.js';
import { isProtectedOrbitPid } from './pid-utils.js';
import terminationGuard from './test-process-termination-guard.cjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const PROCESS_TREE_HOLDER_SCRIPT = toUnpackedPath(
  path.join(MODULE_DIR, 'process-tree-job-holder.ps1'),
);

/** Launch-preflight gate name. Registered in spawn-claude-code.js. */
export const PROCESS_TREE_AUTHORITY_GATE = 'process-tree-authority';

export const PROCESS_TREE_RESULTS = Object.freeze({
  OK: 'ok',
  PLATFORM_UNMANAGED: 'platform-unmanaged',
  HOLDER_SPAWN_FAILED: 'holder-spawn-failed',
  HOLDER_READY_TIMEOUT: 'holder-ready-timeout',
  HOLDER_FATAL: 'holder-fatal',
  HOLDER_EXITED: 'holder-exited',
  ASSIGN_TIMEOUT: 'assign-timeout',
  ASSIGN_REFUSED: 'assign-refused',
  ASSIGN_INVALID_PID: 'assign-invalid-pid',
  JOB_ALREADY_CLOSED: 'job-already-closed',
});

/**
 * A run that cannot be tree-owned defers. It does NOT fail, and it does NOT
 * consume a launch attempt — this is deliberately distinct from the 180s
 * provisioning deadline so the two are never confused in the pipeline or in
 * logs. `#7144` chose 20s rather than the harness deferral's 60s because a
 * holder failure is usually transient (contended PowerShell start), not a
 * misconfiguration that needs an operator.
 */
export const PROCESS_TREE_DEFERRAL_RETRY_MS = 20_000;
export const PROCESS_TREE_DEFERRAL_REASON_PREFIX = 'process-tree-authority-unavailable';

/** Thrown when assignment fails AFTER the agent process already exists. */
export class ProcessTreeAssignmentError extends Error {
  constructor(code, detail) {
    super(`process tree assignment failed (${code}): ${detail}`);
    this.name = 'ProcessTreeAssignmentError';
    this.code = code;
    this.detail = detail;
    // Read by the launch path to make sure this never settles as a
    // provisioning timeout and never burns the row's launch attempt.
    this.processTreeAuthorityFailure = true;
    this.consumesLaunchAttempt = false;
    this.retryAfterMs = PROCESS_TREE_DEFERRAL_RETRY_MS;
  }
}

export function isProcessTreeAuthorityRequired(platform = process.platform) {
  return platform === 'win32';
}

/**
 * Build the deferral record for a run that could not be tree-owned. Shaped so
 * the caller can hand it straight to `launchPreflightDisposition` evidence and
 * so the reason string is greppable and distinct from every timeout reason.
 */
export function processTreeDeferral({ code, detail, queueRowId = null }) {
  return Object.freeze({
    gate: PROCESS_TREE_AUTHORITY_GATE,
    queueRowId: queueRowId ?? null,
    code: code || PROCESS_TREE_RESULTS.HOLDER_SPAWN_FAILED,
    reason: `${PROCESS_TREE_DEFERRAL_REASON_PREFIX}: ${code || 'unknown'}${detail ? ` — ${detail}` : ''}`,
    retryAfterMs: PROCESS_TREE_DEFERRAL_RETRY_MS,
    consumesLaunchAttempt: false,
    isProvisioningTimeout: false,
  });
}

function defaultSpawnHolder(scriptPath) {
  return spawn('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    // The holder is a checked-in first-party script. Bypass keeps it runnable
    // on hosts whose machine policy is Restricted, without changing that policy.
    '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
  ], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    // NOT detached. The holder must die with the broker: that is precisely what
    // makes a force-killed broker still reap its agent trees.
    detached: false,
  });
}

/**
 * An inert handle for platforms with no job-object equivalent. Every method
 * answers truthfully that nothing is owned, so no caller can mistake a POSIX
 * run for a contained one.
 */
function createUnmanagedJob({ runKey, platform, onRelease }) {
  let closed = false;
  return Object.freeze({
    runKey,
    platform,
    mode: PROCESS_TREE_RESULTS.PLATFORM_UNMANAGED,
    jobId: null,
    holderPid: null,
    owned: false,
    get closed() { return closed; },
    assignedPids: () => [],
    assign: async () => ({ ok: true, mode: PROCESS_TREE_RESULTS.PLATFORM_UNMANAGED, owned: false }),
    releaseEmpty: async () => { closed = true; onRelease(); return { closed: true }; },
    close: async (reason = 'run-end') => {
      const alreadyClosed = closed;
      closed = true;
      return { closed: true, alreadyClosed, reason, mode: PROCESS_TREE_RESULTS.PLATFORM_UNMANAGED };
    },
  });
}

/**
 * @param {object} options
 * @param {string}   [options.platform]        process.platform override (tests)
 * @param {string}   [options.holderScriptPath]
 * @param {Function} [options.spawnHolder]     (scriptPath) => ChildProcess
 * @param {Function} [options.log]
 * @param {number}   [options.readyTimeoutMs]
 * @param {number}   [options.assignTimeoutMs]
 */
export function createProcessTreeAuthority({
  platform = process.platform,
  holderScriptPath = PROCESS_TREE_HOLDER_SCRIPT,
  spawnHolder = defaultSpawnHolder,
  log = () => {},
  // Add-Type compiles the P/Invoke shim on first use, measured at ~1.9s cold on
  // the incident machine. The ceiling is generous because a deferral costs a
  // whole retry cycle while a slow start costs only latency, and because none
  // of this waiting occupies Orbit's event loop.
  readyTimeoutMs = 20_000,
  assignTimeoutMs = 5_000,
} = {}) {
  const required = isProcessTreeAuthorityRequired(platform);
  const jobs = new Map();

  function createWindowsJob({ runKey, queueRowId, sessionId }) {
    return new Promise((resolve) => {
      let holder;
      try {
        holder = spawnHolder(holderScriptPath);
      } catch (error) {
        resolve({
          ok: false,
          code: PROCESS_TREE_RESULTS.HOLDER_SPAWN_FAILED,
          detail: String(error?.message || error),
        });
        return;
      }

      // The holder must never extend Orbit's life. The dependency runs one way:
      // the job's lifetime is tied to Orbit's, not Orbit's to the job's. Without
      // this, a run whose job was never explicitly closed would hold the process
      // open at exit — harmless in the long-lived server, fatal in a test
      // process, and wrong in both. Unref'ing changes nothing about the
      // guarantee: an exiting Orbit still closes the pipe, the holder still sees
      // EOF, and the job still closes.
      try {
        holder.unref?.();
        holder.stdin?.unref?.();
        holder.stdout?.unref?.();
        holder.stderr?.unref?.();
      } catch { /* a holder that cannot be unref'd is still a working holder */ }

      const pending = new Map();
      const assigned = new Set();
      let settled = false;
      let closed = false;
      let jobId = null;
      let holderIdentity = null;
      let stdoutBuffer = '';
      let stderrText = '';
      let readyTimer = null;
      let requestSeq = 0;
      let releasePromise = null;

      const finishAcquire = (result) => {
        if (settled) return;
        settled = true;
        if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
        resolve(result);
      };

      const rejectAllPending = (code, detail) => {
        for (const [, entry] of pending) {
          clearTimeout(entry.timer);
          entry.resolve({ ok: false, code, detail });
        }
        pending.clear();
      };

      const handleMessage = (message) => {
        if (message.type === 'ready') {
          jobId = String(message.job || '');
          holderIdentity = typeof message.holderIdentity === 'string' ? message.holderIdentity : null;
          finishAcquire({ ok: true, job: buildHandle(), holderPid: holder.pid, jobId });
          return;
        }
        if (message.type === 'fatal') {
          finishAcquire({
            ok: false,
            code: PROCESS_TREE_RESULTS.HOLDER_FATAL,
            detail: `${message.error || 'unknown'} win32=${message.win32 ?? 'n/a'}`,
          });
          return;
        }
        const entry = message.id ? pending.get(String(message.id)) : null;
        if (!entry) return;
        pending.delete(String(message.id));
        clearTimeout(entry.timer);
        if (message.type === 'assign') {
          if (message.ok === true) {
            assigned.add(Number(message.pid));
            entry.resolve({ ok: true, mode: PROCESS_TREE_RESULTS.OK, owned: true, pid: Number(message.pid) });
          } else {
            entry.resolve({
              ok: false,
              code: message.error === 'invalid-pid'
                ? PROCESS_TREE_RESULTS.ASSIGN_INVALID_PID
                : PROCESS_TREE_RESULTS.ASSIGN_REFUSED,
              detail: `win32=${message.win32 ?? 'n/a'}`,
            });
          }
          return;
        }
        entry.resolve({ ok: true, mode: PROCESS_TREE_RESULTS.OK, raw: message });
      };

      holder.stdout?.setEncoding?.('utf8');
      holder.stdout?.on?.('data', (chunk) => {
        stdoutBuffer += chunk;
        let newline;
        while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          if (!line) continue;
          let message = null;
          try { message = JSON.parse(line); } catch { message = null; }
          if (message) handleMessage(message);
        }
      });
      holder.stderr?.setEncoding?.('utf8');
      holder.stderr?.on?.('data', (chunk) => { stderrText = (stderrText + chunk).slice(-2000); });

      holder.on?.('error', (error) => {
        finishAcquire({
          ok: false,
          code: PROCESS_TREE_RESULTS.HOLDER_SPAWN_FAILED,
          detail: String(error?.message || error),
        });
        rejectAllPending(PROCESS_TREE_RESULTS.HOLDER_EXITED, String(error?.message || error));
      });

      holder.on?.('exit', (code, signal) => {
        closed = true;
        jobs.delete(runKey);
        const detail = `code=${code} signal=${signal || 'none'} stderr=${stderrText.trim().slice(0, 300)}`;
        finishAcquire({ ok: false, code: PROCESS_TREE_RESULTS.HOLDER_EXITED, detail });
        rejectAllPending(PROCESS_TREE_RESULTS.HOLDER_EXITED, detail);
      });

      readyTimer = setTimeout(() => {
        finishAcquire({
          ok: false,
          code: PROCESS_TREE_RESULTS.HOLDER_READY_TIMEOUT,
          detail: `holder did not report ready within ${readyTimeoutMs}ms`,
        });
        try { holder.kill(); } catch { /* the exit handler still fires */ }
      }, readyTimeoutMs);
      // NOT unref'd. An acquisition in flight is awaited work with a bounded
      // 20s ceiling, and it must keep the loop alive until it settles — an
      // unref'd deadline in an otherwise-idle process never fires at all, so
      // the awaiting caller hangs instead of receiving its deferral. The timer
      // is always cleared on settle, so it cannot outlive the acquisition.

      function send(op, payload) {
        if (closed) return Promise.resolve({ ok: false, code: PROCESS_TREE_RESULTS.JOB_ALREADY_CLOSED, detail: 'job closed' });
        const id = `r${++requestSeq}`;
        return new Promise((resolveRequest) => {
          const timer = setTimeout(() => {
            pending.delete(id);
            resolveRequest({
              ok: false,
              code: PROCESS_TREE_RESULTS.ASSIGN_TIMEOUT,
              detail: `holder did not answer ${op} within ${assignTimeoutMs}ms`,
            });
          }, assignTimeoutMs);
          // Not unref'd, for the same reason as the ready deadline above: an
          // awaited request must be able to time out.
          pending.set(id, { resolve: resolveRequest, timer });
          try {
            holder.stdin.write(`${JSON.stringify({ op, id, ...payload })}\n`);
          } catch (error) {
            pending.delete(id);
            clearTimeout(timer);
            resolveRequest({
              ok: false,
              code: PROCESS_TREE_RESULTS.HOLDER_EXITED,
              detail: String(error?.message || error),
            });
          }
        });
      }

      function buildHandle() {
        return Object.freeze({
          runKey,
          queueRowId: queueRowId ?? null,
          sessionId: sessionId ?? null,
          platform,
          mode: PROCESS_TREE_RESULTS.OK,
          owned: true,
          get jobId() { return jobId; },
          get holderPid() { return holder.pid ?? null; },
          get holderIdentity() { return holderIdentity; },
          get closed() { return closed; },
          assignedPids: () => [...assigned],

          /**
           * The pids the KERNEL currently considers part of this job. This is
           * the authoritative containment answer — descendants join without
           * Orbit being told, so `assignedPids()` alone under-reports. Used by
           * the #7144 containment tests and available for diagnostics.
           */
          async memberPids() {
            const result = await send('list', {});
            if (!result.ok || !Array.isArray(result.raw?.pids)) throw new Error(result.detail || result.code || 'job membership unavailable');
            return result.raw.pids.map(Number);
          },

          async assign(pid) {
            const numericPid = Number(pid);
            if (!Number.isSafeInteger(numericPid) || numericPid <= 0) {
              return { ok: false, code: PROCESS_TREE_RESULTS.ASSIGN_INVALID_PID, detail: `pid=${pid}` };
            }
            if (isProtectedOrbitPid(numericPid)) {
              log(`[process-tree] assignment REFUSED protected-orbit-pid=${numericPid} run=${runKey} queue=${queueRowId ?? 'n/a'}`);
              return { ok: false, code: PROCESS_TREE_RESULTS.ASSIGN_REFUSED, detail: 'protected Orbit pid' };
            }
            terminationGuard.assertOwnedPid(numericPid, 'job assignment');
            const result = await send('assign', { pid: numericPid });
            if (result.ok) {
              log(`[process-tree] assigned pid=${numericPid} job=${jobId} holder=${holder.pid} run=${runKey} queue=${queueRowId ?? 'n/a'}`);
            } else {
              log(`[process-tree] assignment REFUSED pid=${numericPid} job=${jobId} run=${runKey} queue=${queueRowId ?? 'n/a'} code=${result.code} detail=${result.detail}`);
            }
            return result;
          },

          releaseEmpty() {
            // The holder confirms CloseHandle AFTER a successful kernel empty
            // query. EOF, a dead pipe or a local closed flag is not that proof.
            if (releasePromise) return releasePromise;
            releasePromise = send('release-empty', {}).then(result => {
              if (result.ok && result.raw?.closed === true) {
                closed = true;
                jobs.delete(runKey);
                return { closed: true };
              }
              releasePromise = null;
              return { closed: false, code: result.raw?.code || result.code || 'release-unconfirmed', pids: result.raw?.pids };
            });
            return releasePromise;
          },

          async close(reason = 'run-end') {
            if (closed) return { closed: true, alreadyClosed: true, reason, mode: PROCESS_TREE_RESULTS.OK };
            // Ask the kernel what is actually in the job BEFORE closing, so the
            // log records the real termination result rather than only the pid
            // Orbit assigned by hand. Descendants join without Orbit being
            // told, and they are the whole reason this exists — the 2026-09-03
            // incident was two generations Orbit had no record of. A failed
            // query must never block the close.
            let reaped = [];
            try { reaped = await this.memberPids(); }
            catch { reaped = []; }
            if (closed) return { closed: true, alreadyClosed: true, reason, mode: PROCESS_TREE_RESULTS.OK };
            closed = true;
            jobs.delete(runKey);
            const assignedList = [...assigned];
            const captured = reaped.filter(pid => !assignedList.includes(pid));
            log(`[process-tree] closing job=${jobId} holder=${holder.pid} run=${runKey} queue=${queueRowId ?? 'n/a'} reason=${reason} assigned=${assignedList.join(',') || 'none'} reaping=${reaped.join(',') || 'none'} descendantsCaptured=${captured.length}`);
            try { holder.stdin.end(); } catch { /* the holder still exits on EOF or on kill below */ }
            return {
              closed: true, alreadyClosed: false, reason, mode: PROCESS_TREE_RESULTS.OK,
              reapedPids: reaped, descendantsCaptured: captured.length,
            };
          },
        });
      }
    });
  }

  return Object.freeze({
    platform,
    required,
    holderScriptPath,

    /**
     * Establish tree ownership for one run. MUST be awaited before the agent
     * process is allowed to run work. On failure the caller defers the launch;
     * it never proceeds unmanaged on a platform where `required` is true.
     */
    async acquire({ runKey, queueRowId = null, sessionId = null } = {}) {
      const key = String(runKey ?? `${queueRowId ?? 'row'}:${sessionId ?? 'session'}`);
      if (!required) {
        const job = createUnmanagedJob({ runKey: key, platform, onRelease: () => jobs.delete(key) });
        jobs.set(key, job);
        return { ok: true, job, required: false, mode: PROCESS_TREE_RESULTS.PLATFORM_UNMANAGED };
      }
      const result = await createWindowsJob({ runKey: key, queueRowId, sessionId });
      if (!result.ok) {
        const deferral = processTreeDeferral({ code: result.code, detail: result.detail, queueRowId });
        log(`[process-tree] acquisition FAILED run=${key} queue=${queueRowId ?? 'n/a'} code=${result.code} detail=${result.detail}; run deferred (retry ${PROCESS_TREE_DEFERRAL_RETRY_MS}ms, launch attempt not consumed)`);
        return { ok: false, required: true, code: result.code, detail: result.detail, deferral };
      }
      jobs.set(key, result.job);
      log(`[process-tree] acquired job=${result.jobId} holder=${result.holderPid} run=${key} queue=${queueRowId ?? 'n/a'}`);
      return { ok: true, job: result.job, required: true, mode: PROCESS_TREE_RESULTS.OK };
    },

    get(runKey) { return jobs.get(String(runKey)) || null; },
    openJobCount() { return jobs.size; },
    openRunKeys() { return [...jobs.keys()]; },

    /** Close exactly one run's job. Idempotent. */
    async close(runKey, reason = 'run-end') {
      const job = jobs.get(String(runKey));
      if (!job) return { closed: false, reason, missing: true };
      return job.close(reason);
    },

    /** Explicit broker shutdown closes every job. */
    async closeAll(reason = 'broker-shutdown') {
      const results = [];
      for (const [key, job] of [...jobs]) {
        try { results.push({ runKey: key, ...(await job.close(reason)) }); }
        catch (error) { results.push({ runKey: key, closed: false, error: String(error?.message || error) }); }
      }
      jobs.clear();
      return { reason, closed: results.length, results };
    },

    /** Sanitized, credential-safe description for a lifetime log line. */
    describeForLog({ pid, image, commandLine, runKey, queueRowId }) {
      return [
        `pid=${pid ?? 'unknown'}`,
        `image=${image || 'unknown'}`,
        `run=${runKey ?? 'n/a'}`,
        `queue=${queueRowId ?? 'n/a'}`,
        `cmd=${commandLineForLog(commandLine)}`,
      ].join(' ');
    },
  });
}
