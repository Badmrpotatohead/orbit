import { spawn } from './managed-child-process.js';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ptyHelperRegistry, PTY_HELPER_KINDS } from './pty-helper-registry.js';

const DEFAULT_SPAWN_TIMEOUT_MS = 15_000;
const STDERR_LIMIT_CHARS = 4096;
const WORKER_PATH = fileURLToPath(new URL('./probe-pty-worker-child.js', import.meta.url));

function compact(value, maxChars = 500) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

// Resolving a start-time identity means loading AND running the platform process
// inspector — a cold PowerShell host costs ~1.5s on Windows. This transport exists
// precisely so native PTY work stays off the event loop, so the authority is
// imported lazily and called on a deferred, unref'd timer rather than anywhere
// near a spawn. The delay is sound for identity purposes: the parent still holds
// the child handle, so the OS cannot reissue the pid before we read its start time.
async function defaultResolveHelperIdentity(pid) {
  const authority = await import('./process-identity-authority.js');
  return authority.processStartIdentityAsync(pid);
}

const IDENTITY_PROBE_DELAY_MS = 250;

function scheduleIdentityProbe(run) {
  const timer = setTimeout(() => { void Promise.resolve().then(run).catch(() => {}); }, IDENTITY_PROBE_DELAY_MS);
  timer.unref?.();
  return timer;
}

function workerError(message, detail = {}) {
  const error = new Error(message);
  Object.assign(error, detail);
  return error;
}

function appendBounded(current, chunk, maxChars = STDERR_LIMIT_CHARS) {
  const combined = current + String(chunk || '');
  return combined.length <= maxChars ? combined : combined.slice(-maxChars);
}

export function spawnProbePtyOffThread(options = {}, dependencies = {}) {
  const spawnWorker = dependencies.spawnWorker || spawn;
  const workerPath = dependencies.workerPath || WORKER_PATH;
  const timeoutMs = Math.max(1, Number(dependencies.timeoutMs || DEFAULT_SPAWN_TIMEOUT_MS));
  // Every probe call forks its OWN worker, so the owner key is the call itself.
  const helperRegistry = dependencies.helperRegistry || ptyHelperRegistry;
  const resolveHelperIdentity = dependencies.resolveHelperIdentity || defaultResolveHelperIdentity;
  const ownerKey = String(dependencies.ownerKey || `probe-pty:${randomUUID()}`);
  const helperLabel = String(options.agentLabel || dependencies.label || 'probe');

  return new Promise((resolve, reject) => {
    let worker;
    let startupTimer = null;
    let stderr = '';
    let ready = false;
    let settled = false;
    let exited = false;
    let exitResult = null;
    let forcedWorkerExitTimer = null;
    const dataListeners = new Set();
    const exitListeners = new Set();
    const bufferedData = [];
    let bufferedBytes = 0;

    const stopStartupTimer = () => {
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = null;
    };
    const stopForcedExitTimer = () => {
      if (forcedWorkerExitTimer) clearTimeout(forcedWorkerExitTimer);
      forcedWorkerExitTimer = null;
    };
    const terminateWorker = () => {
      stopForcedExitTimer();
      // Mark the helper retired BEFORE the kill: if the kill does not take (the
      // ConPTY-ignores-SIGKILL case that leaked claude.exe probes), the orphan
      // sweep still has a superseded record to act on.
      try { helperRegistry.supersede(worker?.pid, 'probe-worker-terminate'); } catch { /* bookkeeping is advisory */ }
      try { worker?.kill?.('SIGKILL'); } catch { /* best effort */ }
    };
    const rejectStartup = (error) => {
      if (settled) return;
      settled = true;
      stopStartupTimer();
      terminateWorker();
      reject(error);
    };
    const emitExit = (exitCode, signal) => {
      if (exited) return;
      exited = true;
      exitResult = { exitCode, signal };
      stopForcedExitTimer();
      for (const listener of exitListeners) {
        try { listener(exitResult); } catch { /* listener-owned failure */ }
      }
    };
    const emitData = (data) => {
      const text = String(data ?? '');
      if (!dataListeners.size) {
        bufferedData.push(text);
        bufferedBytes += Buffer.byteLength(text);
        while (bufferedBytes > 256 * 1024 && bufferedData.length) {
          bufferedBytes -= Buffer.byteLength(bufferedData.shift());
        }
        return;
      }
      for (const listener of dataListeners) {
        try { listener(text); } catch { /* listener-owned failure */ }
      }
    };
    const send = (message) => {
      if (!worker?.connected || exited) return false;
      try { worker.send(message); return true; } catch { return false; }
    };
    const armForcedWorkerExit = () => {
      if (forcedWorkerExitTimer) return;
      forcedWorkerExitTimer = setTimeout(terminateWorker, 2_000);
      forcedWorkerExitTimer.unref?.();
    };
    const createProxy = (message) => ({
      pid: Number(message.pid) || null,
      cols: Number(options.cols) || 220,
      rows: Number(options.rows) || 50,
      _workerPid: worker.pid,
      _workerSpawnMetrics: message.metrics || null,
      onData(listener) {
        dataListeners.add(listener);
        if (bufferedData.length) {
          const pending = bufferedData.splice(0);
          bufferedBytes = 0;
          for (const chunk of pending) {
            try { listener(chunk); } catch { /* listener-owned failure */ }
          }
        }
        return { dispose: () => dataListeners.delete(listener) };
      },
      onExit(listener) {
        exitListeners.add(listener);
        if (exited) queueMicrotask(() => listener(exitResult));
        return { dispose: () => exitListeners.delete(listener) };
      },
      write(data) { return send({ type: 'write', data: String(data ?? '') }); },
      resize(cols, rows) { return send({ type: 'resize', cols, rows }); },
      kill(signal) {
        send({ type: 'kill', signal: typeof signal === 'string' ? signal : undefined });
        armForcedWorkerExit();
      },
      unref() { worker.unref?.(); },
    });

    try {
      worker = spawnWorker(process.execPath, [workerPath], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      });
    } catch (error) {
      rejectStartup(workerError(`probe PTY worker spawn failed: ${compact(error?.message || error)}`, {
        code: 'PROBE_PTY_WORKER_SPAWN_FAILED',
      }));
      return;
    }

    // Parent-child bookkeeping, written at the only moment it can be trusted:
    // the instant Orbit forked this helper. `reapWhenPayloadsGone` is true because
    // a probe worker exists to serve exactly one conpty — once that payload is
    // verifiably gone the helper (and the console host under it) has no work left.
    helperRegistry.record({
      helperPid: worker?.pid,
      kind: PTY_HELPER_KINDS.PROBE_WORKER,
      ownerKey,
      label: helperLabel,
      reapWhenPayloadsGone: true,
    });
    const helperPid = worker?.pid;
    // The worker child's exit message carries no pid (it serves exactly one
    // payload), so remember which payload this helper was handed.
    let trackedPayloadPid = null;
    if (helperPid) {
      scheduleIdentityProbe(async () => {
        const identity = await resolveHelperIdentity(helperPid);
        // No identity means the reaper will never touch this pid.
        if (identity) helperRegistry.attachHelperIdentity(helperPid, identity);
      });
    }

    startupTimer = setTimeout(() => {
      rejectStartup(workerError(`probe PTY worker timed out after ${timeoutMs}ms`, {
        code: 'PROBE_PTY_WORKER_TIMEOUT',
        stderr: compact(stderr),
      }));
    }, timeoutMs);

    worker.stderr?.on?.('data', (chunk) => {
      stderr = appendBounded(stderr, chunk);
    });
    worker.on('message', (message) => {
      if (message?.type === 'spawned' && !settled) {
        ready = true;
        settled = true;
        stopStartupTimer();
        const payloadPid = Number(message.pid) || null;
        if (payloadPid && helperPid) {
          trackedPayloadPid = payloadPid;
          helperRegistry.addPayload(helperPid, payloadPid);
          scheduleIdentityProbe(async () => {
            const identity = await resolveHelperIdentity(payloadPid);
            // An unidentifiable payload counts as ALIVE and preserves the helper.
            if (identity) helperRegistry.attachPayloadIdentity(helperPid, payloadPid, identity);
          });
        }
        resolve(createProxy(message));
        return;
      }
      if (message?.type === 'spawn-error') {
        const error = workerError(`probe PTY spawn failed: ${compact(message.error || stderr || 'unknown error')}`, {
          code: message.code || 'PROBE_PTY_SPAWN_FAILED',
        });
        if (!ready) rejectStartup(error);
        else emitExit(1, 'spawn-error');
        return;
      }
      if (message?.type === 'data') emitData(message.data);
      if (message?.type === 'exit') {
        // The payload is gone by observation. Drop it from the helper's live set
        // and retire the helper — if the worker fails to follow its payload out,
        // the orphan sweep now has an identity-verified record to reap.
        if (helperPid) {
          helperRegistry.removePayload(helperPid, Number(message.pid) || trackedPayloadPid);
          helperRegistry.supersede(helperPid, 'probe-payload-exited');
        }
        emitExit(message.exitCode, message.signal);
      }
    });
    worker.on('error', (error) => {
      if (!ready) {
        rejectStartup(workerError(`probe PTY worker error: ${compact(error?.message || error)}`, {
          code: 'PROBE_PTY_WORKER_ERROR',
        }));
      } else {
        emitExit(1, 'worker-error');
      }
    });
    worker.on('exit', (code, signal) => {
      stopForcedExitTimer();
      // Observed helper exit: the bookkeeping's job is done, so forget it. A pid
      // the reaper can no longer see is a pid the reaper can never fire at.
      if (helperPid) helperRegistry.release(helperPid);
      if (!ready) {
        rejectStartup(workerError(`probe PTY worker exited before spawn (code=${code ?? 'null'}, signal=${signal || 'none'}${stderr ? `, stderr=${compact(stderr)}` : ''})`, {
          code: 'PROBE_PTY_WORKER_EXIT',
        }));
      } else {
        emitExit(code, signal || 'worker-exit');
      }
    });

    try {
      worker.send({ type: 'spawn', options }, (error) => {
        if (error && !ready) {
          rejectStartup(workerError(`probe PTY worker IPC failed: ${compact(error.message || error)}`, {
            code: 'PROBE_PTY_WORKER_IPC_FAILED',
          }));
        }
      });
    } catch (error) {
      rejectStartup(workerError(`probe PTY worker IPC failed: ${compact(error?.message || error)}`, {
        code: 'PROBE_PTY_WORKER_IPC_FAILED',
      }));
    }
  });
}
