// Central admission control for every Memtrace child process Orbit spawns for
// itself: `memtrace mcp` stdio clients and one-shot `memtrace` CLI calls.
//
// Why this exists: the owner-routed freshness catch-up path used to spawn one
// `memtrace mcp` client per repository per reconcile cycle, with no concurrency
// bound. While Memtrace 1.1.6-1.1.8 shipped a broken MCP handshake every spawn
// failed fast, so the cost was invisible. Once 1.1.11 fixed the handshake the
// same design attached ~23 clients in 17 seconds against a single daemon.
//
// The cap is a hard invariant enforced HERE, at the single place children are
// admitted, so no future caller can reintroduce an unbounded fan-out. The
// daemon Orbit supervises is deliberately NOT governed: it is long-lived
// infrastructure, not a transient self-spawned client.

import { execFile } from './managed-child-process.js';
import { auditKill, killProcessTree } from './pid-utils.js';

export const MEMTRACE_CHILD_CAP = 2;

export const MEMTRACE_CHILD_LANES = Object.freeze({
  CATCH_UP: 'catch-up',
  REGISTRATION: 'registration',
  CORTEX: 'cortex',
  STATUS: 'status',
});

// One child per lane, at most MEMTRACE_CHILD_CAP overall. `evictable` lanes
// carry work that can be dropped and retried cheaply, so a blocked structural
// lane may reclaim their slot instead of queueing behind them.
const LANE_POLICY = Object.freeze({
  [MEMTRACE_CHILD_LANES.CATCH_UP]: Object.freeze({
    maxConcurrent: 1, waitMs: 120_000, timeoutMs: 900_000, evictable: false, priority: 40,
  }),
  [MEMTRACE_CHILD_LANES.REGISTRATION]: Object.freeze({
    maxConcurrent: 1, waitMs: 120_000, timeoutMs: 300_000, evictable: false, priority: 30,
  }),
  [MEMTRACE_CHILD_LANES.CORTEX]: Object.freeze({
    maxConcurrent: 1, waitMs: 5_000, timeoutMs: 0, evictable: true, priority: 20,
  }),
  [MEMTRACE_CHILD_LANES.STATUS]: Object.freeze({
    maxConcurrent: 1, waitMs: 0, timeoutMs: 30_000, evictable: true, priority: 10,
  }),
});

export function memtraceChildLanePolicy(lane) {
  return LANE_POLICY[lane] || LANE_POLICY[MEMTRACE_CHILD_LANES.STATUS];
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

export function memtraceChildBusyError(message) {
  return codedError('MEMTRACE_CHILD_BUSY', message);
}

export function memtraceChildTimeoutError(message) {
  return codedError('MEMTRACE_CHILD_TIMEOUT', message);
}

export function memtraceChildKilledError(message) {
  return codedError('MEMTRACE_CHILD_KILLED', message);
}

/** Signal-0 liveness. Never shells out, so it is safe on a hot path. */
export function isMemtraceChildAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function defaultKillTree(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || n === process.pid) return Promise.resolve(false);
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      auditKill('memtrace-governor-taskkill', n);
      execFile('taskkill', ['/PID', String(n), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => {
        resolve(!isMemtraceChildAlive(n));
      });
    });
  }
  try { process.kill(-n, 'SIGKILL'); } catch { /* no process group */ }
  try { process.kill(n, 'SIGKILL'); } catch { /* already dead */ }
  return Promise.resolve(!isMemtraceChildAlive(n));
}

let _leaseSeq = 0;

export class MemtraceChildGovernor {
  constructor({
    cap = MEMTRACE_CHILD_CAP,
    killTree = defaultKillTree,
    killTreeSync = killProcessTree,
    isAlive = isMemtraceChildAlive,
    now = () => Date.now(),
    log = () => {},
    hookProcessExit = true,
  } = {}) {
    this.cap = Math.max(1, Number(cap) || MEMTRACE_CHILD_CAP);
    this._killTree = killTree;
    this._killTreeSync = killTreeSync;
    this._isAlive = isAlive;
    this._now = now;
    this._log = log;
    this._leases = new Map();
    this._waiters = [];
    this._generation = null;
    this._hookProcessExit = hookProcessExit;
    this._exitHooked = false;
    this.killedChildren = 0;
  }

  get activeCount() {
    return this._leases.size;
  }

  get waitingCount() {
    return this._waiters.length;
  }

  snapshot() {
    return {
      cap: this.cap,
      generation: this._generation,
      active: [...this._leases.values()].map(lease => ({
        id: lease.id,
        lane: lease.lane,
        label: lease.label,
        startedAt: lease.startedAt,
        timeoutMs: lease.timeoutMs,
        pids: this._pidsOf(lease.handles),
      })),
      waiting: this._waiters.map(waiter => ({ lane: waiter.lane, label: waiter.opts?.label || waiter.lane })),
      killedChildren: this.killedChildren,
    };
  }

  /**
   * Record the identity of the Memtrace daemon these children attach to. A
   * changed value means the owner restarted, so every tracked child is stale
   * and is force-killed rather than left attached to a dead generation.
   */
  setGeneration(value, reason = 'generation-change') {
    const next = value === null || value === undefined ? null : String(value);
    if (this._generation === next) return false;
    const previous = this._generation;
    this._generation = next;
    if (previous !== null) void this.killAll(`${reason} (${previous} -> ${next})`);
    return true;
  }

  acquire(lane, opts = {}) {
    const policy = memtraceChildLanePolicy(lane);
    const waitMs = Number.isFinite(Number(opts.waitMs)) ? Math.max(0, Number(opts.waitMs)) : policy.waitMs;
    return new Promise((resolve, reject) => {
      const waiter = { lane, policy, opts, resolve, reject, timer: null, queuedAt: this._now() };
      this._waiters.push(waiter);
      this._pump();
      if (!this._waiters.includes(waiter)) return;
      if (waitMs <= 0) {
        this._dropWaiter(waiter);
        reject(memtraceChildBusyError(`Memtrace child slot for ${lane} is busy (cap ${this.cap}).`));
        return;
      }
      waiter.timer = setTimeout(() => {
        this._dropWaiter(waiter);
        reject(memtraceChildBusyError(`Timed out after ${waitMs}ms waiting for a Memtrace child slot for ${lane} (cap ${this.cap}).`));
      }, waitMs);
      waiter.timer.unref?.();
    });
  }

  /** Acquire, run, and guarantee release + kill on every exit path. */
  async run(lane, opts, fn) {
    const lease = await this.acquire(lane, opts);
    try {
      return await Promise.race([Promise.resolve().then(() => fn(lease)), lease.expired]);
    } finally {
      await this.release(lease, 'run-complete');
    }
  }

  release(lease, reason = 'release') {
    if (!lease) return Promise.resolve();
    const tracked = this._leases.has(lease.id);
    this._leases.delete(lease.id);
    if (lease.timer) {
      clearTimeout(lease.timer);
      lease.timer = null;
    }
    lease.settled = true;
    lease.releaseReason = reason;
    const handles = [...lease.handles];
    lease.handles.clear();
    if (tracked) this._pump();
    return this._killHandles(handles, lease, reason);
  }

  killAll(reason = 'kill-all') {
    const leases = [...this._leases.values()];
    for (const waiter of this._waiters.splice(0, this._waiters.length)) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(memtraceChildKilledError(`Memtrace child admission cancelled: ${reason}.`));
    }
    return Promise.all(leases.map((lease) => {
      lease.rejectExpired?.(memtraceChildKilledError(`Memtrace child killed: ${reason}.`));
      return this.release(lease, reason);
    }));
  }

  /** Best-effort synchronous teardown for process exit, where async work cannot run. */
  killAllSync(reason = 'process-exit') {
    for (const lease of [...this._leases.values()]) {
      const pids = this._pidsOf(lease.handles);
      this._leases.delete(lease.id);
      if (lease.timer) clearTimeout(lease.timer);
      lease.settled = true;
      lease.handles.clear();
      for (const pid of pids) {
        if (!this._isAlive(pid)) continue;
        this.killedChildren += 1;
        try { this._killTreeSync(pid, { timeoutMs: 2_000 }); } catch { /* exiting anyway */ }
      }
    }
    if (reason) this._safeLog(`[memtrace] child governor teardown (${reason})`);
  }

  // -- internals ---------------------------------------------------------

  _safeLog(message) {
    try { this._log(message); } catch { /* logging is diagnostic only */ }
  }

  _dropWaiter(waiter) {
    const index = this._waiters.indexOf(waiter);
    if (index >= 0) this._waiters.splice(index, 1);
    if (waiter.timer) {
      clearTimeout(waiter.timer);
      waiter.timer = null;
    }
  }

  _laneActive(lane) {
    let count = 0;
    for (const lease of this._leases.values()) if (lease.lane === lane) count += 1;
    return count;
  }

  _pump() {
    for (let i = 0; i < this._waiters.length;) {
      const waiter = this._waiters[i];
      if (this._laneActive(waiter.lane) >= waiter.policy.maxConcurrent) { i += 1; continue; }
      if (this._leases.size >= this.cap && !this._evictFor(waiter)) { i += 1; continue; }
      this._waiters.splice(i, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(this._createLease(waiter.lane, waiter.policy, waiter.opts));
    }
  }

  _evictFor(waiter) {
    let victim = null;
    for (const lease of this._leases.values()) {
      if (!lease.evictable || lease.lane === waiter.lane) continue;
      if (lease.priority >= waiter.policy.priority) continue;
      if (!victim || lease.priority < victim.priority || lease.startedAt < victim.startedAt) victim = lease;
    }
    if (!victim) return false;
    this._safeLog(`[memtrace] evicting ${victim.lane} child to admit ${waiter.lane} (cap ${this.cap})`);
    victim.rejectExpired?.(memtraceChildKilledError(`Memtrace ${victim.lane} child evicted for ${waiter.lane}.`));
    void this.release(victim, `evicted-for-${waiter.lane}`);
    return this._leases.size < this.cap;
  }

  _createLease(lane, policy, opts = {}) {
    const id = `mtc-${++_leaseSeq}`;
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) ? Math.max(0, Number(opts.timeoutMs)) : policy.timeoutMs;
    const lease = {
      id,
      lane,
      label: opts.label || lane,
      priority: policy.priority,
      evictable: opts.evictable === undefined ? policy.evictable : !!opts.evictable,
      startedAt: this._now(),
      timeoutMs,
      generation: this._generation,
      handles: new Set(),
      settled: false,
      timedOut: false,
      releaseReason: null,
      timer: null,
    };
    lease.expired = new Promise((_resolve, reject) => { lease.rejectExpired = reject; });
    lease.expired.catch(() => {});
    lease.track = handle => this._track(lease, handle);
    lease.release = (reason = 'release') => this.release(lease, reason);
    lease.isActive = () => this._leases.has(lease.id);
    if (timeoutMs > 0) {
      lease.timer = setTimeout(() => this._expire(lease), timeoutMs);
      lease.timer.unref?.();
    }
    this._leases.set(id, lease);
    this._installExitHook();
    return lease;
  }

  _expire(lease) {
    if (!this._leases.has(lease.id)) return;
    lease.timedOut = true;
    this._safeLog(`[memtrace] ${lease.lane} child exceeded its ${lease.timeoutMs}ms budget; force-killing`);
    lease.rejectExpired?.(memtraceChildTimeoutError(`Memtrace ${lease.lane} child exceeded its ${lease.timeoutMs}ms budget.`));
    void this.release(lease, 'timeout');
  }

  _track(lease, handle) {
    if (handle === null || handle === undefined) return lease;
    // A child spawned after the lease settled must never survive the settle.
    if (lease.settled) {
      void this._killHandles([handle], lease, 'late-track');
      return lease;
    }
    lease.handles.add(handle);
    return lease;
  }

  _pidsOf(handles) {
    const pids = new Set();
    for (const handle of handles) {
      const raw = handle && typeof handle === 'object' ? handle.pid : handle;
      const pid = Number(raw);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) pids.add(pid);
    }
    return [...pids];
  }

  async _killHandles(handles, lease, reason) {
    const pids = this._pidsOf(handles);
    if (!pids.length) return;
    for (const pid of pids) {
      if (!this._isAlive(pid)) continue;
      this.killedChildren += 1;
      this._safeLog(`[memtrace] force-killing ${lease.lane} child pid=${pid} (${reason})`);
      try {
        await this._killTree(pid);
      } catch (error) {
        this._safeLog(`[memtrace] force-kill failed for pid=${pid}: ${error?.message || error}`);
      }
    }
  }

  _installExitHook() {
    if (this._exitHooked || !this._hookProcessExit) return;
    this._exitHooked = true;
    try {
      process.once('exit', () => this.killAllSync('process-exit'));
    } catch { /* non-Node host */ }
  }
}

export const memtraceChildGovernor = new MemtraceChildGovernor();
