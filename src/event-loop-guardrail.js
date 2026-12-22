import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import { getHeavyOpIntervals, withHeavyOpAsync } from './heavy-op-breadcrumb.js';
import {
  beginBlockedSection,
  blockedSectionStats,
  endBlockedSection,
  getBlockedSections,
} from './blocked-section-recorder.js';

const DEFAULT_BUDGET_MS = 50;
const DEFAULT_HARD_MS = 250;
const DEFAULT_RESOLUTION_MS = 20;
const DEFAULT_PROBE_MS = 10;
const DEFAULT_THROTTLE_MS = 30_000;
const DEFAULT_STARTUP_GRACE_MS = 15_000;
const DEFAULT_BOOT_BUDGET_WINDOW_MS = 3 * 60_000;
const DEFAULT_BOOT_BUDGET_MAX_CULPRITS = 64;
const HISTORY_MAX_COUNT = 512;
const HISTORY_MAX_AGE_MS = 60_000;
const REQUEST_ATTRIBUTION_MIN_OVERLAP_FRACTION = 0.8;
const LONG_LIVED_REQUEST_AGE_MULTIPLIER = 4;
const FLIGHT_RECORDER_REQUEST_CAP = 4;
const PROCESS_START_ID = process.env.ORBIT_SERVER_INSTANCE_ID || randomUUID();

let _blockSequence = 0;
let _requestSequence = 0;
const _requestHistory = [];
const _gcHistory = [];

function positiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function pruneRing(ring, nowMono = performance.now()) {
  while (ring.length > HISTORY_MAX_COUNT) ring.shift();
  while (ring.length && nowMono - (ring[0].endedMono ?? nowMono) > HISTORY_MAX_AGE_MS) ring.shift();
}

function overlaps(interval, startMono, endMono) {
  return interval.startedMono <= endMono && (interval.endedMono == null || interval.endedMono >= startMono);
}

function overlapMs(interval, startMono, endMono) {
  return Math.max(0, Math.min(interval.endedMono ?? endMono, endMono) - Math.max(interval.startedMono, startMono));
}

function isLongLivedOpenRequest(request, blockDurationMs) {
  return request.endedMono == null && request.ageMs >= blockDurationMs * LONG_LIVED_REQUEST_AGE_MULTIPLIER;
}

function booleanEnv(value, fallback) {
  if (value === '1' || value === true || value === 'true') return true;
  if (value === '0' || value === false || value === 'false') return false;
  return fallback;
}

export function eventLoopExactAttributionEnabled(env = process.env) {
  return booleanEnv(env.ORBIT_EVENT_LOOP_EXACT_ATTRIBUTION, true);
}

function boundedIdentity(value, fallback = 'unknown', maxLength = 120) {
  const normalized = String(value || fallback)
    .replace(/[A-Za-z]:[\\/][^\s"']+/g, ':path')
    .replace(/(?:[A-Fa-f0-9]{24,}|[A-Za-z0-9_-]{40,})/g, ':redacted')
    .replace(/\s+/g, ' ')
    .trim();
  return (normalized || fallback).slice(0, maxLength);
}

export function resolveEventLoopGuardrailConfig(env = process.env, runtime = {}) {
  const budgetMs = positiveNumber(env.ORBIT_EVENT_LOOP_BUDGET_MS, DEFAULT_BUDGET_MS);
  const requestedHardMs = positiveNumber(env.ORBIT_EVENT_LOOP_HARD_MS, DEFAULT_HARD_MS);
  const hardMs = Math.max(budgetMs, requestedHardMs);
  const requestedStrict = env.ORBIT_EVENT_LOOP_STRICT === '1';
  const isPackaged = booleanEnv(runtime.isPackaged ?? env.ORBIT_IS_PACKAGED, true);
  const runtimeMode = String(runtime.runtimeMode ?? env.ORBIT_RUNTIME_MODE ?? 'production').toLowerCase();
  return {
    budgetMs,
    hardMs,
    requestedStrict,
    strict: requestedStrict,
    strictFatal: requestedStrict && !isPackaged && runtimeMode !== 'production',
    isPackaged,
    runtimeMode,
    resolutionMs: DEFAULT_RESOLUTION_MS,
    probeMs: DEFAULT_PROBE_MS,
    sampleMs: DEFAULT_PROBE_MS,
    throttleMs: positiveNumber(env.ORBIT_EVENT_LOOP_THROTTLE_MS, DEFAULT_THROTTLE_MS),
    startupGraceMs: positiveNumber(env.ORBIT_EVENT_LOOP_STARTUP_GRACE_MS, DEFAULT_STARTUP_GRACE_MS),
  };
}

/**
 * Aggregates the existing BlockEvent stream during boot without retaining events.
 * The server owns the resulting log line; this helper deliberately starts no monitor.
 */
export function createBootBudgetCollector({
  env = process.env,
  log = console.warn,
  windowMs = positiveNumber(env.ORBIT_BOOT_BUDGET_WINDOW_MS, DEFAULT_BOOT_BUDGET_WINDOW_MS),
  maxCulprits = positiveNumber(env.ORBIT_BOOT_BUDGET_MAX_CULPRITS, DEFAULT_BOOT_BUDGET_MAX_CULPRITS),
  setTimer = setTimeout,
} = {}) {
  const offenders = new Map();
  let totalBreaches = 0;
  let closed = false;

  const record = (blockEvent) => {
    if (closed || !blockEvent) return;
    totalBreaches += 1;
    const culprit = String(blockEvent.culprit || 'unattributed-main-loop');
    const key = offenders.has(culprit) || offenders.size < maxCulprits ? culprit : 'other-culprits';
    const prior = offenders.get(key) || { culprit: key, count: 0, totalBlockedMs: 0, maxSingleBlockMs: 0 };
    const durationMs = Math.max(0, Number(blockEvent.durationMs) || 0);
    prior.count += 1;
    prior.totalBlockedMs += durationMs;
    prior.maxSingleBlockMs = Math.max(prior.maxSingleBlockMs, durationMs);
    offenders.set(key, prior);
  };

  const emit = () => {
    if (closed) return;
    closed = true;
    const entries = [...offenders.values()];
    const summary = {
      type: 'event-loop-boot-budget-summary',
      windowMs,
      totalBreaches,
      uniqueCulprits: offenders.size,
      topByTotalBlockedMs: [...entries].sort((a, b) => b.totalBlockedMs - a.totalBlockedMs).slice(0, 10),
      topByMaxSingleBlockMs: [...entries].sort((a, b) => b.maxSingleBlockMs - a.maxSingleBlockMs).slice(0, 10),
    };
    try { log(`[event-loop] ${JSON.stringify(summary)}`); } catch { /* boot telemetry must never affect control flow */ }
  };

  const timer = setTimer(emit, windowMs);
  timer?.unref?.();
  return { record, emit, stop: emit };
}

export function normalizeRouteTemplate(method, routeTemplate) {
  const verb = String(method || 'UNKNOWN').toUpperCase().replace(/[^A-Z]/g, '') || 'UNKNOWN';
  let path = String(routeTemplate || '/').split('?')[0].split('#')[0];
  try { path = decodeURIComponent(path); } catch { /* retain encoded path */ }
  path = path
    .replace(/\b(?:bearer|token|key|secret)[-_]?[A-Za-z0-9._~-]+/gi, ':redacted')
    .replace(/\/[A-Fa-f0-9]{24,}(?=\/|$)/g, '/:id')
    .replace(/\/[A-Za-z0-9_-]{32,}(?=\/|$)/g, '/:redacted')
    .replace(/\/\d+(?=\/|$)/g, '/:id');
  return `${verb} ${path || '/'}`;
}

function provisionalRouteTemplate(rawPath) {
  const segments = String(rawPath || '/').split('?')[0].split('/');
  return segments.map((segment, index) => {
    if (!segment || segment.startsWith(':')) return segment;
    // Before Express selects a route, retain only the top-level resource name.
    // All deeper values are data until proven to be a route template.
    if (index === 1 && /^[a-z][a-z-]{0,20}$/i.test(segment)) return segment;
    return ':segment';
  }).join('/') || '/';
}

export function beginRequestInterval({
  id,
  method,
  routeTemplate,
  handlerId = null,
  handlerPhase = 'handler-sync',
  phaseKind = 'synchronous-handler',
  sourceRevision = null,
  parentId = null,
  resolveMetadata = null,
} = {}) {
  const request = {
    id: id || `r${++_requestSequence}`,
    method: String(method || 'UNKNOWN').toUpperCase(),
    routeTemplate: normalizeRouteTemplate(method, routeTemplate).replace(/^[A-Z]+\s+/, ''),
    handlerId: boundedIdentity(handlerId, 'express:unselected'),
    handlerPhase: boundedIdentity(handlerPhase, 'handler-sync', 64),
    phaseKind: boundedIdentity(phaseKind, 'synchronous-handler', 64),
    sourceRevision: sourceRevision ? boundedIdentity(sourceRevision, 'unknown', 64) : null,
    responseBytes: 0,
    routeFinal: false,
    resolveMetadata: typeof resolveMetadata === 'function' ? resolveMetadata : null,
    parentId,
    startedMono: performance.now(),
    endedMono: null,
  };
  _requestHistory.push(request);
  pruneRing(_requestHistory, request.startedMono);
  return request;
}

export function updateRequestInterval(request, {
  routeTemplate,
  handlerId,
  handlerPhase,
  phaseKind,
  sourceRevision,
  responseBytes,
  routeFinal,
} = {}) {
  if (!request || request.endedMono != null) return false;
  if (routeTemplate) request.routeTemplate = normalizeRouteTemplate(request.method, routeTemplate).replace(/^[A-Z]+\s+/, '');
  if (handlerId) request.handlerId = boundedIdentity(handlerId, request.handlerId);
  if (handlerPhase) request.handlerPhase = boundedIdentity(handlerPhase, request.handlerPhase, 64);
  if (phaseKind) request.phaseKind = boundedIdentity(phaseKind, request.phaseKind, 64);
  if (sourceRevision) request.sourceRevision = boundedIdentity(sourceRevision, 'unknown', 64);
  if (Number.isFinite(Number(responseBytes))) request.responseBytes = Math.max(0, Number(responseBytes));
  if (routeFinal === true) request.routeFinal = true;
  return true;
}

function resolveExpressRequestMetadata(req) {
  const routePath = Array.isArray(req?.route?.path) ? req.route.path[0] : req?.route?.path;
  if (!routePath) return null;
  const baseUrl = String(req.baseUrl || '').replace(/\/$/, '');
  const routeTemplate = `${baseUrl}${String(routePath).startsWith('/') ? routePath : `/${routePath}`}` || '/';
  const handlers = Array.isArray(req.route?.stack) ? req.route.stack : [];
  const named = [...handlers].reverse().map(layer => layer?.handle?.name || layer?.name)
    .find(name => name && !/^(?:<anonymous>|anonymous|wrapped|handler)$/i.test(name));
  const normalizedRoute = normalizeRouteTemplate(req.method, routeTemplate);
  return {
    routeTemplate,
    routeFinal: true,
    handlerId: named ? `express:${boundedIdentity(named, 'handler', 64)}` : `express:${normalizedRoute}`,
  };
}

function refreshRequestMetadata(request) {
  if (!request?.resolveMetadata) return;
  try {
    const updates = request.resolveMetadata();
    if (updates) {
      const preserveExplicitHandler = request.handlerId
        && request.handlerId !== 'express:unselected'
        && !request.handlerId.startsWith('express:');
      updateRequestInterval(request, preserveExplicitHandler ? { ...updates, handlerId: undefined } : updates);
    }
  } catch { /* attribution enrichment cannot affect request handling */ }
}

export function markEventLoopRequestPhase(req, updates = {}) {
  const request = req?.eventLoopInterval;
  if (!request) return false;
  refreshRequestMetadata(request);
  return updateRequestInterval(request, updates);
}

export function endRequestInterval(request, updates = {}) {
  if (!request || request.endedMono != null) return false;
  updateRequestInterval(request, updates);
  request.endedMono = performance.now();
  pruneRing(_requestHistory, request.endedMono);
  return true;
}

/**
 * Return a deliberately small, disk-safe view of the existing request registry.
 * This is consumed by the flight recorder; it never creates or owns intervals.
 */
export function getInFlightRequestSnapshot(limit = FLIGHT_RECORDER_REQUEST_CAP) {
  const cap = Math.max(1, Math.min(5, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : FLIGHT_RECORDER_REQUEST_CAP));
  const nowMono = performance.now();
  const longestRunning = [];
  let inFlightRequestCount = 0;

  // _requestHistory is already a fixed-size ring, so this scan is bounded at 512 entries.
  for (const request of _requestHistory) {
    if (request.endedMono != null) continue;
    refreshRequestMetadata(request);
    inFlightRequestCount += 1;
    const entry = {
      routeTemplate: normalizeRouteTemplate(request.method, request.routeTemplate),
      openMs: Math.max(0, Math.round(nowMono - request.startedMono)),
    };
    let index = longestRunning.findIndex(candidate => candidate.openMs < entry.openMs);
    if (index === -1) index = longestRunning.length;
    if (index < cap) longestRunning.splice(index, 0, entry);
    if (longestRunning.length > cap) longestRunning.pop();
  }

  return { inFlightRequestCount, longestRunning };
}

// Module-level builder, not a closure: only invoked above the record threshold.
function responseSerializationOwner(methodName, routeTemplate) {
  return `response-${methodName}:${String(routeTemplate || '/').slice(0, 100)}`;
}

export function eventLoopRequestMiddleware(req, res, next) {
  const exactAttribution = eventLoopExactAttributionEnabled();
  const request = beginRequestInterval({
    method: req.method,
    routeTemplate: req.route?.path || provisionalRouteTemplate(req.path || req.originalUrl || '/'),
    handlerPhase: 'routing',
    phaseKind: 'router-selection',
    resolveMetadata: exactAttribution ? () => resolveExpressRequestMetadata(req) : null,
  });
  req.eventLoopInterval = request;
  const markSerialization = (methodName) => {
    const original = res[methodName];
    if (typeof original !== 'function') return;
    res[methodName] = function attributedResponseMethod(...args) {
      const first = args[0];
      const responseBytes = typeof first === 'string' || Buffer.isBuffer(first)
        ? Buffer.byteLength(first)
        : request.responseBytes;
      markEventLoopRequestPhase(req, {
        handlerPhase: 'response-serialization',
        phaseKind: 'response-serialization',
        responseBytes,
      });
      // Central seam for large synchronous serialization: res.json/res.send is
      // where every response body is stringified, and a multi-megabyte snapshot
      // holds the loop for the whole stringify. Bracketing here names it.
      const started = beginBlockedSection();
      try {
        return original.apply(this, args);
      } finally {
        endBlockedSection(started, 'sync-serialization', responseSerializationOwner, methodName, request.routeTemplate);
      }
    };
  };
  if (exactAttribution) {
    markSerialization('json');
    markSerialization('send');
  }
  const finish = () => endRequestInterval(request, {
    ...(resolveExpressRequestMetadata(req) || { routeTemplate: req.path || '/' }),
    handlerPhase: String(res.getHeader?.('content-type') || '').includes('text/event-stream')
      ? 'long-lived-stream-lifetime'
      : 'response-flush',
    phaseKind: String(res.getHeader?.('content-type') || '').includes('text/event-stream')
      ? 'long-lived-stream-lifetime'
      : 'response-flush',
    responseBytes: Number(res.getHeader?.('content-length')) || request.responseBytes,
  });
  res.once('finish', finish);
  res.once('close', finish);
  next();
  refreshRequestMetadata(request);
}

export function recordGcInterval({ startTime, duration, kind = 'unknown' }) {
  const startedMono = Number(startTime);
  const durationMs = Math.max(0, Number(duration) || 0);
  if (!Number.isFinite(startedMono)) return null;
  const gc = { kind: String(kind), startedMono, endedMono: startedMono + durationMs, durationMs };
  _gcHistory.push(gc);
  pruneRing(_gcHistory, gc.endedMono);
  return gc;
}

const GC_KIND_NAMES = { 1: 'minor', 2: 'major', 4: 'incremental', 8: 'weak-callback' };
try {
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      recordGcInterval({
        startTime: entry.startTime,
        duration: entry.duration,
        kind: GC_KIND_NAMES[entry.detail?.kind ?? entry.kind] || 'unknown',
      });
    }
  });
  gcObserver.observe({ entryTypes: ['gc'] });
} catch { /* GC observation is supplemental and unavailable in some runtimes */ }

export function resolveEventLoopAttribution(block) {
  const estimatedStartMono = Number(block?.estimatedStartMono);
  const endMono = Number(block?.endMono);
  if (!Number.isFinite(estimatedStartMono) || !Number.isFinite(endMono)) {
    throw new TypeError('resolveEventLoopAttribution requires a monotonic block interval');
  }
  pruneRing(_requestHistory, endMono);
  pruneRing(_gcHistory, endMono);
  const overlappingOperations = getHeavyOpIntervals(estimatedStartMono, endMono);
  for (const request of _requestHistory) refreshRequestMetadata(request);
  const overlappingRequests = _requestHistory
    .filter(request => overlaps(request, estimatedStartMono, endMono))
    .map(request => ({
      ...request,
      route: normalizeRouteTemplate(request.method, request.routeTemplate),
      durationMs: Math.max(0, (request.endedMono ?? endMono) - request.startedMono),
      ageMs: Math.max(0, endMono - request.startedMono),
      overlapMs: overlapMs(request, estimatedStartMono, endMono),
      resolveMetadata: undefined,
    }))
    .sort((a, b) => b.overlapMs - a.overlapMs || b.startedMono - a.startedMono);
  const overlappingGc = _gcHistory
    .filter(gc => overlaps(gc, estimatedStartMono, endMono))
    .map(gc => ({ ...gc, overlapMs: overlapMs(gc, estimatedStartMono, endMono) }))
    .sort((a, b) => b.startedMono - a.startedMono);

  const operationCandidates = overlappingOperations.flatMap(operation => {
    const phases = operation.phases.length ? operation.phases : [{ label: operation.label, overlapMs: operation.overlapMs }];
    return phases.map(phase => ({
      type: 'heavy-op',
      evidenceKind: 'correlated-open-operation',
      evidenceLevel: 'correlated open operation',
      context: 'open during block',
      id: operation.id,
      parentId: operation.parentId,
      depth: operation.depth,
      label: phase.label,
      operationId: operation.operationId || operation.label,
      phaseKind: phase.phaseKind || operation.phaseKind || 'background-operation',
      overlapMs: phase.overlapMs,
    }));
  }).sort((a, b) => b.depth - a.depth || a.overlapMs - b.overlapMs);
  const blockDurationMs = Math.max(0, endMono - estimatedStartMono);
  // Request timing is correlation, not proof: 80% coverage rejects a request that merely
  // overlaps an edge of the block, while preserving the correlation when it spans nearly all
  // of it. It must never become the primary culprit without a synchronous bracket.
  // Exclude open requests that have already lived 4x longer than the block (for example SSE
  // streams): their duration makes them witnesses, not evidence that they caused this stall.
  const requestCandidate = overlappingRequests.find(request => (
    !isLongLivedOpenRequest(request, blockDurationMs)
    && request.overlapMs >= blockDurationMs * REQUEST_ATTRIBUTION_MIN_OVERLAP_FRACTION
  ));
  // Only a synchronous bracket covering the block proves a primary owner.
  // Async operation lifetimes (including async-local context) are witnesses.
  const blockedSections = getBlockedSections(estimatedStartMono, endMono);
  const coveringSection = blockedSections.find(section => section.startMono <= estimatedStartMono && section.endMono >= endMono);
  const blockedSectionCandidate = coveringSection
    ? {
      type: 'blocked-section',
      evidenceLevel: 'proven synchronous section',
      label: coveringSection.owner,
      culpritLabel: `${coveringSection.owner} :: ${coveringSection.kind}`,
      owner: coveringSection.owner,
      sectionKind: coveringSection.kind,
      phaseKind: coveringSection.kind,
      durationMs: coveringSection.durationMs,
      overlapMs: coveringSection.overlapMs,
    }
    : null;
  const correlatedRequest = requestCandidate ? {
      type: 'request',
      evidenceKind: 'correlated-overlap',
      id: requestCandidate.id,
      label: requestCandidate.route,
      route: requestCandidate.route,
      routeFinal: requestCandidate.routeFinal,
      handlerId: requestCandidate.handlerId,
      phase: requestCandidate.handlerPhase,
      phaseKind: requestCandidate.phaseKind,
      sourceRevision: requestCandidate.sourceRevision,
      responseBytes: requestCandidate.responseBytes,
      overlapMs: requestCandidate.overlapMs,
    } : null;
  const primaryCandidate = blockedSectionCandidate;
  const attributionSource = primaryCandidate ? 'blocked-section' : 'unattributed';
  return {
    overlappingOperations,
    overlappingRequests,
    overlappingGc,
    // Bounded and drop-counted: an attribution built on an overflowed ring is
    // reported as such rather than presented as complete.
    blockedSections,
    blockedSectionStats: blockedSectionStats(),
    attributionSource,
    attributionConfidence: primaryCandidate ? 'proven' : 'unattributed',
    evidenceLevel: primaryCandidate ? 'proven synchronous section' : 'unattributed',
    correlatedOperations: operationCandidates,
    primaryCandidate,
    correlatedRequest,
    instrumentationGap: !primaryCandidate,
    culprit: primaryCandidate?.culpritLabel || primaryCandidate?.label || 'unattributed-main-loop',
  };
}

export function createBlockEvent({ expectedWakeMono, actualWakeMono, config, histogramMaxMs = 0 }) {
  const base = {
    id: `${PROCESS_START_ID}:${++_blockSequence}`,
    processGeneration: PROCESS_START_ID,
    startAtMs: performance.timeOrigin + expectedWakeMono,
    endAtMs: performance.timeOrigin + actualWakeMono,
    estimatedStartMono: expectedWakeMono,
    endMono: actualWakeMono,
    durationMs: Math.max(0, actualWakeMono - expectedWakeMono),
    warningBudgetMs: config.budgetMs,
    hardBudgetMs: config.hardMs,
    histogramMaxMs: Number.isFinite(histogramMaxMs) ? histogramMaxMs : 0,
  };
  return { ...base, ...resolveEventLoopAttribution(base) };
}

function durationDisplay(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

export function formatBlockEvent(blockEvent) {
  const request = blockEvent.correlatedRequest?.route;
  const operationLabels = blockEvent.overlappingOperations
    .flatMap(operation => operation.phases.map(phase => phase.label))
    .slice(0, 4);
  let line = `Event loop blocked ${durationDisplay(blockEvent.durationMs)}`;
  line += `. ${blockEvent.primaryCandidate ? `Proven synchronous section: ${blockEvent.culprit}` : 'Unattributed'}.`;
  if (operationLabels.length) line += ` Open during block (correlated open operation): ${operationLabels.join(' -> ')}.`;
  if (request) line += ` Correlated request overlap: ${request}; no synchronous request work was proven.`;
  const gc = blockEvent.overlappingGc[0];
  if (gc) line += ` ${gc.kind[0]?.toUpperCase() + gc.kind.slice(1)} GC overlapped ${Math.round(gc.overlapMs)}ms.`;
  return `${line} attributionSource=${blockEvent.attributionSource} instrumentationGap=${blockEvent.instrumentationGap} block=${blockEvent.id} blockEvidence=${JSON.stringify({ id: blockEvent.id, processGeneration: blockEvent.processGeneration, startAtMs: blockEvent.startAtMs, endAtMs: blockEvent.endAtMs })}`;
}

export function formatEventLoopBudgetError(blockEvent) {
  return new Error(
    `[event-loop] budget exceeded ~${Math.round(blockEvent.durationMs)}ms hard=${blockEvent.hardBudgetMs}ms ` +
    `culprit="${blockEvent.culprit}" block=${blockEvent.id}`,
  );
}

function normalizeConfig(base, overrides) {
  const merged = { ...base, ...overrides };
  merged.budgetMs = positiveNumber(merged.budgetMs, DEFAULT_BUDGET_MS);
  merged.hardMs = Math.max(merged.budgetMs, positiveNumber(merged.hardMs, DEFAULT_HARD_MS));
  merged.probeMs = positiveNumber(merged.probeMs ?? merged.sampleMs, DEFAULT_PROBE_MS);
  return merged;
}

export function startEventLoopBlockGuardrail({
  env = process.env,
  runtime = {},
  log = console.warn,
  telemetry = () => {},
  onBlockEvent = () => {},
  onStrictFailure = () => { process.exitCode = 1; process.nextTick(() => process.exit(1)); },
  config: configOverrides = {},
} = {}) {
  const config = normalizeConfig(resolveEventLoopGuardrailConfig(env, runtime), configOverrides);
  const histogram = monitorEventLoopDelay({ resolution: config.resolutionMs });
  const startedMono = performance.now();
  const lastLoggedAt = new Map();
  let stopped = false;
  let strictFailureSent = false;
  let timer = null;
  histogram.enable();

  const schedule = () => {
    const expectedWakeMono = performance.now() + config.probeMs;
    timer = setTimeout(() => {
      const actualWakeMono = performance.now();
      const delayMs = actualWakeMono - expectedWakeMono;
      const histogramMaxMs = histogram.max / 1e6;
      histogram.reset();
      if (!stopped && delayMs > config.budgetMs && actualWakeMono - startedMono >= config.startupGraceMs) {
        let blockEvent;
        try { blockEvent = createBlockEvent({ expectedWakeMono, actualWakeMono, config, histogramMaxMs }); }
        catch { blockEvent = null; }
        if (blockEvent) {
          blockEvent.at = new Date().toISOString();
          blockEvent.atMs = Date.now();
          blockEvent.budgetMs = blockEvent.warningBudgetMs;
          blockEvent.strict = config.strictFatal;
          try { telemetry(blockEvent); } catch { /* recovery telemetry cannot crash or recurse */ }
          try { onBlockEvent(blockEvent); } catch { /* detector consumers are isolated */ }
          const previousLogAt = lastLoggedAt.get(blockEvent.culprit) || 0;
          if (Date.now() - previousLogAt >= config.throttleMs) {
            lastLoggedAt.set(blockEvent.culprit, Date.now());
            try { log(formatBlockEvent(blockEvent)); } catch { /* recovery logging cannot crash or recurse */ }
          }
          if (config.strictFatal && blockEvent.durationMs > config.hardMs && !strictFailureSent) {
            strictFailureSent = true;
            try { onStrictFailure(formatEventLoopBudgetError(blockEvent), blockEvent); } catch { /* policy owns failure */ }
          }
        }
      }
      if (!stopped) schedule();
    }, config.probeMs);
    timer.unref?.();
  };
  schedule();

  return {
    config,
    stop() {
      stopped = true;
      clearTimeout(timer);
      histogram.disable();
    },
  };
}

function breachOverlapsWindow(event, startedMono, endedMono) {
  const start = Number(event?.estimatedStartMono);
  const end = Number(event?.endMono);
  return Number.isFinite(start) && Number.isFinite(end) && end > startedMono && start < endedMono;
}

export async function rejectOnEventLoopBreach(fn, hardMs = DEFAULT_HARD_MS, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('rejectOnEventLoopBreach requires a function');
  const probeMs = positiveNumber(options.probeMs ?? options.resolutionMs, Math.min(10, hardMs / 4));
  const label = String(options.label || fn.name || 'event-loop-fixture');
  // Collect breaches here. Rejecting a one-shot promise from the probe timer
  // before this function awaits it becomes an unhandled rejection, and that
  // first reject drops the later labeled breach.
  const breaches = [];
  const guardrail = startEventLoopBlockGuardrail({
    log: () => {},
    telemetry: () => {},
    onBlockEvent: event => {
      if (event.durationMs > hardMs) breaches.push(event);
    },
    config: { budgetMs: hardMs, hardMs, probeMs, resolutionMs: Math.max(1, Math.floor(probeMs)), startupGraceMs: 0 },
  });
  await new Promise(resolve => setTimeout(resolve, probeMs * 2));
  const operationStartedMono = performance.now();
  let result;
  let operationError;
  try { result = await withHeavyOpAsync(label, fn); }
  catch (error) { operationError = error; }
  const operationEndedMono = performance.now();
  await new Promise(resolve => setTimeout(resolve, probeMs * 3));
  guardrail.stop();
  const owned = breaches.filter(event => event.culprit === label || breachOverlapsWindow(event, operationStartedMono, operationEndedMono));
  const chosen = owned.find(event => event.culprit === label) || owned[0] || null;
  if (chosen) throw formatEventLoopBudgetError(chosen);
  if (operationError) throw operationError;
  return result;
}

export async function assertNoEventLoopBlock(fn, budgetMs = DEFAULT_BUDGET_MS, options = {}) {
  return rejectOnEventLoopBreach(fn, budgetMs, options);
}

export function resetEventLoopIntervalsForTest() {
  _requestHistory.length = 0;
  _gcHistory.length = 0;
  _blockSequence = 0;
  _requestSequence = 0;
}
