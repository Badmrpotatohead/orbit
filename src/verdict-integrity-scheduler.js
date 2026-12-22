// Orbit — Verdict Integrity Scheduler (#4756, #6135).
// The scan is deliberately isolated in a child process: it inspects every
// configured repository and can take minutes on a real Orbit installation.

import { spawn } from './managed-child-process.js';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { log } from './logger.js';

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS = HOUR_MS;
const MIN_INTERVAL_MS = 60_000;
const STATUS_PATH = join(homedir(), '.orbit', 'verdict-integrity-status.json');
const SCAN_SCRIPT = fileURLToPath(new URL('../scripts/verdict-integrity-scan.mjs', import.meta.url));

let _scheduler = null;

/** Read the last scan result, or a safe default when absent/malformed. */
export function readVerdictIntegrityStatus() {
  try {
    const s = JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
    return {
      scannedAt: s.scannedAt || null,
      lastAttemptStartedAt: s.lastAttemptStartedAt || null,
      windowDays: s.windowDays || 14,
      totalDisagreements: typeof s.totalDisagreements === 'number' ? s.totalDisagreements : 0,
      falseFails: typeof s.falseFails === 'number' ? s.falseFails : 0,
      ghosts: typeof s.ghosts === 'number' ? s.ghosts : 0,
      statusDesyncs: typeof s.statusDesyncs === 'number' ? s.statusDesyncs : 0,
      numberingJumps: typeof s.numberingJumps === 'number' ? s.numberingJumps : 0,
      projectCount: typeof s.projectCount === 'number' ? s.projectCount : 0,
      skippedProjects: Array.isArray(s.skippedProjects) ? s.skippedProjects : [],
      reportPath: s.reportPath || null,
      findings: {
        falseFails: Array.isArray(s.findings?.falseFails) ? s.findings.falseFails : [],
        ghosts: Array.isArray(s.findings?.ghosts) ? s.findings.ghosts : [],
        statusDesyncs: Array.isArray(s.findings?.statusDesyncs) ? s.findings.statusDesyncs : [],
        numberingJumps: Array.isArray(s.findings?.numberingJumps) ? s.findings.numberingJumps : [],
      },
      needsYouFindings: Array.isArray(s.needsYouFindings) ? s.needsYouFindings : [],
      reconciliation: s.reconciliation && typeof s.reconciliation === 'object' ? s.reconciliation : null,
      verdictHeal: s.verdictHeal && typeof s.verdictHeal === 'object' ? s.verdictHeal : null,
      canonicalContainment: s.canonicalContainment && typeof s.canonicalContainment === 'object' ? s.canonicalContainment : null,
    };
  } catch {
    return { scannedAt: null, lastAttemptStartedAt: null, windowDays: 14, totalDisagreements: 0, falseFails: 0, ghosts: 0, statusDesyncs: 0, numberingJumps: 0, projectCount: 0, skippedProjects: [], reportPath: null, findings: { falseFails: [], ghosts: [], statusDesyncs: [], numberingJumps: [] }, needsYouFindings: [], reconciliation: null, verdictHeal: null, canonicalContainment: null };
  }
}

function writeVerdictIntegrityStatus(status) {
  try {
    writeFileSync(STATUS_PATH, JSON.stringify(status, null, 2), 'utf8');
  } catch (err) {
    log(`[verdict-integrity] could not persist attempt marker: ${err.message}`);
  }
}

function defaultSpawnScan() {
  const child = spawn(process.execPath, [SCAN_SCRIPT, '--heal'], {
    cwd: join(homedir(), '.orbit'),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref?.();
  return child;
}

/**
 * Build an independently-testable scheduler. The expensive scan stays in its
 * own child process. Queue/dashboard activity cannot suppress it: a frozen
 * queue is one of the conditions this service exists to diagnose.
 */
export function createVerdictIntegrityScheduler({
  readStatus = readVerdictIntegrityStatus,
  writeStatus = writeVerdictIntegrityStatus,
  spawnScan = defaultSpawnScan,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  intervalMs = Number(process.env.ORBIT_VERDICT_INTEGRITY_INTERVAL_MS) || DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS,
  requestRun = (_name, task) => task(),
  onScanComplete = () => {},
  logger = log,
} = {}) {
  let timer = null;
  let scanInFlight = false;
  const cadenceMs = Math.max(MIN_INTERVAL_MS, Number(intervalMs) || DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS);

  function isDue() {
    const status = readStatus();
    const completedAt = new Date(status?.scannedAt || '').getTime();
    const attemptedAt = new Date(status?.lastAttemptStartedAt || '').getTime();
    // An interrupted child has no scannedAt. Treat its start as the configured
    // cadence anchor so restarting Orbit cannot immediately launch it again.
    const lastRunAt = Math.max(
      Number.isFinite(completedAt) ? completedAt : -Infinity,
      Number.isFinite(attemptedAt) ? attemptedAt : -Infinity,
    );
    return !Number.isFinite(lastRunAt) || now() - lastRunAt >= cadenceMs;
  }

  function markAttemptStarted() {
    const status = readStatus() || {};
    writeStatus({ ...status, lastAttemptStartedAt: new Date(now()).toISOString() });
  }

  function tick() {
    if (scanInFlight || !isDue()) return false;
    markAttemptStarted();
    try {
      const child = spawnScan();
      scanInFlight = true;
      logger('[verdict-integrity] scheduled scan started in child process');
      child?.once?.('exit', (code, signal) => {
        scanInFlight = false;
        logger(code === 0
          ? '[verdict-integrity] child scan complete'
          : `[verdict-integrity] child scan exited${signal ? ` (${signal})` : ` with code ${code}`}`);
        if (code === 0) {
          const status = readStatus();
          logger(`[verdict-integrity] verdict-heal dry-run candidates=${Number(status?.verdictHeal?.candidateCount || 0)} class_counts=${JSON.stringify(status?.verdictHeal?.classCounts || {})} unresolved=${Number(status?.verdictHeal?.unresolvedCount || 0)}`);
          void Promise.resolve(onScanComplete(status)).catch(error => {
            logger(`[verdict-integrity] post-scan reconciliation failed: ${error?.message || error}`);
          });
        }
      });
      child?.once?.('error', (err) => {
        scanInFlight = false;
        logger(`[verdict-integrity] child scan error: ${err.message}`);
      });
      return true;
    } catch (err) {
      scanInFlight = false;
      logger(`[verdict-integrity] could not start child scan: ${err.message}`);
      return false;
    }
  }

  return {
    isDue,
    tick,
    start() {
      if (timer) return;
      // No first-run timeout: the first evaluation is the normal hourly tick.
      timer = setIntervalFn(() => {
        void Promise.resolve(requestRun('verdict-integrity', tick)).catch(error => {
          logger(`[verdict-integrity] scheduled admission failed: ${error?.message || error}`);
        });
      }, cadenceMs);
      timer?.unref?.();
    },
    stop() {
      if (!timer) return;
      clearIntervalFn(timer);
      timer = null;
    },
  };
}

/** Start the hourly scanner scheduler once at server startup. */
export function startVerdictIntegrityScheduler(options = {}) {
  if (_scheduler) return;
  const requestRun = options.bootReadinessGate?.request
    ? (name, task) => options.bootReadinessGate.request(name, task, { coalesce: true })
    : undefined;
  _scheduler = createVerdictIntegrityScheduler({ ...options, requestRun });
  _scheduler.start();
  const existing = readVerdictIntegrityStatus();
  if (existing.scannedAt && typeof options.onScanComplete === 'function') {
    const hydrate = () => options.onScanComplete(existing);
    void Promise.resolve(requestRun
      ? requestRun('verdict-integrity-hydrate', hydrate)
      : hydrate()).catch(error => {
      log(`[verdict-integrity] persisted finding hydration failed: ${error?.message || error}`);
    });
  }
  log('[verdict-integrity] scheduler started (configurable hourly cadence; child-process scan)');
}

/** Stop the scheduler. Exported for tests / clean shutdown. */
export function stopVerdictIntegrityScheduler() {
  _scheduler?.stop();
  _scheduler = null;
}
