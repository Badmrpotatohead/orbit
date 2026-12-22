const DEFAULT_MAX_RUNTIME_MS = 5 * 60 * 1000;
const DEFAULT_DEGRADED_RECHECK_MS = 1000;
// Anti-starvation ceiling. 'degraded' health must THROTTLE I/O, never block it
// forever: if health stays degraded (or flaps back to degraded every recheck),
// a queued job would otherwise wait indefinitely. Observed in the field:
// completionLog.targetedReconcile deferred 9h straight, so completion
// bookkeeping silently stopped healing. Past this age a job runs regardless.
const DEFAULT_MAX_DEFER_MS = 60 * 1000;
const DEFAULT_LAST_ERROR_MAX_CHARS = 500;
const RECENT_EVENTS_LIMIT = 50;
const DEFAULT_LANE = 'default';
// Anything on the default lane sits in front of dispatch, so its budget is the
// longest a launch may be made to wait. Longer work declares its own lane.
const DEFAULT_LANE_MAX_RUNTIME_MS = 30 * 1000;
export const PROMPT_VERIFICATION_IO_LANE = 'prompt-verification';
// Long-running background maintenance (e.g. orbit.storageRetention: 5-minute,
// non-abortable) must never squat the default lane: lane occupancy is checked
// before admissibility, so one slow maintenance job there serializes every
// governed git read — including launch-critical ones — for its whole runtime.
export const BACKGROUND_MAINTENANCE_IO_LANE = 'background-maintenance';
const RESERVED_LANES = new Set([PROMPT_VERIFICATION_IO_LANE, BACKGROUND_MAINTENANCE_IO_LANE]);

function _noopLog() {}

function _nowIso() {
  return new Date().toISOString();
}

function _sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function _truncate(value, maxChars = DEFAULT_LAST_ERROR_MAX_CHARS) {
  const text = value instanceof Error
    ? (value.stack || value.message || String(value))
    : String(value || '');
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - 3) + '...';
}

function _normalizePriority(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 5;
}

function _normalizeLane(value) {
  const lane = String(value || '').trim();
  return RESERVED_LANES.has(lane) ? lane : DEFAULT_LANE;
}

function _normalizeHeavyOpLabel(value) {
  const label = String(value || '').trim();
  return label || null;
}

export class IoGovernor {
  constructor({
    getHealthSnapshot = () => ({ status: 'ok' }),
    log = _noopLog,
    maxRuntimeMs = DEFAULT_MAX_RUNTIME_MS,
    degradedRecheckMs = DEFAULT_DEGRADED_RECHECK_MS,
    maxDeferMs = DEFAULT_MAX_DEFER_MS,
    lastErrorMaxChars = DEFAULT_LAST_ERROR_MAX_CHARS,
  } = {}) {
    this.getHealthSnapshot = typeof getHealthSnapshot === 'function'
      ? getHealthSnapshot
      : () => ({ status: 'ok' });
    this.log = typeof log === 'function' ? log : _noopLog;
    this.defaultMaxRuntimeMs = maxRuntimeMs;
    this.degradedRecheckMs = degradedRecheckMs;
    this.maxDeferMs = Number(maxDeferMs) >= 0 ? Number(maxDeferMs) : DEFAULT_MAX_DEFER_MS;
    this.lastErrorMaxChars = lastErrorMaxChars;
    this.queue = [];
    this.running = null;
    this.runningByLane = new Map();
    this.lastRunByLabel = new Map();
    this.recentEvents = [];
    this._pumpScheduled = false;
    this._degradedTimer = null;
    this._lastDeferLabel = null;
    this._overflowSeq = 0;
  }

  run(label, fn, opts = {}) {
    if (!label || typeof label !== 'string') {
      return Promise.reject(new Error('io governor label is required'));
    }
    if (typeof fn !== 'function') {
      return Promise.reject(new Error(`io governor job '${label}' requires a function`));
    }

    const coalesceKey = opts.coalesceKey ? String(opts.coalesceKey) : null;
    if (opts.coalesce === true && this._hasCoalescedJob(label, coalesceKey)) {
      this._event('coalesced', label, coalesceKey ? { coalesceKey } : {});
      return Promise.resolve({ skipped: true, coalesced: true, label });
    }

    return new Promise((resolve, reject) => {
      const job = {
        label,
        coalesceKey,
        fn,
        opts: {
          ...opts,
          priority: _normalizePriority(opts.priority),
          lane: _normalizeLane(opts.lane),
          allowDuringHeavyOp: _normalizeHeavyOpLabel(opts.allowDuringHeavyOp),
        },
        enqueuedAt: Date.now(),
        resolve,
        reject,
        queueTimeout: null,
      };
      // Guardrail. The default lane is concurrency one and carries every
      // launch-critical Git read, so a long job admitted there stops dispatch
      // for its whole runtime — lane occupancy is checked before admissibility,
      // so no admission rule can rescue the work queued behind it. A job that
      // declares a multi-minute budget is background work by definition and
      // belongs in a lane of its own. Warn rather than throw: a mislaned job
      // should be visible in the log, not fatal at runtime.
      if (job.opts.lane === DEFAULT_LANE) {
        const declaredRuntimeMs = Number(opts.maxRuntimeMs || 0);
        if (declaredRuntimeMs > DEFAULT_LANE_MAX_RUNTIME_MS) {
          this.log(`[io-governor] MISLANED label=${label} maxRuntimeMs=${declaredRuntimeMs} exceeds the ${DEFAULT_LANE_MAX_RUNTIME_MS}ms default-lane budget — background work must declare its own lane or it will park dispatch`);
          this._event('mislaned', label, { declaredRuntimeMs, budgetMs: DEFAULT_LANE_MAX_RUNTIME_MS });
        }
      }
      this.queue.push(job);
      const maxQueueMs = Math.max(0, Number(opts.maxQueueMs || 0));
      if (maxQueueMs > 0) {
        job.queueTimeout = setTimeout(() => {
          const index = this.queue.indexOf(job);
          if (index < 0) return;
          this.queue.splice(index, 1);
          const error = new Error(`io governor job '${label}' exceeded queue wait ${maxQueueMs}ms`);
          error.code = 'IO_GOVERNOR_QUEUE_TIMEOUT';
          this._event('queue-timeout', label, { maxQueueMs });
          this.log(`[io-governor] queue timeout label=${label} maxQueueMs=${maxQueueMs}`);
          reject(error);
          this._schedulePump();
        }, maxQueueMs);
        job.queueTimeout.unref?.();
      }
      this._event('queued', label, coalesceKey ? { coalesceKey } : {});
      this._schedulePump();
    });
  }

  statusSnapshot() {
    const health = this._health();
    const degraded = health.status === 'degraded';
    const oldestQueuedAt = this.queue.reduce(
      (oldest, job) => Math.min(oldest, Number(job?.enqueuedAt) || Date.now()),
      Date.now(),
    );
    const oldestQueuedAgeMs = this.queue.length > 0
      ? Math.max(0, Date.now() - oldestQueuedAt)
      : 0;
    return {
      running: this.running?.label || this.runningByLane.values().next().value?.label || null,
      runningByLane: Object.fromEntries(
        [...this.runningByLane.entries()].map(([lane, job]) => [lane, job.label]),
      ),
      queuedCount: this.queue.length,
      oldestQueuedAgeMs,
      deferredCount: degraded
        ? this.queue.filter(job => !this._ownsCurrentHeavyOperation(job, health)).length
        : 0,
      oldestDeferredMs: degraded ? oldestQueuedAgeMs : 0,
      lastRunByLabel: Object.fromEntries(this.lastRunByLabel.entries()),
      recentEvents: this.recentEvents.slice(-RECENT_EVENTS_LIMIT),
      degraded,
      degradedReason: degraded ? this._healthReason(health) : null,
    };
  }

  _ownsCurrentHeavyOperation(job, health) {
    const allowedLabel = job?.opts?.allowDuringHeavyOp;
    if (!allowedLabel) return false;
    const activeLabel = _normalizeHeavyOpLabel(health?.currentHeavyOp?.label);
    if (activeLabel && allowedLabel === activeLabel) return true;
    // Concurrent heavy ops stack; only the newest is "current". A job whose
    // parent op is anywhere on the stack still owns governed I/O it awaits —
    // deferring it deadlocks the parent against its own child work.
    const openLabels = Array.isArray(health?.openHeavyOpLabels) ? health.openHeavyOpLabels : [];
    return openLabels.some(label => _normalizeHeavyOpLabel(label) === allowedLabel);
  }

  _hasLabel(label) {
    return [...this.runningByLane.values()].some(job => job.label === label)
      || this.queue.some(job => job.label === label);
  }

  _hasCoalescedJob(label, coalesceKey) {
    if (!coalesceKey) return this._hasLabel(label);
    return [...this.runningByLane.values()].some(job => job.label === label && job.coalesceKey === coalesceKey)
      || this.queue.some(job => job.label === label && job.coalesceKey === coalesceKey);
  }

  _health() {
    try {
      return this.getHealthSnapshot() || { status: 'ok' };
    } catch (err) {
      this.log(`[io-governor] health snapshot failed: ${err?.message || err}`);
      return { status: 'ok' };
    }
  }

  _healthReason(health) {
    if (!health) return 'unknown';
    if (health.reason) return String(health.reason);
    if (health.currentHeavyOp?.label) return `current heavy operation: ${health.currentHeavyOp.label}`;
    if (health.lastStall?.durationMs) return `last stall ${health.lastStall.durationMs}ms`;
    return 'health status degraded';
  }

  _schedulePump(delayMs = 0) {
    if (this._pumpScheduled) return;
    this._pumpScheduled = true;
    const timer = setTimeout(() => {
      this._pumpScheduled = false;
      void this._pump();
    }, delayMs);
    timer.unref?.();
  }

  async _pump() {
    if (this.queue.length === 0) return;

    const health = this._health();
    const degraded = health.status === 'degraded';
    let job = null;
    let overflow = false;
    // Lane overflow: a job whose parent heavy op is still open may run even
    // while its lane is occupied. Second observed lane-squatter class in one
    // day (orbit.storageRetention 5min, then hook-laden publish pushes 2-3min)
    // — any long occupant of the default lane would otherwise block the
    // launch-critical git reads the occupant's sibling operations are awaiting.
    // Bounded in practice: only exact-label owners of OPEN heavy ops qualify.
    const _shiftSelfOwnedOverflow = () => {
      const selected = this._shiftNextJob({ admit: candidate => this._ownsCurrentHeavyOperation(candidate, health) });
      if (selected) {
        overflow = true;
        this._event('self-owned-lane-overflow', selected.label, {
          heavyOp: selected.opts.allowDuringHeavyOp,
          occupiedLane: selected.opts.lane,
          queuedForMs: Date.now() - selected.enqueuedAt,
        });
        this.log(`[io-governor] self-owned lane overflow label=${selected.label} heavyOp=${selected.opts.allowDuringHeavyOp} lane=${selected.opts.lane} occupiedBy=${this.runningByLane.get(selected.opts.lane)?.label || 'unknown'}`);
      }
      return selected;
    };
    if (!degraded) {
      job = this._shiftNextJob({ availableLaneOnly: true });
      if (!job) job = _shiftSelfOwnedOverflow();
      if (!job) return;
      this._lastDeferLabel = null;
    } else {
      // A parent operation must never throttle the governed I/O it is awaiting
      // (exact-label match against any open heavy op), and past maxDeferMs a
      // job runs even while degraded so a persistently-degraded loop throttles
      // I/O instead of blocking it forever. Admissibility is evaluated across
      // the whole queue, not just the head: a single non-admissible job at the
      // head must not stall admissible jobs behind it (observed: every
      // governed worktree launch step paying ~maxDeferMs in line, blowing the
      // 180s worktree_preparation budget queue-wide and parking dispatch).
      const admit = candidate => this._ownsCurrentHeavyOperation(candidate, health)
        || (this.maxDeferMs > 0 && Date.now() - candidate.enqueuedAt >= this.maxDeferMs);
      job = this._shiftNextJob({ availableLaneOnly: true, admit });
      if (!job) job = _shiftSelfOwnedOverflow();
      if (!job) {
        const next = this._peekNextJob({ availableLaneOnly: true });
        const reason = this._healthReason(health);
        if (next) {
          const queuedForMs = Date.now() - next.enqueuedAt;
          this._recordLabel(next.label, { lastDeferReason: reason });
          if (this._lastDeferLabel !== `${next.label}:${reason}`) {
            this._lastDeferLabel = `${next.label}:${reason}`;
            this._event('deferred', next.label, { reason, queuedForMs });
            this.log(`[io-governor] defer label=${next.label} duration=${queuedForMs}ms reason=${reason}`);
          }
        }
        if (!this._degradedTimer) {
          this._degradedTimer = setTimeout(() => {
            this._degradedTimer = null;
            this._schedulePump();
          }, this.degradedRecheckMs);
          this._degradedTimer.unref?.();
        }
        return;
      }
      this._lastDeferLabel = null;
      const queuedForMs = Date.now() - job.enqueuedAt;
      if (this._ownsCurrentHeavyOperation(job, health)) {
        this._event('self-owned-admission', job.label, {
          heavyOp: job.opts.allowDuringHeavyOp,
          queuedForMs,
        });
        this.log(`[io-governor] self-owned admission label=${job.label} heavyOp=${job.opts.allowDuringHeavyOp} queuedFor=${queuedForMs}ms`);
      } else {
        this._event('starvation-override', job.label, { queuedForMs, maxDeferMs: this.maxDeferMs });
        this.log(`[io-governor] starvation override label=${job.label} deferredFor=${queuedForMs}ms maxDeferMs=${this.maxDeferMs} — running despite degraded health`);
      }
    }
    // Overflow jobs get a unique bookkeeping key so they never collide with
    // the lane's occupant in runningByLane and never appear as the lane owner.
    const lane = overflow ? `${job.opts.lane}#overflow:${++this._overflowSeq}` : job.opts.lane;
    this.runningByLane.set(lane, job);
    if (lane === DEFAULT_LANE) this.running = job;
    // A reserved lane is an additional governor-owned slot, not a bypass. Pump
    // again so verification can start while settlement keeps the default lane.
    this._schedulePump();
    try {
      const result = await this._runWithRetries(job);
      job.resolve(result);
    } catch (err) {
      job.reject(err);
    } finally {
      this.runningByLane.delete(lane);
      if (lane === DEFAULT_LANE) this.running = null;
      this._schedulePump();
    }
  }

  _peekNextJob({ availableLaneOnly = false, admit = null } = {}) {
    if (this.queue.length === 0) return null;
    let best = null;
    for (const job of this.queue) {
      if (availableLaneOnly && this.runningByLane.has(job.opts.lane)) continue;
      if (admit && !admit(job)) continue;
      // Lower number means higher priority; FIFO is preserved within a priority.
      if (!best || job.opts.priority < best.opts.priority) best = job;
    }
    return best;
  }

  _shiftNextJob({ availableLaneOnly = false, admit = null } = {}) {
    if (this.queue.length === 0) return null;
    let bestIndex = -1;
    for (let i = 0; i < this.queue.length; i += 1) {
      if (availableLaneOnly && this.runningByLane.has(this.queue[i].opts.lane)) continue;
      if (admit && !admit(this.queue[i])) continue;
      // Lower number means higher priority; FIFO is preserved within a priority.
      if (bestIndex < 0 || this.queue[i].opts.priority < this.queue[bestIndex].opts.priority) bestIndex = i;
    }
    if (bestIndex < 0) return null;
    const [job] = this.queue.splice(bestIndex, 1);
    if (job?.queueTimeout) clearTimeout(job.queueTimeout);
    return job || null;
  }

  async _runWithRetries(job) {
    const retries = Math.max(0, Number(job.opts.retries || 0));
    const backoffMs = Math.max(0, Number(job.opts.backoffMs || 0));
    let attempt = 0;
    while (true) {
      attempt += 1;
      const started = Date.now();
      try {
        const result = await this._runOnce(job, attempt);
        return result;
      } catch (err) {
        const duration = Date.now() - started;
        this._recordLabel(job.label, {
          lastRun: _nowIso(),
          lastDurationMs: duration,
          lastError: _truncate(err, this.lastErrorMaxChars),
        });
        this._event('failed', job.label, { durationMs: duration, attempt, error: _truncate(err, this.lastErrorMaxChars) });
        this.log(`[io-governor] failed label=${job.label} duration=${duration}ms attempt=${attempt}/${retries + 1} error=${err?.message || err}`);
        if (attempt > retries) throw err;
        if (backoffMs > 0) await _sleep(backoffMs * attempt);
      }
    }
  }

  async _runOnce(job, attempt) {
    const started = Date.now();
    const maxRuntimeMs = Math.max(0, Number(job.opts.maxRuntimeMs || this.defaultMaxRuntimeMs));
    const abortable = job.opts.abortable === true;
    const controller = abortable ? new AbortController() : null;
    let timedOut = false;
    let timeout = null;
    this._event('run:start', job.label, { attempt });
    this.log(`[io-governor] run start label=${job.label} attempt=${attempt}`);

    if (maxRuntimeMs > 0) {
      timeout = setTimeout(() => {
        timedOut = true;
        const durationMs = Date.now() - started;
        this._event('timeout', job.label, { abortable, maxRuntimeMs, durationMs });
        this.log(`[io-governor] timeout label=${job.label} duration=${durationMs}ms maxRuntimeMs=${maxRuntimeMs} abortable=${abortable}`);
        if (abortable) controller.abort();
      }, maxRuntimeMs);
      timeout.unref?.();
    }

    try {
      const result = abortable
        ? await job.fn(controller.signal)
        : await job.fn();
      const duration = Date.now() - started;
      this._recordLabel(job.label, {
        lastRun: _nowIso(),
        lastDurationMs: duration,
        lastError: null,
        lastDeferReason: null,
      });
      this._event('run:finish', job.label, { durationMs: duration, timedOut });
      this.log(`[io-governor] run finish label=${job.label} duration=${duration}ms timedOut=${timedOut}`);
      return result;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  _recordLabel(label, patch) {
    const current = this.lastRunByLabel.get(label) || {};
    this.lastRunByLabel.set(label, { ...current, ...patch });
  }

  _event(type, label, extra = {}) {
    this.recentEvents.push({ at: _nowIso(), type, label, ...extra });
    if (this.recentEvents.length > RECENT_EVENTS_LIMIT) {
      this.recentEvents.splice(0, this.recentEvents.length - RECENT_EVENTS_LIMIT);
    }
  }
}

export function createIoGovernor(options) {
  return new IoGovernor(options);
}
