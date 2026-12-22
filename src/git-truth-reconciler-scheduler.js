import { loadConfig } from './config.js';
import { createGitTruthReconciler, DEFAULT_GIT_TRUTH_WINDOW_HOURS } from './git-truth-reconciler.js';
import { getDb, setVerdict } from './queue.js';
import { log } from './logger.js';

const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const RETRY_DELAYS_MS = [60_000, 5 * 60 * 1000];
let scheduler = null;
let lastSweep = null;

export function getGitTruthReconcilerStatus({ nowMs = Date.now() } = {}) {
  const attemptedAtMs = Number(lastSweep?.attemptedAtMs);
  return {
    ...lastSweep,
    ageMs: Number.isFinite(attemptedAtMs) ? Math.max(0, nowMs - attemptedAtMs) : null,
  };
}

export function startGitTruthReconcilerScheduler({
  intervalMs = DEFAULT_INTERVAL_MS,
  bootReadinessGate = null,
  loadConfigFn = loadConfig,
  createReconcilerFn = createGitTruthReconciler,
  getDbFn = getDb,
  setVerdictFn = setVerdict,
  logger = log,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  now = () => Date.now(),
} = {}) {
  if (scheduler) return scheduler;
  if (process.env.ORBIT_RELEASE_GATE_CONFIG) {
    logger('[git-truth] skipped=release-gate-config (explicit kill-switch)');
    return null;
  }
  let inFlight = null;
  let retryAttempt = 0;
  const retryTimers = new Set();

  const record = (entry) => {
    lastSweep = { attemptedAtMs: now(), ...entry };
  };

  const scheduleRetry = () => {
    const delay = RETRY_DELAYS_MS[retryAttempt];
    if (delay == null) return false;
    retryAttempt += 1;
    const timer = setTimeoutFn(() => {
      retryTimers.delete(timer);
      void run(`retry-${retryAttempt}`).catch(() => {});
    }, delay);
    timer?.unref?.();
    retryTimers.add(timer);
    logger(`[git-truth] retry=scheduled attempt=${retryAttempt} delayMs=${delay}`);
    return true;
  };

  const execute = async (reason = 'scheduled') => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      const config = loadConfigFn();
      const settings = config?.settings?.gitTruthReconciler || {};
      if (settings.enabled === false) {
        record({ reason, skipped: 'disabled' });
        logger(`[git-truth] skipped=disabled sweep=${reason} (explicit kill-switch)`);
        return { skipped: true, reason: 'disabled' };
      }
      const reconciler = createReconcilerFn({
        db: getDbFn(),
        projects: config.projects || {},
        setVerdict: setVerdictFn,
        windowHours: settings.windowHours ?? DEFAULT_GIT_TRUTH_WINDOW_HOURS,
        log: logger,
      });
      const result = await reconciler.sweep();
      // Run-branch reporting is intentionally explicit-only. Its implementation
      // uses synchronous Git operations and can take minutes across historical
      // refs, which blocks every dashboard and health request on the server.
      retryAttempt = 0;
      record({ reason, result: 'ok', scanned: result.scanned || 0, healed: result.healed || 0, conflicts: result.conflicts || 0, diagnostics: result.diagnostics || 0,
        runBranchReports: 'explicit-only' });
      logger(`[git-truth] sweep=${reason} scanned=${result.scanned || 0} healed=${result.healed || 0} conflicts=${result.conflicts || 0} diagnostics=${result.diagnostics || 0} runBranchReports=explicit-only`);
      return result;
    })().catch(error => {
      const message = error?.message || String(error);
      logger(`[git-truth] sweep=${reason} failed: ${message}`);
      const retryScheduled = scheduleRetry();
      record({ reason, result: 'failed', error: message, retryScheduled });
      return { failed: true, error: message };
    }).finally(() => { inFlight = null; });
    return inFlight;
  };

  const run = (reason = 'scheduled') => {
    if (bootReadinessGate?.request) {
      return bootReadinessGate.request('git-truth', () => execute(reason), { coalesce: true });
    }
    return execute(reason);
  };

  void run('startup').catch(() => {});
  const interval = setIntervalFn(() => { void run('scheduled').catch(() => {}); }, Math.max(30_000, Number(intervalMs) || DEFAULT_INTERVAL_MS));
  interval.unref?.();
  logger(`[git-truth] scheduler=armed startup=boot-readiness-gated intervalMs=${Math.max(30_000, Number(intervalMs) || DEFAULT_INTERVAL_MS)}`);
  scheduler = {
    run,
    stop() {
      clearIntervalFn(interval);
      for (const timer of retryTimers) clearTimeoutFn(timer);
      retryTimers.clear();
      scheduler = null;
    },
  };
  return scheduler;
}

export function stopGitTruthReconcilerScheduler() {
  scheduler?.stop();
}
