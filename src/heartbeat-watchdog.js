import { readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isAsarPathSegment } from './no-asar-fs.js';

const DEFAULT_NOTIFY_MIN = 15;
const DEFAULT_TERMINATE_MIN = 45;

// Operator policy, 2026-09-08 batch: medium/high runs reason 15–50 minutes
// without tools. Fifteen minutes is a notice threshold, never kill evidence.
export function evaluateToolActivity({ heartbeat, sessionStartMs, nowMs = Date.now(), complexity = 'medium', alreadyNotified = false }) {
  let last = Number(sessionStartMs) || nowMs;
  try { if (heartbeat) last = Math.max(last, statSync(heartbeat).mtimeMs); } catch { /* no tool has run yet */ }
  const ageMinutes = Math.max(0, (nowMs - last) / 60_000);
  const terminateMin = resolveLivenessWindowMinutes(complexity); // retained metadata field; advisory only
  return { action: ageMinutes >= terminateMin ? 'escalate' : ageMinutes >= 15 && !alreadyNotified ? 'notify' : 'none',
    ageMinutes, lastObservedMs: last, lastSignal: 'tool-call', established: true, terminateMin, reason: 'no tool activity' };
}

const LIVENESS_WINDOW_MINUTES = Object.freeze({
  low: 30,
  standard: 45,
  medium: 45,
  high: 90,
  ludicrous: 240,
  // #7615 — a local tier (`complexity: local`) inherits the High window rather
  // than introducing a second unmeasured number. Local models are slower per
  // token than hosted APIs and a local run never runs in parallel with another
  // local run, so the High window is the correct existing bound. Local runs are
  // not auto-enrolled in the watchdog; they only need a window when a row is
  // already enrolled by other policy.
  local: 90,
});

const VALID_LIVENESS_COMPLEXITIES = new Set(Object.keys(LIVENESS_WINDOW_MINUTES));

function normalizedSignalName(signal) {
  return String(signal || '').trim().toLowerCase() || 'unknown';
}

export function resolveLivenessWindowMinutes(complexity) {
  const normalized = String(complexity || '').trim().toLowerCase();
  return LIVENESS_WINDOW_MINUTES[normalized] || LIVENESS_WINDOW_MINUTES.standard;
}

function normalizeLivenessComplexity(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return VALID_LIVENESS_COMPLEXITIES.has(normalized) ? normalized : null;
}

function parsedRowMetadata(row) {
  const metadata = row?.metadata;
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) return metadata;
  if (typeof metadata !== 'string' || !metadata.trim()) return {};
  try {
    const parsed = JSON.parse(metadata);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

/**
 * Resolve the watchdog tier from the durable queue-card metadata first. Prompt
 * text is only a compatibility fallback for rows queued before tier metadata.
 */
export function resolveAuthoritativeLivenessComplexity(row = {}, fallbackComplexity = null) {
  const metadata = parsedRowMetadata(row);
  const metadataComplexity = normalizeLivenessComplexity(metadata.complexity);
  if (metadataComplexity) {
    return { complexity: metadataComplexity, source: 'queue-metadata.complexity' };
  }
  const metadataTier = normalizeLivenessComplexity(metadata.tier);
  if (metadataTier) return { complexity: metadataTier, source: 'queue-metadata.tier' };

  const promptMatch = String(row?.content || '').match(/^\s*complexity\s*:\s*(low|standard|medium|high|ludicrous|local)\b/im);
  const promptComplexity = normalizeLivenessComplexity(promptMatch?.[1]);
  if (promptComplexity) return { complexity: promptComplexity, source: 'prompt-content' };

  const entryComplexity = normalizeLivenessComplexity(fallbackComplexity);
  if (entryComplexity) return { complexity: entryComplexity, source: 'process-entry-fallback' };
  return { complexity: 'medium', source: 'default' };
}

/** Resolve the scan root from the actual/persisted run cwd before live root. */
export function resolveLivenessExecutionRoot({ entry = null, row = null, projectRoot = null } = {}) {
  const metadata = parsedRowMetadata(row);
  const candidates = [
    [entry?._agentSpawnCwd, 'process-spawn-cwd'],
    [metadata?.chainExecution?.worktreePath, 'queue-metadata.chain-workspace'],
    [metadata?.worktreeRunIsolation?.worktreePath, 'queue-metadata.run-worktree'],
    [row?.cwd_override, 'queue-row.cwd-override'],
    [entry?._executionRoot, entry?._executionRootSource || 'process-entry'],
    [projectRoot, 'project-root-fallback'],
  ];
  for (const [candidate, source] of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return { executionRoot: resolve(candidate), source };
    }
  }
  return { executionRoot: null, source: 'unavailable' };
}

export function createObservedLivenessState({ sessionStartMs = Date.now() } = {}) {
  return {
    sessionStartMs: Number.isFinite(sessionStartMs) ? sessionStartMs : Date.now(),
    signals: {},
    activeSignals: {},
    notified: false,
  };
}

export function observeLivenessSignal(state, signal, observedAtMs = Date.now(), {
  active = null,
  activityId = 'default',
} = {}) {
  if (!state || typeof state !== 'object') return state;
  if (!state.signals || typeof state.signals !== 'object') state.signals = {};
  if (!state.activeSignals || typeof state.activeSignals !== 'object') state.activeSignals = {};
  const name = normalizedSignalName(signal);
  const atMs = Number(observedAtMs);
  if (!Number.isFinite(atMs)) return state;
  const advanced = atMs > (Number(state.signals[name]) || 0);
  state.signals[name] = Math.max(Number(state.signals[name]) || 0, atMs);
  if (advanced) state.notified = false;
  if (active !== null) {
    const key = `${name}:${String(activityId || 'default')}`;
    if (active) state.activeSignals[key] = { signal: name, startedAtMs: atMs };
    else delete state.activeSignals[key];
  }
  return state;
}

export function evaluateObservedLiveness({
  nowMs = Date.now(),
  state = null,
  complexity = 'standard',
  notifyMin = null,
  terminateMin = null,
} = {}) {
  const exactNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const signals = state?.signals && typeof state.signals === 'object' ? state.signals : {};
  const activeSignals = state?.activeSignals && typeof state.activeSignals === 'object'
    ? Object.values(state.activeSignals).filter(Boolean)
    : [];
  const observations = Object.entries(signals)
    .map(([signal, atMs]) => ({ signal: normalizedSignalName(signal), atMs: Number(atMs) }))
    .filter(observation => Number.isFinite(observation.atMs) && observation.atMs > 0)
    .sort((left, right) => right.atMs - left.atMs);

  // A monitor without a positive observation has no termination authority.
  // This is deliberately different from treating session start as a heartbeat.
  if (observations.length === 0) {
    return {
      action: 'none',
      reason: 'liveness not established',
      established: false,
      active: false,
      ageMinutes: 0,
      lastSignal: null,
      lastObservedMs: null,
    };
  }

  const last = observations[0];
  if (activeSignals.length > 0) {
    const activeSignal = activeSignals.sort((left, right) => Number(right.startedAtMs || 0) - Number(left.startedAtMs || 0))[0];
    return {
      action: 'none',
      reason: null,
      established: true,
      active: true,
      ageMinutes: 0,
      lastSignal: normalizedSignalName(activeSignal.signal || last.signal),
      lastObservedMs: last.atMs,
    };
  }

  const resolvedTerminateMin = Number.isFinite(Number(terminateMin)) && Number(terminateMin) > 0
    ? Number(terminateMin)
    : resolveLivenessWindowMinutes(complexity);
  const resolvedNotifyMin = Number.isFinite(Number(notifyMin)) && Number(notifyMin) > 0
    ? Math.min(Number(notifyMin), resolvedTerminateMin)
    : Math.max(5, resolvedTerminateMin / 2);
  const ageMinutes = Math.max(0, (exactNow - last.atMs) / 60_000);
  const quietDescription = `${last.signal} was the last observed signal`;
  if (ageMinutes >= resolvedTerminateMin) {
    return {
      action: 'escalate',
      reason: `all observable activity quiet for ${Math.round(ageMinutes)} minutes; ${quietDescription}`,
      established: true,
      active: false,
      ageMinutes,
      lastSignal: last.signal,
      lastObservedMs: last.atMs,
      terminateMin: resolvedTerminateMin,
    };
  }
  if (state?.notified !== true && ageMinutes >= resolvedNotifyMin) {
    return {
      action: 'notify',
      reason: `all observable activity quiet for ${Math.round(ageMinutes)} minutes; ${quietDescription}`,
      established: true,
      active: false,
      ageMinutes,
      lastSignal: last.signal,
      lastObservedMs: last.atMs,
      terminateMin: resolvedTerminateMin,
    };
  }
  return {
    action: 'none',
    reason: null,
    established: true,
    active: false,
    ageMinutes,
    lastSignal: last.signal,
    lastObservedMs: last.atMs,
    terminateMin: resolvedTerminateMin,
  };
}

function finiteInRange(value, fallback, min, max) {
  if (value === '' || value === null || value === undefined) return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= min && number <= max ? number : fallback;
}

export function projectSetting(settings, key) {
  if (!settings || typeof settings !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(settings, key)) return settings[key];
  return key.split('.').reduce((value, part) => value && typeof value === 'object' ? value[part] : undefined, settings);
}

export function createQueueHeartbeatMetadata({
  complexity,
  explicitEnabled = false,
  heartbeatPath = null,
  projectSettings = {},
} = {}) {
  const automatic = String(complexity || '').trim().toLowerCase() === 'ludicrous';
  const explicit = explicitEnabled === true;
  if (!automatic && !explicit) return null;
  const requestedPath = typeof heartbeatPath === 'string' && heartbeatPath.trim()
    ? heartbeatPath.trim()
    : projectSetting(projectSettings, 'heartbeat.defaultPath');
  return {
    enrolled: true,
    source: explicit ? 'explicit' : 'complexity',
    path: typeof requestedPath === 'string' && requestedPath.trim() ? requestedPath.trim() : null,
    enrolledAt: new Date().toISOString(),
  };
}

export function resolveProjectWatchdogSettings(projectSettings = {}, globals = {}) {
  const notifyMin = finiteInRange(projectSetting(projectSettings, 'heartbeat.notifyMin'), DEFAULT_NOTIFY_MIN, 1, 1440);
  let terminateMin = finiteInRange(projectSetting(projectSettings, 'heartbeat.terminateMin'), DEFAULT_TERMINATE_MIN, 2, 2880);
  if (terminateMin <= notifyMin) terminateMin = Math.max(notifyMin + 1, DEFAULT_TERMINATE_MIN);
  return {
    maxRuntimeMin: finiteInRange(projectSetting(projectSettings, 'timeouts.maxRuntimeMin'), globals.maxRuntimeMin, 5, 2880),
    inactivityMin: finiteInRange(projectSetting(projectSettings, 'timeouts.inactivityMin'), globals.inactivityMin, 0, 1440),
    stuckAlertMin: finiteInRange(projectSetting(projectSettings, 'timeouts.stuckAlertMin'), globals.stuckAlertMin, 1, 1440),
    waitLoopCount: finiteInRange(projectSetting(projectSettings, 'timeouts.waitLoopCount'), globals.waitLoopCount, 1, 25),
    waitLoopWindowSec: finiteInRange(projectSetting(projectSettings, 'timeouts.waitLoopWindowSec'), globals.waitLoopWindowSec, 10, 3600),
    heartbeatPath: projectSetting(projectSettings, 'heartbeat.defaultPath') || null,
    heartbeatNotifyMin: notifyMin,
    heartbeatTerminateMin: terminateMin,
  };
}

function globToRegExp(pattern) {
  const normalized = String(pattern || '').replace(/\\/g, '/').replace(/^\.\//, '');
  let source = '';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*' && normalized[index + 1] === '*') {
      if (normalized[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
  }
  return new RegExp(`^${source}$`, 'i');
}

function firstGlobIndex(value) {
  const indices = ['*', '?'].map(token => value.indexOf(token)).filter(index => index >= 0);
  return indices.length ? Math.min(...indices) : -1;
}

function walkFiles(root, visit) {
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = resolve(root, entry.name);
    if (entry.isDirectory() && !isAsarPathSegment(path)) walkFiles(path, visit);
    else if (entry.isFile()) visit(path);
  }
}

function isoTimestamp(atMs) {
  const numeric = Number(atMs);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  try { return new Date(numeric).toISOString(); } catch { return null; }
}

export function buildLivenessTerminationEvidence({
  state,
  complexity,
  complexitySource,
  scannedRoot,
  scannedRootSource = null,
  livenessState = null,
} = {}) {
  const signals = state?.signals && typeof state.signals === 'object' ? state.signals : {};
  const lastObservedSignals = Object.fromEntries(Object.entries(signals)
    .map(([signal, atMs]) => [normalizedSignalName(signal), isoTimestamp(atMs)])
    .filter(([, at]) => at));
  const resolvedComplexity = normalizeLivenessComplexity(complexity) || 'medium';
  const activeSignals = state?.activeSignals && typeof state.activeSignals === 'object'
    ? Object.values(state.activeSignals).filter(Boolean)
    : [];
  const livenessAgeMinutes = Number(livenessState?.ageMinutes);
  const livenessWindowMinutes = Number(livenessState?.terminateMin)
    || resolveLivenessWindowMinutes(resolvedComplexity);
  return {
    livenessWindowMinutes,
    livenessAgeMinutes: Number.isFinite(livenessAgeMinutes) ? livenessAgeMinutes : null,
    complexity: resolvedComplexity,
    complexitySource: complexitySource || 'default',
    scannedRoot: scannedRoot ? resolve(scannedRoot) : null,
    scannedRootSource: scannedRootSource || null,
    lastObservedSignal: livenessState?.lastSignal || null,
    lastObservedAt: isoTimestamp(livenessState?.lastObservedMs),
    lastObservedSignals,
    quietSignalSources: ['tool-call'],
    worktreeObservationComplete: Boolean(scannedRoot),
    activeSignalCount: activeSignals.length,
    allActivitySignalsQuiet: livenessState?.action === 'escalate'
      && Boolean(scannedRoot)
      && activeSignals.length === 0
      && Number.isFinite(livenessAgeMinutes)
      && livenessAgeMinutes >= livenessWindowMinutes,
  };
}

/**
 * Render every activity source the watchdog actually observed, newest first, so
 * a forensic read of the terminal reason shows what the kill decision saw
 * instead of only the winning signal. A run killed with `observed
 * pty-output@…, child-process-spawn@…` and nothing since is provably silent; a
 * run killed with a fresh source in the roster is a watchdog bug, not a hang.
 */
export function livenessSignalRoster(evidence) {
  const signals = evidence?.lastObservedSignals;
  if (!signals || typeof signals !== 'object') return 'none';
  const entries = Object.entries(signals)
    .filter(([, at]) => typeof at === 'string' && at)
    .sort((left, right) => String(right[1]).localeCompare(String(left[1])));
  if (entries.length === 0) return 'none';
  return entries.map(([signal, at]) => `${normalizedSignalName(signal)}@${at}`).join(', ');
}

export function livenessTerminationHeadline(evidence) {
  const root = evidence?.scannedRoot || 'unavailable';
  const last = evidence?.lastObservedSignal || 'unknown';
  const lastAt = evidence?.lastObservedAt || 'unknown';
  return `No tool activity for ${evidence?.livenessWindowMinutes || '?'}m quiet · complexity ${evidence?.complexity || 'medium'} (${evidence?.complexitySource || 'default'}) · root ${root} · last ${last} at ${lastAt} · observed ${livenessSignalRoster(evidence)}`;
}

export function buildLivenessTerminalReason({ existingReason = null, evidence = null, reason = null } = {}) {
  const existing = existingReason && typeof existingReason === 'object' ? existingReason : {};
  const preservesExistingOutcome = Boolean(existing.failureClass) || new Set([
    'WORK_NOT_COMMITTED', 'SHIPPED', 'COMPLETED', 'PARTIAL', 'CANCELLED', 'SUPERSEDED',
  ]).has(String(existing.state || '').toUpperCase());
  return {
    ...existing,
    state: existing.state || 'FAILED',
    headline: preservesExistingOutcome && existing.headline
      ? existing.headline
      : livenessTerminationHeadline(evidence),
    reason: existing.failureClass ? (existing.reason || existing.headline) : reason,
    evidence: {
      ...(existing.evidence || {}),
      watchdogTermination: evidence || {},
    },
  };
}

export function latestHeartbeatMtime(projectRoot, declaration) {
  if (!projectRoot || typeof declaration !== 'string' || !declaration.trim()) return null;
  const root = resolve(projectRoot);
  const raw = declaration.trim();
  const absolutePattern = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
  const escaped = relative(root, absolutePattern);
  if (escaped === '..' || escaped.startsWith(`..${sep}`) || isAbsolute(escaped)) return null;

  const normalizedPattern = relative(root, absolutePattern).replace(/\\/g, '/');
  const wildcardAt = firstGlobIndex(normalizedPattern);
  if (wildcardAt < 0) {
    try {
      const exact = statSync(absolutePattern);
      if (!exact.isDirectory()) return exact.mtimeMs;
      let latest = null;
      walkFiles(absolutePattern, path => {
        try {
          const mtime = statSync(path).mtimeMs;
          if (latest === null || mtime > latest) latest = mtime;
        } catch { /* file changed between walk and stat */ }
      });
      return latest;
    } catch { return null; }
  }
  const prefix = normalizedPattern.slice(0, wildcardAt);
  const scanRoot = resolve(root, prefix.endsWith('/') ? prefix : dirname(prefix));
  const scanEscape = relative(root, scanRoot);
  if (scanEscape === '..' || scanEscape.startsWith(`..${sep}`) || isAbsolute(scanEscape)) return null;
  const matcher = globToRegExp(normalizedPattern);
  let latest = null;
  walkFiles(scanRoot, path => {
    const rel = relative(root, path).replace(/\\/g, '/');
    if (!matcher.test(rel)) return;
    try {
      const mtime = statSync(path).mtimeMs;
      if (latest === null || mtime > latest) latest = mtime;
    } catch { /* file changed between walk and stat */ }
  });
  return latest;
}

export function evaluateHeartbeatLiveness({
  nowMs = Date.now(),
  sessionStartMs = nowMs,
  latestMtimeMs = null,
  notifyMin = DEFAULT_NOTIFY_MIN,
  terminateMin = DEFAULT_TERMINATE_MIN,
  alreadyNotified = false,
} = {}) {
  if (!Number.isFinite(latestMtimeMs)) {
    return { action: 'none', reason: 'liveness not established', ageMinutes: 0, lastBeatMs: null, established: false };
  }
  const lastBeatMs = Math.max(latestMtimeMs, sessionStartMs);
  const ageMinutes = Math.max(0, (nowMs - lastBeatMs) / 60_000);
  if (ageMinutes >= terminateMin) {
    return { action: 'escalate', reason: 'heartbeat lost', ageMinutes, lastBeatMs, established: true };
  }
  if (!alreadyNotified && ageMinutes >= notifyMin) {
    return { action: 'notify', reason: 'heartbeat lost', ageMinutes, lastBeatMs, established: true };
  }
  return { action: 'none', reason: null, ageMinutes, lastBeatMs, established: true };
}
