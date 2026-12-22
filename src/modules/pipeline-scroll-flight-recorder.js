// Pipeline scroll flight recorder. Classic-script UMD keeps the recorder usable
// by the dashboard and deterministic Node/vm stress tests.
(function installPipelineScrollFlightRecorder(root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitPipelineScrollFlightRecorder = api;
  root.OrbitPipelineScrollTrace = api.createRecorder();
})(typeof globalThis !== 'undefined' ? globalThis : window, function createPipelineScrollFlightRecorder(root) {
  'use strict';

  const DEFAULT_EVENT_LIMIT = 4096;
  const DEFAULT_ROLLING_LIMIT = 256;
  const DEFAULT_SAVE_BYTES = 1024 * 1024;
  const INCIDENT_THRESHOLD_MS = 200;
  const INPUT_ACTIVE_MS = 220;
  const CORRECTION_BURST_MS = 900;
  const CORRECTION_BURST_COUNT = 4;
  const AUTO_FLUSH_COOLDOWN_MS = 60_000;
  const RELEVANT_NETWORK = /(?:\/queue\/all|\/queue\/|milestone|drift|\/health|\/api\/metrics\/recent)/i;

  function incidentCategory(kind) {
    const normalized = String(kind || '').toLowerCase();
    if (/scroll|viewport|full-render-during-scroll/.test(normalized)) return 'scroll';
    if (/mutation|card-limit|duplicate|card/.test(normalized)) return 'mutation';
    if (/memory|pressure/.test(normalized)) return 'resource';
    if (/frame-gap|long-task|health-delay|starvation|stall/.test(normalized)) return 'stall';
    return 'pipeline';
  }

  function monotonicNow(target = root) {
    try { return Number(target.performance?.now?.()) || 0; } catch { return 0; }
  }

  function finite(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function boundedValue(value, depth = 0, seen = new WeakSet()) {
    if (value == null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (typeof value === 'string') return value.slice(0, 1000);
    if (typeof value === 'function') return `[function ${value.name || 'anonymous'}]`;
    if (depth >= 4) return '[bounded]';
    if (typeof value !== 'object') return String(value).slice(0, 1000);
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    if (Array.isArray(value)) return value.slice(0, 100).map((entry) => boundedValue(entry, depth + 1, seen));
    const output = {};
    Object.entries(value).slice(0, 80).forEach(([key, entry]) => {
      if (/token|secret|password|authorization|cookie/i.test(key)) output[key] = '[redacted]';
      else output[key] = boundedValue(entry, depth + 1, seen);
    });
    return output;
  }

  function eventDuration(event) {
    return finite(event?.detail?.durationMs ?? event?.detail?.gapMs ?? event?.detail?.blockedMs, 0);
  }

  function rankDiagnosis(events) {
    const candidates = new Map([
      ['poll-driven full render', { score: 0, evidence: [] }],
      ['SSE fallback', { score: 0, evidence: [] }],
      ['drift fallback', { score: 0, evidence: [] }],
      ['virtualization height correction', { score: 0, evidence: [] }],
      ['DOM insertion above the viewport', { score: 0, evidence: [] }],
      ['mutation storm', { score: 0, evidence: [] }],
      ['layout thrash', { score: 0, evidence: [] }],
      ['memory pressure', { score: 0, evidence: [] }],
      ['server starvation', { score: 0, evidence: [] }],
    ]);
    const add = (name, score, event) => {
      const candidate = candidates.get(name);
      candidate.score += score;
      candidate.evidence.push({ eventId: event.id, durationMs: eventDuration(event), type: event.type });
    };
    for (const event of events || []) {
      const detail = event.detail || {};
      const reason = String(detail.reason || detail.trigger || detail.caller || detail.eventType || '').toLowerCase();
      const duration = eventDuration(event);
      if ((event.type === 'pipeline-render' || detail.name === 'pipeline-commit-scheduling') && reason.includes('poll')) add('poll-driven full render', 5 + duration / 50, event);
      if (event.type === 'incident' && detail.kind === 'unexpected-full-render-during-scroll') add('poll-driven full render', 8, event);
      if ((event.type === 'sse-patch' || event.type === 'sse-patch-result') && detail.fallback === true) add('SSE fallback', 7, event);
      if (reason.includes('sse') && (reason.includes('fallback') || detail.fallback === true)) add('SSE fallback', 6, event);
      if (reason.includes('drift')) add('drift fallback', 9 + duration / 50, event);
      if (event.type === 'virtualizer' || reason.includes('virtual') || (event.type === 'scroll-correction' && reason.includes('history'))) add('virtualization height correction', 5 + duration / 50, event);
      if (event.type === 'scroll-correction' && finite(detail.deltaPx) !== 0) add('DOM insertion above the viewport', Math.min(8, 2 + Math.abs(detail.deltaPx) / 40), event);
      if (event.type === 'dom-mutations' && finite(detail.mutationVolume) >= 20) add('mutation storm', Math.min(12, detail.mutationVolume / 10), event);
      if (event.type === 'incident' && detail.kind === 'noop-refresh-mutated-dom') add('mutation storm', 9, event);
      if (event.type === 'layout-shift' || event.type === 'long-task' || event.type === 'frame-gap') add('layout thrash', 3 + duration / 50, event);
      if (event.type === 'memory' && detail.spike === true) add('memory pressure', 10, event);
      if (event.type === 'server-vitals' && finite(detail.eventLoopLagMs) > INCIDENT_THRESHOLD_MS) add('server starvation', 10 + finite(detail.eventLoopLagMs) / 100, event);
      if (event.type === 'server-vitals' && (detail.memorySpike === true || detail.memoryPressure === true)) add('memory pressure', 10 + (detail.memorySpike === true ? 5 : 0), event);
      if (event.type === 'network' && (reason.includes('/health') || detail.health === true) && duration > INCIDENT_THRESHOLD_MS) add('server starvation', 8 + duration / 100, event);
    }
    return [...candidates.entries()]
      .filter(([, candidate]) => candidate.score > 0)
      .map(([cause, candidate]) => ({
        cause,
        score: Number(candidate.score.toFixed(2)),
        supportingEvents: candidate.evidence
          .sort((left, right) => right.durationMs - left.durationMs)
          .slice(0, 5),
      }))
      .sort((left, right) => right.score - left.score || left.cause.localeCompare(right.cause));
  }

  function createRecorder(options = {}) {
    const target = options.root || root;
    const eventLimit = Math.max(64, finite(options.eventLimit, DEFAULT_EVENT_LIMIT));
    const rollingLimit = Math.max(32, Math.min(eventLimit, finite(options.rollingLimit, DEFAULT_ROLLING_LIMIT)));
    const saveByteLimit = Math.max(64 * 1024, finite(options.saveByteLimit, DEFAULT_SAVE_BYTES));
    const now = typeof options.now === 'function' ? options.now : () => monotonicNow(target);
    const wallNow = typeof options.wallNow === 'function' ? options.wallNow : () => Date.now();
    const postEvidence = typeof options.postEvidence === 'function' ? options.postEvidence : async (evidence, reason) => {
      const response = await target.fetch('/api/diagnostics/pipeline-trace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ evidence, reason }),
        keepalive: reason !== 'operator-stop',
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      return result;
    };

    // A long renderer stall is precisely when a normal fetch is most likely to
    // lose its connection during teardown or navigation.  Keep a fire-and-
    // forget fallback for automatic incidents so the bounded trace still makes
    // it to the local server.  Manual Stop & Save continues to report the
    // fetch error directly to the operator.
    const beaconEvidence = (evidence, reason) => {
      try {
        if (typeof target.navigator?.sendBeacon !== 'function' || typeof target.Blob !== 'function') return false;
        // Browsers commonly cap a beacon around 64 KiB.  The normal POST can
        // carry the full one-megabyte recorder window, but this fallback must
        // deliberately retain only the recent incident lead-up to fit.
        const compactEvidence = {
          ...evidence,
          rendererRecovery: null,
          events: Array.isArray(evidence?.events) ? evidence.events.slice(-128) : [],
        };
        let body = JSON.stringify({ evidence: compactEvidence, reason });
        while (body.length > 56 * 1024 && compactEvidence.events.length > 32) {
          compactEvidence.events = compactEvidence.events.slice(Math.ceil(compactEvidence.events.length * 0.25));
          body = JSON.stringify({ evidence: compactEvidence, reason });
        }
        if (body.length > 56 * 1024) return false;
        return target.navigator.sendBeacon(
          '/api/diagnostics/pipeline-trace',
          new target.Blob([body], { type: 'application/json' }),
        ) === true;
      } catch { return false; }
    };

    let events = [];
    let recording = false;
    let traceId = null;
    let originMono = now();
    let originWallMs = wallNow();
    let sequence = 0;
    let pipelineContainer = null;
    let pipelineStateProvider = null;
    let mutationObserver = null;
    let memoryTimer = null;
    let frameHandle = null;
    let lastFrameMono = now();
    let lastInputMono = -Infinity;
    let lastMutation = null;
    let lastRefresh = null;
    let lastMemoryBytes = null;
    let lastPipelineStateMono = -Infinity;
    let lastPipelineState = {};
    let lastScrollSample = null;
    const lastAutoFlushWallMsByIncident = new Map();
    const autoFlushInFlightByIncident = new Map();
    let lastAttachmentEvent = null;
    let lastRelevantActivityEvent = null;
    let lastRelevantActivityMono = -Infinity;
    let lastUserScrollActivityMono = -Infinity;
    let installed = false;
    let fetchPatched = false;
    const correctionTimes = [];
    const recentIncidents = new Map();
    const installs = { listeners: 0, observers: 0, timers: 0, animationFrames: 0 };
    const pipelineListeners = [];
    const performanceObservers = [];

    const stateSnapshot = () => {
      try {
        const currentMono = now();
        // The recorder must not become scroll-path work. Cache one bounded
        // state sample even when no provider is attached, instead of counting
        // mounted DOM nodes for every recorded event.
        if (currentMono - lastPipelineStateMono < 250) {
          return { ...lastPipelineState, scrollTop: finite(pipelineContainer?.scrollTop) };
        }
        const supplied = pipelineStateProvider?.() || {};
        const mountedCardCount = finite(supplied.mountedCardCount,
          pipelineContainer?.querySelectorAll?.('.rp-pipeline-card, [data-render-key]')?.length || 0);
        const totalDomNodeCount = finite(supplied.totalDomNodeCount,
          target.document?.getElementsByTagName?.('*')?.length || 0);
        const visibleLimit = finite(supplied.visibleLimit, 25);
        lastPipelineState = {
          scrollTop: finite(pipelineContainer?.scrollTop),
          mountedCardCount,
          totalDomNodeCount,
          visibleLimit,
          baseItemCap: finite(supplied.baseItemCap, 25),
          capBypassed: supplied.capBypassed === true || mountedCardCount > visibleLimit,
          ...boundedValue(supplied),
        };
        lastPipelineStateMono = currentMono;
        return lastPipelineState;
      } catch { return {}; }
    };

    const emitStatus = (status, detail = {}) => {
      const payload = { status, recording, traceId, eventCount: events.length, ...boundedValue(detail) };
      try { target.dispatchEvent?.(new target.CustomEvent('orbit:pipeline-trace-status', { detail: payload })); } catch {}
      return payload;
    };

    const enforceLimit = () => {
      const limit = recording ? eventLimit : rollingLimit;
      if (events.length > limit) events.splice(0, events.length - limit);
    };

    const buildEvidence = (reason = 'snapshot') => {
      let selected = events.slice(-eventLimit);
      if (lastAttachmentEvent && !selected.includes(lastAttachmentEvent)) {
        selected = [lastAttachmentEvent, ...selected.slice(-(eventLimit - 1))];
      }
      const base = {
        schemaVersion: 1,
        traceId: traceId || `rolling-${originWallMs}`,
        reason,
        startedWallMs: originWallMs,
        startedAt: new Date(originWallMs).toISOString(),
        stoppedWallMs: wallNow(),
        monotonicOriginMs: originMono,
        bounds: { eventLimit, rollingLimit, saveByteLimit },
        resources: diagnostics(),
        automaticCapture: {
          armed: !!pipelineContainer && !!lastRelevantActivityEvent
            && lastRelevantActivityMono >= finite(lastAttachmentEvent?.monoMs, Infinity),
          attachmentEventId: lastAttachmentEvent?.id || null,
          lastRelevantActivityEventId: lastRelevantActivityEvent?.id || null,
          cooldownIncidents: Object.fromEntries(lastAutoFlushWallMsByIncident),
        },
        rendererRecovery: boundedValue({
          metrics: target.OrbitRendererPerformanceRecovery?.metrics?.snapshot?.() || null,
          pipelineRefreshPhases: target.OrbitRendererPerformanceRecovery?.pipelineRefreshPhases?.snapshot?.() || null,
          tasks: target.OrbitRendererPerformanceRecovery?.tasks?.snapshot?.() || null,
          lifecycle: target.OrbitRendererLifecycleRegistry?.snapshot?.() || null,
        }),
      };
      let evidence = { ...base, diagnosis: rankDiagnosis(selected), events: selected };
      while (selected.length > 32 && JSON.stringify(evidence).length > saveByteLimit) {
        selected = selected.slice(Math.max(1, Math.ceil(selected.length * 0.1)));
        evidence = { ...base, truncated: true, diagnosis: rankDiagnosis(selected), events: selected };
      }
      return evidence;
    };

    const automaticCaptureEligible = (incident, category) => {
      if (!pipelineContainer || !lastAttachmentEvent || !lastRelevantActivityEvent) return false;
      if (lastRelevantActivityMono < finite(lastAttachmentEvent.monoMs, Infinity)) return false;
      const state = stateSnapshot();
      if (finite(state.mountedCardCount, 0) <= 0) return false;
      const attachedAt = finite(lastAttachmentEvent.monoMs, -Infinity);
      const relevant = events.filter((event) => finite(event.monoMs, -Infinity) >= attachedAt);
      if (category === 'scroll') {
        const hasScrollInput = lastUserScrollActivityMono >= attachedAt
          && relevant.some((event) => event.type.startsWith('input:'));
        const hasResponsibleMutation = relevant.some((event) => (
          event.type === 'dom-mutations'
          || event.type === 'scroll-correction'
          || event.type === 'pipeline-render'
          || event.type === 'card-move'
          || event.type === 'sse-patch'
          || event.type === 'sse-patch-result'
        ));
        if (!hasScrollInput || !hasResponsibleMutation) return false;
      }
      return !!incident;
    };

    const flushAutomatically = (incident) => {
      const category = incidentCategory(incident?.kind);
      if (!automaticCaptureEligible(incident, category)) return;
      const cooldownKey = String(incident?.kind || category);
      const currentWall = wallNow();
      const previousFlush = finite(lastAutoFlushWallMsByIncident.get(cooldownKey), -Infinity);
      if (currentWall - previousFlush < AUTO_FLUSH_COOLDOWN_MS || autoFlushInFlightByIncident.has(cooldownKey)) return;
      lastAutoFlushWallMsByIncident.set(cooldownKey, currentWall);
      const evidence = buildEvidence(`automatic:${incident.kind}`);
      const save = Promise.resolve(postEvidence(evidence, 'automatic-incident'))
        .then((result) => emitStatus('incident-saved', {
          location: result?.location || null,
          summary: result?.summary || `Saved ${evidence.events.length} events after ${incident.kind}.`,
        }))
        .catch((error) => {
          if (beaconEvidence(evidence, 'automatic-incident')) {
            return emitStatus('incident-saved', {
              summary: `Queued ${evidence.events.length} events after ${incident.kind}; local trace persistence will finish in the background.`,
              fallback: 'sendBeacon',
            });
          }
          return emitStatus('save-failed', { error: String(error?.message || error) });
        })
        .finally(() => { autoFlushInFlightByIncident.delete(cooldownKey); });
      autoFlushInFlightByIncident.set(cooldownKey, save);
    };

    const incident = (kind, detail = {}) => {
      const currentMono = now();
      const previous = recentIncidents.get(kind);
      if (previous && currentMono - previous.monoMs < 1000) {
        // A startup-only marker may have been created before the Pipeline was
        // eligible for automatic capture. Re-evaluate the save gate now so the
        // same incident kind during real Pipeline activity is not lost.
        flushAutomatically({ kind, eventId: previous.event?.id });
        return previous.event;
      }
      const event = append('incident', { kind, ...detail }, { coalesce: false, incidentCheck: false });
      recentIncidents.set(kind, { monoMs: currentMono, event });
      flushAutomatically({ kind, eventId: event?.id });
      return event;
    };

    function append(type, detail = {}, recordOptions = {}) {
      try {
        const currentMono = now();
        const state = stateSnapshot();
        const normalizedDetail = { ...boundedValue(detail), ...state };
        const coalesceMs = finite(recordOptions.coalesceMs, 0);
        const coalesceKey = String(recordOptions.coalesceKey || type);
        const previous = events.at(-1);
        if (coalesceMs > 0 && previous?.coalesceKey === coalesceKey && currentMono - previous.monoMs <= coalesceMs) {
          previous.samples = finite(previous.samples, 1) + 1;
          previous.monoMs = currentMono;
          previous.tMs = Math.max(0, currentMono - originMono);
          previous.wallMs = wallNow();
          previous.detail = normalizedDetail;
          return previous;
        }
        const event = {
          id: `e${++sequence}`,
          type: String(type || 'unknown'),
          monoMs: currentMono,
          tMs: Math.max(0, currentMono - originMono),
          wallMs: wallNow(),
          detail: normalizedDetail,
          coalesceKey,
        };
        events.push(event);
        enforceLimit();
        if (event.type === 'pipeline-attached') {
          lastAttachmentEvent = event;
        } else if (pipelineContainer && (
          event.type.startsWith('input:')
          || event.type === 'scroll-sample'
          || event.type === 'dom-mutations'
          || event.type === 'scroll-correction'
          || /^(?:pipeline-|sse-patch|card-move|approval-|deferred-mutation|virtualizer|load-more)/.test(event.type)
        )) {
          lastRelevantActivityEvent = event;
          lastRelevantActivityMono = currentMono;
          if (event.type.startsWith('input:')) {
            lastUserScrollActivityMono = currentMono;
          }
        }
        if (recordOptions.incidentCheck !== false) {
          const duration = eventDuration(event);
          if ((event.type === 'frame-gap' || event.type === 'long-task') && duration > INCIDENT_THRESHOLD_MS) {
            incident(event.type, { sourceEventId: event.id, durationMs: duration });
          }
          if (event.type === 'network' && normalizedDetail.health === true && duration > INCIDENT_THRESHOLD_MS) {
            incident('server-health-delay', { sourceEventId: event.id, durationMs: duration });
          }
          if (normalizedDetail.mountedCardCount > 0 && normalizedDetail.visibleLimit > 0
              && normalizedDetail.mountedCardCount > normalizedDetail.visibleLimit) {
            incident('mounted-card-limit-exceeded', {
              sourceEventId: event.id,
              mountedCardCount: normalizedDetail.mountedCardCount,
              visibleLimit: normalizedDetail.visibleLimit,
            });
          }
        }
        return event;
      } catch { return null; }
    }

    const record = (type, detail = {}, recordOptions = {}) => append(type, detail, recordOptions);

    const recordInput = (event) => {
      lastInputMono = now();
      const type = String(event?.type || 'input');
      append(`input:${type}`, {
        deltaX: finite(event?.deltaX),
        deltaY: finite(event?.deltaY),
        pointerType: event?.pointerType || null,
        buttons: finite(event?.buttons),
        key: event?.key || null,
        code: event?.code || null,
      }, { coalesceMs: type === 'scroll' || type === 'wheel' || type === 'touchmove' || type === 'pointermove' ? 32 : 0, coalesceKey: `input:${type}` });
    };

    const recordScroll = () => {
      const previous = lastScrollSample;
      const scrollTop = finite(pipelineContainer?.scrollTop);
      const previousTop = finite(previous?.detail?.scrollTop, scrollTop);
      const previousMono = finite(previous?.monoMs, now());
      const elapsed = Math.max(1, now() - previousMono);
      const delta = scrollTop - previousTop;
      lastScrollSample = append('scroll-sample', {
        scrollTop,
        scrollDelta: delta,
        direction: delta > 0 ? 'down' : delta < 0 ? 'up' : 'stationary',
        velocityPxPerMs: delta / elapsed,
      }, { coalesceMs: 32, coalesceKey: 'scroll-sample' });
    };

    const recordMutationBatch = (mutations) => {
      let added = 0;
      let removed = 0;
      let attributes = 0;
      let text = 0;
      const addedKeys = [];
      const removedKeys = [];
      for (const mutation of mutations || []) {
        if (mutation.type === 'attributes') attributes += 1;
        if (mutation.type === 'characterData') text += 1;
        for (const node of mutation.addedNodes || []) {
          added += 1;
          const key = node?.dataset?.renderKey;
          if (key) addedKeys.push(String(key));
        }
        for (const node of mutation.removedNodes || []) {
          removed += 1;
          const key = node?.dataset?.renderKey;
          if (key) removedKeys.push(String(key));
        }
      }
      const volume = added + removed + attributes + text;
      if (!volume) return;
      lastMutation = append('dom-mutations', {
        callbackCount: 1,
        mutationVolume: volume,
        added,
        removed,
        replacements: Math.min(added, removed),
        moves: addedKeys.filter((key) => removedKeys.includes(key)).length,
        attributes,
        text,
        addedKeys: addedKeys.slice(0, 25),
        removedKeys: removedKeys.slice(0, 25),
      }, { coalesceMs: 40, coalesceKey: 'dom-mutations' });
      if (lastRefresh?.detail?.visibleContentChanged === false && now() - lastRefresh.monoMs <= 150) {
        incident('noop-refresh-mutated-dom', {
          refreshEventId: lastRefresh.id,
          mutationEventId: lastMutation?.id,
          mutationVolume: volume,
        });
      }
    };

    const onPipelineActivity = (type, detail = {}) => {
      const activity = append(type, detail);
      if (type === 'pipeline-refresh') lastRefresh = activity;
      if (type === 'pipeline-render' && now() - lastInputMono <= INPUT_ACTIVE_MS) {
        incident('unexpected-full-render-during-scroll', {
          renderEventId: activity?.id,
          reason: detail.reason || null,
          durationMs: detail.durationMs || 0,
        });
      }
      return activity;
    };

    const recordScrollCorrection = (detail = {}) => {
      const event = append('scroll-correction', detail);
      if (Math.abs(finite(detail.deltaPx)) < 0.5) return event;
      const current = now();
      correctionTimes.push(current);
      while (correctionTimes.length && current - correctionTimes[0] > CORRECTION_BURST_MS) correctionTimes.shift();
      if (correctionTimes.length >= CORRECTION_BURST_COUNT) {
        incident('repeated-scroll-corrections', {
          sourceEventId: event?.id,
          count: correctionTimes.length,
          windowMs: CORRECTION_BURST_MS,
        });
        correctionTimes.length = 0;
      }
      return event;
    };

    const sampleMemory = () => {
      try {
        const heap = target.performance?.memory;
        const bytes = finite(heap?.usedJSHeapSize, 0);
        const spike = lastMemoryBytes != null && bytes > lastMemoryBytes + 64 * 1024 * 1024 && bytes > lastMemoryBytes * 1.2;
        lastMemoryBytes = bytes || lastMemoryBytes;
        const resources = target.OrbitRendererPerformanceRecovery?.metrics?.snapshot?.() || {};
        const lifecycle = target.OrbitRendererLifecycleRegistry?.snapshot?.() || null;
        const event = append('memory', { rendererHeapBytes: bytes || null, spike, resources, lifecycle });
        if (spike) incident('renderer-memory-spike', { sourceEventId: event?.id, rendererHeapBytes: bytes });
      } catch {}
    };

    const frameProbeShouldRun = () => {
      if (recording) return true;
      try { return target.document?.hasFocus?.() !== false; } catch { return true; }
    };

    const stopFrameProbe = () => {
      if (frameHandle != null && typeof target.cancelAnimationFrame === 'function') {
        try { target.cancelAnimationFrame(frameHandle); } catch {}
      }
      frameHandle = null;
      installs.animationFrames = 0;
    };

    const installFrameProbe = () => {
      if (frameHandle != null || typeof target.requestAnimationFrame !== 'function') return;
      if (!frameProbeShouldRun()) return;
      lastFrameMono = now();
      const frame = () => {
        if (!frameProbeShouldRun()) {
          frameHandle = null;
          installs.animationFrames = 0;
          return;
        }
        const current = now();
        const gapMs = Math.max(0, current - lastFrameMono);
        lastFrameMono = current;
        if (gapMs > 34) append('frame-gap', { gapMs, droppedFrames: Math.max(1, Math.floor(gapMs / 16.67) - 1) });
        frameHandle = target.requestAnimationFrame(frame);
      };
      frameHandle = target.requestAnimationFrame(frame);
      installs.animationFrames = 1;
    };

    const resumeFrameProbeAfterFocusPaint = () => {
      const focusPerformance = target.OrbitFocusResumePerformance;
      const deferred = focusPerformance?.deferUntilPaint?.(
        'pipeline-trace-frame-probe',
        installFrameProbe,
        { reason: 'window-focus' },
      );
      if (deferred?.deferred === true) {
        deferred.promise?.then((result) => {
          if (result?.reason === 'focus-first-frame-timeout') installFrameProbe();
        }).catch(() => installFrameProbe());
        return;
      }
      installFrameProbe();
    };

    const patchFetch = () => {
      if (fetchPatched || typeof target.fetch !== 'function' || target.fetch._pipelineTraceWrapped) return;
      fetchPatched = true;
      const original = target.fetch;
      const wrapped = function(input) {
        const url = String(typeof input === 'string' ? input : input?.url || '');
        const started = now();
        let response;
        try { response = original.apply(this, arguments); }
        catch (error) {
          if (RELEVANT_NETWORK.test(url)) append('network', { url, reason: url, durationMs: now() - started, error: String(error?.message || error), health: /\/health/i.test(url) });
          throw error;
        }
        if (!RELEVANT_NETWORK.test(url) || /pipeline-trace/i.test(url)) return response;
        return Promise.resolve(response).then((value) => {
          append('network', { url, reason: url, durationMs: now() - started, status: value?.status ?? null, health: /\/health/i.test(url) });
          return value;
        }, (error) => {
          append('network', { url, reason: url, durationMs: now() - started, error: String(error?.message || error), health: /\/health/i.test(url) });
          throw error;
        });
      };
      wrapped._pipelineTraceWrapped = true;
      target.fetch = wrapped;
    };

    const installPerformanceObservers = () => {
      if (typeof target.PerformanceObserver !== 'function' || performanceObservers.length) return;
      try {
        const longTasks = new target.PerformanceObserver((list) => {
          for (const entry of list.getEntries()) append('long-task', { durationMs: entry.duration, startTime: entry.startTime });
        });
        longTasks.observe({ entryTypes: ['longtask'] });
        performanceObservers.push(longTasks);
      } catch {}
      try {
        const layoutShifts = new target.PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.hadRecentInput) continue;
            append('layout-shift', { value: entry.value, durationMs: entry.duration || 0, sources: entry.sources?.length || 0 });
          }
        });
        layoutShifts.observe({ type: 'layout-shift', buffered: true });
        performanceObservers.push(layoutShifts);
      } catch {}
      installs.observers = performanceObservers.length + (mutationObserver ? 1 : 0);
    };

    const shutdown = () => {
      if (!events.length || typeof target.navigator?.sendBeacon !== 'function') return false;
      try {
        const body = JSON.stringify({ evidence: buildEvidence('renderer-shutdown'), reason: 'renderer-shutdown' });
        return target.navigator.sendBeacon('/api/diagnostics/pipeline-trace', new target.Blob([body], { type: 'application/json' }));
      } catch { return false; }
    };

    const install = () => {
      if (installed) return diagnostics();
      installed = true;
      patchFetch();
      installPerformanceObservers();
      installFrameProbe();
      if (typeof target.addEventListener === 'function') {
        target.addEventListener('pagehide', shutdown, { capture: true });
        target.addEventListener('blur', () => {
          if (!recording) stopFrameProbe();
        });
        // Register in the ordinary phase. The dashboard's earlier focus handler
        // establishes the renderer barrier before this diagnostic loop resumes.
        target.addEventListener('focus', resumeFrameProbeAfterFocusPaint);
        installs.listeners += 3;
      }
      emitStatus('ready');
      return diagnostics();
    };

    const detachPipeline = () => {
      for (const [name, handler] of pipelineListeners) pipelineContainer?.removeEventListener?.(name, handler);
      installs.listeners = Math.max(0, installs.listeners - pipelineListeners.length);
      pipelineListeners.length = 0;
      mutationObserver?.disconnect?.();
      mutationObserver = null;
      pipelineContainer = null;
      pipelineStateProvider = null;
      lastPipelineStateMono = -Infinity;
      lastPipelineState = {};
      lastScrollSample = null;
      lastAttachmentEvent = null;
      lastRelevantActivityEvent = null;
      lastRelevantActivityMono = -Infinity;
      lastUserScrollActivityMono = -Infinity;
      installs.observers = performanceObservers.length;
    };

    const attachPipeline = (container, stateProvider) => {
      install();
      if (!container) return false;
      if (pipelineContainer === container) {
        if (typeof stateProvider === 'function') pipelineStateProvider = stateProvider;
        return true;
      }
      detachPipeline();
      pipelineContainer = container;
      pipelineStateProvider = typeof stateProvider === 'function' ? stateProvider : null;
      lastPipelineStateMono = -Infinity;
      lastPipelineState = {};
      lastScrollSample = null;
      const handlers = {
        wheel: recordInput,
        scroll: recordScroll,
        touchstart: recordInput,
        touchmove: recordInput,
        touchend: recordInput,
        pointerdown: recordInput,
        pointermove: recordInput,
        pointerup: recordInput,
        keydown: recordInput,
      };
      Object.entries(handlers).forEach(([name, handler]) => {
        container.addEventListener?.(name, handler, { passive: true });
        pipelineListeners.push([name, handler]);
      });
      installs.listeners += pipelineListeners.length;
      if (typeof target.MutationObserver === 'function') {
        try {
          mutationObserver = new target.MutationObserver(recordMutationBatch);
          mutationObserver.observe(container, { childList: true, subtree: true, attributes: true, characterData: true });
        } catch { mutationObserver = null; }
      }
      installs.observers = performanceObservers.length + (mutationObserver ? 1 : 0);
      append('pipeline-attached', {});
      return true;
    };

    const start = () => {
      install();
      events = [];
      sequence = 0;
      originMono = now();
      originWallMs = wallNow();
      traceId = `pipeline-${originWallMs}`;
      recording = true;
      correctionTimes.length = 0;
      recentIncidents.clear();
      lastInputMono = -Infinity;
      lastMutation = null;
      lastRefresh = null;
      lastMemoryBytes = null;
      lastScrollSample = null;
      lastAttachmentEvent = null;
      lastRelevantActivityEvent = null;
      lastRelevantActivityMono = -Infinity;
      lastUserScrollActivityMono = -Infinity;
      installFrameProbe();
      if (!memoryTimer && typeof target.setInterval === 'function') {
        memoryTimer = target.setInterval(sampleMemory, 2000);
        installs.timers = 1;
      }
      append('trace-start', { clearedPriorState: true });
      if (pipelineContainer) append('pipeline-attached', { reattachedForManualTrace: true });
      sampleMemory();
      return emitStatus('recording', { summary: 'Pipeline trace recording is active.' });
    };

    const stopAndSave = async () => {
      if (!recording) return emitStatus('idle', { summary: 'No active Pipeline trace.' });
      append('trace-stop', {});
      recording = false;
      if (memoryTimer) target.clearInterval?.(memoryTimer);
      memoryTimer = null;
      installs.timers = 0;
      if (!frameProbeShouldRun()) stopFrameProbe();
      emitStatus('saving');
      try {
        const evidence = buildEvidence('operator-stop');
        const result = await postEvidence(evidence, 'operator-stop');
        return emitStatus('saved', {
          location: result?.location || null,
          summary: result?.summary || `Saved ${evidence.events.length} correlated events.`,
          diagnosis: result?.diagnosis || evidence.diagnosis.slice(0, 3),
        });
      } catch (error) {
        return emitStatus('save-failed', { error: String(error?.message || error), summary: 'Pipeline trace could not be saved.' });
      }
    };

    function diagnostics() {
      return Object.freeze({
        recording,
        eventCount: events.length,
        eventLimit,
        rollingLimit,
        traceId,
        listeners: installs.listeners,
        observers: installs.observers,
        timers: installs.timers,
        animationFrames: installs.animationFrames,
        pipelineAttached: !!pipelineContainer,
        automaticCaptureArmed: !!pipelineContainer && !!lastRelevantActivityEvent
          && lastRelevantActivityMono >= finite(lastAttachmentEvent?.monoMs, Infinity),
        automaticCooldownIncidents: lastAutoFlushWallMsByIncident.size,
        automaticSavesInFlight: autoFlushInFlightByIncident.size,
      });
    }

    const snapshot = () => ({ ...buildEvidence(recording ? 'active-snapshot' : 'rolling-snapshot') });

    install();
    return Object.freeze({
      attachPipeline,
      buildDiagnosis: rankDiagnosis,
      diagnostics,
      onPipelineActivity,
      record,
      recordIncident: incident,
      recordScrollCorrection,
      shutdown,
      snapshot,
      start,
      stopAndSave,
    });
  }

  return Object.freeze({ createRecorder, rankDiagnosis });
});
