import { performance } from 'node:perf_hooks';

import { runWithBootIoContext } from './boot-io-context.js';

export const BOOT_PAINT_BASELINE_MS = 21_900;
export const BOOT_READINESS_CAP_MS = 60_000;
export const BOOT_HEADLESS_CAP_MS = 10_000;
export const BOOT_RESPAWN_CAP_MS = 20_000;
export const BOOT_RELEASE_IO_CONCURRENCY = 2;
export const BOOT_RELEASE_TASK_CONCURRENCY = 3;

const noop = () => {};
const timeoutError = (label, timeoutMs) => {
  const error = new Error(`${label} timed out after ${timeoutMs}ms`);
  error.code = 'ETIMEDOUT';
  return error;
};
const abortedError = (label) => {
  const error = new Error(`${label} aborted before boot I/O admission`);
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
};

export class BootReadinessGate {
  constructor({
    bootId,
    headless = false,
    log = noop,
    now = () => performance.now(),
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    capMs = BOOT_READINESS_CAP_MS,
    headlessCapMs = BOOT_HEADLESS_CAP_MS,
    respawn = false,
    respawnCapMs = BOOT_RESPAWN_CAP_MS,
    taskConcurrency = BOOT_RELEASE_TASK_CONCURRENCY,
    ioConcurrency = BOOT_RELEASE_IO_CONCURRENCY,
    taskTimeoutMs = 5 * 60_000,
  } = {}) {
    if (!bootId) throw new Error('boot readiness gate requires a boot ID');
    this.bootId = String(bootId);
    this.headless = headless === true;
    this.respawn = !this.headless && respawn === true;
    this.log = typeof log === 'function' ? log : noop;
    this.now = now;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.epoch = now();
    this.capMs = Math.max(0, Number(this.headless ? headlessCapMs : capMs) || 0);
    this.respawnCapMs = Math.max(0, Number(respawnCapMs) || 0);
    this.navigationStarted = false;
    this.taskConcurrency = Math.max(1, Number(taskConcurrency) || 1);
    this.ioConcurrency = Math.max(1, Number(ioConcurrency) || 1);
    this.taskTimeoutMs = Math.max(1, Number(taskTimeoutMs) || 1);
    this.opened = false;
    this.openTrigger = null;
    // Opening the recovery/pickup barrier is not evidence of a painted window.
    // Keep maintenance admission in this same authority, with no second cap.
    this.maintenanceReady = false;
    this.paintResult = null;
    this.pendingByName = new Map();
    this.taskQueue = [];
    this.activeTasks = 0;
    this.activeTaskNames = new Set();
    this.ioQueue = [];
    this.activeIo = 0;
    this.idleWaiters = [];
    this.openPromise = new Promise(resolve => { this.resolveOpen = resolve; });
    this.paintPromise = new Promise(resolve => { this.resolvePaint = resolve; });
    this.maintenancePromise = new Promise(resolve => { this.resolveMaintenance = resolve; });

    this.capTimer = null;
    if (this.headless) this._armCap('headless');
    else if (this.respawn) this._armCap('respawn-cap', this.respawnCapMs);
    else this._armCap('cap');
  }

  elapsed() {
    if (this.epoch === null) return 0;
    return Math.max(0, Math.round(this.now() - this.epoch));
  }

  whenOpen() {
    return this.openPromise;
  }

  whenPainted() {
    return this.paintPromise;
  }

  whenMaintenanceReady() {
    return this.maintenancePromise;
  }

  _releaseMaintenance(trigger) {
    this.maintenanceReady = true;
    this.resolveMaintenance({ trigger, elapsedMs: this.elapsed(), bootId: this.bootId });
    this._scheduleDrain();
  }

  beginPrimaryNavigation({ bootId, primary = false, navigationId = null } = {}) {
    if (
      this.headless
      || this.paintResult
      || String(bootId || '') !== this.bootId
      || primary !== true
      || !String(navigationId || '').trim()
    ) {
      return false;
    }
    if (this.navigationId === String(navigationId)) return false;
    this.navigationStarted = true;
    this.navigationId = String(navigationId);
    this.maintenanceReady = false;
    if (this.respawn && !this.opened) {
      this.epoch = this.now();
      this._armCap('cap');
    }
    return true;
  }

  signalPaint({ bootId, primary = false, reload = false, navigationId = null } = {}) {
    if (
      this.paintResult
      || !this.navigationStarted
      || this.epoch === null
      || String(bootId || '') !== this.bootId
      || primary !== true
      || reload === true
      || String(navigationId || '') !== this.navigationId
    ) return false;
    this.paintResult = { trigger: 'paint-signal', bootId: this.bootId, navigationId, elapsedMs: this.elapsed() };
    this.log(`[boot-readiness] dashboard-painted ${JSON.stringify(this.paintResult)}`);
    this.resolvePaint(this.paintResult);
    this._releaseMaintenance('paint-signal');
    this.open('paint-signal');
    this._scheduleDrain();
    return true;
  }

  signalReadyToShow({ bootId, primary = false, profiledAfterAssetFetch = false } = {}) {
    if (!this.navigationStarted || this.epoch === null || String(bootId || '') !== this.bootId || primary !== true || profiledAfterAssetFetch !== true) return false;
    return this.signalPaint({ bootId, primary, navigationId: this.navigationId });
  }

  signalNavigationFailed({ bootId, primary = false, navigationId } = {}) {
    if (String(bootId || '') !== this.bootId || primary !== true || this.paintResult
      || !this.navigationStarted || String(navigationId || '') !== this.navigationId) return false;
    // The desktop's existing bounded retry policy has abandoned this document.
    // Self-repair can progress without claiming a usable dashboard.
    this._releaseMaintenance('navigation-failed');
    this.open('navigation-failed');
    this._scheduleDrain();
    return true;
  }

  status() {
    if (this.opened) return !this.maintenanceReady ? 'recovery-open-awaiting-paint'
      : this.openTrigger === 'respawn-cap' ? 'failed-open-respawn' : 'open';
    return this.respawn && !this.navigationStarted ? 'waiting-respawn-cap' : 'waiting-navigation';
  }

  _armCap(trigger, timeoutMs = this.capMs) {
    if (this.capTimer) this.clearTimeoutFn(this.capTimer);
    this.capTimer = this.setTimeoutFn(() => this.open(trigger), timeoutMs);
    this.capTimer?.unref?.();
  }

  observeDidFinishLoad(details = {}) {
    this.log(`[boot-readiness] diagnostic ${JSON.stringify({
      bootId: this.bootId,
      trigger: 'did-finish-load',
      elapsedMs: this.elapsed(),
      ...details,
    })}`);
    return false;
  }

  open(trigger) {
    if (this.opened) return false;
    this.opened = true;
    this.openTrigger = trigger;
    if (this.headless || trigger === 'respawn-cap') this._releaseMaintenance(trigger);
    if (this.capTimer) this.clearTimeoutFn(this.capTimer);
    this.capTimer = null;
    const elapsedMs = this.elapsed();
    this.log(`[boot-readiness] gate-open ${JSON.stringify({
      trigger,
      elapsedMs,
      bootId: this.bootId,
    })}`);
    this.resolveOpen({ trigger, elapsedMs, bootId: this.bootId });
    for (const request of this.pendingByName.values()) this.taskQueue.push(request);
    this.pendingByName.clear();
    this._scheduleDrain();
    return true;
  }

  request(name, task, { coalesce = true, timeoutMs = this.taskTimeoutMs } = {}) {
    if (!name || typeof name !== 'string') return Promise.reject(new Error('boot task name is required'));
    if (typeof task !== 'function') return Promise.reject(new Error(`boot task '${name}' requires a function`));
    if (coalesce && (this.pendingByName.has(name) || this.activeTaskNames.has(name) || this.taskQueue.some(item => item.name === name))) {
      return Promise.resolve({ skipped: true, coalesced: true, name });
    }
    const request = {
      name,
      task,
      timeoutMs: Math.max(1, Number(timeoutMs) || this.taskTimeoutMs),
      queuedAtMs: this.elapsed(),
    };
    request.promise = new Promise((resolve, reject) => {
      request.resolve = resolve;
      request.reject = reject;
    });
    if (this.opened) {
      this.taskQueue.push(request);
      this._scheduleDrain();
    } else {
      this.pendingByName.set(name, request);
    }
    return request.promise;
  }

  runOperation(name, operation, { signal = null } = {}) {
    if (typeof operation !== 'function') return Promise.reject(new Error(`boot I/O operation '${name}' requires a function`));
    if (signal?.aborted) return Promise.reject(abortedError(name));
    return new Promise((resolve, reject) => {
      const item = {
        name: String(name || 'unnamed'),
        operation,
        resolve,
        reject,
        signal,
        started: false,
        settled: false,
        abortQueued: null,
      };
      item.abortQueued = () => {
        if (item.started || item.settled) return;
        const index = this.ioQueue.indexOf(item);
        if (index >= 0) this.ioQueue.splice(index, 1);
        item.settled = true;
        reject(abortedError(item.name));
        this._drainIo();
        this._resolveIdle();
      };
      signal?.addEventListener?.('abort', item.abortQueued, { once: true });
      this.ioQueue.push(item);
      this._drainIo();
    });
  }

  whenIdle() {
    if (this._isIdle()) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  _scheduleDrain() {
    queueMicrotask(() => this._drainTasks());
  }

  _drainTasks() {
    while (this.opened && this.maintenanceReady && this.activeTasks < this.taskConcurrency && this.taskQueue.length > 0) {
      const request = this.taskQueue.shift();
      this.activeTasks += 1;
      this.activeTaskNames.add(request.name);
      void this._runTask(request);
    }
    this._resolveIdle();
  }

  async _runTask(request) {
    const startedAtMs = this.elapsed();
    const trigger = this.openTrigger;
    this.log(`[boot-readiness] task-start ${JSON.stringify({
      bootId: this.bootId,
      task: request.name,
      trigger,
      queuedAtMs: request.queuedAtMs,
      startedAtMs,
    })}`);
    const controller = new AbortController();
    let timer = null;
    let outcome = 'ok';
    try {
      const runScopedOperation = (name, operation) => this.runOperation(name, operation, {
        signal: controller.signal,
      });
      const work = Promise.resolve().then(() => runWithBootIoContext(
        runScopedOperation,
        () => request.task({
          signal: controller.signal,
          runOperation: runScopedOperation,
          trigger,
        }),
      ));
      work.catch(noop);
      const timeout = new Promise((_, reject) => {
        timer = this.setTimeoutFn(() => {
          controller.abort();
          reject(timeoutError(request.name, request.timeoutMs));
        }, request.timeoutMs);
      });
      const result = await Promise.race([work, timeout]);
      request.resolve(result);
    } catch (error) {
      outcome = error?.code === 'ETIMEDOUT' ? 'timeout' : 'failed';
      request.reject(error);
    } finally {
      if (timer) this.clearTimeoutFn(timer);
      const durationMs = Math.max(0, this.elapsed() - startedAtMs);
      this.log(`[boot-readiness] task-complete ${JSON.stringify({
        bootId: this.bootId,
        task: request.name,
        trigger,
        queuedAtMs: request.queuedAtMs,
        startedAtMs,
        durationMs,
        outcome,
      })}`);
      this.activeTasks -= 1;
      this.activeTaskNames.delete(request.name);
      this._scheduleDrain();
    }
  }

  _drainIo() {
    while (this.activeIo < this.ioConcurrency && this.ioQueue.length > 0) {
      const item = this.ioQueue.shift();
      if (item.settled) continue;
      item.started = true;
      item.signal?.removeEventListener?.('abort', item.abortQueued);
      if (item.signal?.aborted) {
        item.settled = true;
        item.reject(abortedError(item.name));
        continue;
      }
      this.activeIo += 1;
      Promise.resolve()
        .then(item.operation)
        .then(
          value => {
            if (item.settled) return;
            item.settled = true;
            item.resolve(value);
          },
          error => {
            if (item.settled) return;
            item.settled = true;
            item.reject(error);
          },
        )
        .finally(() => {
          this.activeIo -= 1;
          this._drainIo();
          this._resolveIdle();
        });
    }
  }

  _isIdle() {
    return this.opened
      && this.pendingByName.size === 0
      && this.taskQueue.length === 0
      && this.activeTasks === 0
      && this.ioQueue.length === 0
      && this.activeIo === 0;
  }

  _resolveIdle() {
    if (!this._isIdle()) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

export function createBootReadinessGate(options) {
  return new BootReadinessGate(options);
}
