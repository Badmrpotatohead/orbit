import { getMediaJobReviews } from './benchmark-media-review-store.js';
import { mechanicalMediaVerdicts } from './benchmark-media-review.js';
import { hostname } from 'node:os';
// ============================================================================
// Benchmark run engine — v2 job orchestration (#4429)
// ----------------------------------------------------------------------------
// Wires the Phase-1 executor (benchmark-executor.js) to the #4429 surfaces:
//   • benchmark_runs rows created up-front ('queued') and transitioned live
//   • per-run worktrees KEPT, worktree_path recorded (7-day grace TODO)
//   • user cancel (in-flight runs finish, queued runs abandon)
//   • spend cap enforced at launch time inside the executor
//   • progress events on the existing SSE bus, '[benchmark]'-prefixed
//
// Benchmark jobs run on the executor's OWN concurrency budget
// (max_parallel_runs / max_parallel_per_provider) — they never enter the
// prompt queue and never count against the agent-session parallel cap, so a
// running benchmark cannot block or starve queued prompts.
//
// SQLite discipline: no driver import here — the db handle is passed in.
// ============================================================================

import { runBenchmarkJob, normalizeConfig, writeDurableRawResponseArtifact, durableRawResponseKey } from './benchmark-executor.js';
import { benchmarkRawResponsesDir } from './paths.js';
import { runAgenticBenchmarkJobInternal, validateBenchmarkDryRun } from './benchmark-agentic-executor.js';
import {
  getBenchmarkJob, markJobFailed, isJobCancelRequested, claimBenchmarkJob, ownsBenchmarkExecution, markJobCancelled,
  ensureBenchmarkRunColumns,
  normalizeBenchmarkContextMode, normalizeBenchmarkMemtraceCondition,
} from './benchmark-store.js';
import {
  createRunRows, markRunStarted, markRunVerifying, markRunFinished,
  abandonQueuedRuns, listJobRuns, listBenchmarkProxyUsage, summarizeBenchmarkRuns, ensureBenchmarkRunsTable,
  abandonUnfinishedRuns,
} from './benchmark-run-store.js';
import {
  assembleRunResults,
  buildEffortRequestDet,
  buildRunDet,
  runStatusForFailureMode,
} from './benchmark-runresult.js';
import { classifyBenchmarkRunReason } from './benchmark-model-resolver.js';
import { reviewBenchmarkJobRuns, getLatestReviewedRunResults } from './benchmark-review.js';
import { listJobReviews } from './benchmark-review-store.js';
import { applyBenchmarkRunUsage, captureBenchmarkRunUsage, registerBenchmarkRunWorkspace } from './benchmark-run-usage.js';
import { archiveBenchmarkRunDiff, archiveBenchmarkRunResponse } from './benchmark-response-store.js';
import { cleanupBenchmarkWorktree } from './queue.js';
import { defaultRunGitAsync } from './worktree-run-isolation.js';
import { scanReparsePointsSync } from './worktree-reparse-scan.js';

export const BENCHMARK_WORKTREE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

function benchmarkTimestampMs(value) {
  const text = String(value || '').trim();
  if (!text) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
}

/**
 * Remove retained terminal benchmark worktrees only after proving that the
 * checkout is clean and contains no reparse points. Raw/prose jobs were never
 * intended to retain a checkout, so their old leaked trees are eligible as
 * soon as their job is terminal; code jobs get the measured seven-day grace.
 */
export async function sweepBenchmarkWorktrees({
  db,
  resolveProject,
  now = Date.now(),
  runGit = defaultRunGitAsync,
  cleanupWorktree = cleanupBenchmarkWorktree,
  scanReparsePoints = scanReparsePointsSync,
  log = () => {},
} = {}) {
  if (!db?.prepare || typeof resolveProject !== 'function') return { removed: [], retained: [], skipped: ['benchmark sweep requires db and resolveProject'] };
  ensureBenchmarkRunsTable(db);
  const rows = db.prepare(`
    SELECT r.id AS run_id, r.worktree_path, r.response_format, j.id AS job_id,
      j.project, j.status AS job_status, j.completed_at, j.benchmark_type, j.config
    FROM benchmark_runs r
    JOIN benchmark_jobs j ON j.id = r.job_id
    WHERE r.worktree_path IS NOT NULL AND r.worktree_path <> ''
      AND j.status IN ('completed', 'failed', 'cancelled')
  `).all();
  const removed = [];
  const retained = [];
  const skipped = [];
  for (const row of rows) {
    const worktreePath = String(row.worktree_path);
    if (!/(^|[\\/])\.worktrees[\\/]benchmark-[^\\/]+$/i.test(worktreePath)) {
      skipped.push({ runId: row.run_id, reason: 'not-a-benchmark-worktree', worktreePath });
      continue;
    }
    let config = {};
    try { config = JSON.parse(row.config || '{}'); } catch { /* legacy row: use explicit columns */ }
    const rawOrProse = String(row.response_format || config.responseFormat || '').toLowerCase() === 'raw'
      || String(row.benchmark_type || config.type || '').toLowerCase() === 'prose';
    const ageMs = now - benchmarkTimestampMs(row.completed_at);
    if (!rawOrProse && (!Number.isFinite(ageMs) || ageMs < BENCHMARK_WORKTREE_GRACE_MS)) {
      skipped.push({ runId: row.run_id, reason: 'within-seven-day-grace', worktreePath });
      continue;
    }
    const resolved = resolveProject(row.project);
    const projectRoot = resolved?.project?.path;
    if (!projectRoot || resolved?.error) {
      retained.push({ runId: row.run_id, reason: 'project-root-unavailable', worktreePath });
      continue;
    }
    let scan;
    try { scan = scanReparsePoints(worktreePath); } catch (err) { scan = { ok: false, error: err?.message || String(err) }; }
    if (!scan?.ok || scan.points?.length) {
      retained.push({ runId: row.run_id, reason: 'reparse-point-refusal', worktreePath, points: scan?.points || [], error: scan?.error || null });
      continue;
    }
    let status;
    try { status = await runGit(worktreePath, ['status', '--porcelain', '--untracked-files=all'], { timeout: 15_000 }); } catch (err) { status = { ok: false, error: err }; }
    if (!status?.ok) {
      retained.push({ runId: row.run_id, reason: 'cleanliness-unverifiable', worktreePath, error: status?.error?.message || status?.stderr || null });
      continue;
    }
    if (String(status.stdout || '').trim()) {
      retained.push({ runId: row.run_id, reason: 'uncommitted-edits', worktreePath });
      continue;
    }
    let cleanup;
    try { cleanup = await cleanupWorktree(projectRoot, worktreePath, { runGit }); } catch (err) { cleanup = { ok: false, error: err?.message || String(err) }; }
    if (cleanup?.ok) {
      removed.push({ runId: row.run_id, worktreePath });
      log(`[benchmark] swept terminal worktree ${worktreePath}`);
    } else {
      retained.push({ runId: row.run_id, reason: 'cleanup-failed-retryable', worktreePath, error: cleanup?.error || 'unknown cleanup failure' });
    }
  }
  return { removed, retained, skipped };
}

/** Startup-only settlement. Unknown/remote/live owners are preserved. No resumption or cleanup. */
export function settleEndedBenchmarkOwners(db, { ownerEnded = (owner) => {
  if (!owner || owner.host !== hostname() || !Number.isInteger(owner.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); return false; }
  catch (err) { return err.code === 'ESRCH'; }
} } = {}) {
  ensureBenchmarkRunColumns(db);
  ensureBenchmarkRunsTable(db);
  const settled = [];
  for (const row of db.prepare("SELECT id, execution_owner FROM benchmark_jobs WHERE status = 'running' OR (status = 'pending' AND request_ready = 0)").all()) {
    let owner;
    try { owner = JSON.parse(row.execution_owner); } catch { continue; }
    if (!ownerEnded(owner)) continue;
    db.transaction(() => {
      if (!markJobFailed(db, row.id, 'benchmark execution owner ended; paid work was not resumed', row.execution_owner)) return;
      db.prepare(`UPDATE benchmark_runs SET status = 'abandoned', failure_mode = 'abandoned',
        error = 'benchmark execution owner ended', run_status = 'skipped', finished_at = CURRENT_TIMESTAMP
        WHERE job_id = ? AND status IN ('queued', 'running', 'verifying')`).run(row.id);
      settled.push(row.id);
    }).immediate();
  }
  return { settled };
}

/**
 * Launch a v2 benchmark job in the background.
 * @param {object} p
 * @param {object}   p.db           better-sqlite3 handle (queue.getDb())
 * @param {number}   p.jobId
 * @param {string}   p.projectRoot
 * @param {Function} p.getApiKey    (provider)=>key|null
 * @param {Function} [p.broadcast]  SSE bus emitter (broadcastDeployEvent)
 * @param {boolean}  [p.dryRun]
 * @param {Function} [p.dryRunResponder]
 * @param {object}   [p.priceTable] pricing-table override (tests)
 * @param {object}   [p.memtraceAnalyzer] #4447 — createBenchmarkMemtraceAnalyzer()
 * @param {object}   [p.sweepAnalyzer]    Sweep fidelity layer — createBenchmarkSweepAnalyzer(); only used when the job opted in (config.sweepFidelity)
 *                   instance. Structural analysis is enqueued detached after each
 *                   run persists (per-job serial, 30s-bounded) — it never holds a
 *                   provider execution slot and never delays job terminal state.
 * @returns {Promise<{ ok, jobId, results?, error?, cancelled?, capStopped? }>}
 */
export async function launchBenchmarkJob({ db, jobId, projectRoot, getApiKey, broadcast, dryRun, dryRunResponder, priceTable, reviewOptions = null, memtraceAnalyzer = null, sweepAnalyzer = null, workspacePromptComposer = null, mediaEgressOpts, mediaPricingOpts, artifactBaseDir, recordMediaUsage = null, recordSubscriptionUsage = null, executorDeps = {} } = {}) {
  if (!db || !projectRoot) return { ok: false, jobId, error: 'db and projectRoot required' };
  const job = getBenchmarkJob(db, jobId);
  if (!job) return { ok: false, jobId, error: `benchmark job #${jobId} not found` };
  validateBenchmarkDryRun(job.config?.mode === 'agentic' ? 'agentic' : job.mode, dryRun === true || job.config?.dryRun === true);
  const executionOwner = claimBenchmarkJob(db, jobId);
  if (!executionOwner) {
    if (job.status === 'pending' && job.cancelRequested) markJobCancelled(db, jobId);
    return { ok: false, jobId, started: false, cancelled: job.cancelRequested, error: 'benchmark job is not eligible to start' };
  }

  let norm;
  try { norm = normalizeConfig(job.config); }
  catch (err) { markJobFailed(db, jobId, err.message, executionOwner); return { ok: false, jobId, error: err.message }; }
  const { configs, runsPerModel, tasks } = norm;
  const isAgenticJob = job.mode === 'agentic' || job.config?.mode === 'agentic';
  // Only code jobs that opted in, and only when an analyzer is wired.
  const sweepFidelity = sweepAnalyzer && job.type === 'code' && job.sweepFidelity?.enabled === true
    ? job.sweepFidelity
    : null;
  const contextMode = isAgenticJob
    ? normalizeBenchmarkContextMode(job.contextMode ?? job.config?.contextMode ?? job.config?.context_mode)
    : null;
  const memtraceCondition = isAgenticJob
    ? normalizeBenchmarkMemtraceCondition(job.memtraceCondition ?? job.config?.memtraceCondition ?? job.config?.memtrace_condition, 'on')
    : 'unknown';
  const responseFormat = job.responseFormat || job.config?.responseFormat || 'diff';
  if (!configs.length || !tasks.length) {
    const error = !configs.length ? 'no model configs' : 'no tasks';
    markJobFailed(db, jobId, error, executionOwner);
    return { ok: false, jobId, error };
  }

  const emit = (event) => {
    if (typeof broadcast !== 'function') return;
    try {
      broadcast({ project: job.project, jobId, label: `[benchmark] ${event.message || event.type}`, ...event });
    } catch { /* SSE emission is never fatal to a run */ }
  };

  // Up-front 'queued' fan-out so the run monitor sees every planned run.
  let runIds;
  try { runIds = createRunRows(db, jobId, configs, runsPerModel, { contextMode, memtraceCondition, responseFormat, tasks }); }
  catch (err) { markJobFailed(db, jobId, err.message, executionOwner); return { ok: false, jobId, error: err.message }; }
  // Legacy multi-task and builder jobs share the same durable fan-out.
  const runIdFor = new Map();
  {
    let i = 0;
    for (let configIndex = 0; configIndex < configs.length; configIndex++) {
      for (const task of tasks) for (let s = 0; s < runsPerModel; s++) runIdFor.set(`${configIndex}::${task.id}::${s}`, runIds[i++]);
    }
  }
  const keyOf = (unit) => `${unit.modelIndex}::${unit.task.id}::${unit.runIndex}`;

  const hasVerification = !!(job.verificationCmd || job.config?.verification);
  const isCancelled = () => isJobCancelRequested(db, jobId) || !ownsBenchmarkExecution(db, jobId, executionOwner) || !!executorDeps.isCancelled?.();

  emit({ type: 'benchmark:job-started', message: `job #${jobId} started (${configs.length} configs × ${runsPerModel} runs)` });

  const track = {
    onLaunch(unit) {
      const runId = runIdFor.get(keyOf(unit));
      if (!runId || !markRunStarted(db, runId, executionOwner)) return { accepted: false };
      emit({ type: 'benchmark:run-update', runId, status: 'running', configLabel: unit.config.label || unit.config.model, sampleIndex: unit.runIndex, message: `run ${keyOf(unit)} launched` });
      try { executorDeps.track?.onLaunch?.(unit); } catch { /* observer cannot undo the accepted claim */ }
      return { runId, accepted: true };
    },
    onPhase(unit, phase) {
      const runId = runIdFor.get(keyOf(unit));
      if (!ownsBenchmarkExecution(db, jobId, executionOwner)) return;
      if (runId && phase === 'verifying' && !markRunVerifying(db, runId)) return;
      executorDeps.track?.onPhase?.(unit, phase);
      emit({ type: 'benchmark:run-update', runId, status: phase, configLabel: unit.config.label || unit.config.model, sampleIndex: unit.runIndex, message: `run ${keyOf(unit)} ${phase}` });
    },
    onFinish(unit, record) {
      const runId = runIdFor.get(keyOf(unit));
      // #8678 — a subscription CLI run's tokens come from the ingested rows
      // attributed to it, not the (empty) terminal transcript.
      if (isAgenticJob && runId) {
        const usage = applyBenchmarkRunUsage(db, runId, record, unit.config);
        if (usage && record.imputedUSD != null && record.egress?.costStatus === 'unavailable') record.egress.costStatus = 'available';
      }
      const status = runStatusForFailureMode(record.failureMode);
      const runStatus = record.runStatus || (status === 'done' ? 'completed' : 'failed');
      const runReason = runStatus === 'completed'
        ? null
        : (record.runReason || classifyBenchmarkRunReason(record.error));
      const costStatus = record.costStatus
        || (record.egress?.costStatus)
        || (record.imputedUSD == null ? 'unavailable' : 'available');
      if (!runId || !ownsBenchmarkExecution(db, jobId, executionOwner)) return false;
      const accepted = db.transaction(() => {
        const attachmentHashes = (job.config?.attachments || []).map((attachment) => attachment?.sha256).filter(Boolean);
        const currentRun = listJobRuns(db, jobId).find((r) => Number(r.id) === Number(runId));
        const proxyRecords = listBenchmarkProxyUsage(db, {
          runId,
          model: record.model,
          startedAt: currentRun?.startedAt,
          finishedAt: new Date().toISOString(),
        });
        const changed = markRunFinished(db, runId, {
          owner: executionOwner,
          status,
          failureMode: record.failureMode,
          worktreePath: record.worktreePath || null,
          det: job.type === 'media' ? { imputedUSD: record.imputedUSD ?? null, projectedUSD: record.imputedUSD ?? null,
            actualUSD: record.egress?.charge?.actualCostUSD ?? null,
            actualCostState: record.egress?.charge?.reconciled ? 'reconciled' : 'unreconciled',
            actualCostReason: record.egress?.charge?.reason ?? 'unreconciled: no provider-reported charge',
            costSource: 'projected_rate_card', timeS: record.timingMs.total / 1000,
            authMode: record.authMode || unit.config.authMode || 'api', contextLoad: record.contextLoad || unit.config.contextLoad || 'cold',
            diagnostics: record.egress?.diagnostics || null } : buildRunDet(record, { imputedUSD: record.imputedUSD ?? null, hasVerification, proxyRecords }),
          artifacts: record.artifacts, conformance: record.conformance, mediaHealth: record.mediaHealth,
          claimed: record.claimed || null,
          sec: record.sec || null,
          error: record.error || null,
          runStatus,
          runReason,
          costStatus,
        });
        if (!changed) return false;
        // #8677 — the agentic executor captured this run's diff before its
        // worktree was removed; keep it per run so review reads stored evidence.
        if (isAgenticJob && !record.diffCaptureError && typeof record.diff === 'string' && (record.diff || record.diffBytes > 0 || record.baseCommit)) {
          archiveBenchmarkRunDiff(db, runId, record.diff, { baseCommit: record.baseCommit || null,
            capturedBytes: record.diffBytes, capturedTruncated: !!record.diffTruncated });
        }
        if (typeof record._responseText === 'string') {
          if (record.rawResponse && !record.rawResponse.durableKey) {
            const durable = writeDurableRawResponseArtifact(executorDeps.durableRawResponsesDir || benchmarkRawResponsesDir,
              record._responseText, { key: durableRawResponseKey({ ...unit, benchmarkRunId: runId }), jobId, runId });
            record.rawResponse = { ...record.rawResponse, durableKey: durable.key, durableRelativePath: durable.relativePath };
          }
          const storedResponse = { ...archiveBenchmarkRunResponse(db, runId, record._responseText, job.type === 'dataset' ? { maxBytes: Buffer.byteLength(record._responseText, 'utf8') } : {}), attachmentHashes };
          const det = { ...buildRunDet(record, { imputedUSD: record.imputedUSD ?? null, hasVerification, proxyRecords, storedResponse }),
            ...(record.datasetGrade ? { datasetGrade: record.datasetGrade, datasetTask: record.datasetTask, datasetCaseId: record.datasetCaseId } : {}) };
          db.prepare('UPDATE benchmark_runs SET det = ? WHERE id = ?').run(JSON.stringify(det), runId);
        }
        return true;
      }).immediate();
      if (!accepted) return false;
      // Only the accepted terminal writer records this submitted generation charge.
      if (job.type === 'media' && record.egress?.submitted && typeof recordMediaUsage === 'function') {
        const charge = record.egress.charge || {};
        try {
          recordMediaUsage({
            ts: Date.now(),
            provider: record.provider || unit.config.provider || 'unknown',
            model: record.model || unit.config.model || 'unknown',
            callType: 'generation',
            project: job.project || null,
            promptTokens: 0,
            completionTokens: 0,
            billingSource: record.egress.billingSource || 'sivants',
            costUsd: charge.actualCostUSD ?? null,
            imputedUsd: record.imputedUSD ?? null,
            usageSource: charge.usageSource === 'provider_reported' ? 'reported' : 'estimate',
            taskId: unit.task?.id || 'media-generation',
            latencyMs: record.timingMs?.total ?? null,
            benchmarkRunId: String(runId),
          });
        } catch { /* accounting must not erase an already-completed run */ }
      }
      try { executorDeps.track?.onFinish?.(unit, record); } catch { /* observer cannot undo accepted storage */ }
      emit({ type: 'benchmark:run-update', runId, status, failureMode: record.failureMode, configLabel: unit.config.label || unit.config.model, sampleIndex: unit.runIndex, message: `run ${keyOf(unit)} ${status} (${record.failureMode})` });
      // #4447 — structural analysis AFTER the run's output is persisted.
      // Fire-and-forget: the provider slot this callback runs on is released
      // immediately; the analyzer serializes per-job internally.
      if (job.type !== 'media' && memtraceAnalyzer && runId) {
        try {
          memtraceAnalyzer.enqueueRunAnalysis({ db, jobId, runId, projectRoot, worktreePath: record.worktreePath || null });
        } catch { /* analysis is never fatal to a run */ }
      }
      // Sweep fidelity: boot this run's build from its worktree and check it
      // against the project's design references. Agentic worktrees were kept
      // only for this layer, so the analyzer removes them when it is done.
      if (sweepFidelity && runId) {
        try {
          sweepAnalyzer.enqueueRunAnalysis({
            db, jobId, runId, projectRoot, projectSlug: job.project,
            worktreePath: record.worktreePath || null,
            config: sweepFidelity,
            removeWorktreeAfter: isAgenticJob,
          });
        } catch { /* analysis is never fatal to a run */ }
      }
      return true;
    },
    onSkip(unit, reason, record) {
      const runId = runIdFor.get(keyOf(unit));
      if (runId && ownsBenchmarkExecution(db, jobId, executionOwner)) {
        const accepted = markRunFinished(db, runId, {
          owner: executionOwner,
          status: 'abandoned',
          failureMode: 'abandoned',
          det: buildEffortRequestDet(record),
          claimed: record?.claimed || null,
          sec: record?.sec || null,
          error: record?.error || reason,
          runStatus: 'skipped',
          runReason: record?.runReason || classifyBenchmarkRunReason(record?.error || reason, {
            unsupportedVision: reason === 'incompatible-model',
            unsupportedInput: reason === 'unsupported-input',
          }),
          costStatus: record?.costStatus || 'unavailable',
        });
        if (!accepted) return false;
      } else return false;
      executorDeps.track?.onSkip?.(unit, reason, record);
      emit({ type: 'benchmark:run-update', runId, status: 'abandoned', failureMode: 'abandoned', reason, configLabel: unit.config.label || unit.config.model, sampleIndex: unit.runIndex, message: `run ${keyOf(unit)} abandoned (${reason})` });
    },
  };

  let result;
  try {
    if (isAgenticJob) {
      result = await runAgenticBenchmarkJobInternal(jobId, {
        registerRunWorkspace: ({ runId, runner, worktreePath }) => registerBenchmarkRunWorkspace(db, runId, worktreePath, runner),
        captureRunUsage: (info) => captureBenchmarkRunUsage({ db, recordUsage: recordSubscriptionUsage, ...info }),
        ...executorDeps, executionOwner,
        dryRun: dryRun === true,
        db,
        projectRoot,
        __internalAgenticTestPath: true,
        keepWorktrees: executorDeps.keepWorktrees ?? Boolean(sweepFidelity),
        isCancelled,
        track,
        workspacePromptComposer,
        artifactBaseDir,
      });
    } else {
      result = await runBenchmarkJob(jobId, {
        ...executorDeps, executionOwner,
        db, projectRoot, getApiKey, mediaEgressOpts, mediaPricingOpts, artifactBaseDir, recordMediaUsage,
        onProgress: emit,
        isRunAbandoned: (unit) => listJobRuns(db, jobId).some((r) => r.id === unit.benchmarkRunId && r.status === 'abandoned'),
        dryRun, dryRunResponder,
        keepWorktrees: executorDeps.keepWorktrees ?? true,
        isCancelled,
        track,
        ...(priceTable ? { priceTable } : {}),
      });
    }
  } catch (err) {
    const accepted = markJobFailed(db, jobId, err.message, executionOwner);
    abandonUnfinishedRuns(db, jobId, executionOwner, `job crashed: ${err.message}`);
    if (accepted) emit({ type: 'benchmark:job-failed', message: `job #${jobId} failed: ${err.message}` });
    return { ok: false, jobId, error: err.message };
  }

  if (!result.ok) abandonUnfinishedRuns(db, jobId, executionOwner, result.error || 'job failed');

  // Belt-and-braces: no run row may be left non-terminal.
  abandonQueuedRuns(db, jobId, result.cancelled ? 'cancelled by user' : 'not launched');

  if (!result.accepted) return result;
  emit({
    type: result.cancelled ? 'benchmark:job-cancelled' : 'benchmark:job-completed',
    capStopped: !!result.capStopped,
    message: result.cancelled
      ? `job #${jobId} cancelled (completed runs kept)`
      : `job #${jobId} completed${result.capStopped ? ' (spend cap stopped remaining runs)' : ''}`,
  });
  // #4447 — drain the (30s-per-run bounded) structural analysis chain. The job
  // is ALREADY terminal in the DB at this point (completeJob/markJobCancelled
  // ran inside runBenchmarkJob), so this wait can never hold job state — it
  // only makes the returned promise (and e2e tests) deterministic.
  if (memtraceAnalyzer?.whenJobIdle) {
    try { await memtraceAnalyzer.whenJobIdle(jobId); } catch { /* never fatal */ }
  }
  if (sweepFidelity && sweepAnalyzer?.whenJobIdle) {
    try { await sweepAnalyzer.whenJobIdle(jobId); } catch { /* never fatal */ }
  }
  if (job.type === 'media' || (job.type !== 'dataset' && !result.cancelled && reviewOptions?.autoTrigger === true)) {
    try {
      const evaluatorConfig = {
        ...(reviewOptions?.evaluatorConfig || {}),
        getApiKey: reviewOptions?.evaluatorConfig?.getApiKey || getApiKey,
        ...(artifactBaseDir ? { artifactBaseDir } : {}),
      };
      const review = await reviewBenchmarkJobRuns({
        db,
        jobId,
        evaluatorConfig,
        getRunDiff: reviewOptions?.getRunDiff,
        concurrency: reviewOptions?.concurrency || 1,
      });
      emit({
        type: review.ok ? 'benchmark:review-completed' : 'benchmark:review-failed',
        evaluationSeq: review.evaluationSeq ?? null,
        message: review.ok
          ? (job.type === 'media'
            ? `job #${jobId} ${job.config.media.mediaKind === 'video' ? 'sampled-frame perceptual review' : 'image perceptual review'} completed`
            : `job #${jobId} review evaluation #${review.evaluationSeq} completed`)
          : `job #${jobId} review failed: ${review.error || 'unknown error'}`,
      });
    } catch (err) {
      emit({ type: 'benchmark:review-failed', message: `job #${jobId} review failed: ${err?.message || err}` });
    }
  }
  return result;
}

/**
 * Assemble the DATA-SHAPES RunResult[] for a job from its live run rows.
 * judge is null until a review runs; det.memtrace is filled post-run by the
 * #4447 structural analysis (null when Memtrace was unavailable for the run).
 */
export function getJobRunResults(db, jobId) {
  const job = getBenchmarkJob(db, jobId);
  if (!job) return null;
  const runs = listJobRuns(db, jobId);
  return getLatestReviewedRunResults(db, job, runs, assembleRunResults(job, runs)).results;
}

export function getJobRunResultsWithReview(db, jobId, { evaluationSeq = null } = {}) {
  const job = getBenchmarkJob(db, jobId);
  if (!job) return null;
  const runs = listJobRuns(db, jobId);
  const reviewed = getLatestReviewedRunResults(db, job, runs, assembleRunResults(job, runs), evaluationSeq);
  const reviewRows = reviewed.evaluation ? listJobReviews(db, jobId, { evaluationSeq: reviewed.evaluation.evaluationSeq }) : [];
  const reviewedIds = new Set(reviewRows.map((row) => Number(row.runId)));
  const missingGrades = reviewed.evaluation ? [
    ...reviewRows.filter((row) => !row.scorecard || row.secondReviewError || (row.secondEvaluatorModel && !row.secondScorecard)).map((row) => row.runId),
    ...runs.filter((run) => !reviewedIds.has(Number(run.id))).map((run) => run.id),
  ] : [];
  const ungradedRuns = [...new Set(missingGrades.map(Number))].map(runId => ({ runId, status: 'ungraded' }));
  const disputes = reviewed.evaluation?.disputes || [];
  return {
    job,
    runs,
    counts: summarizeBenchmarkRuns(runs),
    results: reviewed.results,
    evaluation: reviewed.evaluation,
    verdict: { ...(job.results?.verdict || {}), reviewStatus: !reviewed.evaluation ? 'not_reviewed' : missingGrades.length || reviewed.evaluation.consolidateError ? 'incomplete' : disputes.length ? 'disputed' : 'reviewed',
      disputes, missingGrades, ungradedRuns },
    ...(job.type === 'dataset' ? { dataset: job.results?.dataset } : {}),
    ...(job.type === 'media' ? { mediaReviews: getMediaJobReviews(db, jobId),
      mechanicalVerdicts: runs.map(run => ({ runId: run.id, criteria: mechanicalMediaVerdicts(run, job.rubric) })) } : {}),
  };
}
