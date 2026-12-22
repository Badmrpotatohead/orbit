// Production archive SQL belongs exclusively to a child connection. This
// replaces the synchronous maintenance invocation from agent-log retention.
import { spawn } from './managed-child-process.js';
import { fileURLToPath } from 'node:url';
import { queueDb } from './paths.js';

const SCRIPT = fileURLToPath(new URL('../scripts/prompt-archive-sweep.mjs', import.meta.url));
let inFlight = null;
let storageSnapshot = null;
export function getQueueStorageSnapshot() { return storageSnapshot; }

export function runPromptArchiveOffThread(options = {}, { dbPath = queueDb, spawnChild = spawn } = {}) {
  if (inFlight) return inFlight;
  inFlight = new Promise((resolve, reject) => {
    let response;
    const child = spawnChild(process.execPath, [SCRIPT, dbPath, JSON.stringify(options)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('message', message => { response = message; });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (response?.error) reject(new Error(response.error));
      else if (code !== 0 || !response?.result) reject(new Error(`prompt archive child exited code=${code} signal=${signal}`));
      else {
        if (response.result.storageMaintenance?.storage) storageSnapshot = response.result.storageMaintenance.storage;
        resolve(response.result);
      }
    });
  }).finally(() => { inFlight = null; });
  return inFlight;
}

// #8047 — free pages are only reclaimed while no prompt is active. When reclaim
// stops for that reason (or the database is momentarily busy) it is retried
// after idleRetryMs instead of waiting a full day; a spent time budget continues
// immediately like any other backlog.
export function compactionFollowUp(result) {
  const compaction = result?.storageMaintenance?.compaction;
  if (!compaction || !(Number(compaction.freePages) > 0)) return 'none';
  if (compaction.reason === 'budget-exhausted') return 'continue';
  if (compaction.reason === 'prompts-active' || compaction.reason === 'connections-busy') return 'idle-retry';
  return 'none';
}

// One timer replaces the daily interval and startup log-cleanup timeout.
// Backlog slices release the admission lane before requesting another slice.
export function createPromptArchiveScheduler({ requestRun, runSlice, cleanupLogs = async () => {},
  log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout,
  defer = setImmediate, intervalMs = 24 * 60 * 60 * 1000, idleRetryMs = 30 * 60 * 1000, now = Date.now } = {}) {
  let stopped = true;
  let timer = null;
  let draining = false;
  let lastCycleAt = 0;
  async function tick() {
    if (stopped || draining) return;
    draining = true;
    let hasMore = false;
    let followUp = 'none';
    try {
      const result = await requestRun('prompt archive maintenance', runSlice);
      hasMore = !!result?.hasMore;
      followUp = compactionFollowUp(result);
    } catch (error) {
      log(`[queue-archive] scheduled maintenance failed: ${error.message}`);
    } finally { draining = false; }
    if (stopped) return;
    if (hasMore || followUp === 'continue') defer(tick);
    else if (followUp === 'idle-retry') {
      // The daily cycle (log cleanup included) still comes due on schedule.
      timer = setTimer(() => { void (now() - lastCycleAt >= intervalMs ? cycle() : tick()); }, idleRetryMs);
      timer?.unref?.();
    } else {
      timer = setTimer(() => { void cycle(); }, intervalMs);
      timer?.unref?.();
    }
  }
  async function cycle() {
    if (stopped) return;
    lastCycleAt = now();
    try { await requestRun('agentLogRetention.cleanupOld', cleanupLogs); }
    catch (error) { log(`[logs-retention] scheduled cleanup failed: ${error.message}`); }
    await tick();
  }
  return {
    start() { if (!stopped) return; stopped = false; void cycle(); },
    stop() { stopped = true; if (timer) clearTimer(timer); timer = null; },
  };
}
