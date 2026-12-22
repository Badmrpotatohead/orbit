import { appendFile, mkdir } from 'node:fs/promises';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { normalizeColdStartPhases } from './cold-start-phases.js';
import { orbitDir } from './paths.js';

export const JOURNEY_PERF_DIR = join(orbitDir, 'perf');
export const JOURNEY_PERF_FILE = join(JOURNEY_PERF_DIR, 'journeys.jsonl');
export const NEXT_LAUNCH_CAUSE_FILE = join(JOURNEY_PERF_DIR, 'next-launch-cause');
// quitAndInstall passes --updated to the NSIS installer, not to the next app
// process. The marker file is the handoff. Cold-start samples already in
// journeys.jsonl reach the log 33–64s after process start (34 rows,
// 2026-09-24 through 2026-10-05, maximum 64050.64ms). Fifteen minutes covers
// that measured startup plus an unmeasured installer run, then expires so a
// later manual launch stays a user launch.
export const NEXT_LAUNCH_CAUSE_MAX_AGE_MS = 15 * 60 * 1000;
export const LAUNCH_CAUSES = Object.freeze(['user', 'auto-restart', 'update', 'crash-recovery']);
const JOURNEYS = new Set(['cold_start', 'open_project', 'queue_prompt', 'load_completions']);
const BACKGROUND_LAUNCH_ARGS = new Set(['--background', '--hidden', '--startup', '--autostart', '--wake']);

function freshMarkerCause(marker, now) {
  if (!marker || !LAUNCH_CAUSES.includes(marker.cause) || marker.cause === 'user') return null;
  if (!Number.isFinite(marker.mtimeMs)) return null;
  if (now - marker.mtimeMs > NEXT_LAUNCH_CAUSE_MAX_AGE_MS) return null;
  return marker.cause;
}

export function classifyColdStartLaunchCause({
  argv = [],
  env = {},
  openedAtLogin = false,
  marker = null,
  now = Date.now(),
} = {}) {
  const args = Array.isArray(argv) ? argv.map(arg => String(arg)) : [];
  if (args.some(arg => arg.startsWith('--orbit-relaunch-after-pid=')) || env.ORBIT_FRESH_RELAUNCH === '1') {
    return 'crash-recovery';
  }
  const causeArg = args.find(arg => arg.startsWith('--orbit-launch-cause='));
  const argCause = causeArg ? causeArg.slice('--orbit-launch-cause='.length) : '';
  const envCause = typeof env.ORBIT_LAUNCH_CAUSE === 'string' ? env.ORBIT_LAUNCH_CAUSE : '';
  const markerCause = freshMarkerCause(marker, now);
  if (args.includes('--updated') || argCause === 'update' || envCause === 'update' || markerCause === 'update') {
    return 'update';
  }
  if (argCause === 'auto-restart' || envCause === 'auto-restart' || openedAtLogin === true
    || args.some(arg => BACKGROUND_LAUNCH_ARGS.has(arg.toLowerCase()))
    || markerCause === 'auto-restart') {
    return 'auto-restart';
  }
  if (argCause === 'crash-recovery' || envCause === 'crash-recovery' || markerCause === 'crash-recovery') {
    return 'crash-recovery';
  }
  return 'user';
}

export function markNextLaunchCauseSync(cause, file = NEXT_LAUNCH_CAUSE_FILE) {
  if (!LAUNCH_CAUSES.includes(cause) || cause === 'user') return false;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${cause}\n`, 'utf8');
  return true;
}

export function readNextLaunchCauseMarkerSync(file = NEXT_LAUNCH_CAUSE_FILE, now = Date.now()) {
  try {
    const cause = readFileSync(file, 'utf8').trim();
    const mtimeMs = statSync(file).mtimeMs;
    if (!LAUNCH_CAUSES.includes(cause) || cause === 'user') return null;
    return { cause, mtimeMs, stale: now - mtimeMs > NEXT_LAUNCH_CAUSE_MAX_AGE_MS };
  } catch {
    return null;
  }
}

export function consumeNextLaunchCauseMarkerSync(file = NEXT_LAUNCH_CAUSE_FILE) {
  try { unlinkSync(file); } catch { /* already gone */ }
}

export function isBaselineColdStart(row) {
  return row?.journey === 'cold_start' && (!row.launchCause || row.launchCause === 'user');
}

function rounded(value) {
  return Math.round(value * 100) / 100;
}

export function inspectJourneyPerf(input, version) {
  if (!input || !JOURNEYS.has(input.journey)) return { reason: 'unknown journey' };
  const fields = ['totalMs', 'clientMs', 'serverIpcMs'];
  if (fields.some(field => !Number.isFinite(input[field]) || input[field] < 0)) {
    return { reason: 'missing or negative split' };
  }
  if (Math.abs(input.totalMs - input.clientMs - input.serverIpcMs) > 2) {
    return { reason: 'splits do not add up to totalMs' };
  }
  const record = {
    timestamp: new Date().toISOString(),
    version: String(version || 'unknown'),
    journey: input.journey,
    totalMs: rounded(input.totalMs),
    clientMs: rounded(input.clientMs),
    serverIpcMs: rounded(input.serverIpcMs),
  };
  if (input.journey === 'cold_start') {
    if (!Number.isFinite(input.mainProcessMs) || input.mainProcessMs < 0
      || !Number.isFinite(input.rendererMs) || input.rendererMs < 0
      || Math.abs(input.totalMs - input.mainProcessMs - input.rendererMs) > 2) {
      return { reason: 'cold_start process split missing' };
    }
    if (!LAUNCH_CAUSES.includes(input.launchCause)) return { reason: 'cold_start missing launchCause' };
    record.mainProcessMs = rounded(input.mainProcessMs);
    record.rendererMs = rounded(input.rendererMs);
    record.launchCause = input.launchCause;
    if (input.phases != null || input.phaseKinds != null) {
      const phases = normalizeColdStartPhases(input.phases, record.mainProcessMs, input.phaseKinds);
      if (!phases) return { reason: 'cold_start phases invalid' };
      record.phases = phases.phases;
      if (Object.keys(phases.phaseKinds).length) record.phaseKinds = phases.phaseKinds;
    }
  }
  return { record };
}

export function normalizeJourneyPerf(input, version) {
  return inspectJourneyPerf(input, version).record || null;
}

let journeyWriteChain = Promise.resolve();

export function appendJourneyPerf(input, version, filePath = JOURNEY_PERF_FILE) {
  const inspected = inspectJourneyPerf(input, version);
  if (!inspected.record) {
    console.warn(`[journey-perf] dropped ${input?.journey || 'record'}: ${inspected.reason}`);
    return Promise.resolve(false);
  }
  const line = `${JSON.stringify(inspected.record)}\n`;
  const run = journeyWriteChain.then(async () => {
    await mkdir(dirname(filePath), { recursive: true });
    await appendFile(filePath, line, 'utf8');
    return true;
  });
  journeyWriteChain = run.then(() => {}, () => {});
  return run;
}

function percentile(values, p) {
  if (!values.length) return '—';
  const sorted = values.slice().sort((a, b) => a - b);
  return `${sorted[Math.ceil(sorted.length * p) - 1].toFixed(1)} ms`;
}

export function formatJourneySummary(rows) {
  const lines = [];
  for (const journey of ['cold_start', 'open_project', 'queue_prompt', 'load_completions']) {
    let samples = rows.filter(row => row.journey === journey);
    let excludedNote = '';
    if (journey === 'cold_start') {
      const baseline = samples.filter(isBaselineColdStart);
      const excluded = samples.length - baseline.length;
      samples = baseline;
      excludedNote = `, ${excluded} non-user restarts excluded`;
    }
    lines.push(`${journey} (${samples.length} samples${excludedNote})`);
    for (const field of ['totalMs', 'clientMs', 'serverIpcMs', ...(journey === 'cold_start' ? ['mainProcessMs', 'rendererMs'] : [])]) {
      const values = samples.map(row => row[field]).filter(value => Number.isFinite(value) && value >= 0);
      lines.push(`  ${field}: p50 ${percentile(values, 0.5)}, p75 ${percentile(values, 0.75)}`);
    }
  }
  return lines.join('\n');
}
