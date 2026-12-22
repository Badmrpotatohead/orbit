// Reviewed launch operations hosted by the existing scan executor. DB handles,
// callbacks and live process handles never cross the worker boundary.
import { runScanTaskInWorker } from './scan-executor.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { resolveGitExecution } from './git-capability.js';
import { currentBootstrapTimings, addBootstrapDuration } from './bootstrap-timings.js';

const launchStageSignal = new AsyncLocalStorage();
export const currentLaunchWorkerSignal = () => launchStageSignal.getStore()?.signal;
export const currentLaunchCapacityObserver = () => launchStageSignal.getStore()?.onCapacityWait;
export function withLaunchWorkerSignal(signal, operation, options = {}) {
  return launchStageSignal.run({ signal, ...options }, operation);
}

export function createLaunchScanCapacityObserver({ rowId, launchAttemptId, stage, getRow, mergeMetadata, log }) {
  return capacity => {
    const current = getRow(rowId);
    if (current?.launch_attempt_id !== launchAttemptId || current.status !== 'launching') return;
    const previous = current.metadata?.prelaunchDeferral || {};
    const sameStage = previous.launchAttemptId === launchAttemptId && previous.gate === stage;
    const count = Number(previous.count || 0) + (capacity.waiting ? 1 : 0);
    const waitingReason = capacity.waiting
      ? `Waiting for scan executor capacity (${capacity.inFlight} in flight, wait ${count}); this row will resume when capacity clears.` : '';
    const durationMs = (sameStage ? Number(previous.durationMs || 0) : 0) + Number(capacity.durationMs || 0);
    const holdingTasks = capacity.waiting ? (capacity.jobs || []) : (sameStage ? previous.holdingTasks || [] : []);
    const currentHolders = capacity.jobs || holdingTasks;
    mergeMetadata(rowId, { prelaunchDeferral: { ...previous, count, waitingReason, gate: stage,
      taskName: capacity.taskName, taskStarted: capacity.started === true, durationMs, holdingTasks,
      source: 'scan-executor', waiting: capacity.waiting === true, cancelled: capacity.cancelled === true, launchAttemptId } });
    log?.(`[scan-capacity] q${rowId} stage=${stage} task=${capacity.taskName || 'unknown'} waiting=${capacity.waiting ? 1 : 0} count=${count} wait_ms=${Math.round(durationMs)} started=${capacity.started ? 1 : 0} cancelled=${capacity.cancelled ? 1 : 0} holders=${JSON.stringify(currentHolders.map(job => ({ task: job.taskName, age_ms: Math.round(job.ageMs), started: job.started })))}`);
  };
}

export async function runLaunchWorkerTask(name, payload) {
  const timings = currentBootstrapTimings();
  const observer = currentLaunchCapacityObserver();
  const result = await runScanTaskInWorker(`launch-${name}`, { ...payload, gitExecution: resolveGitExecution() }, {
    signal: currentLaunchWorkerSignal(), waitForCapacity: true,
    onCapacityWait: capacity => {
      observer?.(capacity);
      if (!capacity.waiting) addBootstrapDuration(timings, 'scanCapacityWait', capacity.durationMs);
    },
    onTaskStarted: info => observer?.({ ...info, waiting: false }),
    awaitCancellationAcknowledgement: true,
  });
  if (result?.error) {
    const error = new Error(result.error.message);
    Object.assign(error, result.error);
    throw error;
  }
  return result;
}

export async function prepareLaunchClaimOffThread(input) {
  const { db, projectRoot, projectEntry, candidateRow } = input;
  return runLaunchWorkerTask('prepare-claim', { dbPath: db.name, projectRoot, projectEntry, candidateRow });
}

export async function recoverLaunchRowOffThread(input) {
  const { db, projectRoot, queueRowId, worktreeConfig, slug, log, emitTelemetry } = input;
  const result = await runLaunchWorkerTask('recover-row', { dbPath: db.name, projectRoot, queueRowId, worktreeConfig, slug });
  for (const message of result.logs) log?.(message);
  for (const args of result.telemetry) emitTelemetry?.(...args);
  return result.value;
}
