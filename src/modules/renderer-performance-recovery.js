// Renderer performance recovery primitives. Classic-script UMD so the same
// deterministic normalization and attribution logic can run in browser tests.
(function installRendererPerformanceRecovery(root, factory) {
  const api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.OrbitRendererPerformanceRecovery = api;
})(typeof globalThis !== 'undefined' ? globalThis : window, function createRendererPerformanceRecovery(root) {
  'use strict';

  const QUEUE_MUTATION_ALIASES = new Set(['queue-update', 'pipeline-refresh', 'queue-updated']);
  const DEFAULT_FLAGS = Object.freeze({
    canonicalQueueMutationNormalization: true,
    singleQueueMutationCommit: true,
    conservationGenerationFence: true,
    currentTaskAttribution: true,
    pipelineHistoryVirtualization: true,
    pipelineKeyedNodeIndex: true,
    pipelineDeltaOnlyPolling: true,
    pipelineBoundedDomReconciliation: true,
    pipelineBoundedRefreshAuthority: true,
  });
  const METRIC_DEFAULTS = Object.freeze({
    queueEventsReceived: 0,
    logicalMutationsApplied: 0,
    duplicateMutationsDropped: 0,
    storeTransactions: 0,
    reconcileScheduled: 0,
    reconciliationPasses: 0,
    conservationChecks: 0,
    conservationViolations: 0,
    conservationRepairs: 0,
    selfHealEvents: 0,
    selfHealNoopSuppressed: 0,
    structuralDomWrites: 0,
    keyedRowPatches: 0,
    historyCardsMounted: 0,
    historyCardsUnmounted: 0,
    historyWindowCommits: 0,
    historyOffscreenMutations: 0,
    pipelineNodeIndexRebuilds: 0,
    pipelineNodeIndexRejects: 0,
    unchangedPolls: 0,
    unchangedSnapshotStructuralWrites: 0,
    rendererLongTasks: 0,
    unattributedFreezes: 0,
    recoverySnapshots: 0,
    logicalReconcilePlans: 0,
    physicalReconcileSlices: 0,
    reconcilePlansCoalesced: 0,
    reconcilePlansCancelled: 0,
    staleReconcileSlicesDiscarded: 0,
    reconcilePlanFailures: 0,
    reconcileShadowDivergences: 0,
    reconcileRecoverySnapshots: 0,
    refreshRequests: 0,
    refreshRequestsJoined: 0,
    refreshRequestsCancelled: 0,
    refreshStaleResultsDiscarded: 0,
    refreshUnchangedBypasses: 0,
    refreshCacheReuses: 0,
    refreshNetworkRequests: 0,
    refreshErrors: 0,
    causalEventsReceived: 0,
    causalEventsMissing: 0,
    causalTransportOver200ms: 0,
    causalPhasesRecorded: 0,
  });

  function flag(name) {
    const override = root.__ORBIT_PERF_RECOVERY_FLAGS__?.[name];
    if (typeof override === 'boolean') return override;
    try {
      const stored = root.localStorage?.getItem?.(`orbit.perfRecovery.${name}`);
      if (stored === '0' || stored === 'false') return false;
      if (stored === '1' || stored === 'true') return true;
    } catch {}
    return DEFAULT_FLAGS[name] !== false;
  }

  function setFlag(name, enabled) {
    if (!(name in DEFAULT_FLAGS)) return false;
    if (!root.__ORBIT_PERF_RECOVERY_FLAGS__) root.__ORBIT_PERF_RECOVERY_FLAGS__ = {};
    root.__ORBIT_PERF_RECOVERY_FLAGS__[name] = enabled === true;
    try { root.localStorage?.setItem?.(`orbit.perfRecovery.${name}`, enabled ? '1' : '0'); } catch {}
    return true;
  }

  function createMetrics() {
    let counters = { ...METRIC_DEFAULTS };
    const increment = (name, amount = 1) => {
      if (!(name in counters)) counters[name] = 0;
      counters[name] += Number(amount) || 0;
      return counters[name];
    };
    const reset = () => { counters = { ...METRIC_DEFAULTS }; };
    const snapshot = () => {
      let domNodes = null;
      let listenerCount = null;
      try { domNodes = root.document?.getElementsByTagName?.('*')?.length ?? null; } catch {}
      try { listenerCount = root.__orbitListenerCount?.() ?? null; } catch {}
      return Object.freeze({ ...counters, domNodes, listenerCount });
    };
    return Object.freeze({ increment, reset, snapshot });
  }

  const metrics = createMetrics();

  function cleanIdentityPart(value) {
    if (value === undefined || value === null || value === '') return '';
    return String(value).trim();
  }

  function queueMutationIdentity(event = {}, { allowTransportFallback = true } = {}) {
    const project = cleanIdentityPart(event.project ?? event.slug);
    const rowId = cleanIdentityPart(event.queueRowId ?? event.queue_row_id ?? event.rowId ?? event.id);
    const operation = cleanIdentityPart(event.operation ?? event.action ?? event.kind);
    // Canonical queue publications now carry a publication-specific mutation
    // identity, while their compatibility aliases may only carry the shared
    // snapshot/revision identity. Prefer that shared durable boundary so both
    // representations collapse to one logical mutation; causalId remains on
    // the event for end-to-end attribution and is not used as a dedupe key.
    const dataVersion = cleanIdentityPart(event.dataVersion ?? event.data_version ?? event.snapshotRevision ?? event.snapshot_revision ?? event.serverGeneration ?? event.server_generation);
    if (dataVersion) return { id: `data:${project}:${dataVersion}`, source: 'data-version', durable: true };
    const revision = cleanIdentityPart(event.revision ?? event.rowRevision ?? event.row_revision ?? event.sequenceRevision ?? event.sequence_revision);
    if (revision) return { id: `revision:${project}:${rowId}:${operation}:${revision}`, source: 'revision', durable: true };
    const explicit = cleanIdentityPart(event.mutationId ?? event.mutation_id ?? event.operationId ?? event.operation_id);
    if (explicit) return { id: `mutation:${explicit}`, source: 'mutation-id', durable: true };
    const updatedAt = cleanIdentityPart(event.updatedAt ?? event.updated_at);
    if (updatedAt && rowId) return { id: `updated:${project}:${rowId}:${operation}:${updatedAt}`, source: 'updated-at', durable: true };
    const seq = cleanIdentityPart(event.seq ?? event.sequence);
    if (allowTransportFallback && seq) return { id: `transport:${seq}`, source: 'sequence', durable: false };
    return { id: '', source: 'batch-only', durable: false };
  }

  function batchAliasKey(event = {}) {
    const identity = queueMutationIdentity(event, { allowTransportFallback: false });
    if (identity.id) return identity.id;
    const project = cleanIdentityPart(event.project ?? event.slug);
    const rowId = cleanIdentityPart(event.queueRowId ?? event.queue_row_id ?? event.rowId ?? event.id);
    const operation = cleanIdentityPart(event.operation ?? event.action ?? event.kind);
    const status = cleanIdentityPart(event.status);
    return `batch:${project}:${rowId}:${operation}:${status}`;
  }

  function createQueueMutationNormalizer({ ledgerLimit = 512 } = {}) {
    const durableLedger = new Map();
    const remember = (id) => {
      if (!id) return;
      durableLedger.delete(id);
      durableLedger.set(id, true);
      while (durableLedger.size > ledgerLimit) durableLedger.delete(durableLedger.keys().next().value);
    };
    const normalizeBatch = (input) => {
      const batch = Array.isArray(input) ? input : [];
      if (!flag('canonicalQueueMutationNormalization')) return batch;
      const canonicalIdentities = new Set();
      batch.forEach((event) => {
        if (event?.type !== 'queue:changed') return;
        const identity = queueMutationIdentity(event, { allowTransportFallback: false });
        if (identity.durable && identity.id) canonicalIdentities.add(identity.id);
      });
      const groups = new Map();
      batch.forEach((event, index) => {
        if (!QUEUE_MUTATION_ALIASES.has(event?.type)) return;
        metrics.increment('queueEventsReceived');
        const key = batchAliasKey(event);
        const group = groups.get(key) || { key, firstIndex: index, events: [] };
        group.events.push(event);
        groups.set(key, group);
      });
      if (groups.size === 0) {
        canonicalIdentities.forEach(remember);
        return batch;
      }
      const replacementByIndex = new Map();
      const removed = new Set();
      for (const group of groups.values()) {
        const newest = group.events.reduce((left, right) => Number(right?.seq || 0) >= Number(left?.seq || 0) ? right : left);
        const identity = queueMutationIdentity(newest);
        const durableId = identity.durable ? identity.id : '';
        group.events.forEach((event) => removed.add(event));
        if (durableId && (durableLedger.has(durableId) || canonicalIdentities.has(durableId))) {
          metrics.increment('duplicateMutationsDropped', group.events.length);
          continue;
        }
        if (durableId) remember(durableId);
        const legacyTypes = [...new Set(group.events.map((event) => event.type))];
        const canonical = Object.freeze({
          ...newest,
          type: 'queue:mutation',
          legacyTypes: Object.freeze(legacyTypes),
          mutationId: identity.id || `batch:${cleanIdentityPart(newest?.seq ?? group.firstIndex)}`,
          mutationIdentitySource: identity.source,
          aliasEventCount: group.events.length,
        });
        replacementByIndex.set(group.firstIndex, canonical);
        metrics.increment('duplicateMutationsDropped', Math.max(0, group.events.length - 1));
      }
      const normalized = [];
      batch.forEach((event, index) => {
        if (replacementByIndex.has(index)) normalized.push(replacementByIndex.get(index));
        if (!removed.has(event)) normalized.push(event);
      });
      canonicalIdentities.forEach(remember);
      return normalized;
    };
    return Object.freeze({ normalizeBatch, size: () => durableLedger.size, clear: () => durableLedger.clear() });
  }

  const queueMutations = createQueueMutationNormalizer();

  function monotonicNow() {
    try { return Number(root.performance?.now?.()) || 0; } catch { return 0; }
  }

  function createTaskAttribution({ historyLimit = 4096, retentionMs = 60_000 } = {}) {
    let nextId = 1;
    const active = [];
    const history = [];
    const prune = (now = monotonicNow()) => {
      while (history.length > historyLimit || (history.length && now - history[0].endMono > retentionMs)) history.shift();
    };
    const begin = (meta = {}) => {
      const startMono = monotonicNow();
      const queuedMono = Number(meta.queuedMono);
      const task = {
        taskId: cleanIdentityPart(meta.taskId) || `renderer-${nextId++}`,
        owner: cleanIdentityPart(meta.owner) || 'renderer',
        name: cleanIdentityPart(meta.name) || 'renderer-task',
        mutationId: cleanIdentityPart(meta.mutationId) || null,
        causalId: cleanIdentityPart(meta.causalId ?? meta.mutationId) || null,
        eventType: cleanIdentityPart(meta.eventType) || null,
        generation: cleanIdentityPart(meta.generation) || null,
        startMono,
        endMono: null,
        queueDelayMs: Number.isFinite(queuedMono) ? Math.max(0, startMono - queuedMono) : null,
        nestedOperationStack: active.map((entry) => ({ taskId: entry.taskId, name: entry.name, owner: entry.owner })),
      };
      active.push(task);
      return task;
    };
    const end = (task) => {
      if (!task || task.endMono != null) return task || null;
      task.endMono = monotonicNow();
      task.syncWorkMs = Math.max(0, task.endMono - task.startMono);
      const index = active.lastIndexOf(task);
      if (index >= 0) active.splice(index, 1);
      history.push(Object.freeze({ ...task, nestedOperationStack: Object.freeze(task.nestedOperationStack.slice()) }));
      prune(task.endMono);
      return task;
    };
    const run = (meta, fn) => {
      const task = begin(meta);
      try {
        const result = fn();
        // A promise's settlement time is wall/network wait, not synchronous
        // renderer work. End attribution as soon as the callback yields. Callers
        // wrap each post-await continuation in its own task when it resumes.
        if (result && typeof result.then === 'function') {
          end(task);
          return result;
        }
        end(task);
        return result;
      } catch (error) {
        end(task);
        throw error;
      }
    };
    const resolveInterval = (startMono, endMono) => {
      if (!flag('currentTaskAttribution')) return null;
      const start = Number(startMono);
      const endAt = Number(endMono);
      if (!Number.isFinite(start) || !Number.isFinite(endAt) || endAt < start) return null;
      const candidates = [...history, ...active.map((task) => ({ ...task, endMono: monotonicNow() }))]
        .filter((task) => task.startMono <= endAt && Number(task.endMono) >= start)
        .map((task) => ({ task, overlap: Math.max(0, Math.min(Number(task.endMono), endAt) - Math.max(task.startMono, start)) }))
        .filter((entry) => entry.overlap > 0)
        .sort((left, right) => right.overlap - left.overlap || right.task.startMono - left.task.startMono);
      if (!candidates.length) return null;
      const task = candidates[0].task;
      return Object.freeze({
        taskId: task.taskId,
        owner: task.owner,
        name: task.name,
        startMono: task.startMono,
        endMono: Number(task.endMono),
        queueDelayMs: task.queueDelayMs,
        syncWorkMs: task.syncWorkMs ?? Math.max(0, Number(task.endMono) - task.startMono),
        mutationId: task.mutationId,
        causalId: task.causalId,
        eventType: task.eventType,
        generation: task.generation,
        nestedOperationStack: task.nestedOperationStack || [],
      });
    };
    const snapshot = () => Object.freeze({
      active: active.map((task) => ({ ...task })),
      history: history.map((task) => ({ ...task })),
    });
    return Object.freeze({ begin, end, run, resolveInterval, snapshot });
  }

  const tasks = createTaskAttribution();

  function createPhaseLedger({ historyLimit = 4096 } = {}) {
    const records = [];
    const percentile = (values, fraction) => values.length
      ? values[Math.min(values.length - 1, Math.max(0, Math.ceil(values.length * fraction) - 1))]
      : 0;
    const record = (entry = {}) => {
      const next = Object.freeze({
        name: cleanIdentityPart(entry.name) || 'unknown',
        durationMs: Math.max(0, Number(entry.durationMs) || 0),
        blockedMs: Math.max(0, Number(entry.blockedMs) || 0),
        waitMs: Math.max(0, Number(entry.waitMs) || 0),
        payloadBytes: Math.max(0, Number(entry.payloadBytes) || 0),
        generation: cleanIdentityPart(entry.generation) || null,
        revision: cleanIdentityPart(entry.revision) || null,
        trigger: cleanIdentityPart(entry.trigger) || null,
        outcome: cleanIdentityPart(entry.outcome) || 'complete',
        visibleImpact: entry.visibleImpact === true,
        mutationId: cleanIdentityPart(entry.mutationId) || null,
        causalId: cleanIdentityPart(entry.causalId ?? entry.mutationId) || null,
      });
      records.push(next);
      while (records.length > historyLimit) records.shift();
      return next;
    };
    const snapshot = () => {
      const byName = new Map();
      for (const entry of records) {
        const group = byName.get(entry.name) || [];
        group.push(entry);
        byName.set(entry.name, group);
      }
      const summary = Object.fromEntries([...byName.entries()].map(([name, entries]) => {
        const blocked = entries.map((entry) => entry.blockedMs).sort((a, b) => a - b);
        return [name, Object.freeze({
          count: entries.length,
          totalDurationMs: entries.reduce((total, entry) => total + entry.durationMs, 0),
          totalBlockedMs: entries.reduce((total, entry) => total + entry.blockedMs, 0),
          totalWaitMs: entries.reduce((total, entry) => total + entry.waitMs, 0),
          payloadBytes: entries.reduce((total, entry) => total + entry.payloadBytes, 0),
          p95Ms: percentile(blocked, 0.95),
          maxMs: blocked.at(-1) || 0,
          visibleImpactCount: entries.filter((entry) => entry.visibleImpact).length,
        })];
      }));
      const ranked = Object.entries(summary)
        .sort((left, right) => right[1].totalBlockedMs - left[1].totalBlockedMs
          || right[1].count - left[1].count)
        .map(([name, values]) => Object.freeze({ name, ...values }));
      return Object.freeze({ records: Object.freeze(records.slice()), summary: Object.freeze(summary), ranked: Object.freeze(ranked) });
    };
    const reset = () => { records.length = 0; };
    return Object.freeze({ record, reset, snapshot });
  }

  const pipelineRefreshPhases = createPhaseLedger();

  function createCausalityLedger({
    historyLimit = 1024,
    phaseHistoryLimit = 2048,
    activePhaseLimit = 256,
    maxBatchIds = 16,
    nowEpoch = () => Date.now(),
    nowMono = monotonicNow,
  } = {}) {
    const events = new Map();
    const phases = [];
    const activePhases = new Map();
    let nextPhaseId = 1;

    const eventIdentity = (event = {}) => cleanIdentityPart(
      event.causalId
      ?? event.causal_id
      ?? event.mutationId
      ?? event.mutation_id
      ?? event.eventId
      ?? event.event_id,
    ) || (event.seq == null ? '' : `transport:${cleanIdentityPart(event.seq)}`);

    const pruneEvents = () => {
      while (events.size > historyLimit) events.delete(events.keys().next().value);
    };

    const observeEvent = (event = {}) => {
      const causalId = eventIdentity(event);
      if (!causalId) {
        metrics.increment('causalEventsMissing');
        return null;
      }
      const receivedAtMs = Number(nowEpoch()) || 0;
      const publishedAtMs = Number(event.ts ?? event.publishedAtMs ?? event.published_at_ms);
      const serverStartedAtMs = Number(event.causalStartedAtMs ?? event.causal_started_at_ms);
      const transportLatencyMs = Number.isFinite(publishedAtMs)
        ? Math.max(0, receivedAtMs - publishedAtMs)
        : null;
      const endToRendererMs = Number.isFinite(serverStartedAtMs)
        ? Math.max(0, receivedAtMs - serverStartedAtMs)
        : null;
      const record = Object.freeze({
        causalId,
        eventId: cleanIdentityPart(event.eventId ?? event.event_id) || null,
        mutationId: cleanIdentityPart(event.mutationId ?? event.mutation_id) || null,
        eventType: cleanIdentityPart(event.type) || 'unknown',
        project: cleanIdentityPart(event.project ?? event.slug).slice(0, 128) || null,
        queueRowId: event.queueRowId ?? event.queue_row_id ?? event.rowId ?? event.id ?? null,
        serverStartedAtMs: Number.isFinite(serverStartedAtMs) ? serverStartedAtMs : null,
        publishedAtMs: Number.isFinite(publishedAtMs) ? publishedAtMs : null,
        receivedAtMs,
        receivedMono: Number(nowMono()) || 0,
        transportLatencyMs,
        endToRendererMs,
      });
      events.delete(causalId);
      events.set(causalId, record);
      pruneEvents();
      metrics.increment('causalEventsReceived');
      if (transportLatencyMs != null && transportLatencyMs > 200) {
        metrics.increment('causalTransportOver200ms');
      }
      return record;
    };

    const batch = (input = []) => {
      const ids = [];
      let overflow = 0;
      let queuedMono = null;
      let serverStartedAtMs = null;
      for (const event of Array.isArray(input) ? input : []) {
        const id = eventIdentity(event);
        if (id && !ids.includes(id)) {
          if (ids.length < maxBatchIds) ids.push(id);
          else overflow += 1;
        }
        const eventQueuedMono = Number(event?.__orbitQueuedMono);
        if (Number.isFinite(eventQueuedMono)) {
          queuedMono = queuedMono == null ? eventQueuedMono : Math.min(queuedMono, eventQueuedMono);
        }
        const eventStartedAtMs = Number(event?.causalStartedAtMs ?? event?.causal_started_at_ms);
        if (Number.isFinite(eventStartedAtMs)) {
          serverStartedAtMs = serverStartedAtMs == null
            ? eventStartedAtMs
            : Math.min(serverStartedAtMs, eventStartedAtMs);
        }
      }
      const primaryCausalId = ids[0] || null;
      return Object.freeze({
        causalIds: Object.freeze(ids),
        primaryCausalId,
        mutationId: primaryCausalId,
        eventCount: Array.isArray(input) ? input.length : 0,
        overflow,
        queuedMono,
        serverStartedAtMs,
      });
    };

    const recordPhase = (record) => {
      phases.push(Object.freeze(record));
      while (phases.length > phaseHistoryLimit) phases.shift();
      metrics.increment('causalPhasesRecorded');
      return phases.at(-1) || null;
    };

    const beginPhase = (meta = {}) => {
      const causalId = cleanIdentityPart(meta.causalId ?? meta.mutationId);
      if (!causalId) return null;
      const phase = {
        phaseId: `causal-phase-${nextPhaseId++}`,
        causalId,
        name: cleanIdentityPart(meta.name) || 'renderer-phase',
        owner: cleanIdentityPart(meta.owner) || 'renderer',
        startedMono: Number(nowMono()) || 0,
        outcome: null,
      };
      activePhases.set(phase.phaseId, phase);
      while (activePhases.size > activePhaseLimit) {
        const oldestKey = activePhases.keys().next().value;
        const oldest = activePhases.get(oldestKey);
        activePhases.delete(oldestKey);
        const endedMono = Number(nowMono()) || oldest.startedMono;
        recordPhase({
          ...oldest,
          endedMono,
          durationMs: Math.max(0, endedMono - oldest.startedMono),
          outcome: 'evicted-active-phase',
        });
      }
      return phase;
    };

    const endPhase = (phase, outcome = 'complete', details = {}) => {
      if (!phase || !activePhases.has(phase.phaseId)) return null;
      activePhases.delete(phase.phaseId);
      const endedMono = Number(nowMono()) || phase.startedMono;
      const record = {
        ...phase,
        endedMono,
        durationMs: Math.max(0, endedMono - phase.startedMono),
        outcome: cleanIdentityPart(outcome) || 'complete',
        generation: cleanIdentityPart(details.generation) || null,
        revision: cleanIdentityPart(details.revision) || null,
        affectedCount: Math.max(0, Number(details.affectedCount) || 0),
      };
      return recordPhase(record);
    };

    const snapshot = () => {
      const eventRecords = [...events.values()];
      const transportSamples = eventRecords
        .map((entry) => entry.transportLatencyMs)
        .filter(Number.isFinite)
        .sort((left, right) => left - right);
      return Object.freeze({
        events: Object.freeze(eventRecords),
        phases: Object.freeze(phases.slice()),
        activePhases: Object.freeze([...activePhases.values()].map((entry) => ({ ...entry }))),
        maxTransportLatencyMs: transportSamples.at(-1) ?? null,
      });
    };

    const reset = () => {
      events.clear();
      phases.length = 0;
      activePhases.clear();
    };

    return Object.freeze({ eventIdentity, observeEvent, batch, beginPhase, endPhase, snapshot, reset });
  }

  const causality = createCausalityLedger();

  // q12603's renderer read held generation 2251 for >462s despite 8s fetch
  // and 5s reconciliation bounds. Reuse the existing 30s renderer operation
  // bound for the entire authority generation, including body/normalization waits.
  function createPipelineRefreshAuthority({ now = monotonicNow, timeoutMs = 30_000 } = {}) {
    let nextGeneration = 1;
    let active = null;
    const history = [];
    const snapshotEntry = (entry, outcome = entry?.outcome || 'active') => entry ? Object.freeze({
      generation: entry.generation,
      key: entry.key,
      dataKey: entry.dataKey,
      reason: entry.reason,
      reasons: Object.freeze([...entry.reasons]),
      queuedMono: entry.queuedMono,
      startedMono: entry.startedMono,
      queueDelayMs: entry.queueDelayMs,
      outcome,
      cancelReason: entry.cancelReason || null,
    }) : null;
    const isCurrent = (entry) => entry != null && active === entry && !entry.signal.aborted;
    const cancel = (entry, reason = 'superseded') => {
      if (!entry || entry.outcome !== 'active') return false;
      entry.outcome = 'cancelled';
      entry.cancelReason = String(reason);
      clearTimeout(entry.timer);
      entry.release?.(Object.freeze({ applied: false, stale: true, generation: entry.generation }));
      try { entry.controller.abort(entry.cancelReason); } catch { entry.controller.abort(); }
      history.push(snapshotEntry(entry));
      if (active === entry) active = null;
      metrics.increment('refreshRequestsCancelled');
      return true;
    };
    const run = (request = {}, execute) => {
      if (typeof execute !== 'function') throw new TypeError('pipeline refresh execute callback is required');
      const key = cleanIdentityPart(request.key) || 'pipeline:default';
      const reason = cleanIdentityPart(request.reason) || 'poll';
      const queuedMono = Number.isFinite(Number(request.queuedMono)) ? Number(request.queuedMono) : now();
      metrics.increment('refreshRequests');
      if (active && now() - active.admittedMono >= timeoutMs) cancel(active, 'expired');
      if (active && active.key === key && active.outcome === 'active' && request.force !== true) {
        active.reasons.add(reason);
        metrics.increment('refreshRequestsJoined');
        return Object.freeze({ action: 'joined', generation: active.generation, promise: active.promise });
      }
      if (active) cancel(active, `superseded-by:${key}`);
      const Controller = root.AbortController || globalThis.AbortController;
      const controller = Controller ? new Controller() : {
        signal: { aborted: false, reason: null },
        abort(cancelReason) { this.signal.aborted = true; this.signal.reason = cancelReason || null; },
      };
      const entry = {
        generation: nextGeneration++, key, dataKey: cleanIdentityPart(request.dataKey) || key,
        reason, reasons: new Set([reason]),
        queuedMono, startedMono: null, queueDelayMs: null, controller, signal: controller.signal,
        outcome: 'active', cancelReason: null, promise: null,
        admittedMono: now(), timer: null, release: null,
      };
      active = entry;
      const cancelled = new Promise(resolve => { entry.release = resolve; });
      entry.timer = setTimeout(() => cancel(entry, 'read-timeout'), timeoutMs);
      entry.promise = Promise.race([cancelled, Promise.resolve().then(() => {
        if (!isCurrent(entry)) return null;
        entry.startedMono = now();
        entry.queueDelayMs = Math.max(0, entry.startedMono - queuedMono);
        return execute(Object.freeze({
          generation: entry.generation,
          key,
          dataKey: entry.dataKey,
          reason,
          signal: entry.signal,
          queueDelayMs: entry.queueDelayMs,
          isCurrent: () => isCurrent(entry),
        }));
      })]).then(
        (value) => {
          clearTimeout(entry.timer);
          if (!isCurrent(entry)) {
            metrics.increment('refreshStaleResultsDiscarded');
            return Object.freeze({ applied: false, stale: true, generation: entry.generation, value: null });
          }
          entry.outcome = 'complete';
          history.push(snapshotEntry(entry));
          active = null;
          return value;
        },
        (error) => {
          clearTimeout(entry.timer);
          if (!isCurrent(entry)) {
            metrics.increment('refreshStaleResultsDiscarded');
            return Object.freeze({ applied: false, stale: true, generation: entry.generation, value: null });
          }
          if (isCurrent(entry)) {
            entry.outcome = 'error';
            history.push(snapshotEntry(entry));
            active = null;
            metrics.increment('refreshErrors');
          }
          throw error;
        },
      );
      return Object.freeze({ action: 'started', generation: entry.generation, promise: entry.promise });
    };
    const snapshot = () => Object.freeze({
      active: snapshotEntry(active),
      history: Object.freeze(history.slice(-128)),
    });
    return Object.freeze({ cancel, isCurrent, run, snapshot });
  }

  // A plateau verdict must survive transient spikes: a scenario burst inside the
  // measurement window is not a leak, and a least-squares fit anchored on one
  // spiky endpoint reports growth that no raw trajectory shows.
  function medianOf(values) {
    if (!values.length) return 0;
    const sorted = Array.from(values).sort((left, right) => left - right);
    const middle = sorted.length >> 1;
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  const MAX_ROBUST_SLOPE_PAIRS = 200_000;
  // A growth rate that meets the budget fails; floating point must not decide
  // a tie at the threshold.
  const BUDGET_EPSILON = 1e-9;

  // Theil-Sen: the median pairwise slope. Its breakdown point is ~29%, so a
  // handful of spike samples cannot set the reported trend.
  function robustSlopePerMs(points) {
    if (points.length < 2) return 0;
    const stride = Math.max(1, Math.ceil(points.length / Math.sqrt(2 * MAX_ROBUST_SLOPE_PAIRS)));
    const slopes = [];
    for (let i = 0; i < points.length; i += stride) {
      for (let j = i + stride; j < points.length; j += stride) {
        const deltaX = points[j].x - points[i].x;
        if (deltaX > 0) slopes.push((points[j].y - points[i].y) / deltaX);
      }
    }
    return slopes.length ? medianOf(slopes) : 0;
  }

  // The baseline is the plateau level at the window start, not sample zero:
  // a single sample taken during a burst is not a baseline.
  function robustBaseline(points, slopePerMs) {
    const originX = points[0].x;
    return medianOf(points.map((point) => point.y - (slopePerMs * (point.x - originX))));
  }

  function evaluateMemoryPlateau(samples, options = {}) {
    const warmupMs = Math.max(0, Number(options.warmupMs) || 0);
    const minSamples = Math.max(3, Number(options.minSamples) || 8);
    const maxGrowthPerHourPct = Math.max(0, Number(options.maxGrowthPerHourPct) || 5);
    // Retained resource counts hold a tighter budget than process memory: a DOM
    // that gains 5%/hour is a leak long before a working set that does.
    const maxRetainedGrowthPerHourPct = Math.max(0, Number(options.maxRetainedGrowthPerHourPct) || 2);
    const requiredGroups = options.requiredGroups || ['renderer', 'server', 'terminal-helper', 'owned-child', 'aggregate'];
    const requiredResources = options.requiredResources || [
      'listeners', 'domNodes', 'observers', 'eventSources', 'documents', 'timers', 'workers', 'terminals',
    ];
    const postWarmup = (Array.isArray(samples) ? samples : [])
      .filter((sample) => Number(sample?.elapsedMs) >= warmupMs)
      .sort((left, right) => Number(left.elapsedMs) - Number(right.elapsedMs));
    const result = {
      verdict: 'insufficient-evidence', warmupMs, minSamples, maxGrowthPerHourPct, maxRetainedGrowthPerHourPct,
      postWarmupSampleCount: postWarmup.length, evenlySpaced: false, groups: {}, retainedResources: {}, reasons: [],
    };
    if (postWarmup.length < minSamples) {
      result.reasons.push(`requires at least ${minSamples} post-warm-up samples; received ${postWarmup.length}`);
      return Object.freeze(result);
    }
    const times = postWarmup.map((sample) => Number(sample.elapsedMs));
    const gaps = times.slice(1).map((value, index) => value - times[index]);
    // Median, not mean: the check exists to reject a series with a real hole,
    // and a median gap is not itself moved by the outlier it is testing for.
    // A robust slope needs no uniform spacing, so the band is a sanity bound.
    const referenceGap = medianOf(gaps);
    const maxGapRatio = Math.max(1.5, Number(options.maxGapRatio) || 2);
    result.evenlySpaced = referenceGap > 0
      && gaps.every((gap) => gap >= referenceGap * 0.5 && gap <= referenceGap * maxGapRatio);
    if (!result.evenlySpaced) result.reasons.push('post-warm-up samples are not evenly spaced');
    const regressionPerMs = (points) => {
      const meanX = points.reduce((total, point) => total + point.x, 0) / points.length;
      const meanY = points.reduce((total, point) => total + point.y, 0) / points.length;
      let numerator = 0;
      let denominator = 0;
      for (const point of points) {
        numerator += (point.x - meanX) * (point.y - meanY);
        denominator += (point.x - meanX) ** 2;
      }
      return denominator > 0 ? numerator / denominator : 0;
    };
    for (const group of requiredGroups) {
      const points = postWarmup.map((sample) => ({ x: Number(sample.elapsedMs), y: Number(sample.memoryBytes?.[group]) }))
        .filter((point) => Number.isFinite(point.y) && point.y >= 0);
      if (points.length !== postWarmup.length) {
        result.groups[group] = Object.freeze({ verdict: 'insufficient-evidence', sampleCount: points.length });
        result.reasons.push(`${group} memory is missing from one or more samples`);
        continue;
      }
      const slopePerMs = robustSlopePerMs(points);
      const baseline = Math.max(1, robustBaseline(points, slopePerMs));
      const slopeBytesPerHour = slopePerMs * 3_600_000;
      const growthPerHourPct = (slopeBytesPerHour / baseline) * 100;
      result.groups[group] = Object.freeze({
        // The budget is the failure threshold, not an allowance.
        verdict: growthPerHourPct < maxGrowthPerHourPct - BUDGET_EPSILON ? 'pass' : 'fail',
        sampleCount: points.length, baselineBytes: baseline, slopeBytesPerHour, growthPerHourPct,
        leastSquaresBytesPerHour: regressionPerMs(points) * 3_600_000,
      });
    }
    const resourceNames = new Set([
      ...requiredResources,
      ...postWarmup.flatMap((sample) => Object.keys(sample.retainedResources || {})),
    ]);
    for (const name of resourceNames) {
      const points = postWarmup.map((sample) => ({ x: Number(sample.elapsedMs), y: Number(sample.retainedResources?.[name]) }))
        .filter((point) => Number.isFinite(point.y));
      const complete = points.length === postWarmup.length;
      const slopePerMs = complete ? robustSlopePerMs(points) : null;
      const baseline = complete ? Math.max(1, robustBaseline(points, slopePerMs)) : null;
      const slopePerHour = complete ? slopePerMs * 3_600_000 : null;
      const growthPerHourPct = complete ? (slopePerHour / baseline) * 100 : null;
      result.retainedResources[name] = Object.freeze({
        sampleCount: points.length,
        slopePerHour,
        baselineCount: baseline,
        growthPerHourPct,
        leastSquaresPerHour: complete ? regressionPerMs(points) * 3_600_000 : null,
        verdict: !complete ? 'insufficient-evidence'
          : (growthPerHourPct < maxRetainedGrowthPerHourPct - BUDGET_EPSILON ? 'pass' : 'fail'),
      });
    }
    const groupVerdicts = Object.values(result.groups).map((entry) => entry.verdict);
    const resourceVerdicts = Object.values(result.retainedResources).map((entry) => entry.verdict);
    if (result.evenlySpaced && !groupVerdicts.includes('insufficient-evidence') && !resourceVerdicts.includes('insufficient-evidence')) {
      result.verdict = groupVerdicts.includes('fail') || resourceVerdicts.includes('fail') ? 'fail' : 'pass';
    }
    return Object.freeze(result);
  }

  function createPipelineReconcileAuthority({ now = monotonicNow } = {}) {
    let nextPlanId = 1;
    let active = null;
    const history = [];
    const compareRevision = (left, right) => {
      const storeDelta = Number(left?.storeRevision || 0) - Number(right?.storeRevision || 0);
      if (storeDelta) return storeDelta;
      return Number(left?.overlayRevision || 0) - Number(right?.overlayRevision || 0);
    };
    const snapshotPlan = (plan) => plan ? Object.freeze({
      logicalPlanId: plan.logicalPlanId,
      storeRevision: plan.storeRevision,
      overlayRevision: plan.overlayRevision,
      generation: plan.generation,
      mutationId: plan.mutationId,
      sections: Object.freeze(Array.from(plan.sections)),
      affectedKeys: Object.freeze(Array.from(plan.affectedKeys)),
      deadline: plan.deadline,
      interactionFence: plan.interactionFence,
      physicalSlices: plan.physicalSlices,
      phase: plan.phase,
      status: plan.status,
      cancelReason: plan.cancelReason || null,
    }) : null;
    const cancel = (plan, reason = 'cancelled') => {
      if (!plan || plan.status !== 'active') return false;
      plan.status = 'cancelled';
      plan.cancelReason = String(reason);
      try { plan.controller.abort(plan.cancelReason); } catch { plan.controller.abort(); }
      history.push(snapshotPlan(plan));
      if (active === plan) active = null;
      return true;
    };
    // An empty sections / affectedKeys set means "every section" / "every key".
    // Merging two scopes must therefore never narrow either one: unscoped on
    // either side stays unscoped. Adding a key to an empty set used to turn an
    // all-sections plan (a feed-filter switch) into a one-section plan, and a
    // superseding scoped poll plan used to drop the work of the plan it
    // replaced, so the switch never reached the sections it had to re-filter.
    const mergeScope = (target, values) => {
      if (target.size === 0) return target;
      const list = Array.isArray(values) ? values : Array.from(values || []);
      if (list.length === 0) { target.clear(); return target; }
      list.forEach((value) => target.add(String(value)));
      return target;
    };
    const admit = (request = {}) => {
      const incoming = {
        storeRevision: Number(request.storeRevision) || 0,
        overlayRevision: Number(request.overlayRevision) || 0,
      };
      incoming.generation = request.generation || `${incoming.storeRevision}:${incoming.overlayRevision}`;
      if (active && compareRevision(incoming, active) <= 0) {
        mergeScope(active.sections, request.sections);
        mergeScope(active.affectedKeys, request.affectedKeys);
        active.deadline = Math.max(active.deadline, Number(request.deadline) || active.deadline);
        return { action: 'coalesced', plan: active };
      }
      const superseded = active;
      if (superseded) cancel(superseded, `superseded-by:${incoming.generation}`);
      const Controller = root.AbortController || globalThis.AbortController;
      const controller = Controller ? new Controller() : {
        signal: { aborted: false, reason: null },
        abort(reason) { this.signal.aborted = true; this.signal.reason = reason || null; },
      };
      const plan = {
        logicalPlanId: request.logicalPlanId || `pipeline-plan-${nextPlanId++}`,
        storeRevision: incoming.storeRevision,
        overlayRevision: incoming.overlayRevision,
        generation: incoming.generation,
        mutationId: request.mutationId || null,
        sections: new Set((request.sections || []).map(String)),
        affectedKeys: new Set((request.affectedKeys || []).map(String)),
        deadline: Number(request.deadline) || (now() + 5000),
        controller,
        signal: controller.signal,
        interactionFence: request.interactionFence || null,
        physicalSlices: 0,
        phase: 'planning',
        status: 'active',
        cancelReason: null,
      };
      if (superseded) {
        // The superseded plan never committed, so its scope is still owed.
        mergeScope(plan.sections, superseded.sections);
        mergeScope(plan.affectedKeys, superseded.affectedKeys);
      }
      active = plan;
      return { action: superseded ? 'superseded' : 'started', plan, superseded };
    };
    const validate = (plan, current = {}) => {
      if (!plan || plan !== active || plan.status !== 'active' || plan.signal.aborted) return { ok: false, reason: 'inactive' };
      if (now() > plan.deadline) return { ok: false, reason: 'timeout' };
      if (Number(current.storeRevision) !== plan.storeRevision || Number(current.overlayRevision) !== plan.overlayRevision) {
        return { ok: false, reason: 'stale-revision' };
      }
      if (current.interactionFence !== undefined && current.interactionFence !== plan.interactionFence) {
        return { ok: false, reason: 'interaction-fence' };
      }
      return { ok: true, reason: null };
    };
    const beginSlice = (plan, phase) => {
      if (!plan || plan !== active || plan.status !== 'active') return null;
      plan.phase = String(phase || plan.phase || 'commit');
      plan.physicalSlices += 1;
      return Object.freeze({
        logicalPlanId: plan.logicalPlanId,
        physicalSlice: plan.physicalSlices,
        phase: plan.phase,
        generation: plan.generation,
        mutationId: plan.mutationId,
      });
    };
    const complete = (plan) => {
      if (!plan || plan !== active || plan.status !== 'active') return false;
      plan.status = 'complete';
      plan.phase = 'complete';
      history.push(snapshotPlan(plan));
      active = null;
      return true;
    };
    const snapshot = () => Object.freeze({
      active: snapshotPlan(active),
      history: Object.freeze(history.slice(-64)),
    });
    return Object.freeze({ admit, beginSlice, cancel, complete, validate, snapshot, active: () => active });
  }

  return Object.freeze({
    DEFAULT_FLAGS,
    QUEUE_MUTATION_ALIASES,
    flag,
    setFlag,
    metrics,
    queueMutationIdentity,
    createQueueMutationNormalizer,
    queueMutations,
    createTaskAttribution,
    createPhaseLedger,
    createCausalityLedger,
    createPipelineRefreshAuthority,
    createPipelineReconcileAuthority,
    evaluateMemoryPlateau,
    pipelineRefreshPhases,
    tasks,
    causality,
  });
});
