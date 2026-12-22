import { spawn } from './managed-child-process.js';
import { auditKill } from './pid-utils.js';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { BoundedTtlCache } from './bounded-ttl-cache.js';
import { runGitTaskInWorker } from './git-executor.js';

const TRANSPORT_WORKER_URL = new URL('./windows-process-inspector-transport-worker.js', import.meta.url);

export const WINDOWS_PROCESS_INSPECTOR_OPERATIONS = Object.freeze({
  GET_PROCESS_IDENTITY: 'get_process_identity',
  FIND_PROCESSES_BY_NAME: 'find_processes_by_name',
  GET_DESCENDANTS: 'get_descendants',
});

export const WINDOWS_PROCESS_INSPECTOR_ALLOWED_NAMES = Object.freeze([
  'agy.exe', 'claude.exe', 'cmd.exe', 'codex.exe', 'codewhale.exe', 'conhost.exe', 'electron.exe',
  'git.exe', 'memcore-server.exe', 'memcortex-daemon.exe', 'memtrace.exe',
  'node.exe', 'orbit.exe', 'powershell.exe', 'pwsh.exe',
]);

const ALLOWED_NAMES = new Set(WINDOWS_PROCESS_INSPECTOR_ALLOWED_NAMES);
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_LIFETIME_MS = 10 * 60_000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
const LIVE_TTL_MS = 100;
const DEAD_TTL_MS = 2_000;
const LIST_TTL_MS = 250;
const EMPTY_LIST_TTL_MS = 2_000;

function positiveInteger(value, label) {
  const numeric = Number(value);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) throw new TypeError(`${label} must be a positive integer`);
  return numeric;
}

function validatedName(value, { optional = false } = {}) {
  const name = String(value || '').trim().toLowerCase();
  if (optional && !name) return null;
  if (!ALLOWED_NAMES.has(name)) throw new TypeError('process name is not allowlisted');
  return name;
}

function normalizedMaxResults(value) {
  return Math.min(256, Math.max(1, Number(value) || 64));
}

function inspectionError(code, detail = null) {
  const error = new Error(code);
  error.code = code;
  error.detail = detail;
  return error;
}

/**
 * Child-process-shaped adapter whose PowerShell spawn happens in a worker.
 * The main thread retains framed request correlation and cache ownership, but
 * never pays Windows process-creation setup on the request-serving loop.
 */
export function createWindowsProcessInspectorTransport(helperPath, {
  WorkerImpl = Worker,
} = {}) {
  const transport = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  stdout.setEncoding = () => stdout;
  stderr.setEncoding = () => stderr;
  transport.stdout = stdout;
  transport.stderr = stderr;
  transport.pid = null;
  transport.exitCode = null;
  transport.killed = false;

  let started = false;
  let resolveReady;
  let rejectReady;
  transport.ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  // Most request paths do not await readiness directly. Mark the rejection as
  // observed here while still retaining it for the startup probe below.
  transport.ready.catch(() => {});

  const worker = new WorkerImpl(TRANSPORT_WORKER_URL, {
    // This file-backed worker is a transport implementation detail, not a
    // child copy of Orbit's runtime. Inherited Electron/Node flags are not a
    // supported Worker contract (for example --max-old-space-size is rejected
    // here), so keep its execution environment deliberately flag-free.
    execArgv: [],
  });
  const pendingWrites = new Map();
  let writeSequence = 0;
  let exitEmitted = false;
  let closeEmitted = false;

  const settleWrites = error => {
    for (const callback of pendingWrites.values()) callback(error);
    pendingWrites.clear();
  };
  const emitExit = (code = null, signal = null) => {
    if (exitEmitted) return;
    exitEmitted = true;
    transport.exitCode = code;
    transport.emit('exit', code, signal);
  };
  const emitClose = (code = transport.exitCode, signal = null) => {
    if (closeEmitted) return;
    closeEmitted = true;
    emitExit(code, signal);
    transport.emit('close', code, signal);
  };

  transport.stdin = {
    writable: true,
    write(data, callback = () => {}) {
      const writeId = ++writeSequence;
      pendingWrites.set(writeId, callback);
      try { worker.postMessage({ type: 'write', writeId, data: String(data || '') }); }
      catch (error) {
        pendingWrites.delete(writeId);
        queueMicrotask(() => callback(error));
      }
      return true;
    },
    end() {
      transport.stdin.writable = false;
      try { worker.postMessage({ type: 'end' }); } catch { /* already stopped */ }
    },
  };
  transport.kill = signal => {
    transport.killed = true;
    try { worker.postMessage({ type: 'kill', signal }); } catch { /* task-tree reaper is the fallback */ }
    return true;
  };

  worker.on('message', message => {
    if (message?.type === 'started') {
      transport.pid = Number(message.pid) || null;
      started = true;
      resolveReady();
      return;
    }
    if (message?.type === 'stdout') {
      stdout.emit('data', String(message.chunk || ''));
      return;
    }
    if (message?.type === 'stderr') {
      stderr.emit('data', String(message.chunk || ''));
      return;
    }
    if (message?.type === 'write-result') {
      const callback = pendingWrites.get(Number(message.writeId));
      if (!callback) return;
      pendingWrites.delete(Number(message.writeId));
      callback(message.error ? inspectionError('INSPECTOR_WRITE_FAILED', message.error) : null);
      return;
    }
    if (message?.type === 'error') {
      const error = inspectionError('INSPECTOR_HELPER_ERROR', message.code || message.detail || null);
      if (!started) rejectReady(error);
      transport.emit('error', error);
      return;
    }
    if (message?.type === 'exit') {
      emitExit(message.code, message.signal);
      return;
    }
    if (message?.type === 'close') {
      if (!started) rejectReady(inspectionError('INSPECTOR_HELPER_CLOSED'));
      emitClose(message.code, message.signal);
    }
  });
  worker.once('error', error => {
    if (!started) rejectReady(error);
    settleWrites(error);
    transport.emit('error', error);
  });
  worker.once('exit', code => {
    if (!started) rejectReady(inspectionError('INSPECTOR_HELPER_EXITED'));
    settleWrites(inspectionError('INSPECTOR_HELPER_EXITED'));
    emitClose(transport.exitCode ?? code, null);
  });
  worker.postMessage({ type: 'start', helperPath });
  return transport;
}

export class WindowsProcessInspectorClient {
  constructor({
    platform = process.platform,
    spawnImpl = spawn,
    helperPath = fileURLToPath(new URL('./windows-process-inspector-helper.ps1', import.meta.url)),
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
    maxLifetimeMs = DEFAULT_MAX_LIFETIME_MS,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    reaper = null,
    transportFactory = createWindowsProcessInspectorTransport,
    now = Date.now,
  } = {}) {
    this.platform = platform;
    this.spawnImpl = spawnImpl;
    this.helperPath = helperPath;
    this.requestTimeoutMs = requestTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.maxLifetimeMs = maxLifetimeMs;
    this.maxResponseBytes = maxResponseBytes;
    this.reaper = reaper;
    this.transportFactory = transportFactory;
    this.now = now;
    this.child = null;
    this.generationId = null;
    this.startPromise = null;
    this.pending = new Map();
    this.stdoutBuffer = '';
    this.stderrTail = '';
    this.writeChain = Promise.resolve();
    this.idleTimer = null;
    this.lifetimeTimer = null;
    this.requestSequence = 0;
    this.cache = new BoundedTtlCache({ maxEntries: 512, now });
    this.metrics = {
      relevantRequests: 0,
      helperSpawnCount: 0,
      helperSetupBlockedMs: 0,
      helperQueriesServed: 0,
      helperRestarts: 0,
      helperTimeouts: 0,
      helperDeaths: 0,
      malformedResponses: 0,
      oversizedResponses: 0,
      staleGenerationResponses: 0,
    };
    this.hasStartedGeneration = false;
  }

  _assertWindows() {
    if (this.platform !== 'win32') throw inspectionError('WINDOWS_PROCESS_INSPECTOR_UNAVAILABLE');
  }

  /**
   * Start the transport without issuing an inspection. Startup calls this so
   * an unusable Worker is reported once at boot instead of surfacing later as
   * scattered query failures.
   */
  async start() {
    await this._ensureStarted();
    this._scheduleIdleShutdown();
    return this.snapshotMetrics();
  }

  async _ensureStarted() {
    this._assertWindows();
    if (this.child && this.child.exitCode == null && this.child.killed !== true) return this.child;
    if (this.startPromise) return this.startPromise;
    this.startPromise = Promise.resolve().then(async () => {
      const generationId = randomUUID();
      const setupStarted = performance.now();
      const child = this.spawnImpl === spawn
        ? this.transportFactory(this.helperPath)
        : this.spawnImpl('powershell.exe', [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
          '-File', this.helperPath,
        ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      this.metrics.helperSetupBlockedMs += Math.max(0, performance.now() - setupStarted);
      this.metrics.helperSpawnCount += 1;
      if (this.hasStartedGeneration) this.metrics.helperRestarts += 1;
      this.hasStartedGeneration = true;
      this.child = child;
      this.generationId = generationId;
      this.stdoutBuffer = '';
      this.stderrTail = '';
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', chunk => this._onStdout(generationId, chunk));
      child.stderr?.on('data', chunk => {
        this.stderrTail = `${this.stderrTail}${String(chunk || '')}`.slice(-8192);
      });
      child.once?.('error', error => this._generationFailed(generationId, inspectionError('INSPECTOR_HELPER_ERROR', error?.code || null)));
      child.once?.('exit', () => this._generationFailed(generationId, inspectionError('INSPECTOR_HELPER_EXITED')));
      child.once?.('close', () => this._generationFailed(generationId, inspectionError('INSPECTOR_HELPER_CLOSED')));
      if (child.ready) {
        try {
          await child.ready;
        } catch (error) {
          this._generationFailed(generationId, inspectionError('INSPECTOR_TRANSPORT_START_FAILED', error?.code || error?.message || null));
          throw error;
        }
      }
      this.lifetimeTimer = setTimeout(() => {
        void this._terminateGeneration(generationId, inspectionError('INSPECTOR_MAX_LIFETIME'));
      }, Math.max(1, Number(this.maxLifetimeMs) || DEFAULT_MAX_LIFETIME_MS));
      this.lifetimeTimer.unref?.();
      return child;
    }).finally(() => { this.startPromise = null; });
    return this.startPromise;
  }

  _onStdout(generationId, chunk) {
    if (generationId !== this.generationId) {
      this.metrics.staleGenerationResponses += 1;
      return;
    }
    this.stdoutBuffer += String(chunk || '');
    if (Buffer.byteLength(this.stdoutBuffer, 'utf8') > this.maxResponseBytes) {
      this.metrics.oversizedResponses += 1;
      void this._terminateGeneration(generationId, inspectionError('INSPECTOR_RESPONSE_TOO_LARGE'));
      return;
    }
    let newline;
    while ((newline = this.stdoutBuffer.indexOf('\n')) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      if (Buffer.byteLength(line, 'utf8') > this.maxResponseBytes) {
        this.metrics.oversizedResponses += 1;
        void this._terminateGeneration(generationId, inspectionError('INSPECTOR_RESPONSE_TOO_LARGE'));
        return;
      }
      let response;
      try { response = JSON.parse(line); } catch (parseError) {
        this.metrics.malformedResponses += 1;
        // Counting malformed responses without keeping one makes this failure
        // undiagnosable: the helper is spawned -NoLogo -NoProfile
        // -NonInteractive, so anything non-JSON on its stdout is itself the
        // finding. Carry the parser's own position plus a window around it —
        // a truncated head shows only that the line STARTS valid, which is
        // exactly the part that is never the problem.
        const at = Number(String(parseError?.message || '').match(/position (\d+)/)?.[1] ?? -1);
        const window = at >= 0
          ? line.slice(Math.max(0, at - 60), at + 60)
          : line.slice(0, 120);
        void this._terminateGeneration(generationId, inspectionError(
          'INSPECTOR_MALFORMED_RESPONSE',
          `len=${line.length} at=${at} ${String(parseError?.message || '').slice(0, 60)} near=${JSON.stringify(window)}`,
        ));
        return;
      }
      if (response?.generationId !== generationId) {
        this.metrics.staleGenerationResponses += 1;
        continue;
      }
      const request = this.pending.get(String(response?.requestId || ''));
      if (!request || request.generationId !== generationId) continue;
      this.pending.delete(request.requestId);
      clearTimeout(request.timer);
      if (response.ok === true) {
        this.metrics.helperQueriesServed += 1;
        request.resolve(response.result ?? null);
      } else {
        request.reject(inspectionError('INSPECTOR_QUERY_FAILED'));
      }
      this._scheduleIdleShutdown();
    }
  }

  _scheduleIdleShutdown() {
    if (this.pending.size > 0 || !this.child) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const generationId = this.generationId;
    this.idleTimer = setTimeout(() => {
      void this._terminateGeneration(generationId, inspectionError('INSPECTOR_IDLE_SHUTDOWN'), { rejectPending: false });
    }, Math.max(1, Number(this.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS));
    this.idleTimer.unref?.();
  }

  _rejectGeneration(generationId, error) {
    for (const request of this.pending.values()) {
      if (request.generationId !== generationId) continue;
      clearTimeout(request.timer);
      this.pending.delete(request.requestId);
      request.reject(error);
    }
  }

  _generationFailed(generationId, error) {
    if (generationId !== this.generationId) return;
    this.metrics.helperDeaths += 1;
    this.cache.clear();
    this._rejectGeneration(generationId, error);
    this._clearGeneration(generationId);
  }

  _clearGeneration(generationId) {
    if (generationId !== this.generationId) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.lifetimeTimer) clearTimeout(this.lifetimeTimer);
    this.idleTimer = null;
    this.lifetimeTimer = null;
    this.child = null;
    this.generationId = null;
    this.stdoutBuffer = '';
    this.stderrTail = '';
  }

  async _reapChild(child) {
    if (!child) return true;
    if (typeof this.reaper === 'function') {
      return (await this.reaper(child)) !== false;
    }
    try { child.stdin?.end?.(); } catch { /* best effort */ }
    try { child.kill?.(); } catch { /* best effort */ }
    if (this.platform === 'win32' && Number.isSafeInteger(Number(child.pid)) && Number(child.pid) > 0) {
      return new Promise(resolve => {
        let settled = false;
        const finish = (verified = false) => { if (!settled) { settled = true; resolve(verified); } };
        if (child.exitCode != null) return finish(true);
        child.once?.('exit', () => finish(true));
        child.once?.('close', () => finish(true));
        if (this.spawnImpl === spawn) {
          void runGitTaskInWorker(process.cwd(), 'reap-process-tree', { pid: Number(child.pid), label: 'windows-process-inspector-reap' }, {
            timeout: 5_000,
            label: 'windows-process-inspector-reap',
            lane: 'recovery',
          }).then(
            result => finish(result?.status === 0 || child.exitCode != null),
            () => finish(child.exitCode != null),
          );
        } else {
          auditKill('windows-process-inspector-taskkill', child.pid);
          const killer = this.spawnImpl('taskkill.exe', ['/F', '/T', '/PID', String(child.pid)], {
            windowsHide: true, stdio: 'ignore',
          });
          killer.once?.('exit', code => finish(code === 0 || child.exitCode != null));
          killer.once?.('error', () => finish(child.exitCode != null));
        }
        const timer = setTimeout(() => finish(child.exitCode != null), 500);
        timer.unref?.();
      });
    }
    return child.exitCode != null || child.killed === true;
  }

  async _terminateGeneration(generationId, error, { rejectPending = true } = {}) {
    if (generationId !== this.generationId) return;
    const child = this.child;
    this.cache.clear();
    if (rejectPending) this._rejectGeneration(generationId, error);
    this._clearGeneration(generationId);
    return this._reapChild(child);
  }

  async request(operation, argumentsValue, { timeoutMs = this.requestTimeoutMs } = {}) {
    if (!Object.values(WINDOWS_PROCESS_INSPECTOR_OPERATIONS).includes(operation)) {
      throw new TypeError('unsupported process inspector operation');
    }
    const child = await this._ensureStarted();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const generationId = this.generationId;
    const requestId = `${generationId}:${++this.requestSequence}`;
    const boundedTimeout = Math.max(1, Number(timeoutMs) || DEFAULT_REQUEST_TIMEOUT_MS);
    const payload = JSON.stringify({
      requestId,
      generationId,
      operation,
      arguments: argumentsValue,
      deadlineMs: Number(this.now()) + boundedTimeout,
    });
    if (Buffer.byteLength(payload, 'utf8') > 16_384) throw inspectionError('INSPECTOR_REQUEST_TOO_LARGE');
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.metrics.helperTimeouts += 1;
        void this._terminateGeneration(generationId, inspectionError('INSPECTOR_REQUEST_TIMEOUT'));
      }, boundedTimeout);
      timer.unref?.();
      this.pending.set(requestId, { requestId, generationId, resolve, reject, timer });
    });
    this.writeChain = this.writeChain.then(() => new Promise((resolve, reject) => {
      if (generationId !== this.generationId || child !== this.child) return reject(inspectionError('INSPECTOR_GENERATION_REPLACED'));
      child.stdin.write(`${payload}\n`, error => error ? reject(error) : resolve());
    })).catch(error => {
      void this._terminateGeneration(generationId, inspectionError('INSPECTOR_WRITE_FAILED', error?.code || null));
    });
    return result;
  }

  async getProcessIdentity(pid, { timeoutMs, cache = true } = {}) {
    const numeric = positiveInteger(pid, 'pid');
    this.metrics.relevantRequests += 1;
    const load = () => this.request(WINDOWS_PROCESS_INSPECTOR_OPERATIONS.GET_PROCESS_IDENTITY, { pid: numeric }, { timeoutMs });
    if (!cache) return load();
    return this.cache.getOrLoad(`identity:${numeric}`, load, {
      ttlForValue: value => value ? LIVE_TTL_MS : DEAD_TTL_MS,
    });
  }

  async findProcessesByName(name, { timeoutMs, maxResults = 64, cache = true } = {}) {
    const normalized = validatedName(name);
    const cap = normalizedMaxResults(maxResults);
    this.metrics.relevantRequests += 1;
    const load = () => this.request(WINDOWS_PROCESS_INSPECTOR_OPERATIONS.FIND_PROCESSES_BY_NAME, {
      name: normalized,
      maxResults: cap,
    }, { timeoutMs }).then(value => Array.isArray(value) ? value : value ? [value] : []);
    if (!cache) return load();
    return this.cache.getOrLoad(`name:${normalized}:${cap}`, load, {
      ttlForValue: value => Array.isArray(value) && value.length > 0 ? LIST_TTL_MS : EMPTY_LIST_TTL_MS,
    });
  }

  async getDescendants(rootPid, { name = null, timeoutMs, maxResults = 64, cache = true } = {}) {
    const numeric = positiveInteger(rootPid, 'rootPid');
    const normalized = validatedName(name, { optional: true });
    const cap = normalizedMaxResults(maxResults);
    this.metrics.relevantRequests += 1;
    const load = () => this.request(WINDOWS_PROCESS_INSPECTOR_OPERATIONS.GET_DESCENDANTS, {
      rootPid: numeric,
      name: normalized,
      maxResults: cap,
    }, { timeoutMs }).then(value => Array.isArray(value) ? value : value ? [value] : []);
    if (!cache) return load();
    return this.cache.getOrLoad(`descendants:${numeric}:${normalized || '*'}:${cap}`, load, {
      ttlForValue: value => Array.isArray(value) && value.length > 0 ? LIVE_TTL_MS : EMPTY_LIST_TTL_MS,
    });
  }

  invalidatePid(pid) {
    const numeric = Number(pid);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) return;
    // Name and descendant results may also contain this PID. Clear the bounded
    // process cache conservatively; process sets are small and correctness wins.
    this.cache.clear();
  }

  invalidateAll() {
    this.cache.clear();
  }

  async shutdown({ timeoutMs = 750 } = {}) {
    const generationId = this.generationId;
    if (!generationId) return { stopped: true, hadHelper: false };
    const shutdown = this._terminateGeneration(generationId, inspectionError('INSPECTOR_SHUTDOWN'));
    const verified = await Promise.race([
      shutdown,
      new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), Math.max(1, Number(timeoutMs) || 750));
        timer.unref?.();
      }),
    ]);
    return { stopped: verified === true, hadHelper: true };
  }

  emergencyShutdown() {
    const child = this.child;
    const generationId = this.generationId;
    if (!child || !generationId) return;
    this._rejectGeneration(generationId, inspectionError('INSPECTOR_SHUTDOWN'));
    this._clearGeneration(generationId);
    try { child.kill?.(); } catch { /* process exit fallback */ }
  }

  snapshotMetrics() {
    const cacheMetrics = this.cache.snapshotMetrics();
    return {
      ...this.metrics,
      helperSetupBlockedMs: Math.round(this.metrics.helperSetupBlockedMs * 10) / 10,
      cacheHits: cacheMetrics.hits,
      cacheMisses: cacheMetrics.misses,
      cacheLoads: cacheMetrics.loads,
      pendingRequests: this.pending.size,
      helperActive: !!this.child,
    };
  }

  resetMetrics() {
    for (const key of Object.keys(this.metrics)) this.metrics[key] = 0;
    this.cache.resetMetrics();
  }
}

const singleton = new WindowsProcessInspectorClient();
let exitHookInstalled = false;

function ensureExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => singleton.emergencyShutdown());
}

export async function getWindowsProcessIdentity(pid, options = {}) {
  ensureExitHook();
  return singleton.getProcessIdentity(pid, options);
}

export async function startWindowsProcessInspector() {
  ensureExitHook();
  return singleton.start();
}

export async function findWindowsProcessesByName(name, options = {}) {
  ensureExitHook();
  return singleton.findProcessesByName(name, options);
}

export async function getWindowsProcessDescendants(rootPid, options = {}) {
  ensureExitHook();
  return singleton.getDescendants(rootPid, options);
}

export function invalidateWindowsProcessInspection(pid) {
  singleton.invalidatePid(pid);
}

export function invalidateAllWindowsProcessInspection() {
  singleton.invalidateAll();
}

export function getWindowsProcessInspectorMetrics() {
  return singleton.snapshotMetrics();
}

export function resetWindowsProcessInspectorMetrics() {
  singleton.resetMetrics();
}

export function shutdownWindowsProcessInspector(options = {}) {
  return singleton.shutdown(options);
}

export function emergencyShutdownWindowsProcessInspector() {
  singleton.emergencyShutdown();
}
