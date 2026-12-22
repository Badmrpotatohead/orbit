// ============================================================
// Orbit — Flight Recorder (black box)
// ============================================================
// The existing crash handlers in index.js only fire for CAUGHT exceptions
// (uncaughtException / unhandledRejection). They are blind to a SILENT death —
// SIGKILL, an OS OOM-kill, or a full-app crash — where no in-process handler
// can run. Those are exactly the deaths that left zero trace (2026-07-14).
//
// This recorder continuously persists lightweight vitals to disk. On the NEXT
// boot it reads the previous run's file: if it was never marked clean, the run
// died uncleanly, and the last recorded vitals (the memory/event-loop run-up to
// death) are emitted as a crash-report — turning a silent death into a diagnosable
// record. Fully self-contained and fail-open: it must NEVER break the process.

import { writeFile, writeFileSync, readFileSync, existsSync, mkdirSync, promises as fsPromises } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { getInFlightRequestSnapshot } from './event-loop-guardrail.js';

let _timer = null;
let _lagTimer = null;
let _recorderPath = null;
let _lastProbeAt = 0;
let _lagMs = 0;
let _lastSample = null;
let _worstLagSample = null;
let _baselineRssMB = null;
let _started = false;

const PIPELINE_TRACE_EVENT_LIMIT = 4096;
const PIPELINE_TRACE_FILE_LIMIT = 12;
const PIPELINE_TRACE_FILE_BYTES = 1024 * 1024;
const PIPELINE_TRACE_TOTAL_BYTES = 12 * 1024 * 1024;

function _orbitDir() {
  const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
  return join(homedir(), isSandbox ? '.orbit-sandbox' : '.orbit');
}

function _sample(
  role,
  readInFlightRequests = getInFlightRequestSnapshot,
  readEventLoopLag = () => _lagMs,
) {
  const mem = process.memoryUsage();
  const sample = {
    ts: new Date().toISOString(),
    role,
    pid: process.pid,
    uptimeSec: Math.round(process.uptime()),
    rssMB: Math.round(mem.rss / 1048576),
    heapUsedMB: Math.round(mem.heapUsed / 1048576),
    heapTotalMB: Math.round(mem.heapTotal / 1048576),
    externalMB: Math.round((mem.external || 0) / 1048576),
    eventLoopLagMs: Math.round(readEventLoopLag()),
    cleanExit: false,
  };
  // Attribution is supplemental: a registry failure must leave the established vitals path intact.
  try {
    const snapshot = readInFlightRequests();
    if (snapshot?.inFlightRequestCount > 0) sample.inFlightRequests = snapshot;
  } catch { /* guardrail attribution is best-effort */ }
  return sample;
}

/**
 * Begin recording vitals for this process. Idempotent. Guard the caller to the
 * real server process (e.g. ORBIT_SERVER_MODE==='1') so short-lived CLI
 * invocations do not race on the same file.
 */
export function startFlightRecorder({
  role = 'server',
  intervalMs = 3000,
  directory,
  readInFlightRequests,
  readEventLoopLag,
} = {}) {
  if (_started) return;
  _started = true;
  try {
    const dir = directory || _orbitDir();
    mkdirSync(dir, { recursive: true });
    _recorderPath = join(dir, `flight-recorder-${role}.json`);

    // 1) Previous run's black box — if it was never closed cleanly, it died.
    try {
      if (existsSync(_recorderPath)) {
        const prev = JSON.parse(readFileSync(_recorderPath, 'utf8'));
        if (prev && prev.cleanExit !== true) {
          const report = {
            id: `crash_${Date.now()}_flightrec`,
            timestamp: new Date().toISOString(),
            type: 'unclean-shutdown',
            detectedOnBoot: true,
            note: 'Previous run ended WITHOUT a clean shutdown (SIGKILL / OOM-kill / full-app crash — no in-process handler could fire). The vitals below show the last recorded state and worst observed event-loop lag before death.',
            lastVitals: prev.lastSample || prev,
            worstLagVitals: prev.worstLagSample || prev.lastSample || prev,
          };
          try {
            writeFileSync(
              join(dir, `crash-report-${Date.now()}-flightrec.json`),
              JSON.stringify(report, null, 2),
            );
          } catch { /* ignore */ }
        }
      }
    } catch { /* previous file unreadable — ignore */ }

    // 2) Event-loop lag probe (interval drift). Self-contained.
    _lastProbeAt = Date.now();
    _lagTimer = setInterval(() => {
      const now = Date.now();
      const drift = now - _lastProbeAt - 1000;
      _lagMs = drift > 0 ? drift : 0;
      _lastProbeAt = now;
    }, 1000);
    _lagTimer.unref?.();

    // 3) Persist vitals on a slow interval (small single-file write — not per-tick).
    let writeInFlight = false;
    const write = () => {
      try {
        _lastSample = _sample(role, readInFlightRequests, readEventLoopLag);
        if (_baselineRssMB == null) _baselineRssMB = Number(_lastSample.rssMB) || 0;
        if (!_worstLagSample || _lastSample.eventLoopLagMs > _worstLagSample.eventLoopLagMs) {
          _worstLagSample = _lastSample;
        }
        if (writeInFlight) return;
        writeInFlight = true;
        writeFile(_recorderPath, JSON.stringify({
          cleanExit: false,
          lastSample: _lastSample,
          worstLagSample: _worstLagSample,
        }), () => { writeInFlight = false; });
      } catch { /* transient disk hiccup — skip this sample */ }
    };
    write();
    _timer = setInterval(write, Math.max(1000, Number(intervalMs) || 3000));
    _timer.unref?.();

    // 4) Mark clean on graceful shutdown so a normal exit is NOT flagged as a crash.
    process.once('exit', () => markFlightRecorderClean());
    process.once('SIGTERM', () => { markFlightRecorderClean(); });
    process.once('SIGINT', () => { markFlightRecorderClean(); });
  } catch {
    // The recorder must never take the process down.
  }
}

/** Mark the current run as cleanly closed (called automatically on graceful exit). */
export function markFlightRecorderClean() {
  try {
    if (!_recorderPath) return;
    const snap = _lastSample || {};
    writeFileSync(
      _recorderPath,
      JSON.stringify({
        cleanExit: true,
        closedAt: new Date().toISOString(),
        lastSample: { ...snap, cleanExit: true },
        worstLagSample: _worstLagSample,
      }),
    );
  } catch { /* ignore */ }
}

/** Read-only bridge for renderer evidence. The returned object is detached so
 * a diagnostics request cannot mutate the process black box. */
export function getFlightRecorderSnapshot() {
  const detachSample = (sample) => {
    if (!sample || typeof sample !== 'object') return null;
    const detached = {
      ts: sample.ts || null,
      role: sample.role || null,
      pid: Number(sample.pid) || null,
      uptimeSec: Number(sample.uptimeSec) || 0,
      rssMB: Number(sample.rssMB) || 0,
      heapUsedMB: Number(sample.heapUsedMB) || 0,
      heapTotalMB: Number(sample.heapTotalMB) || 0,
      externalMB: Number(sample.externalMB) || 0,
      eventLoopLagMs: Number(sample.eventLoopLagMs) || 0,
      cleanExit: sample.cleanExit === true,
    };
    for (const key of ['inFlightRequests']) {
      try {
        if (sample[key] != null) detached[key] = JSON.parse(JSON.stringify(sample[key]));
      } catch { /* optional attribution must not suppress core server vitals */ }
    }
    return detached;
  };
  return {
    recorderPath: _recorderPath,
    lastSample: detachSample(_lastSample),
    worstLagSample: detachSample(_worstLagSample),
    baselineRssMB: _baselineRssMB,
  };
}

function _pipelineTraceServerEvent(evidence, snapshot) {
  const sample = snapshot?.lastSample;
  if (!sample) return null;
  const sampleWallMs = Date.parse(sample.ts || '');
  const startedWallMs = Number(evidence?.startedWallMs);
  const eventLoopLagMs = Number(sample.eventLoopLagMs) || 0;
  const worstEventLoopLagMs = Number(snapshot?.worstLagSample?.eventLoopLagMs) || eventLoopLagMs;
  const rssMB = Number(sample.rssMB) || 0;
  const baselineRssMB = Number(snapshot?.baselineRssMB) || rssMB;
  return {
    id: 'server-vitals-1',
    type: 'server-vitals',
    wallMs: Number.isFinite(sampleWallMs) ? sampleWallMs : Date.now(),
    tMs: Number.isFinite(sampleWallMs) && Number.isFinite(startedWallMs)
      ? Math.max(0, sampleWallMs - startedWallMs)
      : null,
    detail: {
      ...sample,
      durationMs: eventLoopLagMs,
      eventLoopLagMs,
      worstEventLoopLagMs,
      baselineRssMB,
      memoryPressure: rssMB >= 1536,
      memorySpike: baselineRssMB > 0 && rssMB >= baselineRssMB + 256 && rssMB >= baselineRssMB * 1.25,
    },
  };
}

function _pipelineTraceMergeServerDiagnosis(diagnosis, serverEvent) {
  const ranked = Array.isArray(diagnosis)
    ? diagnosis.map((entry) => ({ ...entry, supportingEvents: Array.isArray(entry?.supportingEvents) ? [...entry.supportingEvents] : [] }))
    : [];
  if (!serverEvent) return ranked;
  const lagMs = Number(serverEvent.detail?.eventLoopLagMs) || 0;
  const memorySpike = serverEvent.detail?.memorySpike === true;
  const support = { eventId: serverEvent.id, durationMs: lagMs, type: serverEvent.type };
  const upsert = (cause, score) => {
    const existing = ranked.find((entry) => entry?.cause === cause);
    if (existing) {
      existing.score = Number((Number(existing.score || 0) + score).toFixed(2));
      existing.supportingEvents = [support, ...existing.supportingEvents].slice(0, 5);
    } else ranked.push({ cause, score: Number(score.toFixed(2)), supportingEvents: [support] });
  };
  if (lagMs > 200) upsert('server starvation', 10 + lagMs / 100);
  if (memorySpike || serverEvent.detail?.memoryPressure === true) {
    upsert('memory pressure', 10 + (memorySpike ? 5 : 0));
  }
  return ranked.sort((left, right) => Number(right?.score || 0) - Number(left?.score || 0)
    || String(left?.cause || '').localeCompare(String(right?.cause || '')));
}

function _pipelineTraceBoundedEvidence(input, maxEvents, readServerSnapshot) {
  const source = input && typeof input === 'object' ? input : {};
  const events = Array.isArray(source.events) ? source.events.slice(-maxEvents) : [];
  const serverSnapshot = typeof readServerSnapshot === 'function'
    ? readServerSnapshot()
    : getFlightRecorderSnapshot();
  const serverEvent = _pipelineTraceServerEvent(source, serverSnapshot);
  if (serverEvent) {
    events.push(serverEvent);
    if (serverEvent.detail?.memorySpike === true) {
      events.push({
        id: 'server-memory-incident-1',
        type: 'incident',
        wallMs: serverEvent.wallMs,
        tMs: serverEvent.tMs,
        detail: {
          kind: 'server-memory-spike',
          sourceEventId: serverEvent.id,
          rssMB: serverEvent.detail.rssMB,
        },
      });
    }
  }
  if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
  events.sort((left, right) => Number(left?.tMs ?? Number.MAX_SAFE_INTEGER) - Number(right?.tMs ?? Number.MAX_SAFE_INTEGER));
  return {
    schemaVersion: 1,
    traceId: String(source.traceId || 'pipeline-trace').slice(0, 200),
    reason: String(source.reason || 'unknown').slice(0, 200),
    startedWallMs: Number(source.startedWallMs) || null,
    startedAt: source.startedAt || null,
    stoppedWallMs: Number(source.stoppedWallMs) || null,
    monotonicOriginMs: Number(source.monotonicOriginMs) || null,
    savedAt: new Date().toISOString(),
    bounds: source.bounds || null,
    resources: source.resources || null,
    rendererRecovery: source.rendererRecovery || null,
    server: serverSnapshot,
    diagnosis: _pipelineTraceMergeServerDiagnosis(source.diagnosis, serverEvent),
    events,
  };
}

function _pipelineTraceTrimOldest(events, removeCount) {
  const input = Array.isArray(events) ? events : [];
  let protectedServerIndex = -1;
  for (let index = input.length - 1; index >= 0; index -= 1) {
    if (input[index]?.type === 'server-vitals') { protectedServerIndex = index; break; }
  }
  let remaining = Math.max(0, Number(removeCount) || 0);
  const retained = input.filter((_event, index) => {
    if (remaining > 0 && index !== protectedServerIndex) {
      remaining -= 1;
      return false;
    }
    return true;
  });
  // A trace contains at most one correlated server sample. Keep it even when
  // its wall-derived offset precedes the renderer origin and therefore sorts
  // to the front of the monotonic timeline.
  return retained;
}

function _pipelineTraceSerializeBounded(input, maxFileBytes, maxEvents, readServerSnapshot) {
  let evidence = _pipelineTraceBoundedEvidence(input, maxEvents, readServerSnapshot);
  let serialized = JSON.stringify(evidence, null, 2);
  while (Buffer.byteLength(serialized, 'utf8') > maxFileBytes && evidence.events.length > 32) {
    const removeCount = Math.max(1, Math.ceil(evidence.events.length * 0.1));
    evidence = { ...evidence, truncated: true, events: _pipelineTraceTrimOldest(evidence.events, removeCount) };
    serialized = JSON.stringify(evidence, null, 2);
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxFileBytes) {
    evidence = {
      schemaVersion: evidence.schemaVersion,
      traceId: evidence.traceId,
      reason: evidence.reason,
      startedWallMs: evidence.startedWallMs,
      startedAt: evidence.startedAt,
      stoppedWallMs: evidence.stoppedWallMs,
      monotonicOriginMs: evidence.monotonicOriginMs,
      savedAt: evidence.savedAt,
      truncated: true,
      diagnosis: evidence.diagnosis.map((entry) => ({
        cause: String(entry?.cause || '').slice(0, 200),
        score: Number(entry?.score) || 0,
        supportingEvents: Array.isArray(entry?.supportingEvents)
          ? entry.supportingEvents.slice(0, 5).map((support) => ({
            eventId: String(support?.eventId || '').slice(0, 100),
            durationMs: Number(support?.durationMs) || 0,
            type: String(support?.type || '').slice(0, 100),
          }))
          : [],
      })).slice(0, 9),
      events: evidence.events.map((event) => ({
        id: event?.id,
        type: event?.type,
        tMs: event?.tMs,
        wallMs: event?.wallMs,
        detail: {
          reason: event?.detail?.reason || event?.detail?.kind || null,
          durationMs: event?.detail?.durationMs ?? event?.detail?.gapMs ?? null,
          mountedCardCount: event?.detail?.mountedCardCount ?? null,
          visibleLimit: event?.detail?.visibleLimit ?? null,
        },
      })),
    };
    serialized = JSON.stringify(evidence, null, 2);
  }
  while (Buffer.byteLength(serialized, 'utf8') > maxFileBytes && evidence.events.length > 1) {
    evidence.events = _pipelineTraceTrimOldest(evidence.events, Math.max(1, Math.ceil(evidence.events.length * 0.1)));
    serialized = JSON.stringify(evidence, null, 2);
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxFileBytes) {
    evidence = {
      schemaVersion: 1,
      traceId: evidence.traceId,
      reason: evidence.reason,
      savedAt: evidence.savedAt,
      truncated: true,
      diagnosis: evidence.diagnosis.slice(0, 3).map((entry) => ({
        cause: String(entry?.cause || '').slice(0, 200),
        score: Number(entry?.score) || 0,
        supportingEvents: Array.isArray(entry?.supportingEvents) ? entry.supportingEvents.slice(0, 5) : [],
      })),
      events: [],
    };
    serialized = JSON.stringify(evidence, null, 2);
  }
  return { evidence, serialized };
}

async function _rotatePipelineTraceFiles(directory, maxFiles, maxTotalBytes) {
  const entries = await fsPromises.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^pipeline-scroll-trace-.*\.json$/i.test(entry.name)) continue;
    const path = join(directory, entry.name);
    try {
      const stats = await fsPromises.stat(path);
      files.push({ path, name: entry.name, size: stats.size, mtimeMs: stats.mtimeMs });
    } catch { /* concurrent cleanup is harmless */ }
  }
  files.sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
  let totalBytes = files.reduce((total, file) => total + file.size, 0);
  while (files.length > maxFiles || totalBytes > maxTotalBytes) {
    const oldest = files.pop();
    if (!oldest) break;
    try {
      await fsPromises.unlink(oldest.path);
      totalBytes -= oldest.size;
    } catch { /* rotation is best-effort and must not block trace capture */ }
  }
}

/** Persist one bounded Pipeline evidence object and rotate the trace directory.
 * Writes are asynchronous and occur only for operator stop, incident, or shutdown. */
export async function savePipelineTrace(input, {
  directory = join(_orbitDir(), 'traces'),
  maxEvents = PIPELINE_TRACE_EVENT_LIMIT,
  maxFiles = PIPELINE_TRACE_FILE_LIMIT,
  maxFileBytes = PIPELINE_TRACE_FILE_BYTES,
  maxTotalBytes = PIPELINE_TRACE_TOTAL_BYTES,
  readServerSnapshot = getFlightRecorderSnapshot,
} = {}) {
  const boundedMaxEvents = Math.max(32, Math.min(PIPELINE_TRACE_EVENT_LIMIT, Number(maxEvents) || PIPELINE_TRACE_EVENT_LIMIT));
  const boundedMaxFiles = Math.max(1, Math.min(100, Number(maxFiles) || PIPELINE_TRACE_FILE_LIMIT));
  const boundedFileBytes = Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Number(maxFileBytes) || PIPELINE_TRACE_FILE_BYTES));
  const boundedTotalBytes = Math.max(boundedFileBytes, Number(maxTotalBytes) || PIPELINE_TRACE_TOTAL_BYTES);
  await fsPromises.mkdir(directory, { recursive: true });
  const { evidence, serialized } = _pipelineTraceSerializeBounded(input, boundedFileBytes, boundedMaxEvents, readServerSnapshot);
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  const location = join(directory, `pipeline-scroll-trace-${suffix}.json`);
  const temporary = join(directory, `.pipeline-scroll-trace-${suffix}.tmp`);
  try {
    await fsPromises.writeFile(temporary, serialized, 'utf8');
    await fsPromises.rename(temporary, location);
  } catch (error) {
    try { await fsPromises.unlink(temporary); } catch { /* best-effort partial-write cleanup */ }
    throw error;
  }
  await _rotatePipelineTraceFiles(directory, boundedMaxFiles, boundedTotalBytes);
  const topCause = Array.isArray(evidence.diagnosis) ? evidence.diagnosis[0]?.cause : null;
  const incidentCount = evidence.events.filter((event) => event?.type === 'incident').length;
  const summary = `Saved ${evidence.events.length} correlated events${incidentCount ? ` with ${incidentCount} incident marker${incidentCount === 1 ? '' : 's'}` : ''}${topCause ? `; leading diagnosis: ${topCause}` : ''}.`;
  return { location, summary, diagnosis: Array.isArray(evidence.diagnosis) ? evidence.diagnosis.slice(0, 3) : [], eventCount: evidence.events.length };
}
