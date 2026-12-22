/* global OrbitRendererLifecycleRegistry, OrbitRendererPerformanceRecovery */
// src/modules/sse-router.js
// Transport abstraction for typed SSE events (Phase 3d).
// No import/export — loaded via <script src> for global-scope sharing.
// Consumers subscribe via _sseRouter.on(type, fn); EventSource never leaks out.
//
// Prompt #1914: consolidated the legacy connectDeployEventStream() handler
// into this router. There is now exactly one EventSource for /events/stream.
// Backoff steps stay here; the reconnect pill display/state is owned by
// src/modules/sse-connection-state.js so visibility handling stays isolated.

// Prompt #6509: burst control. An agent launch emits dozens of events in a few
// hundred milliseconds — mostly repeated "this project changed, refetch" pings.
// Dispatching each one on its own animation frame turned a launch into a long
// main-thread task and a visible renderer freeze. Two rules fix that, and both
// are pure functions so they can be tested without a browser.

// Types whose payload is a state signal, not an increment: only the newest one
// per (type, project, queue row) can affect what the dashboard renders. Types
// that carry irreplaceable content (agent output, chat injection, one-shot
// alarms) are deliberately absent and are never collapsed.
const _SSE_COALESCE_LAST_WINS = new Set([
  'audit-updated',
  'config-updated',
  'locks-updated',
  'pipeline-pulse',
  'pipeline-refresh',
  'preflight-updated',
  'project-groups-updated',
  'queue-update',
  'queue-updated',
  'queue:changed',
  'quota-updated',
  'slot-capacity',
]);

// Above this many events per second the router stops flushing every frame and
// debounces instead, trading a little latency for whole frames of headroom.
const _SSE_BURST_EVENTS_PER_WINDOW = 24;
const _SSE_BURST_WINDOW_MS = 1000;
const _SSE_BURST_DEBOUNCE_MS = 120;
// No batch may be delayed past this, however long the burst lasts.
const _SSE_MAX_DISPATCH_LATENCY_MS = 400;
// Cap on how many events one flush may hand to handlers. The remainder is
// re-scheduled so a single burst cannot occupy the main thread for a whole
// second.
const _SSE_MAX_EVENTS_PER_FLUSH = 40;

function _sseCoalesceKey(event) {
  if (!event || !_SSE_COALESCE_LAST_WINS.has(event.type)) return null;
  const project = event.project ?? event.slug ?? '';
  const row = event.queueRowId ?? event.queue_row_id ?? event.rowId ?? '';
  return `${event.type}|${project}|${row}`;
}

/**
 * Collapse repeated state-signal events, keeping the newest of each group in
 * the position where it arrived. Order relative to non-collapsible events is
 * preserved, so a "refresh" ping can never overtake the event that caused it.
 */
function _sseCoalesceBatch(batch) {
  const events = Array.isArray(batch) ? batch : [];
  const lastIndexByKey = new Map();
  for (let index = 0; index < events.length; index += 1) {
    const key = _sseCoalesceKey(events[index]);
    if (key) lastIndexByKey.set(key, index);
  }
  if (lastIndexByKey.size === 0) return events;
  const kept = [];
  for (let index = 0; index < events.length; index += 1) {
    const key = _sseCoalesceKey(events[index]);
    if (key && lastIndexByKey.get(key) !== index) continue;
    kept.push(events[index]);
  }
  return kept;
}

/**
 * Decide how long to wait before the next flush.
 * Returns 0 for "next animation frame", or a debounce delay in milliseconds.
 */
function _sseDispatchDelayMs(recentEventCount, oldestPendingAgeMs) {
  if (Number(oldestPendingAgeMs) >= _SSE_MAX_DISPATCH_LATENCY_MS) return 0;
  return Number(recentEventCount) >= _SSE_BURST_EVENTS_PER_WINDOW ? _SSE_BURST_DEBOUNCE_MS : 0;
}

const _sseRouter = {
  _source: null,
  _sourceLifecycleToken: null,
  _lastSeq: 0,
  _handlers: new Map(),
  _isReady: false,
  _replayBatch: [],
  _replayBatchTimer: null,
  _replayBatchTimerKind: null,
  _replayBatchQueuedAt: 0,
  _focusResumeFlushWaiting: false,
  _recentEventTimes: [],
  _reconnectTimer: null,
  _stableTimer: null,

  connect() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._stableTimer) { clearTimeout(this._stableTimer); this._stableTimer = null; }
    if (this._source) { try { this._source.close(); } catch {} this._source = null; }
    if (this._sourceLifecycleToken && typeof OrbitRendererLifecycleRegistry !== 'undefined') {
      OrbitRendererLifecycleRegistry.release(this._sourceLifecycleToken);
      this._sourceLifecycleToken = null;
    }
    // #6533 — the dedup watermark must NOT survive a reconnect. The server's
    // sequence is per-process (SseSequence sets seq = 0 on every boot) and a fresh
    // EventSource sends no Last-Event-ID, so nothing is ever replayed and the
    // watermark has no cross-connection meaning. Carrying it over made the client
    // permanently deaf after an Orbit restart: the server published seq 1, 2, 3...
    // while this held a watermark in the thousands, so every sequenced event failed
    // the gate below and was discarded before reaching a handler — while the
    // seq-less keepalive kept the reconnect pill reading "connected".
    this._lastSeq = 0;
    if (globalThis.OrbitSelectedWorkspace?.snapshot?.().isLocal === false) {
      // The selected worker is reconciled by bounded authenticated snapshots.
      // The controller's /events/stream belongs to another workspace.
      this._isReady = false;
      if (typeof _sseConnected !== 'undefined') {
        // eslint-disable-next-line no-global-assign
        _sseConnected = false;
      }
      return;
    }
    const url = (typeof sseUrl === 'function') ? sseUrl('/events/stream') : '/events/stream';
    const es = new EventSource(url);
    this._source = es;
    if (typeof OrbitRendererLifecycleRegistry !== 'undefined') {
      this._sourceLifecycleToken = OrbitRendererLifecycleRegistry.register(
        'sse:global', 'event-source', es,
        { label: '/events/stream', singletonKey: 'primary', shared: true },
      );
    }
    es.addEventListener('message', (e) => {
      try {
        const data = JSON.parse(e.data);
        if (data.seq != null && data.seq <= this._lastSeq) return;
        // Stamp the liveness clock only for events that SURVIVE the gate. Stamping
        // above it advanced the clock for discarded events, which is what made the
        // #6533 stall invisible to every staleness check.
        if (typeof _lastSseEventAt !== 'undefined') {
          // eslint-disable-next-line no-global-assign
          _lastSseEventAt = Date.now();
        }
        if (typeof _sseReconnectPillStateMachine !== 'undefined' && _sseReconnectPillStateMachine) {
          _sseReconnectPillStateMachine.markHeartbeat();
        }
        this._dispatch(data);
      } catch { /* ignore parse errors */ }
    });
    es.onopen = () => {
      this._isReady = true;
      if (typeof _sseConnected !== 'undefined') {
        // eslint-disable-next-line no-global-assign
        _sseConnected = true;
      }
      globalThis.OrbitServerDownState?.recordSseState(true);
      // Backoff hardening: do NOT reset the reconnect delay the instant the
      // connection opens. A flapping server connection that opens then drops
      // within seconds would otherwise reset backoff to step[0] every cycle,
      // producing a tight 1-2s reconnect storm that pegs the CPU. Only reset
      // once the connection has held stably for 10s; onerror cancels this.
      if (this._stableTimer) clearTimeout(this._stableTimer);
      this._stableTimer = setTimeout(() => {
        this._stableTimer = null;
        if (typeof _SSE_BACKOFF_STEPS !== 'undefined' && typeof _sseReconnectDelay !== 'undefined') {
          // eslint-disable-next-line no-global-assign
          _sseReconnectDelay = _SSE_BACKOFF_STEPS[0];
        }
      }, 10000);
      if (typeof _lastSseEventAt !== 'undefined') {
        // eslint-disable-next-line no-global-assign
        _lastSseEventAt = Date.now();
      }
      if (typeof _sseReconnectPillStateMachine !== 'undefined' && _sseReconnectPillStateMachine) {
        _sseReconnectPillStateMachine.markHeartbeat();
      }
      if (typeof _updateLiveIndicator === 'function') _updateLiveIndicator();
      console.log('[SSE] Connected to /events/stream');
    };
    es.onerror = () => {
      this._isReady = false;
      // Connection died — cancel the pending stability reset so a connection
      // that flapped within 10s keeps escalating its backoff instead of
      // resetting to 1s. This is what breaks the tight reconnect storm.
      if (this._stableTimer) { clearTimeout(this._stableTimer); this._stableTimer = null; }
      if (typeof _sseConnected !== 'undefined') {
        // eslint-disable-next-line no-global-assign
        _sseConnected = false;
      }
      globalThis.OrbitServerDownState?.recordSseState(false);
      if (typeof _sseReconnectPillStateMachine !== 'undefined' && _sseReconnectPillStateMachine) {
        _sseReconnectPillStateMachine.markPending('transport-error');
      }
      if (typeof _updateLiveIndicator === 'function') _updateLiveIndicator();
      try { es.close(); } catch {}
      if (this._source === es) {
        this._source = null;
        if (this._sourceLifecycleToken && typeof OrbitRendererLifecycleRegistry !== 'undefined') {
          OrbitRendererLifecycleRegistry.release(this._sourceLifecycleToken);
          this._sourceLifecycleToken = null;
        }
      }
      const steps = (typeof _SSE_BACKOFF_STEPS !== 'undefined') ? _SSE_BACKOFF_STEPS : [1000, 2000, 5000, 10000, 30000];
      const currentDelay = (typeof _sseReconnectDelay !== 'undefined') ? _sseReconnectDelay : steps[0];
      const nextIdx = Math.min(steps.indexOf(currentDelay) + 1, steps.length - 1);
      if (typeof _sseReconnectDelay !== 'undefined') {
        // eslint-disable-next-line no-global-assign
        _sseReconnectDelay = steps[nextIdx];
      }
      console.warn('[SSE] Connection lost — reconnecting in ' + Math.round(currentDelay / 1000) + 's');
      if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => {
        this._reconnectTimer = null;
        this.connect();
      }, currentDelay);
    };
  },

  close() {
    if (this._reconnectTimer) { clearTimeout(this._reconnectTimer); this._reconnectTimer = null; }
    if (this._stableTimer) { clearTimeout(this._stableTimer); this._stableTimer = null; }
    if (this._source) { try { this._source.close(); } catch {} this._source = null; }
    if (this._sourceLifecycleToken && typeof OrbitRendererLifecycleRegistry !== 'undefined') {
      OrbitRendererLifecycleRegistry.release(this._sourceLifecycleToken);
      this._sourceLifecycleToken = null;
    }
    this._isReady = false;
    if (typeof _sseConnected !== 'undefined') {
      // eslint-disable-next-line no-global-assign
      _sseConnected = false;
    }
    globalThis.OrbitServerDownState?.recordSseState(false);
    if (typeof _sseReconnectPillStateMachine !== 'undefined' && _sseReconnectPillStateMachine) {
      _sseReconnectPillStateMachine.reset();
    }
    if (typeof _updateLiveIndicator === 'function') _updateLiveIndicator();
  },

  on(type, fn) {
    if (!this._handlers.has(type)) this._handlers.set(type, new Set());
    const handlers = this._handlers.get(type);
    handlers.add(fn);
    if (typeof OrbitRendererLifecycleRegistry !== 'undefined') {
      OrbitRendererLifecycleRegistry.register('sse:global', 'subscription', fn, {
        target: handlers,
        handler: fn,
        label: type,
        shared: true,
      });
    }
  },

  _recentEventCount(now) {
    const cutoff = now - _SSE_BURST_WINDOW_MS;
    while (this._recentEventTimes.length && this._recentEventTimes[0] < cutoff) {
      this._recentEventTimes.shift();
    }
    return this._recentEventTimes.length;
  },

  _flushReplayBatch() {
    this._replayBatchTimer = null;
    this._replayBatchTimerKind = null;
    const focusPerformance = globalThis.OrbitFocusResumePerformance;
    if (focusPerformance?.isAwaitingPaint?.()) {
      if (this._focusResumeFlushWaiting) return;
      const deferred = focusPerformance.deferUntilPaint?.(
        'sse-router-replay-flush',
        () => this._flushReplayBatch(),
        { reason: 'sse-focus-resume', mutationId: this._replayBatch.at(-1)?.mutationId || null },
      );
      if (deferred?.deferred === true) {
        this._focusResumeFlushWaiting = true;
        deferred.promise?.then(() => {
          this._focusResumeFlushWaiting = false;
          // The released operation can encounter a newer focus cycle before its
          // scheduled task runs. In that case it leaves this batch unspliced.
          // Reschedule on every settlement, not only watchdog timeouts, so a
          // quiet SSE stream cannot strand its final mutation indefinitely.
          if (this._replayBatch.length && !this._replayBatchTimer) this._scheduleReplayFlush();
        }).catch(() => {
          this._focusResumeFlushWaiting = false;
          if (this._replayBatch.length && !this._replayBatchTimer) this._scheduleReplayFlush();
        });
        return;
      }
    }
    const batch = _sseCoalesceBatch(this._replayBatch.splice(0));
    const normalizedBatch = typeof OrbitRendererPerformanceRecovery !== 'undefined'
      ? OrbitRendererPerformanceRecovery.queueMutations.normalizeBatch(batch)
      : batch;
    // Anything past the per-flush cap goes back to the front of the queue and
    // is dispatched on the next frame instead of extending this task.
    const overflow = normalizedBatch.length > _SSE_MAX_EVENTS_PER_FLUSH ? normalizedBatch.slice(_SSE_MAX_EVENTS_PER_FLUSH) : [];
    const dispatching = overflow.length ? normalizedBatch.slice(0, _SSE_MAX_EVENTS_PER_FLUSH) : normalizedBatch;
    if (overflow.length) this._replayBatch.unshift(...overflow);
    // The oldest still-undispatched event keeps its arrival stamp, so a long
    // burst escalates to an immediate frame flush instead of debouncing forever.
    if (!this._replayBatch.length) this._replayBatchQueuedAt = 0;

    for (const e of dispatching) {
      const workspace = globalThis.OrbitSelectedWorkspace;
      if (e.__workspaceCapture && !workspace?.isCurrent?.(e.__workspaceCapture)) continue;
      if (e.workspaceNodeId && workspace?.snapshot?.().nodeId !== e.workspaceNodeId) continue;
      const handlers = this._handlers.get(e.type);
      if (handlers) {
        handlers.forEach(fn => {
          try {
            if (typeof OrbitRendererPerformanceRecovery !== 'undefined') {
              OrbitRendererPerformanceRecovery.tasks.run({
                name: `sse:${e.type}`,
                owner: 'sse-router',
                eventType: e.type,
                mutationId: e.mutationId || null,
                causalId: e.causalId || e.mutationId || e.eventId || null,
                queuedMono: e.__orbitQueuedMono,
              }, () => fn(e));
            } else fn(e);
          } catch (err) { console.error('[SSE] handler error for ' + e.type, err); }
        });
      } else if (e && e.type) {
        console.debug('[SSE] no handler for', e.type);
      }
    }

    if (this._replayBatch.length) this._scheduleReplayFlush();
  },

  _scheduleReplayFlush() {
    if (this._replayBatchTimer || !this._replayBatch.length) return;
    const now = Date.now();
    const delay = _sseDispatchDelayMs(
      this._recentEventCount(now),
      now - (this._replayBatchQueuedAt || now),
    );
    const run = () => this._flushReplayBatch();
    if (delay > 0) {
      this._replayBatchTimerKind = 'debounce';
      this._replayBatchTimer = setTimeout(run, delay);
    } else {
      this._replayBatchTimerKind = 'frame';
      this._replayBatchTimer = requestAnimationFrame(run);
    }
  },

  _dispatch(event) {
    if (event.seq != null) this._lastSeq = Math.max(this._lastSeq, event.seq);

    // Pipeline trace evidence needs the transport event before coalescing or
    // handlers can turn it into a refresh/reconcile. Keep this best-effort so
    // diagnostics can never interfere with the live event stream.
    try {
      globalThis.OrbitPipelineScrollTrace?.record('sse-patch', {
        eventType: event?.type || 'unknown',
        reason: event?.type || 'unknown',
        project: event?.project || event?.slug || null,
        queueRowId: event?.queueRowId || event?.queue_row_id || null,
        causalId: event?.causalId || event?.mutationId || event?.eventId || null,
        fallback: false,
      });
    } catch {}

    const now = Date.now();
    if (typeof OrbitRendererPerformanceRecovery !== 'undefined') {
      try { OrbitRendererPerformanceRecovery.causality?.observeEvent?.(event); } catch {}
    }
    if (typeof OrbitRendererPerformanceRecovery !== 'undefined'
        && String(event?.type || '').startsWith('queue:')) {
      OrbitRendererPerformanceRecovery.metrics.increment('queueEventsReceived');
    }
    if (event && event.__orbitQueuedMono == null) {
      try { event.__orbitQueuedMono = performance.now(); } catch {}
    }
    this._recentEventTimes.push(now);
    if (!this._replayBatch.length) this._replayBatchQueuedAt = now;
    this._replayBatch.push(event && typeof event === 'object'
      ? { ...event, __workspaceCapture: globalThis.OrbitSelectedWorkspace?.capture?.() }
      : event);
    this._scheduleReplayFlush();
  },
};

globalThis.addEventListener?.('orbit:workspace-snapshot', (message) => {
  const detail = message.detail;
  const selected = globalThis.OrbitSelectedWorkspace?.snapshot?.();
  if (!detail || selected?.nodeId !== detail.nodeId || selected.isLocal) return;
  for (const event of (Array.isArray(detail.events) ? detail.events : [])) {
    if (event?.project && event.project !== detail.project) continue;
    _sseRouter._dispatch({ ...event, project: event.project || detail.project, workspaceNodeId: detail.nodeId });
  }
});
