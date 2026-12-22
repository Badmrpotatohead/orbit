import os from 'node:os';
import { performance } from 'node:perf_hooks';

export const PRE_REGISTRATION_STAGES = Object.freeze([
  'claimed',
  'retry_recovery',
  'clean_worktree',
  'overlap_preflight',
  'runner_selected',
  'memtrace_preflight',
  'worktree_preparation',
  'git_identity_acl',
  'pre_pull_sync',
  'repository_status',
  'marker_scan',
  'repository_snapshot',
  'orbit_written_content',
  'prompt_preparation',
  'session_bootstrap',
  'agent_trust',
  // Native linked-worktree runners prove that their actual sandbox can write
  // the assigned index, run ref, and object store before the task starts.
  'runner_git_metadata',
  // Antigravity-only: resolve the exact `agy models` id before any agy process
  // starts. Entered after the CLI is resolved and before the PTY spawn (#7609).
  'model_resolution',
  // Codex-only hook pre-trust, entered right after agent_trust. It was added by
  // #7001 without being registered here, so every Codex launch threw
  // "Unknown pre-registration launch stage" out of the controller. The spawn
  // path catches that as a trust failure and forces the headless pipe, which
  // silently retired the live Codex PTY for every run.
  'codex_hook_trust',
  'process_spawn',
  'process_registration',
]);

// Repository-wide marker scans happen once before a claim and again after the
// claim is fenced. Both allowances must describe the same real operation; a
// shorter claimed-row allowance would turn a successful pre-claim scan into a
// false launch failure.
export const QUEUE_RUNNER_MARKER_SCAN_TIMEOUT_MS = 60_000;

export const PRE_REGISTRATION_STAGE_TIMEOUT_MS = Object.freeze({
  claimed: 4_000,
  retry_recovery: 5_000,
  clean_worktree: 6_000,
  overlap_preflight: 5_000,
  runner_selected: 5_000,
  memtrace_preflight: 5_000,
  // Measured 2026-09-16 on Image Studio (15,574 files, q12209): `git worktree add`
  // checkout took 180,604ms (180.6s). Isolation-era provisioning (branch + worktree +
  // dependency-pool claim) runs through bounded heavy-work lanes. A 240,000ms
  // allowance accommodates large-repo checkouts under disk load without turning
  // slow checkouts into false setup failures.
  worktree_preparation: 240_000,
  git_identity_acl: 7_000,
  // Measured 2026-09-11 on temporary run worktrees from Orbit, Cadenze, and
  // BLC (the largest registered repository): pre-pull sync took 3,166ms,
  // 983ms, and 1,029ms respectively. The 45s allowance leaves room for the
  // real fetch while retaining a visible bound for a genuinely slow remote.
  pre_pull_sync: 45_000,
  // `git status --porcelain --untracked-files=all` over a real project tree.
  // Measured 2026-08-18 in BLC (2.55 GiB pack, 13 worktrees at the time): 5,027ms
  // COLD, 179ms warm. Against a 6,000ms budget that is a ~1s margin, and the
  // margin is consumed exactly when it matters -- several runs provisioning at
  // once evict the file cache and contend for the disk. The result was
  // `Launch stage "repository_status" timed out after 6000ms before process
  // registration`, which drops the row into spawn_retry_backoff; each retry then
  // spends ~4s of synchronous main-thread work, degrading the event loop
  // (measured 2,118ms average delay), which makes the NEXT status read slower
  // still. The timeout manufactured the load that tripped the timeout.
  //
  // Same failure this table already records for worktree_preparation ("a 6s
  // first-attempt budget failed EVERY first launch by ~1s"), and the same remedy:
  // a budget set from the operation's real cost, not its cost on a small repo.
  // The same 2026-09-11 three-repository sample measured 191ms, 125ms, and
  // 760ms respectively; the larger 30s budget remains the pressure margin for
  // the cold, contended case documented above.
  repository_status: 30_000,
  // The marker scan performs repository-wide Git checks. Large or busy
  // working trees routinely exceed five seconds even when they are healthy,
  // and the queue runner already allows this scan fifteen seconds before a
  // row is claimed. Keep the claimed-row deadline above that outer allowance
  // so a successful pre-claim scan is not immediately contradicted.
  marker_scan: 75_000,
  // Snapshotting a shared working tree includes Git metadata and ownership
  // capture. Busy repositories can exceed the old six-second cap without
  // being stuck, especially immediately after a marker scan.
  // The 2026-09-11 sample measured 798ms, 393ms, and 430ms respectively on
  // Orbit, Cadenze, and BLC. Historical pressure evidence recorded a settled
  // 30s timeout, so 90s is conservative headroom below the 180s hard ceiling,
  // not an uncapped stage.
  repository_snapshot: 90_000,
  // Current 208,759-byte config/worktree probe measured the synchronous walk at
  // 3,615ms with a 3,691ms worst event-loop hold. Keep the existing 30,000ms
  // default as an enforced ceiling; the async walk can now be aborted if later
  // repository growth or machine pressure exhausts that budget.
  orbit_written_content: 30_000,
  // Measured 2026-09-11 from q12006 (#7379): a 30,000ms budget fired at
  // 30,053ms with 591.704ms of event-loop hold, missing by 53ms on a machine
  // already under three-agent disk pressure. A 45,000ms allowance adds
  // 14,947ms of measured headroom without approaching the 180,000ms hard cap;
  // the timeout settlement callback below still makes a real stall visible and
  // retryable immediately, so this is noise margin rather than a replacement
  // for recovery.
  prompt_preparation: 45_000,
  session_bootstrap: 6_000,
  agent_trust: 6_000,
  // Grok's linked-metadata proof is independently bounded at 90s; other
  // runners retain their shorter canary bound. Leave outer-stage headroom for
  // setup and cleanup to report the real sandbox result.
  runner_git_metadata: 120_000,
  // Resolving the agy model id reads `agy models`, which performs a network
  // fetch. Measured 2026-09-17 against agy 1.2.5 on this machine: 58,305ms on
  // the first call after startup, then 1,074ms and 4,787ms warm, with the probe
  // itself bounded per candidate at 60,000ms and per sweep at 75,000ms
  // (cli-discovery.js). This budget sits above the probe's own bound so the
  // probe's honest `unavailable` answer is what a refusal reports, rather than
  // a stage timeout killing it mid-flight.
  model_resolution: 90_000,
  // Reads and rewrites the Codex config.toml trust table in CODEX_HOME. Local
  // file work only; sized alongside agent_trust.
  codex_hook_trust: 6_000,
  // Starting a real Windows ConPTY child can exceed six seconds even when it
  // succeeds normally. A false deadline here kills that healthy unregistered
  // child and schedules a sequential duplicate. Keep the existing bounded
  // ownership/settlement policy, but give the initial OS spawn a realistic
  // first-attempt allowance.
  process_spawn: 20_000,
  // Measured 2026-09-08 across the orbit and cadenze projects: at a 5,000ms
  // budget this stage timed out 18 times (avg elapsed 8.2s, event-loop hold
  // 6.1s). The same stage ran clean under 25,000..120,000ms budgets on
  // 09-05..09-07, before #7287 (0849ed0ff) cut it to 5,000ms and deleted the
  // attempt/load widening that used to cover the gap. Same reasoning as
  // prompt_preparation and process_spawn above: the timeout manufactured the
  // load that tripped the timeout. Sized alongside process_spawn (20_000).
  process_registration: 20_000,
});

// Legacy diagnostic exports remain compatible; launch deadlines use the fixed
// stage table. Contention and prior failures never widen that table at runtime.
export const LAUNCH_STAGE_TIMEOUT_CEILING_MS = 180_000;
export const LAUNCH_STAGE_MAX_ATTEMPT_MULTIPLIER = 4;
export const LAUNCH_STAGE_MAX_LOAD_MULTIPLIER = 3;

/**
 * Ratio of 1-minute load average to CPU count, clamped to [1, LAUNCH_STAGE_MAX_LOAD_MULTIPLIER].
 * Returns 1 (no widening) on an idle machine or if the platform cannot report either value.
 */
/**
 * Utilization below this is a busy machine, not a contended one, and widens
 * nothing — the same stance the loadavg path takes below one runnable thread
 * per core.
 */
const CPU_CONTENTION_THRESHOLD = 0.75;

/**
 * Busy/idle tick totals across every core in one os.cpus() reading.
 */
function cpuTickTotals(sample) {
  if (!Array.isArray(sample) || sample.length === 0) return null;
  let idle = 0;
  let total = 0;
  for (const core of sample) {
    const times = core?.times;
    if (!times) continue;
    const values = [times.user, times.nice, times.sys, times.idle, times.irq];
    for (const value of values) {
      const n = Number(value);
      if (Number.isFinite(n)) total += n;
    }
    const idleTicks = Number(times.idle);
    if (Number.isFinite(idleTicks)) idle += idleTicks;
  }
  return total > 0 ? { idle, total } : null;
}

/**
 * Load factor derived from CPU ticks rather than a load average.
 *
 * os.loadavg() is documented to always return [0, 0, 0] on Windows, which made
 * systemLoadFactor's `load <= 0` guard disable the widener permanently on every
 * Windows host (q11077-11096, parity round 1). os.cpus() cumulative times ARE
 * populated there, so utilization between two readings is a load signal the
 * platform actually reports.
 *
 * Returns 1 — never widen — unless two distinct readings prove real elapsed
 * busy time. A single reading, an empty reading, or two identical readings all
 * mean "no evidence", and no evidence must never widen a deadline.
 */
export function cpuUtilizationLoadFactor({ previous = null, current = null } = {}) {
  const before = cpuTickTotals(previous);
  const after = cpuTickTotals(current);
  if (!before || !after) return 1;
  const elapsed = after.total - before.total;
  const idleElapsed = after.idle - before.idle;
  if (!Number.isFinite(elapsed) || elapsed <= 0) return 1;
  if (!Number.isFinite(idleElapsed) || idleElapsed < 0) return 1;
  const busyRatio = 1 - (idleElapsed / elapsed);
  if (!Number.isFinite(busyRatio) || busyRatio <= CPU_CONTENTION_THRESHOLD) return 1;
  // Mirrors the loadavg curve's SHAPE, not its units: that path widens nothing
  // until the host is oversubscribed (ratio > 1) and then climbs to the ceiling.
  // The equivalent here is a machine with real contention, so utilization below
  // the threshold widens nothing and the remaining band ramps linearly to the
  // same documented ceiling. A busy-but-not-contended host is not slow.
  const contention = (busyRatio - CPU_CONTENTION_THRESHOLD) / (1 - CPU_CONTENTION_THRESHOLD);
  const factor = 1 + (contention * (LAUNCH_STAGE_MAX_LOAD_MULTIPLIER - 1));
  if (!Number.isFinite(factor) || factor <= 1) return 1;
  return Math.min(LAUNCH_STAGE_MAX_LOAD_MULTIPLIER, factor);
}

let _lastCpuSample = null;
try { _lastCpuSample = os.cpus(); } catch { _lastCpuSample = null; }

export function systemLoadFactor({ loadavg = null, cpuCount = null, cpuSamples = null } = {}) {
  // An INJECTED loadavg is the caller's stated truth about the host, so it is
  // honored exactly as before — including answering 1x when it is unusable.
  // Reading the live machine behind a caller's explicit input would make this
  // function non-deterministic for its own callers and its tests.
  const loadavgInjected = loadavg !== null && loadavg !== undefined;
  let load;
  let cpus;
  try { load = loadavgInjected ? Number(loadavg[0]) : Number(os.loadavg()[0]); }
  catch { return 1; }
  try { cpus = Number(cpuCount) || os.cpus()?.length || 1; }
  catch { cpus = 1; }
  if (!Number.isFinite(load) || load <= 0) {
    // This platform reports no load average at all (Windows always answers 0).
    // Measure CPU utilization instead of silently declining to widen — that
    // silence is the q11077-11096 defect. Explicit samples win when supplied.
    if (cpuSamples) return cpuUtilizationLoadFactor(cpuSamples);
    if (loadavgInjected) return 1;
    let current = null;
    try { current = os.cpus(); } catch { current = null; }
    const factor = cpuUtilizationLoadFactor({ previous: _lastCpuSample, current });
    if (current) _lastCpuSample = current;
    return factor;
  }
  if (!Number.isFinite(cpus) || cpus <= 0) return 1;
  const ratio = load / cpus;
  if (!Number.isFinite(ratio) || ratio <= 1) return 1;
  return Math.min(LAUNCH_STAGE_MAX_LOAD_MULTIPLIER, ratio);
}

/** Each prior consecutive launch failure buys one extra multiple of the base budget. */
export function launchStageAttemptMultiplier(attempt) {
  const n = Number(attempt);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(LAUNCH_STAGE_MAX_ATTEMPT_MULTIPLIER, 1 + n);
}

/**
 * Fixed budget for one stage. Attempts and machine load cannot change it.
 */
export function resolveLaunchStageTimeoutMs(stage, {
  timeoutMs = null,
  attempt = 0,
  loadFactor = null,
  stageTimeouts = PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  defaultTimeoutMs = 30_000,
} = {}) {
  return normalizeTimeout(stage, timeoutMs, stageTimeouts, defaultTimeoutMs);
}

export class LaunchStageTimeoutError extends Error {
  constructor(stage, timeoutMs) {
    super(`Launch stage "${stage}" timed out after ${timeoutMs}ms before process registration.`);
    this.name = 'LaunchStageTimeoutError';
    this.code = 'LAUNCH_STAGE_TIMEOUT';
    this.stage = stage;
    this.timeoutMs = timeoutMs;
    this.retryable = true;
    this.operationSettled = false;
    this.operationResult = undefined;
    this.operationError = null;
    this.timeoutEvidenceError = null;
  }
}

/**
 * A stage name the controller does not know. This is a code defect — a stage was
 * added to a spawn path without being registered above — never a condition of the
 * machine or the repository. It extends TypeError so existing `instanceof
 * TypeError` handling still sees it, but callers that degrade a runner on stage
 * failure MUST rethrow it instead: #7001 added `codex_hook_trust` unregistered,
 * and the Codex spawn path read the resulting TypeError as "trust setup failed"
 * and silently forced every Codex run onto the headless pipe for two days.
 */
export class LaunchStageContractError extends TypeError {
  constructor(stage) {
    super(`Unknown pre-registration launch stage: ${stage}`);
    this.name = 'LaunchStageContractError';
    this.code = 'LAUNCH_STAGE_UNREGISTERED';
    this.stage = stage;
    this.retryable = false;
  }
}

export class LaunchAttemptOwnershipError extends Error {
  constructor(stage) {
    super(`Launch attempt no longer owns stage "${stage}".`);
    this.name = 'LaunchAttemptOwnershipError';
    this.code = 'LAUNCH_ATTEMPT_OWNERSHIP_LOST';
    this.stage = stage;
    this.retryable = true;
  }
}

/**
 * #7220 — the attempt was cancelled by an INFRASTRUCTURE deadline, not by a
 * defect in this project's provisioning. It is a kind of lost ownership (every
 * `instanceof LaunchAttemptOwnershipError` guard still sees it), but it carries
 * its own code so the settlement path can classify it without reading error
 * text. Anything that fails before, or independently of, invalidation stays a
 * plain provisioning failure and keeps consuming the retry budget.
 */
export class LaunchAttemptCancelledError extends LaunchAttemptOwnershipError {
  constructor(stage, { reason = null, rowId = null, launchAttemptId = null } = {}) {
    super(stage);
    this.name = 'LaunchAttemptCancelledError';
    this.code = 'LAUNCH_ATTEMPT_DEADLINE_CANCELLED';
    this.cancelledByDeadline = true;
    this.cancellationReason = reason ? String(reason) : null;
    this.rowId = rowId == null ? null : Number(rowId);
    this.launchAttemptId = launchAttemptId == null ? null : String(launchAttemptId);
  }
}

/**
 * #7220 — the pre-claim gate. A launch body whose attempt was already cancelled
 * by the project deadline must not take a queue row, a dispatch slot or a
 * dependency-pool slot on its way to an ownership refusal. Returns the decision
 * rather than throwing: nothing has been claimed yet, so there is nothing to
 * settle and the caller simply stops.
 */
export function evaluatePreClaimLaunchEligibility(claim = {}) {
  const expiry = claim?.projectLaunchDeadlineExpired || null;
  if (!expiry) return Object.freeze({ eligible: true, reason: null });
  return Object.freeze({
    eligible: false,
    reason: 'launch_deadline_cancelled',
    deadlineMs: expiry.deadlineMs ?? null,
    phase: expiry.phase || 'pre-registration launch',
  });
}

/**
 * #7220 — the last gate before a process exists. Fails CLOSED on three
 * conditions, all of which mean this body may not create a child:
 *   1. the claimed identity and the launch context's identity diverge
 *      (the #7217/#7218 mismatch),
 *   2. the project launch deadline already cancelled the attempt,
 *   3. the launch-stage controller was invalidated.
 * Throws LaunchAttemptCancelledError, whose settlement class does not consume
 * the prompt's retry budget.
 */
export function assertLaunchSpawnEligibility({
  stage = 'process_spawn',
  identity = null,
  claimRowId = null,
  contextRowId = null,
  contextLaunchAttemptId = null,
  deadlineExpired = null,
  controller = null,
} = {}) {
  const rowId = Number(contextRowId);
  const attemptId = String(contextLaunchAttemptId || '');
  const identityMismatch = !identity
    || Number(identity.rowId) !== rowId
    || String(identity.launchAttemptId || '') !== attemptId
    || Number(claimRowId) !== rowId;
  if (identityMismatch) {
    throw new LaunchAttemptCancelledError(stage, {
      reason: `launch identity mismatch: claim row=${claimRowId ?? 'none'} attempt=${identity?.launchAttemptId || 'none'}; context row=${Number.isFinite(rowId) ? rowId : 'none'} attempt=${attemptId || 'none'}`,
      rowId: Number.isFinite(rowId) ? rowId : null,
      launchAttemptId: attemptId || null,
    });
  }
  if (deadlineExpired) {
    throw new LaunchAttemptCancelledError(stage, {
      reason: `project launch deadline expired during ${deadlineExpired.phase || 'pre-registration launch'}`,
      rowId,
      launchAttemptId: attemptId || null,
    });
  }
  if (controller && controller.active !== true) {
    throw new LaunchAttemptCancelledError(stage, {
      reason: controller.invalidationReason || 'launch attempt was invalidated before spawn',
      rowId,
      launchAttemptId: attemptId || null,
    });
  }
  return true;
}

/**
 * The single classification predicate for "this launch body failed only because
 * its attempt had already been cancelled". Deliberately structural: an error
 * class or the controller's own invalidation state, never a message match.
 */
export function isDeadlineCancelledLaunchFailure(error, {
  deadlineExpired = false,
  controller = null,
} = {}) {
  if (error?.code === 'LAUNCH_ATTEMPT_DEADLINE_CANCELLED') return true;
  if (error?.code !== 'LAUNCH_ATTEMPT_OWNERSHIP_LOST') return false;
  if (deadlineExpired === true) return true;
  // The controller was invalidated (not merely timed out on its own stage) and
  // the error it produced is the ownership refusal that invalidation causes.
  return controller != null
    && controller.ownershipActive === false
    && controller.deadlineFired !== true;
}

/**
 * Measures the largest period in which the event loop could not service a
 * lightweight interval. The final gap captures a synchronous operation that
 * begins and ends before the interval callback gets its first turn.
 */
export function createEventLoopHoldProbe({
  intervalMs = 5,
  nowMs = () => performance.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  let previousAtMs = Number(nowMs());
  let maximumHoldMs = 0;
  let stopped = false;
  let finalResult = null;
  const sample = () => {
    const currentAtMs = Number(nowMs());
    const gapMs = Math.max(0, currentAtMs - previousAtMs);
    maximumHoldMs = Math.max(maximumHoldMs, gapMs);
    previousAtMs = currentAtMs;
  };
  const timer = setIntervalFn(() => {
    sample();
  }, Math.max(1, Number(intervalMs) || 5));
  timer?.unref?.();
  const stopDetailed = () => {
    if (!stopped) {
      stopped = true;
      clearIntervalFn(timer);
      sample();
      finalResult = Object.freeze({
        eventLoopHoldMs: Math.max(0, Number(maximumHoldMs.toFixed(3))),
      });
    }
    return finalResult;
  };
  return Object.freeze({
    stop() {
      return stopDetailed().eventLoopHoldMs;
    },
    stopDetailed,
  });
}

function finishHoldProbe(probe) {
  const detailed = typeof probe?.stopDetailed === 'function'
    ? probe.stopDetailed()
    : { eventLoopHoldMs: probe?.stop?.() ?? 0 };
  return { eventLoopHoldMs: Math.max(0, Number(detailed.eventLoopHoldMs) || 0) };
}

function normalizeTimeout(stage, timeoutMs, stageTimeouts, defaultTimeoutMs) {
  const candidate = Number(timeoutMs ?? stageTimeouts?.[stage] ?? defaultTimeoutMs);
  return Number.isFinite(candidate) && candidate > 0
    ? Math.max(1, Math.floor(candidate))
    : 30_000;
}

/**
 * Owns the independent deadline for one claimed queue-row launch attempt.
 * A deadline makes continuation ineligible, but the outer launch owner retains
 * the attempt until the in-flight operation actually settles.
 */
export function createLaunchStageDeadlineController({
  rowId,
  launchAttemptId,
  persistStage,
  persistTimeout = null,
  persistSuccess = null,
  // Called instead of persistSuccess when an operation completed under an
  // attempt that had already been invalidated. The raw timing is handed over
  // unchanged so the observation is retained; the caller records it as
  // invalidated evidence and keeps it out of successful calibration.
  persistInvalidatedMeasurement = null,
  onTimeout = null,
  stageTimeouts = PRE_REGISTRATION_STAGE_TIMEOUT_MS,
  defaultTimeoutMs = 30_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  // Attempt identity is diagnostic only; it cannot scale the budget.
  attempt = 0,
  nowMs = () => performance.now(),
  onStageMeasured = null,
  createHoldProbe = createEventLoopHoldProbe,
} = {}) {
  if (!rowId || !launchAttemptId) {
    throw new TypeError('rowId and launchAttemptId are required for a launch-stage controller.');
  }
  if (typeof persistStage !== 'function') {
    throw new TypeError('persistStage callback is required.');
  }

  let ownershipActive = true;
  let continuationEligible = true;
  let deadlineFired = false;
  let operationInFlight = false;
  let operationSettled = true;
  let currentStage = null;
  let timer = null;
  let generation = 0;
  let timeoutError = null;
  let timeoutEvidencePromise = null;
  let invalidationReason = null;
  let stageObservation = null;
  let expireStage = null;
  let operationAbort = null;
  const checkElapsedDeadline = () => {
    if (stageObservation?.budgetMs && Number(nowMs()) - stageObservation.startedAtMs >= stageObservation.budgetMs) expireStage?.();
  };
  const finishStageObservation = () => {
    if (!stageObservation) return;
    const observation = stageObservation;
    stageObservation = null;
    const durationMs = Math.max(0, Number(nowMs()) - observation.startedAtMs);
    const { eventLoopHoldMs } = finishHoldProbe(observation.probe);
    if (!observation.measuredByRun) {
      try { onStageMeasured?.({ rowId, launchAttemptId, stage: observation.stage,
        durationMs, eventLoopHoldMs,
        outcome: deadlineFired ? 'timeout' : ownershipActive ? 'success' : 'invalidated' }); } catch { /* telemetry */ }
    }
  };

  const cancelTimer = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };

  const enter = async (stage, { timeoutMs = null, reason = null, deadline = true, measuredByRun = false } = {}) => {
    checkElapsedDeadline();
    cancelTimer();
    finishStageObservation();
    expireStage = null;
    if (!ownershipActive || !continuationEligible) {
      await timeoutEvidencePromise;
      throw timeoutError || new LaunchAttemptOwnershipError(stage || currentStage || 'unknown');
    }
    if (!PRE_REGISTRATION_STAGES.includes(stage)) {
      throw new LaunchStageContractError(stage);
    }
    const deadlineEnabled = deadline !== false;
    const baseMs = deadlineEnabled
      ? normalizeTimeout(stage, timeoutMs, stageTimeouts, defaultTimeoutMs)
      : null;
    const measuredLoadFactor = 1;
    const boundedMs = baseMs;
    const persisted = await persistStage({
      rowId,
      launchAttemptId,
      stage,
      timeoutMs: boundedMs,
      reason,
    });
    if (persisted === false || persisted?.changed === false) {
      ownershipActive = false;
      continuationEligible = false;
      cancelTimer();
      throw new LaunchAttemptOwnershipError(stage);
    }

    currentStage = stage;
    cancelTimer();
    const stageGeneration = ++generation;
    const observationId = `${launchAttemptId}:${stageGeneration}:${stage}`;
    deadlineFired = false;
    operationInFlight = false;
    operationSettled = true;
    timeoutError = null;
    timeoutEvidencePromise = null;
    if (!deadlineEnabled) {
      return { stage, timeoutMs: null, deadline: false };
    }
    stageObservation = { stage, startedAtMs: Number(nowMs()), budgetMs: boundedMs, probe: createHoldProbe(), measuredByRun };
    expireStage = () => {
      if (!ownershipActive || !continuationEligible || generation !== stageGeneration) return;
      continuationEligible = false;
      deadlineFired = true;
      timeoutError = new LaunchStageTimeoutError(stage, boundedMs);
      timeoutError.operationSettled = operationSettled;
      operationAbort?.abort(timeoutError);
      timeoutError.elapsedMs = Math.max(0, Number(nowMs()) - stageObservation.startedAtMs);
      Object.assign(timeoutError, finishHoldProbe(stageObservation.probe));
      timeoutError.message += ` Elapsed ${Math.round(timeoutError.elapsedMs)}ms; max observed event-loop delay ${timeoutError.eventLoopHoldMs}ms.`;
      if (typeof persistTimeout === 'function') {
        try {
          timeoutEvidencePromise = Promise.resolve(persistTimeout({
            rowId,
            launchAttemptId,
            stage,
            timeoutMs: boundedMs,
            hardCapMs: boundedMs,
            observationId,
            elapsedMs: timeoutError.elapsedMs,
            eventLoopHoldMs: timeoutError.eventLoopHoldMs,
            reason: timeoutError.message,
            error: timeoutError,
          })).catch((error) => {
            timeoutError.timeoutEvidenceError = error;
          });
        } catch (error) {
          timeoutError.timeoutEvidenceError = error;
          timeoutEvidencePromise = Promise.resolve();
        }
      }
      try {
        const cancellationRequest = onTimeout?.({
          rowId,
          launchAttemptId,
          stage,
          baseMs,
          timeoutMs: boundedMs,
          attempt,
          loadFactor: measuredLoadFactor,
          error: timeoutError,
        });
        Promise.resolve(cancellationRequest).catch(() => {});
      } catch { /* cancellation request is best-effort; ownership remains held */ }
    };
    timer = setTimer(expireStage, boundedMs);
    timer?.unref?.();
    return { stage, timeoutMs: boundedMs, deadline: true };
  };

  const assertActive = (stage = currentStage) => {
    checkElapsedDeadline();
    if (!ownershipActive || !continuationEligible) {
      throw timeoutError || new LaunchAttemptOwnershipError(stage || 'unknown');
    }
    return true;
  };

  const run = async (stage, operation, options = {}) => {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function.');
    const stageStartedAtMs = Number(nowMs());
    const holdProbe = createHoldProbe();
    const reportMeasurement = (outcome) => {
      const durationMs = Math.max(1, Math.round(Number(nowMs()) - stageStartedAtMs));
      const { eventLoopHoldMs } = finishHoldProbe(holdProbe);
      try {
        onStageMeasured?.({
          rowId,
          launchAttemptId,
          stage,
          durationMs,
          eventLoopHoldMs,
          outcome,
        });
      } catch { /* attribution must never break a launch */ }
      return { durationMs, eventLoopHoldMs };
    };
    try {
      if (options.continueCurrentStage === true && currentStage === stage) {
        assertActive(stage);
        if (stageObservation) stageObservation.measuredByRun = true;
      } else {
        await enter(stage, { ...options, measuredByRun: true });
      }
    } catch (error) {
      reportMeasurement(error?.code === 'LAUNCH_STAGE_TIMEOUT' ? 'timeout' : 'failed-enter');
      throw error;
    }
    const operationGeneration = generation;
    const abort = new AbortController();
    operationAbort = abort;
    operationInFlight = true;
    operationSettled = false;
    let result;
    let operationError = null;
    try {
      result = await Promise.resolve().then(() => operation(abort.signal));
    } catch (error) {
      operationError = error;
    } finally {
      if (generation === operationGeneration) {
        operationInFlight = false;
        operationSettled = true;
        checkElapsedDeadline();
        cancelTimer();
        finishStageObservation();
        expireStage = null;
      }
      if (operationAbort === abort) operationAbort = null;
    }
    if (deadlineFired && timeoutError && generation === operationGeneration) {
      timeoutError.operationSettled = true;
      timeoutError.operationResult = result;
      timeoutError.operationError = operationError;
      if (operationError) timeoutError.cause = operationError;
      await timeoutEvidencePromise;
      reportMeasurement('timeout');
      throw timeoutError;
    }
    // #7185 — fence late results by attempt identity. The attempt can be
    // invalidated while this operation is still running: a project launch
    // deadline calls complete() on the controller, or a sweep retires the
    // claim. Before this check the only invalidation `run` recognised was its
    // OWN stage deadline, so an operation that finished after complete() fell
    // straight through to persistSuccess and returned its value to the caller.
    // That is how an invalidated preparation could register an agent and how a
    // successful calibration sample could be written for an attempt that had
    // already been settled as failed.
    if (generation !== operationGeneration || !ownershipActive || !continuationEligible) {
      const { durationMs, eventLoopHoldMs } = reportMeasurement('invalidated');
      const reason = invalidationReason
        || timeoutError?.message
        || 'launch attempt was invalidated before the stage operation returned';
      if (typeof persistInvalidatedMeasurement === 'function') {
        try {
          await Promise.resolve(persistInvalidatedMeasurement({
            rowId,
            launchAttemptId,
            stage,
            observationId: `${launchAttemptId}:${operationGeneration}:${stage}`,
            durationMs,
            eventLoopHoldMs,
            outcome: operationError ? 'failed' : 'success',
            reason,
          }));
        } catch { /* invalidation evidence is telemetry; launch correctness wins */ }
      }
      await timeoutEvidencePromise;
      const ownershipError = timeoutError || new LaunchAttemptOwnershipError(stage);
      if (operationError && !ownershipError.cause) ownershipError.cause = operationError;
      throw ownershipError;
    }
    if (operationError) {
      reportMeasurement('failed');
      throw operationError;
    }
    const { durationMs, eventLoopHoldMs } = reportMeasurement('success');
    if (typeof persistSuccess === 'function') {
      try {
        await Promise.resolve(persistSuccess({
          rowId,
          launchAttemptId,
          stage,
          observationId: `${launchAttemptId}:${operationGeneration}:${stage}`,
          durationMs,
          eventLoopHoldMs,
        }));
      } catch { /* adaptive history is telemetry; launch correctness wins */ }
    }
    return result;
  };

  const complete = (reason = null) => {
    if (!ownershipActive) return false;
    if (reason && !invalidationReason) invalidationReason = String(reason);
    checkElapsedDeadline();
    finishStageObservation();
    expireStage = null;
    ownershipActive = false;
    continuationEligible = false;
    operationAbort?.abort(new LaunchAttemptOwnershipError(currentStage || 'unknown'));
    generation += 1;
    cancelTimer();
    return true;
  };

  /**
   * Retire this attempt's right to continue while naming why. Distinct from
   * complete() only in intent: an invalidated attempt is expected to have
   * in-flight work that must be refused when it returns.
   */
  const invalidate = (reason = 'launch attempt invalidated') => complete(reason);

  const awaitTimeoutEvidence = async () => {
    await timeoutEvidencePromise;
    return timeoutError?.timeoutEvidenceError == null;
  };

  return {
    enter,
    run,
    assertActive,
    complete,
    invalidate,
    awaitTimeoutEvidence,
    get active() { return ownershipActive && continuationEligible; },
    get ownershipActive() { return ownershipActive; },
    get continuationEligible() { return continuationEligible; },
    get deadlineFired() { return deadlineFired; },
    get operationInFlight() { return operationInFlight; },
    get operationSettled() { return operationSettled; },
    get stage() { return currentStage; },
    get error() { return timeoutError; },
    get invalidationReason() { return invalidationReason; },
    get state() {
      return Object.freeze({
        ownershipActive,
        continuationEligible,
        deadlineFired,
        operationInFlight,
        operationSettled,
        stage: currentStage,
        generation,
        completed: !ownershipActive,
        invalidationReason,
      });
    },
  };
}
