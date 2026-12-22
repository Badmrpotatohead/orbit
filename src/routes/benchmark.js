import { scoreDatasetHumanRun } from '../benchmark-dataset-human.js';
import { listBenchmarkDatasets, saveBenchmarkDataset } from '../benchmark-dataset-store.js';
import { normalizeMediaRubric } from '../benchmark-media-rubric.js';
import { getMediaJobReviews, saveHumanMediaScorecard } from '../benchmark-media-review-store.js';

// Media artifacts are addressed only by job/run identifiers in browser payloads.
// Keep the internal store/probe records intact for serving and review workers.
export function benchmarkMediaBrowserPayload(body) {
  const scrub = (value) => {
    if (Array.isArray(value)) return value.map(scrub);
    if (!value || typeof value !== 'object') {
      if (typeof value === 'string' && /file:\/\/|[a-z]:[\\/]|\\\\[^\\]+\\|\/(?:Users|home|tmp|private|var|mnt)\//i.test(value)) return 'Local artifact details omitted.';
      return value;
    }
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !/(?:path|directory|root|outputDir)$/i.test(key))
      .map(([key, nested]) => [key, ['error', 'probeError', 'reviewError', 'actualCostReason'].includes(key) && nested
        ? 'Media operation unavailable; local diagnostics omitted.' : scrub(nested)]));
  };
  if (body?.job?.type === 'media' || body?.type === 'media' || body?.mediaReviews
    || body?.scorecard?.scorecard?.type === 'media') return scrub(body);
  if (Array.isArray(body?.jobs)) return { ...body, jobs: body.jobs.map(job => job.type === 'media' ? scrub(job) : job) };
  return body;
}
// ============================================================================
// Benchmark Mode — REST routes (#3862 Phase 1 read interface, #4429 run engine)
// ----------------------------------------------------------------------------
// Dedicated routes file (server.js is collision-sensitive — only minimal wiring
// goes there). Exposes:
//   POST /api/benchmark/jobs            — create a job; builder-shaped bodies
//                                         (#4429: prompt/configs at top level)
//                                         also START the job immediately.
//                                         Legacy { project, config } bodies
//                                         create-only (Phase-1 behavior).
//   GET  /api/benchmark/jobs            — list jobs (?project=)
//   GET  /api/benchmark/jobs/:id        — read job + live per-run states (#4429)
//   GET  /api/benchmark/jobs/:id/results— DATA-SHAPES RunResult[] (#4429;
//                                         det filled, judge/sec/memtrace null)
//   POST /api/benchmark/jobs/:id/review — review fan-out + consolidation
//   POST /api/benchmark/jobs/:id/cancel — cancel; completed runs kept (#4429)
//   POST /api/benchmark/jobs/:id/run    — run a job (body: { dryRun?, wait? })
//   GET  /benchmark/view/:id            — minimal, read-only HTML verdict view
// ============================================================================

import express from 'express';
import { listSavedReplays, listCompletedReplayPrompts, resolveSavedReplay, normalizeReplay } from '../benchmark-replay.js';
import { readReplaySelfCheck, runReplaySelfCheck } from '../benchmark-replay-check.js';
import { canonicalProvider, benchmarkRunnerPriceProvider } from '../benchmark-model-resolver.js';
import { createSuiteController } from '../benchmark-suites.js';
import { ensureReplaySelfCheck, preflightRowKey, runAgenticPreflight, runAgenticJobGate } from '../benchmark-preflight.js';
import { normalizeAgenticPreflightConfigs, coerceWholeNumber } from '../benchmark-store.js';
import { createMediaArtifactHandler } from '../benchmark-media-serving.js';
import {
  createBenchmarkJob, createBenchmarkJobV2, getBenchmarkJob, listBenchmarkJobs,
  markJobFailed, requestJobCancel, saveBenchmarkJobAttachments,
  createBenchmarkRequest, prepareBenchmarkRequest, finishBenchmarkRequest,
} from '../benchmark-store.js';
import { validateBenchmarkDryRun } from '../benchmark-agentic-executor.js';
import { launchBenchmarkJob, getJobRunResultsWithReview, settleEndedBenchmarkOwners, sweepBenchmarkWorktrees } from '../benchmark-runner.js';
import { listJobRuns, summarizeBenchmarkRuns } from '../benchmark-run-store.js';
import { getBenchmarkRunResponse, listBenchmarkJobResponses, listBenchmarkJobRescores } from '../benchmark-response-store.js';
import { rescoreBenchmarkJob } from '../benchmark-rescore.js';
import { reverifyBenchmarkJob } from '../benchmark-reverify.js';
import { callModel } from '../benchmark-egress.js';
import { normalizeBenchmarkGoals, parseGoalDecomposition } from '../benchmark-review-foundation.js';
import { reviewBenchmarkJobRuns } from '../benchmark-review.js';
import { listJobReviewPasses, listJobReviews } from '../benchmark-review-store.js';
import { applyBenchmarkResult, resolveApplyCandidates } from '../benchmark-apply-project.js';
import { getProviderApiKey } from '../provider-key-aliases.js';
import { DEFAULT_BENCHMARK_REVIEW_SETTINGS } from '../config.js';
import { BENCHMARK_EFFORT_REGISTRY } from '../benchmark-effort-registry.js';
import { escapeHtml } from '../utils/html.js';
import { normalizeBenchmarkRubric, resolveBenchmarkType } from '../benchmark-schema.js';
import {
  getCorpusContributionState,
  resolveCorpusContributionConsent,
  revokeCorpusContributions,
  updateCorpusContributionDefault,
  updateCorpusEverydayDefault,
} from '../benchmark-corpus-consent.js';
import {
  requestCorpusContributionRemoteRevoke,
  startCorpusContributionDelivery,
} from '../benchmark-corpus-delivery.js';
import { fetchCorpusScoreForJob } from '../benchmark-corpus-score.js';
import { fetchCorpusDrift } from '../benchmark-corpus-drift.js';
import { fetchCorpusBoard, fetchCorpusLaunch } from '../benchmark-corpus-boards.js';
import {
  BENCHMARK_ARTIFACT_BASE_DIR,
  ingestBenchmarkImageUploads,
  preflightBenchmarkImageUploads,
} from '../benchmark-artifacts.js';

export function shouldAutoTriggerBenchmarkReview(settings = {}, body = {}) {
  if (body?.reviewMode === 'manual') return false;
  return settings?.autoTrigger !== false;
}

export function benchmarkEffortCapabilitiesForUi() {
  return {
    mappingVersion: BENCHMARK_EFFORT_REGISTRY.mappingVersion,
    capabilities: Object.fromEntries(
      Object.entries(BENCHMARK_EFFORT_REGISTRY.capabilities).map(([modelKey, entry]) => [
        modelKey,
        {
          selectable: !['unsupported', 'unknown'].includes(entry.effortSupport)
            && entry.acceptedCanonicalTiers.length > 0,
          acceptedCanonicalTiers: [...entry.acceptedCanonicalTiers],
        },
      ]),
    ),
  };
}

function normalizeBenchmarkConfigRow(row = {}) {
  if (!row || typeof row !== 'object') return row;
  const provider = row.provider || row.agent || row.tier || null;
  return {
    ...row,
    provider,
    label: row.label || row.model || provider,
  };
}

function coerceDecimal(value) {
  return typeof value === 'string' && /^s*d+(?:.d+)?s*$/.test(value) ? Number(value.trim()) : value;
}

export function normalizeBenchmarkCreateBody(body = {}) {
  const configs = Array.isArray(body.configs)
    ? body.configs
    : Array.isArray(body.rows)
      ? body.rows.map(normalizeBenchmarkConfigRow)
      : body.configs;
  const normalized = {
    ...body,
    prompt: body.prompt ?? body.text ?? body.media?.prompt,
    verification_cmd: body.verification_cmd ?? body.verificationCmd ?? body.verificationCommand ?? null,
    configs,
    runs_per_model: coerceWholeNumber(body.runs_per_model ?? body.runsPerModel ?? body.runsPerModelCount ?? 1),
    cap_usd: coerceDecimal(body.cap_usd ?? body.capUsd ?? body.spendCap ?? body.spend_cap ?? null),
    contextMode: body.contextMode ?? body.context_mode ?? null,
    memtraceCondition: body.memtraceCondition ?? body.memtrace_condition ?? null,
    sweepFidelity: body.sweepFidelity ?? body.sweep_fidelity ?? null,
    attachments: body.attachments ?? body.images ?? null,
    type: body.type ?? body.benchmarkType ?? body.benchmark_type,
    rubric: body.rubric ?? body.criteria,
    secondEvaluatorEnabled: body.secondEvaluatorEnabled === true || body.second_evaluator_enabled === true,
    systemPrompt: body.systemPrompt ?? body.system_prompt ?? null,
    maxTokens: body.maxTokens ?? body.max_tokens ?? null,
    outputSchema: body.outputSchema ?? body.output_schema ?? body.structuredOutputSchema ?? body.structured_output_schema ?? null,
  };
  // #8670 — MCP clients may send numbers as strings; coerce plain digits only.
  if (body.maxParallel !== undefined) normalized.maxParallel = coerceWholeNumber(body.maxParallel);
  if (body.agentic_max_parallel !== undefined) normalized.agentic_max_parallel = coerceWholeNumber(body.agentic_max_parallel);
  if (normalized.maxParallel === undefined && body.agenticMaxParallel !== undefined) normalized.maxParallel = coerceWholeNumber(body.agenticMaxParallel);
  if (body.agenticTimeoutMinutes !== undefined) normalized.agenticTimeoutMinutes = coerceWholeNumber(body.agenticTimeoutMinutes);
  if (body.agentic_timeout_ms !== undefined) normalized.agentic_timeout_ms = coerceWholeNumber(body.agentic_timeout_ms);
  if (body.dryRun === 'true' || body.dryRun === true) normalized.dryRun = true;
  if (body.preflight === true || body.preflight === 'true') normalized.preflight = true;
  if (body.runPassingRows === true || body.run_passing_rows === true || body.runPassingRows === 'true') normalized.runPassingRows = true;
  if (Object.hasOwn(body, 'responseFormat')) normalized.responseFormat = body.responseFormat;
  else if (Object.hasOwn(body, 'response_format')) normalized.responseFormat = body.response_format;
  return normalized;
}

function benchmarkEvaluationPayload(evaluation) {
  return evaluation ? {
    evaluator_model: evaluation.evaluatorModel,
    consolidator_model: evaluation.consolidatorModel,
    seq: evaluation.evaluationSeq,
    created_at: evaluation.createdAt,
    synthesis: evaluation.synthesis,
    disputes: evaluation.disputes,
    consolidate_error: evaluation.consolidateError,
  } : null;
}

function benchmarkErrorStatus(err) {
  if (err.statusCode) return err.statusCode;
  return /required|not supported|needs provider|goals|rubric|criteria|configs array|every config|image attachment|attach no more|20 MB|selected images|responseFormat|sweepFidelity|type must|maxParallel|maxTokens|outputSchema|structured.output/i.test(err.message) ? 400 : 500;
}

export function createBenchmarkLifecycle({
  getDb, resolveProject, getSecret, broadcast, getConfig,
  reviewCallModel = null, reviewConsolidatorCallModel = null, reviewGetRunDiff = null,
  recordApiUsage = null, recordMediaUsage = null, readQuota = null,
  memtraceAnalyzer = null,
  sweepAnalyzer = null,
  launchBenchmarkJobFn = launchBenchmarkJob,
  artifactBaseDir = BENCHMARK_ARTIFACT_BASE_DIR,
  readReplaySelfCheckFn = readReplaySelfCheck,
  runReplaySelfCheckFn = runReplaySelfCheck,
  agenticSetupCheckFn = runAgenticJobGate,
} = {}) {
  if (typeof getDb !== 'function') throw new Error('createBenchmarkLifecycle: getDb required');
  const db = () => getDb();

  const makeGetApiKey = () => (provider) => {
    try { return getProviderApiKey(getSecret, provider) || null; } catch { return null; }
  };

  const reviewSettings = () => {
    try { return (typeof getConfig === 'function' ? getConfig() : {})?.benchmarkReview || {}; }
    catch { return {}; }
  };

  const buildReviewOptions = (body = {}, { autoTrigger = false, suite = false } = {}) => {
    const settings = suite ? {} : reviewSettings();
    const reviewDefaults = { ...DEFAULT_BENCHMARK_REVIEW_SETTINGS, ...settings };
    const dryRun = body.dryRun === true || settings.dryRun === true;
    const evaluatorConfig = {
      provider: body.provider || (body.model ? null : reviewDefaults.provider),
      model: body.model || reviewDefaults.model,
      fallbackProvider: body.fallbackProvider || (body.fallbackModel ? null : reviewDefaults.fallbackProvider),
      fallbackModel: Object.hasOwn(body, 'fallbackModel') ? body.fallbackModel : reviewDefaults.fallbackModel,
      getApiKey: makeGetApiKey(),
      timeoutMs: body.timeoutMs || reviewDefaults.timeoutMs,
      ...(typeof recordApiUsage === 'function' ? { recordApiUsage } : {}),
      ...(dryRun ? { dryRun: true, dryRunResponder: body.dryRunResponder || settings.dryRunResponder || defaultReviewDryRunResponder } : {}),
      ...(typeof reviewCallModel === 'function' ? { callModel: reviewCallModel } : {}),
    };
    if (Object.hasOwn(body, 'secondEvaluatorEnabled') || Object.hasOwn(body, 'second_evaluator_enabled')) {
      evaluatorConfig.secondEvaluatorEnabled = body.secondEvaluatorEnabled === true || body.second_evaluator_enabled === true;
    }
    evaluatorConfig.secondEvaluatorConfig = {
      ...evaluatorConfig,
      provider: body.secondEvaluatorProvider || (body.secondEvaluatorModel ? null : reviewDefaults.secondEvaluatorProvider || reviewDefaults.fallbackProvider),
      model: body.secondEvaluatorModel || reviewDefaults.secondEvaluatorModel || reviewDefaults.fallbackModel,
      fallbackProvider: null,
      fallbackModel: null,
    };
    evaluatorConfig.consolidatorConfig = {
      ...evaluatorConfig,
      provider: body.consolidatorProvider || (body.consolidatorModel ? null : settings.consolidatorProvider || evaluatorConfig.provider),
      model: body.consolidatorModel || settings.consolidatorModel || evaluatorConfig.model,
      ...(typeof reviewConsolidatorCallModel === 'function' ? { callModel: reviewConsolidatorCallModel } : {}),
    };
    return {
      autoTrigger,
      evaluatorConfig,
      getRunDiff: typeof reviewGetRunDiff === 'function' ? reviewGetRunDiff : undefined,
      concurrency: body.reviewConcurrency || settings.concurrency || 1,
    };
  };

  function suiteReviewOptions(spec) {
    const judges = spec.review;
    return buildReviewOptions({ ...judges, fallbackModel: '', secondEvaluatorEnabled: true,
      secondEvaluatorProvider: judges.secondProvider, secondEvaluatorModel: judges.secondModel,
      dryRun: spec.dryRun }, { suite: true });
  }

  let suiteController;
  function suites() {
    const projectPath = task => {
      const resolved = resolveProject?.(task.project);
      if (!resolved?.project?.path) throw new Error(resolved?.error || 'project has no path');
      return resolved.project.path;
    };
    return suiteController ??= createSuiteController({
      db: db(), normalizeConfigs: normalizeAgenticPreflightConfigs,
      async preflight(spec, configs, task) {
        if (spec.dryRun) return configs.map(() => null);
        const projectRoot = projectPath(task);
        const replay = await resolveSavedReplay({ db: db(), project: task.project, projectRoot, replayId: task.replay_id });
        const report = await runAgenticPreflight({ configs, replay, projectRoot, memtraceCondition: 'off',
          deps: typeof readQuota === 'function' ? { readQuota } : {} });
        return configs.map(c => {
          const row = report.rows.find(r => r.key === preflightRowKey(c));
          return row?.ok ? null : row?.problems?.map(p => p.message).join(' ') || 'Model preflight failed';
        });
      },
      async prepareJob(spec, task, configs) {
        const projectRoot = projectPath(task);
        const replay = await resolveSavedReplay({ db: db(), project: task.project, projectRoot, replayId: task.replay_id });
        if (!spec.dryRun) {
          const check = await ensureReplaySelfCheck(replay, { project: task.project, projectRoot });
          if (!check.ok) throw new Error(check.reason || 'Replay self-check failed');
        }
        // Agentic dry runs normally run a live setup probe. Suite simulations
        // use the existing API dry responder for both execution and grading.
        const settings = spec.dryRun
          ? { mode: 'api', responseFormat: 'raw', configs: configs.map(c => ({ label: c.label, model: c.model, provider: benchmarkRunnerPriceProvider(c) || (c.runner === 'grok' ? 'xai' : canonicalProvider(c.runner)) })) }
          : { ...replay, mode: 'agentic', configs, agenticTimeoutMinutes: spec.agenticTimeoutMinutes };
        return () => createBenchmarkJobV2(db(), { ...settings, project: task.project, prompt: replay.prompt_text,
          secondEvaluatorEnabled: true }).id;
      },
      launch: (jobId, spec, task) => launchBenchmarkJobFn({ db: db(), jobId, projectRoot: projectPath(task),
        getApiKey: makeGetApiKey(), broadcast, dryRun: spec.dryRun, dryRunResponder: defaultDryRunResponder,
        reviewOptions: null, executorDeps: { setupRetryLimit: 0 }, recordSubscriptionUsage: recordApiUsage }),
      review: (jobId, spec) => reviewBenchmarkJobRuns({ db: db(), jobId, ...suiteReviewOptions(spec) }),
    });
  }

  const resolveGoals = async (body, getApiKey) => {
    if (Object.prototype.hasOwnProperty.call(body, 'goals')) {
      return normalizeBenchmarkGoals(body.goals);
    }
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return null;
    try {
      const r = await callModel({
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        messages: [{
          role: 'user',
          content: `Decompose this benchmark task into 3-7 concise implementation goals. Return JSON only: {"goals":["..."]}.\n\nTask:\n${prompt}`,
        }],
        getApiKey,
        timeoutMs: 15_000,
        temperature: 0,
      });
      if (!r.ok) return null;
      return parseGoalDecomposition(r.text);
    } catch {
      return null;
    }
  };

  return {
    suites,
    async create(rawBody = {}) {
      let createdJobId = null;
      try {
        let body = normalizeBenchmarkCreateBody(rawBody);
        const { project, config } = body;
        const r = resolveProject?.(project) || {};
        if (r.error) return { statusCode: 400, body: { error: r.error } };
        const agentic = String(body.replay_id ? 'agentic' : config?.mode ?? body.mode ?? '').trim().toLowerCase() === 'agentic';
        // #8670 — for agentic jobs dryRun (alias preflight) is the setup check:
        // replay self-check plus one tiny turn per row, no job is created.
        const setupCheckOnly = agentic && !config && (body.dryRun === true || body.preflight === true);
        if (!setupCheckOnly) validateBenchmarkDryRun(body.replay_id ? 'agentic' : config?.mode ?? body.mode, body.dryRun === true || config?.dryRun === true);
        let replayWarning = null;
        let replayCheck = null;
        if (body.replay_id) {
          const replay = await resolveSavedReplay({ db: db(), project, projectRoot: r.project?.path, replayId: body.replay_id,
            verifyCommand: body.verify_command || body.verification_cmd });
          body = { ...body, ...replay, prompt: replay.prompt_text, verification_cmd: replay.verify_command,
            mode: 'agentic', type: 'code', contextMode: 'clean', memtraceCondition: 'off' };
          replayCheck = await readReplaySelfCheckFn({ ...replay, project }, { project });
          if (replayCheck && !replayCheck.stale && !replayCheck.ok && !setupCheckOnly) {
            return { statusCode: 400, body: { error: `Replay ${body.replay_id} failed its last self-check (${replayCheck.checkedAt}), so Orbit will not run models on it. ${replayCheck.reason} Fix the replay, then run the check again (POST /api/benchmark/replays/${body.replay_id}/check or the orbit_benchmark_replay_check tool).`,
              replayCheck } };
          }
          if (!replayCheck || replayCheck.stale) {
            replayWarning = `Replay ${body.replay_id} has ${replayCheck?.stale ? 'changed since its last self-check' : 'never been self-checked'}; Orbit checks it (hidden tests must fail on base_commit and pass on fix_commit) before any model runs, and stops the job if it fails.`;
          }
        }
        if (setupCheckOnly) {
          if (!r.project?.path) return { statusCode: 400, body: { error: 'project has no path' } };
          const configs = normalizeAgenticPreflightConfigs(body.configs);
          const replayTask = body.replay_id ? normalizeReplay(body) : null;
          const gate = await agenticSetupCheckFn({
            job: { project, config: { replay_id: body.replay_id, preflight: { runPassingRows: body.runPassingRows === true || body.run_passing_rows === true } } },
            norm: { configs, type: body.type === 'prose' ? 'prose' : 'code', tasks: [replayTask ? { ...body, ...replayTask, id: body.replay_id } : { id: 'task' }] },
            projectRoot: r.project.path,
            memtraceCondition: body.memtraceCondition === 'on' ? 'on' : 'off',
            deps: {},
          });
          const preflight = gate.report.preflight;
          return { statusCode: 200, body: {
            dryRun: true, ready: gate.ok && !gate.skipKeys.size, jobCreated: false,
            message: gate.ok && !gate.skipKeys.size
              ? `Setup check passed: ${preflight.rows.length} row${preflight.rows.length === 1 ? '' : 's'} ready${gate.report.replayCheck ? ' and the replay self-check passed' : ''}. Start the job without dryRun to run it.`
              : gate.reason,
            rows: preflight.summary, warnings: preflight.warnings,
            replayCheck: gate.report.replayCheck, preflight,
          } };
        }

        const { idempotencyKey, ...requestPayload } = rawBody;
        const createRequest = (create) => createBenchmarkRequest(db(), project, idempotencyKey, requestPayload, create);
        const replayResponse = (id) => ({ statusCode: 200, body: { id, jobId: id,
          status: getBenchmarkJob(db(), id).status, started: false, replayed: true } });
        const existing = createRequest();
        if (existing) return replayResponse(existing.id);
        if (config && typeof config === 'object') {
          const { id, replayed } = createRequest(() => createBenchmarkJob(db(), { project, config: { ...config,
            ...(body.maxParallel !== undefined ? { maxParallel: body.maxParallel } : {}),
            ...(body.agentic_max_parallel !== undefined ? { agentic_max_parallel: body.agentic_max_parallel } : {}),
            ...(body.agenticTimeoutMinutes !== undefined ? { agenticTimeoutMinutes: body.agenticTimeoutMinutes } : {}),
            ...(body.agentic_timeout_ms !== undefined ? { agentic_timeout_ms: body.agentic_timeout_ms } : {}) } }));
          return replayed ? replayResponse(id) : { statusCode: 201, body: { id, status: 'pending' } };
        }

        const mode = body.mode || 'api';
        const type = resolveBenchmarkType(body.type, { provided: body.type !== undefined });
        const rubric = type === 'media' ? normalizeMediaRubric(body.rubric, { mediaKind: body.media?.mediaKind || body.mediaKind }) : type !== 'code'
          ? normalizeBenchmarkRubric(body.rubric, { provided: body.rubric !== undefined })
          : [];
        const imagePlan = preflightBenchmarkImageUploads(body.attachments);
        if (type === 'dataset' && imagePlan.uploads.length) throw new Error('dataset images must be imported with the dataset');
        if (type === 'media' && imagePlan.uploads.length) throw new Error('media benchmark input attachments are not supported');
        if (type === 'media' && Object.hasOwn(body, 'variationCount')) throw new Error('Use runsPerModel for media variations');
        if (!['api', 'agentic'].includes(String(mode).trim().toLowerCase()) && imagePlan.uploads.length) {
          throw new Error('Image attachments require benchmark API or agentic prose mode.');
        }
        if (String(mode).trim().toLowerCase() === 'agentic' && type !== 'prose' && imagePlan.uploads.length) {
          throw new Error('Agentic image attachments require a prose benchmark.');
        }
        const getApiKey = makeGetApiKey();
        // Prose criteria are always authored by the user. Never decompose the
        // prompt into synthetic goals when a rubric was omitted.
        const projectRoot = r.project?.path;
        if (!projectRoot) return { statusCode: 400, body: { error: 'project has no path' } };
        const { id, replayed } = createRequest(() => {
          const created = createBenchmarkJobV2(db(), {
            project,
            prompt: body.prompt,
            verification_cmd: body.verification_cmd,
            base_commit: body.base_commit ?? body.baseCommit,
            fix_commit: body.fix_commit ?? body.fixCommit,
            hidden_tests: body.hidden_tests ?? body.hiddenTests,
            verify_command: body.verify_command ?? body.verifyCommand,
            verify_env: body.verify_env ?? body.verifyEnv,
            replay_id: body.replay_id,
            configs: body.configs,
            maxParallel: body.maxParallel,
            agentic_max_parallel: body.agentic_max_parallel,
            agenticTimeoutMinutes: body.agenticTimeoutMinutes,
            agentic_timeout_ms: body.agentic_timeout_ms,
            runPassingRows: body.runPassingRows === true,
            runs_per_model: body.runs_per_model,
            exec_mode: body.exec_mode ?? body.execMode ?? 'background',
            ...(Object.hasOwn(body, 'responseFormat') ? { responseFormat: body.responseFormat } : {}),
            type,
            datasetId: body.datasetId,
            media: body.media || body,
            rubric,
            cap_usd: body.cap_usd,
            systemPrompt: body.systemPrompt,
            maxTokens: body.maxTokens,
            outputSchema: body.outputSchema,
            authMode: body.authMode ?? body.auth_mode ?? (String(mode).trim().toLowerCase() === 'agentic' ? 'sub' : 'api'),
            contextLoad: body.contextLoad ?? body.context_load ?? 'cold',
            contextMode: body.contextMode,
            memtraceCondition: body.memtraceCondition,
            sweepFidelity: body.sweepFidelity,
            secondEvaluatorEnabled: body.secondEvaluatorEnabled,
            goals: null,
            mode,
            catalogConfig: typeof getConfig === 'function' ? getConfig() : {},
          });
          prepareBenchmarkRequest(db(), created.id);
          return created;
        });
        if (replayed) return replayResponse(id);
        createdJobId = id;
        const goals = type !== 'code' || body.base_commit ? null : await resolveGoals(body, getApiKey);
        if (imagePlan.uploads.length) {
          const attachments = await ingestBenchmarkImageUploads({
            jobId: id,
            uploads: body.attachments,
            artifactBaseDir,
          });
          saveBenchmarkJobAttachments(db(), id, attachments);
        }
        if (!finishBenchmarkRequest(db(), id, goals)) return replayResponse(id);
        Promise.resolve(launchBenchmarkJobFn({
          db: db(), jobId: id, projectRoot,
          getApiKey, broadcast,
          dryRun: body.dryRun === true,
          dryRunResponder: body.dryRun === true ? defaultDryRunResponder : undefined,
          // #8670 — agentic jobs run the setup check before any model.
          executorDeps: { agenticPreflight: true, ...(typeof readQuota === 'function' ? { readQuota } : {}) },
          memtraceAnalyzer,
          sweepAnalyzer,
          ...(typeof recordMediaUsage === 'function' ? { recordMediaUsage } : {}),
          ...(typeof recordApiUsage === 'function' ? { recordSubscriptionUsage: recordApiUsage } : {}),
          reviewOptions: (type === 'media' || (type !== 'dataset' && shouldAutoTriggerBenchmarkReview(reviewSettings(), body) && (type !== 'prose' || rubric.length)))
            ? buildReviewOptions(body, { autoTrigger: true })
            : null,
        })).catch((err) => {
          console.error(`[benchmark] job #${id} failed:`, err.message);
        });
        const launched = getBenchmarkJob(db(), id);
        return {
          statusCode: 201,
          body: {
            id, jobId: id, status: launched.status, started: launched.status === 'running',
            type,
            responseFormat: type !== 'code' ? 'raw' : (body.responseFormat || 'diff'),
            ...(type === 'prose' && !rubric.length
              ? { warning: 'This prose benchmark has no rubric. Add user-authored criteria before review; Orbit did not invent any.' }
              : replayWarning ? { warning: replayWarning } : {}),
          },
        };
      } catch (err) {
        if (createdJobId != null) {
          try { markJobFailed(db(), createdJobId, err.message); } catch { /* preserve the ingestion error */ }
        }
        return { statusCode: benchmarkErrorStatus(err), body: { error: err.message } };
      }
    },

    async run({ jobId, body = {} } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${id} not found` } };
        const r = resolveProject?.(job.project) || {};
        if (r.error) return { statusCode: 400, body: { error: r.error } };
        const projectRoot = r.project?.path;
        if (!projectRoot) return { statusCode: 400, body: { error: 'project has no path' } };
        if (job.suiteId != null) return { statusCode: 409, body: { error: 'Use the suite cell rerun operation' } };
        const agenticJob = String(job.config?.mode ?? job.mode ?? '').toLowerCase() === 'agentic';
        if (agenticJob && (body.dryRun === true || body.preflight === true)) {
          // #8670 — a dry run of an agentic job is its setup check; nothing is launched.
          const { normalizeConfig } = await import('../benchmark-executor.js');
          const gate = await agenticSetupCheckFn({ job, norm: normalizeConfig(job.config), projectRoot,
            memtraceCondition: job.config?.memtraceCondition === 'on' ? 'on' : 'off', deps: {} });
          return { statusCode: 200, body: { dryRun: true, jobId: id, started: false, ready: gate.ok && !gate.skipKeys.size,
            message: gate.ok && !gate.skipKeys.size ? 'Setup check passed. Run the job without dryRun to start it.' : gate.reason,
            rows: gate.report.preflight.summary, warnings: gate.report.preflight.warnings,
            replayCheck: gate.report.replayCheck, preflight: gate.report.preflight } };
        }
        validateBenchmarkDryRun(job.config?.mode ?? job.mode, body.dryRun === true || job.config?.dryRun === true);
        const execution = Promise.resolve(launchBenchmarkJobFn({ db: db(), jobId: id, projectRoot,
          ...(agenticJob ? { executorDeps: { agenticPreflight: true, ...(typeof readQuota === 'function' ? { readQuota } : {}) } } : {}),
          getApiKey: makeGetApiKey(), broadcast, memtraceAnalyzer, sweepAnalyzer, recordMediaUsage,
          ...(typeof recordApiUsage === 'function' ? { recordSubscriptionUsage: recordApiUsage } : {}),
          dryRun: body.dryRun === true, dryRunResponder: body.dryRun === true ? defaultDryRunResponder : undefined }));
        if (body.wait === true || job.status !== 'pending' || getBenchmarkJob(db(), id).status !== 'running') {
          const result = await execution;
          return { statusCode: result.started === false ? 409 : 200, body: result };
        }
        execution.catch(err => console.error(`[benchmark] job #${id} failed:`, err.message));
        return { statusCode: 202, body: { started: true, jobId: id, dryRun: body.dryRun === true } };
      } catch (err) {
        return { statusCode: benchmarkErrorStatus(err), body: { error: err.message } };
      }
    },

    /** #8670 — run (or re-run) a saved replay's self-check and store the result. */
    async checkReplay({ project, replayId, verifyCommand = null } = {}) {
      try {
        const r = resolveProject?.(project) || {};
        if (r.error || !r.project?.path) return { statusCode: 400, body: { error: r.error || 'project has no path' } };
        if (!replayId) return { statusCode: 400, body: { error: 'replay_id is required' } };
        const replay = await resolveSavedReplay({ db: db(), project, projectRoot: r.project.path, replayId, verifyCommand });
        const result = await runReplaySelfCheckFn({ ...replay, project, replay_id: replayId }, { project, projectRoot: r.project.path });
        return { statusCode: 200, body: result };
      } catch (err) {
        return { statusCode: err instanceof TypeError ? 400 : 500, body: { error: err.message } };
      }
    },

    list({ project = null, limit = 50 } = {}) {
      try {
        const cappedLimit = Math.min(200, Number(limit) || 50);
        return { statusCode: 200, body: { jobs: listBenchmarkJobs(db(), { project, limit: cappedLimit }) } };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },

    status({ jobId } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${jobId} not found` } };
        const runs = listJobRuns(db(), id);
        return { statusCode: 200, body: { job, runs, counts: summarizeBenchmarkRuns(runs), rescores: listBenchmarkJobRescores(db(), id) } };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },

    responses({ jobId, runId = null } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${jobId} not found` } };
        if (job.status !== 'completed') return { statusCode: 409, body: { error: 'responses are available after the job completes' } };
        if (runId != null) {
          const run = listJobRuns(db(), id).find((item) => Number(item.id) === Number(runId));
          if (!run) return { statusCode: 404, body: { error: `benchmark run #${runId} not found in job #${id}` } };
          const response = getBenchmarkRunResponse(db(), run.id, { includeContent: true });
          return { statusCode: 200, body: { jobId: id, runId: run.id, response } };
        }
        return { statusCode: 200, body: { jobId: id, responses: listBenchmarkJobResponses(db(), id, { includeContent: true }) } };
      } catch (err) { return { statusCode: 500, body: { error: err.message } }; }
    },

    async rescore({ jobId, body = {} } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${jobId} not found` } };
        if (job.status !== 'completed') return { statusCode: 409, body: { error: 'only completed benchmark jobs can be re-scored' } };
        const result = await rescoreBenchmarkJob({ db: db(), jobId: id, verificationCmd: body.verificationCmd ?? body.verification_cmd, scorerId: body.scorerId ?? body.scorer_id });
        return { statusCode: 200, body: { ok: true, ...result, rescores: listBenchmarkJobRescores(db(), id) } };
      } catch (err) { return { statusCode: /required for a re-score/.test(err.message) ? 400 : 500, body: { error: err.message } }; }
    },

    async reverify({ jobId, body = {} } = {}) {
      try {
        const id = Number(jobId);
        if (!Number.isSafeInteger(id) || id < 1) return { statusCode: 400, body: { error: 'Invalid benchmark job ID' } };
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${id} not found` } };
        const resolved = resolveProject?.(job.project);
        if (!resolved?.project?.path) return { statusCode: 400, body: { error: resolved?.error || 'The benchmark project has no local path' } };
        const result = await reverifyBenchmarkJob({
          db: db(), jobId: id, projectRoot: resolved.project.path, runIds: body.runIds, reason: body.reason,
        });
        return { statusCode: 200, body: result };
      } catch (error) {
        return { statusCode: error.statusCode || 500, body: { error: error.message } };
      }
    },

    results({ jobId, evaluationSeq = null } = {}) {
      try {
        const id = Number(jobId);
        const payload = getJobRunResultsWithReview(db(), id, { evaluationSeq });
        if (payload == null) return { statusCode: 404, body: { error: `benchmark job #${jobId} not found` } };
        return {
          statusCode: 200,
          body: {
            jobId: id,
            status: payload.job?.status ?? null,
            evaluation: benchmarkEvaluationPayload(payload.evaluation),
            verdict: payload.verdict,
            results: payload.results,
            ...(payload.mediaReviews ? { mediaReviews: payload.mediaReviews, mechanicalVerdicts: payload.mechanicalVerdicts } : {}),
            scorecards: payload.evaluation
              ? listJobReviews(db(), id, { evaluationSeq: payload.evaluation.evaluationSeq })
              : [],
          },
        };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },

    humanMediaScore({ jobId, runId, body = {} } = {}) {
      try {
        const scorecard = saveHumanMediaScorecard(db(), { jobId: Number(jobId), runId: Number(runId), criteria: body.criteria });
        return { statusCode: 201, body: { scorecard, ...getMediaJobReviews(db(), Number(jobId)) } };
      } catch (error) { return { statusCode: 400, body: { error: error.message } }; }
    },

    reviews({ jobId } = {}) {
      try {
        const id = Number(jobId);
        if (!getBenchmarkJob(db(), id)) return { statusCode: 404, body: { error: `benchmark job #${id} not found` } };
        return { statusCode: 200, body: { jobId: id, reviews: listJobReviewPasses(db(), id),
          ...(getBenchmarkJob(db(), id).type === 'media' ? { mediaReviews: getMediaJobReviews(db(), id) } : {}) } };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },

    async review({ jobId, body = {} } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${id} not found` } };
        if (job.type === 'prose' && (!Array.isArray(job.rubric) || !job.rubric.length)) {
          return { statusCode: 400, body: { ok: false, warning: 'This prose benchmark has no rubric. Add user-authored criteria; Orbit will not invent them.' } };
        }
        const opts = job.suiteId ? suiteReviewOptions(suites().status(job.suiteId)) : buildReviewOptions(body || {});
        const review = await reviewBenchmarkJobRuns({
          db: db(),
          jobId: id,
          evaluatorConfig: opts.evaluatorConfig,
          getRunDiff: opts.getRunDiff,
          concurrency: opts.concurrency,
        });
        if (!review.ok) return { statusCode: 400, body: review };
        const payload = getJobRunResultsWithReview(db(), id);
        return {
          statusCode: 200,
          body: {
            ok: true,
            jobId: id,
            evaluation: benchmarkEvaluationPayload(payload.evaluation),
            verdict: payload.verdict,
            results: payload.results,
            ...(payload.mediaReviews ? { mediaReviews: payload.mediaReviews, mechanicalVerdicts: payload.mechanicalVerdicts } : {}),
          },
        };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },

    // ── Apply Winner (#4724) — land the winning run's diff in the real project ──
    // Server-side only: the winner/run is resolved from the JOB (stored results),
    // never from a client-supplied flag. The project path is resolved FROM THE
    // JOB, never from client input. Same validation for HTTP and MCP.
    apply({ jobId, runId = null, actor = null } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { ok: false, error: `benchmark job #${id} not found` } };
        const r = resolveProject?.(job.project) || {};
        if (r.error) return { statusCode: 400, body: { ok: false, error: r.error } };
        const projectRoot = r.project?.path;
        if (!projectRoot) return { statusCode: 400, body: { ok: false, error: 'project has no path' } };
        const result = applyBenchmarkResult({
          db: db(), jobId: id, projectRoot,
          runId: runId ?? null,
          actor,
        });
        if (typeof broadcast === 'function' && result.body?.state === 'applied') {
          try {
            broadcast({ type: 'benchmark:applied', project: job.project, jobId: id, runId: result.body.runId, label: `[benchmark] applied run #${result.body.runId} for job #${id}` });
          } catch { /* non-fatal */ }
        }
        return result;
      } catch (err) {
        return { statusCode: 500, body: { ok: false, error: err.message } };
      }
    },

    applyCandidates({ jobId } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { ok: false, error: `benchmark job #${id} not found` } };
        return { statusCode: 200, body: { ok: true, jobId: id, ...resolveApplyCandidates(job) } };
      } catch (err) {
        return { statusCode: 500, body: { ok: false, error: err.message } };
      }
    },

    cancel({ jobId } = {}) {
      try {
        const id = Number(jobId);
        const job = getBenchmarkJob(db(), id);
        if (!job) return { statusCode: 404, body: { error: `benchmark job #${id} not found` } };
        const { changed } = requestJobCancel(db(), id);
        if (typeof broadcast === 'function') {
          try {
            broadcast({ type: 'benchmark:job-cancel-requested', project: job.project, jobId: id, label: `[benchmark] cancel requested for job #${id}` });
          } catch { /* non-fatal */ }
        }
        return { statusCode: 202, body: { jobId: id, cancelRequested: true, alreadyTerminal: !changed } };
      } catch (err) {
        return { statusCode: 500, body: { error: err.message } };
      }
    },
  };
}

const DESKTOP_ONLY_MUTATING_BENCHMARK_ROUTE_PATHS = new Set([
  '/api/benchmark/sandbox-project',
  '/api/benchmark/jobs',
  '/api/benchmark/datasets',
  '/api/benchmark/jobs/:id/runs/:runId/dataset-score',
  '/api/benchmark/jobs/:id/review',
  '/api/benchmark/jobs/:id/reverify',
  '/api/benchmark/jobs/:id/runs/:runId/human-score',
  '/api/benchmark/jobs/:id/cancel',
  '/api/benchmark/suites', '/api/benchmark/suites/:id/cancel', '/api/benchmark/suites/:id/cells/rerun',
  '/api/benchmark/jobs/:id/run',
  '/api/benchmark/jobs/:id/apply',
  '/api/benchmark/corpus/default',
  '/api/benchmark/corpus/everyday-default',
  '/api/benchmark/corpus/consent/:consentKey',
  '/api/benchmark/corpus/revoke',
  '/api/benchmark/corpus/score',
]);

export function mountBenchmarkSuiteRoutes(app, suites, requireLocalhost, requireLocalhostForDesktopMutation) {
  const handle = (action, status = 200) => (req, res) => {
    try {
      const data = action(Number(req.params.id), req.body || {});
      res.status(data.replayed ? 200 : status).json(data);
    } catch (error) { res.status(error.statusCode || (error instanceof TypeError ? 400 : 500)).json({ error: error.message }); }
  };
  app.post('/api/benchmark/suites', requireLocalhostForDesktopMutation, express.json(), handle((_, body) => suites.create(body), 201));
  app.get('/api/benchmark/suites/:id', requireLocalhost, handle(id => suites.status(id)));
  app.get('/api/benchmark/suites/:id/results', requireLocalhost, handle(id => suites.results(id)));
  app.post('/api/benchmark/suites/:id/cancel', requireLocalhostForDesktopMutation, handle(id => suites.cancel(id)));
  app.post('/api/benchmark/suites/:id/cells/rerun', requireLocalhostForDesktopMutation, express.json(), handle((id, body) => suites.rerun(id, body), 202));
}

export function mountBenchmarkRoutes(app, {
  getDb, resolveProject, getSecret, broadcast, getConfig,
  requireLocalhost = (_req, _res, next) => next(),
  reviewCallModel = null, reviewConsolidatorCallModel = null, reviewGetRunDiff = null,
  recordApiUsage = null, recordMediaUsage = null, readQuota = null,
  memtraceAnalyzer = null, // #4447 — post-run structural analysis (det.memtrace)
  sweepAnalyzer = null, // Sweep fidelity layer (det.sweep), opt-in per job
  createBenchmarkSandboxProject = null,
} = {}) {
  if (!app) throw new Error('mountBenchmarkRoutes: app required');
  // Route mounting is on the real server process-start path, so recovery does
  // not depend on somebody opening the Benchmark Data screen.
  startCorpusContributionDelivery();
  const requireLocalhostForDesktopMutation = (req, res, next) => {
    if (!DESKTOP_ONLY_MUTATING_BENCHMARK_ROUTE_PATHS.has(req.route?.path)) {
      return res.status(500).json({ error: 'Benchmark mutation route is missing from the desktop-only route manifest.' });
    }
    return requireLocalhost(req, res, next);
  };
  const db = () => getDb();
  const recovery = settleEndedBenchmarkOwners(db());
  if (recovery.settled.length) console.info(`[benchmark] startup settled ended owners: ${recovery.settled.join(', ')}; paid work not resumed`);
  const runWorktreeSweep = async (reason) => {
    try {
      const result = await sweepBenchmarkWorktrees({ db: db(), resolveProject, log: line => console.info(line) });
      if (result.removed.length || result.retained.length) console.info(`[benchmark] ${reason} worktree sweep: removed=${result.removed.length} retained=${result.retained.length}`);
    } catch (err) {
      console.warn(`[benchmark] ${reason} worktree sweep failed: ${err?.message || err}`);
    }
  };
  // Mounting is the server boot path. Use an unref'd immediate pass plus a
  // daily retry so a transient Windows lock remains visible and recoverable.
  setImmediate(() => { void runWorktreeSweep('startup'); });
  const benchmarkWorktreeSweepTimer = setInterval(() => { void runWorktreeSweep('daily'); }, 24 * 60 * 60 * 1000);
  benchmarkWorktreeSweepTimer.unref?.();
  const helpers = createBenchmarkLifecycle({
    getDb,
    resolveProject,
    getSecret,
    broadcast,
    getConfig,
    reviewCallModel,
    reviewConsolidatorCallModel,
    reviewGetRunDiff,
    recordApiUsage,
    recordMediaUsage,
    readQuota,
    memtraceAnalyzer,
    sweepAnalyzer,
  });

  mountBenchmarkSuiteRoutes(app, helpers.suites(), requireLocalhost, requireLocalhostForDesktopMutation);
  helpers.suites().resume();

  const makeGetApiKey = () => (provider) => {
    try { return getProviderApiKey(getSecret, provider) || null; } catch { return null; }
  };

  app.get('/api/benchmark/effort-capabilities', (_req, res) => {
    res.json(benchmarkEffortCapabilitiesForUi());
  });

  app.get('/api/benchmark/datasets', requireLocalhost, (_req, res) => {
    try { res.json({ datasets: listBenchmarkDatasets() }); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });
  app.post('/api/benchmark/datasets', requireLocalhostForDesktopMutation, express.json({ limit: '20mb' }), (req, res) => {
    try { res.status(201).json({ dataset: saveBenchmarkDataset(req.body || {}) }); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });

  // Corpus Phase 1 is local-only. These endpoints operate on the local
  // preference, in-memory post-run choices, and validated on-disk entries.
  app.get('/api/benchmark/corpus/state', (req, res) => {
    try {
      res.json(getCorpusContributionState(req.query.consent_key ?? null));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
  app.get('/api/benchmark/corpus/drift', requireLocalhost, async (_req, res) => {
    try {
      const { statusCode, body } = await fetchCorpusDrift({ getSecretFn: getSecret });
      return res.status(statusCode).json(body);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
  // Baseline tier: readable with sharing off. Slices are contributor-tier
  // server-side; a 403 comes back as contributor_tier_required.
  app.get('/api/benchmark/corpus/boards', requireLocalhost, async (req, res) => {
    try {
      const { statusCode, body } = await fetchCorpusBoard({
        category: typeof req.query.category === 'string' ? req.query.category : 'all',
        language: typeof req.query.language === 'string' ? req.query.language : 'all',
        source: typeof req.query.source === 'string' ? req.query.source : undefined,
      });
      return res.status(statusCode).json(body);
    } catch (err) {
      return res.status(err instanceof TypeError ? 400 : 500).json({ error: err.message });
    }
  });
  app.get('/api/benchmark/corpus/launch', requireLocalhost, async (_req, res) => {
    try {
      const { statusCode, body } = await fetchCorpusLaunch();
      return res.status(statusCode).json(body);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
  app.post('/api/benchmark/corpus/default', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    try {
      if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be boolean' });
      updateCorpusContributionDefault(req.body.enabled);
      return res.json(getCorpusContributionState());
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
  // Everyday contribution (#8587) is a second, separate consent question.
  app.post('/api/benchmark/corpus/everyday-default', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    try {
      if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be boolean' });
      updateCorpusEverydayDefault(req.body.enabled);
      return res.json(getCorpusContributionState());
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
  app.post('/api/benchmark/corpus/consent/:consentKey', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    try {
      const result = resolveCorpusContributionConsent(req.params.consentKey, req.body?.decision);
      return res.json({ ...result, ...getCorpusContributionState(req.params.consentKey) });
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  });
  app.post('/api/benchmark/corpus/revoke', requireLocalhostForDesktopMutation, express.json(), async (_req, res) => {
    try {
      const local = revokeCorpusContributions();
      await requestCorpusContributionRemoteRevoke();
      return res.json({ ...local, ...getCorpusContributionState() });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });
  app.post('/api/benchmark/corpus/score', requireLocalhostForDesktopMutation, express.json(), async (req, res) => {
    try {
      const id = Number(req.body?.jobId);
      const job = Number.isInteger(id) && id > 0 ? getBenchmarkJob(db(), id) : null;
      if (!job) return res.status(404).json({ error: 'benchmark_job_not_found' });
      const { statusCode, body } = await fetchCorpusScoreForJob({
        job,
        input: req.body,
        getSecretFn: getSecret,
      });
      return res.status(statusCode).json(body);
    } catch (err) {
      return res.status(err instanceof TypeError ? 400 : 500).json({ error: err.message });
    }
  });

  const reviewSettings = () => {
    try { return (typeof getConfig === 'function' ? getConfig() : {})?.benchmarkReview || {}; }
    catch { return {}; }
  };

  const buildReviewOptions = (body = {}, { autoTrigger = false } = {}) => {
    const settings = reviewSettings();
    const reviewDefaults = { ...DEFAULT_BENCHMARK_REVIEW_SETTINGS, ...settings };
    const dryRun = body.dryRun === true || settings.dryRun === true;
    const evaluatorConfig = {
      provider: body.provider || reviewDefaults.provider,
      model: body.model || reviewDefaults.model,
      fallbackProvider: body.fallbackProvider || reviewDefaults.fallbackProvider,
      fallbackModel: Object.hasOwn(body, 'fallbackModel') ? body.fallbackModel : reviewDefaults.fallbackModel,
      getApiKey: makeGetApiKey(),
      timeoutMs: body.timeoutMs || reviewDefaults.timeoutMs,
      ...(typeof recordApiUsage === 'function' ? { recordApiUsage } : {}),
      ...(dryRun ? { dryRun: true, dryRunResponder: body.dryRunResponder || settings.dryRunResponder || defaultReviewDryRunResponder } : {}),
      ...(typeof reviewCallModel === 'function' ? { callModel: reviewCallModel } : {}),
    };
    if (Object.hasOwn(body, 'secondEvaluatorEnabled') || Object.hasOwn(body, 'second_evaluator_enabled')) {
      evaluatorConfig.secondEvaluatorEnabled = body.secondEvaluatorEnabled === true || body.second_evaluator_enabled === true;
    }
    evaluatorConfig.secondEvaluatorConfig = {
      ...evaluatorConfig,
      provider: body.secondEvaluatorProvider || reviewDefaults.secondEvaluatorProvider || reviewDefaults.fallbackProvider,
      model: body.secondEvaluatorModel || reviewDefaults.secondEvaluatorModel || reviewDefaults.fallbackModel,
      fallbackProvider: null,
      fallbackModel: null,
    };
    evaluatorConfig.consolidatorConfig = {
      ...evaluatorConfig,
      provider: body.consolidatorProvider || settings.consolidatorProvider || evaluatorConfig.provider,
      model: body.consolidatorModel || settings.consolidatorModel || evaluatorConfig.model,
      ...(typeof reviewConsolidatorCallModel === 'function' ? { callModel: reviewConsolidatorCallModel } : {}),
    };
    return {
      autoTrigger,
      evaluatorConfig,
      getRunDiff: typeof reviewGetRunDiff === 'function' ? reviewGetRunDiff : undefined,
      concurrency: body.reviewConcurrency || settings.concurrency || 1,
    };
  };

  const shouldAutoReview = (body = {}) => {
    return shouldAutoTriggerBenchmarkReview(reviewSettings(), body);
  };

  // Explicit UI action only. The server supplies the shared project-creation
  // path so Benchmark Mode never duplicates the scaffolding/registration flow.
  app.post('/api/benchmark/sandbox-project', requireLocalhostForDesktopMutation, express.json(), async (_req, res) => {
    if (typeof createBenchmarkSandboxProject !== 'function') {
      return res.status(501).json({ error: 'Sandbox project creation is unavailable.' });
    }
    try {
      const result = await createBenchmarkSandboxProject();
      res.status(result.created ? 201 : 200).json(result);
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not create the Sandbox project.' });
    }
  });

  const resolveGoals = async (body, getApiKey) => {
    if (Object.prototype.hasOwnProperty.call(body, 'goals')) {
      return normalizeBenchmarkGoals(body.goals);
    }
    const prompt = String(body.prompt || '').trim();
    if (!prompt) return null;
    try {
      const r = await callModel({
        provider: 'anthropic',
        model: 'claude-haiku-5-5',
        messages: [{
          role: 'user',
          content: `Decompose this benchmark task into 3-7 concise implementation goals. Return JSON only: {"goals":["..."]}.\n\nTask:\n${prompt}`,
        }],
        getApiKey,
        timeoutMs: 15_000,
        temperature: 0,
      });
      if (!r.ok) return null;
      return parseGoalDecomposition(r.text);
    } catch {
      return null;
    }
  };

  // ── Create a job (+ start, for builder-shaped bodies) ──
  app.get('/api/benchmark/replays', requireLocalhost, async (req, res) => {
    try {
      const project = String(req.query.project || '');
      const r = resolveProject?.(project) || {};
      if (r.error || !r.project?.path) return res.status(400).json({ error: r.error || 'project has no path' });
      const saved = (await listSavedReplays()).filter(task => task.project === project);
      const completed = listCompletedReplayPrompts(db(), project);
      const rows = [...saved, ...completed.filter(row => !saved.some(task => task.prompt_number === row.prompt_number))];
      const checks = await Promise.all(rows.map(row => (row.id.startsWith('prompt-') ? Promise.resolve(null)
        : readReplaySelfCheck({ ...row, replay_id: row.id }, { project })).catch(() => null)));
      return res.json({ replays: rows.map((row, i) => ({ id: row.id, promptNumber: row.prompt_number,
        title: row.title || String(row.prompt_text).split('\n')[0], notes: row.notes || '', saved: !row.id.startsWith('prompt-'),
        // #8670 — null: never self-checked, or changed since the last check.
        selfCheck: checks[i] && !checks[i].stale ? { ok: checks[i].ok, checkedAt: checks[i].checkedAt, basePassed: checks[i].basePassed,
          fixPassed: checks[i].fixPassed, reason: checks[i].reason, shell: checks[i].shell } : null })) });
    } catch (err) { return res.status(500).json({ error: err.message }); }
  });
  // #8670 — replay self-check: hidden tests must fail on base_commit and pass on fix_commit.
  app.post('/api/benchmark/replays/:id/check', requireLocalhostForDesktopMutation, express.json({ limit: '64kb' }), async (req, res) => {
    const result = await helpers.checkReplay({ project: String(req.body?.project || req.query.project || ''), replayId: req.params.id,
      verifyCommand: req.body?.verify_command || null });
    return res.status(result.statusCode).json(result.body);
  });
  app.get('/api/benchmark/replays/:id', requireLocalhost, async (req, res) => {
    try {
      const project = String(req.query.project || '');
      const r = resolveProject?.(project) || {};
      if (r.error || !r.project?.path) return res.status(400).json({ error: r.error || 'project has no path' });
      return res.json(await resolveSavedReplay({ db: db(), project, projectRoot: r.project.path, replayId: req.params.id }));
    } catch (err) { return res.status(err instanceof TypeError ? 400 : 500).json({ error: err.message }); }
  });

  app.post('/api/benchmark/jobs', requireLocalhostForDesktopMutation, express.json({ limit: '25mb' }), async (req, res) => {
    const result = await helpers.create(req.body || {});
    return res.status(result.statusCode).json(result.body);
  });

  // ── List jobs ──
  app.get('/api/benchmark/jobs', (req, res) => {
    const result = helpers.list({ project: req.query.project || null, limit: req.query.limit });
    return res.status(result.statusCode).json(benchmarkMediaBrowserPayload(result.body));
  });

  // ── Read a single job + live per-run states (#4429 run monitor feed) ──
  app.get('/api/benchmark/jobs/:id', (req, res) => {
    const result = helpers.status({ jobId: req.params.id });
    return res.status(result.statusCode).json(benchmarkMediaBrowserPayload(result.body));
  });

  // ── DATA-SHAPES RunResult[] (#4429) — det filled; judge/sec/memtrace null ──
  app.get('/api/benchmark/jobs/:id/results', (req, res) => {
    const evaluationSeq = req.query.evaluation_seq == null ? null : Number(req.query.evaluation_seq);
    const result = helpers.results({ jobId: req.params.id, evaluationSeq });
    return res.status(result.statusCode).json(benchmarkMediaBrowserPayload(result.body));
  });

  app.get('/api/benchmark/jobs/:id/reviews', (req, res) => {
    const result = helpers.reviews({ jobId: req.params.id });
    return res.status(result.statusCode).json(benchmarkMediaBrowserPayload(result.body));
  });

  app.get('/api/benchmark/jobs/:id/responses', (req, res) => {
    const result = helpers.responses({ jobId: req.params.id });
    return res.status(result.statusCode).json(result.body);
  });
  app.get('/api/benchmark/jobs/:id/runs/:runId/response', (req, res) => {
    const result = helpers.responses({ jobId: req.params.id, runId: req.params.runId });
    return res.status(result.statusCode).json(result.body);
  });
  app.get('/api/benchmark/jobs/:id/runs/:runId/artifact', createMediaArtifactHandler({
    getJob: (id) => getBenchmarkJob(db(), id),
    getRuns: (id) => listJobRuns(db(), id),
  }));
  app.post('/api/benchmark/jobs/:id/rescore', express.json(), async (req, res) => {
    const result = await helpers.rescore({ jobId: req.params.id, body: req.body || {} });
    return res.status(result.statusCode).json(result.body);
  });

  app.post('/api/benchmark/jobs/:id/reverify', requireLocalhostForDesktopMutation, express.json(), async (req, res) => {
    const result = await helpers.reverify({ jobId: req.params.id, body: req.body || {} });
    res.status(result.statusCode).json(result.body);
  });

  app.post('/api/benchmark/jobs/:id/runs/:runId/dataset-score', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    try { res.json({ dataset: scoreDatasetHumanRun(db(), { jobId: Number(req.params.id), runId: Number(req.params.runId), score: req.body.score }) }); }
    catch (err) { res.status(400).json({ error: err.message }); }
  });

  app.post('/api/benchmark/jobs/:id/runs/:runId/human-score', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    const result = helpers.humanMediaScore({ jobId: req.params.id, runId: req.params.runId, body: req.body || {} });
    res.status(result.statusCode).json(benchmarkMediaBrowserPayload(result.body));
  });

  app.post('/api/benchmark/jobs/:id/review', requireLocalhostForDesktopMutation, express.json(), async (req, res) => {
    const result = await helpers.review({ jobId: req.params.id, body: req.body || {} });
    return res.status(result.statusCode).json(result.body);
  });

  // ── Cancel a job — completed runs are kept, in-flight runs finish ──
  app.post('/api/benchmark/jobs/:id/cancel', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    const result = helpers.cancel({ jobId: req.params.id });
    return res.status(result.statusCode).json(result.body);
  });

  // ── Apply Winner (#4724) — per-run applyability introspection for the UI ──
  app.get('/api/benchmark/jobs/:id/apply', (req, res) => {
    const result = helpers.applyCandidates({ jobId: req.params.id });
    return res.status(result.statusCode).json(result.body);
  });

  // ── Apply Winner — land the winning (or requested) run's diff, uncommitted ──
  app.post('/api/benchmark/jobs/:id/apply', requireLocalhostForDesktopMutation, express.json(), (req, res) => {
    const result = helpers.apply({
      jobId: req.params.id,
      runId: req.body?.runId ?? null,
      actor: { type: 'user', name: (req.body && req.body.actor) || 'dashboard' },
    });
    return res.status(result.statusCode).json(result.body);
  });

  // ── Run a job ──
  app.post('/api/benchmark/jobs/:id/run', requireLocalhostForDesktopMutation, express.json(), async (req, res) => {
    const result = await helpers.run({ jobId: req.params.id, body: req.body });
    return res.status(result.statusCode).json(result.body);
  });

  // ── Minimal read-only HTML view ──
  app.get('/benchmark/view/:id', (req, res) => {
    try {
      const job = getBenchmarkJob(db(), Number(req.params.id));
      if (!job) return res.status(404).send(`<h1>Benchmark #${escapeHtml(req.params.id)} not found</h1>`);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(renderJobHtml(job, getJobRunResultsWithReview(db(), job.id)));
    } catch (err) {
      return res.status(500).send(`<pre>${escapeHtml(err.message)}</pre>`);
    }
  });
}

export function defaultReviewDryRunResponder(opts) {
  if (/consolidating benchmark review scorecards/i.test(String(opts?.systemPrompt || ''))) {
    return {
      text: JSON.stringify({
        synthesis: 'Dry-run synthesis: reviewed scorecards were consolidated without live provider access.',
        disputes: [],
      }),
      usage: { input: 200, output: 40 },
    };
  }
  const match = String(opts?.messages?.[0]?.content || '').match(/Unified diff \(run #(\d+)/);
  const content = String(opts?.messages?.[0]?.content || '');
  if (/## Rubric criteria \(verbatim\)/.test(content)) {
    const criteria = [...content.matchAll(/^(\d+)\. \[([^\]]+)\] (.+)$/gm)];
    const response = content.match(/## Model response \(raw\)[\s\S]*?```text\n([\s\S]*?)\n```/)?.[1] || 'Dry-run prose response.';
    const excerpt = response.split(/\r?\n/).find((line) => line.trim())?.trim() || response.trim();
    return {
      text: JSON.stringify({
        criteria: criteria.map((match) => ({
          index: Number(match[1]), verdict: 'pass',
          note: `Dry-run evaluation passed ${match[2]}.`,
          evidence: `\"${excerpt}\"`,
        })),
        quality: 100,
        reviewerVerdict: `Dry-run rubric evaluation graded ${criteria.length} criteria.`,
      }),
      usage: { input: 300, output: 80 },
    };
  }
  const goalMatches = [...content.matchAll(/^(\d+)\. /gm)];
  const goalCount = Math.max(1, goalMatches.length);
  const runId = match ? Number(match[1]) : 1;
  return {
    text: JSON.stringify({
      goals: Array.from({ length: goalCount }, (_, index) => ({
        index,
        status: 'full',
        note: 'Dry-run reviewer marked the benchmark goal complete.',
        evidence: '',
      })),
      qualityDims: [
        { name: 'readability', score: 90, note: 'Dry-run mock scorecard for test isolation.' },
        { name: 'maintainability', score: 90, note: 'Dry-run mock scorecard for test isolation.' },
        { name: 'intent recovery', score: 90, note: 'Dry-run mock scorecard for test isolation.' },
      ],
      quality: 90,
      reviewerVerdict: `Dry-run reviewer verdict for run ${runId}.`,
      securityFindings: [],
    }),
    usage: { input: 300, output: 80 },
  };
}

/**
 * Default dry-run responder used by the /run endpoint when dryRun=true. Emits a
 * full-file replacement block that creates a deterministic marker file so the
 * full chain (apply -> verify -> static) exercises real code without spend.
 */
export function defaultDryRunResponder(opts) {
  if (opts?.benchmarkType === 'prose') {
    return { text: 'Dry-run prose response.', usage: { input: 1200, output: 24 } };
  }
  const taskId = opts?.task?.id || 'task';
  const content = `benchmark dry-run OK for ${taskId} via ${opts?.model || 'model'}\n`;
  const text = `*** BEGIN FILE: bench_artifact_${sanitize(taskId)}.txt ***\n${content}*** END FILE ***`;
  // synthetic usage so cost math has something to chew on
  return { text, usage: { input: 1200, output: 80 } };
}

function sanitize(s) { return String(s).replace(/[^a-zA-Z0-9_-]/g, '_'); }

function renderJobHtml(job, reviewedPayload = null) {
  const results = job.results;
  const head = `<!doctype html><html><head><meta charset="utf-8"><title>Benchmark #${job.id}</title>
<style>
 body{font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0f1117;color:#e6e8ee;margin:0;padding:24px}
 h1{font-size:20px;margin:0 0 4px} .sub{color:#8a90a2;font-size:13px;margin-bottom:20px}
 table{border-collapse:collapse;width:100%;margin-top:12px;font-size:13px}
 th,td{border:1px solid #2a2f3a;padding:8px 10px;text-align:left} th{background:#1a1d27;color:#aeb4c4}
 .verdict{background:#161922;border:1px solid #2a2f3a;border-radius:8px;padding:16px;margin-bottom:16px}
 .chip{display:inline-block;border:1px solid #2a2f3a;background:#1a1d27;color:#c8ceda;border-radius:999px;padding:2px 8px;font-size:11px;margin-left:6px;vertical-align:middle}
 .pick{margin:4px 0} .gold{color:#f5c518} .note{color:#e0a458;font-size:12px;margin-top:8px}
 code{background:#1a1d27;padding:1px 5px;border-radius:4px}
 .pending{color:#8a90a2}
 .pass{color:#57b87b}.fail{color:#e06b6b} blockquote{margin:6px 0 0;padding:5px 8px;border-left:2px solid #8a90a2;background:#1a1d27}
</style></head><body>`;
  const foot = `</body></html>`;

  if (!results) {
    return `${head}<h1>Benchmark #${job.id}</h1>
<div class="sub">${escapeHtml(job.project)} · status: <b>${escapeHtml(job.status)}</b> · dataset: ${escapeHtml(job.dataset || '—')}</div>
<p class="pending">No results yet. ${job.status === 'failed' ? 'Error: ' + escapeHtml(job.error || 'unknown') : 'Run the job to populate results.'}</p>${foot}`;
  }

  if (job.type === 'dataset') {
    const summaries = results.dataset?.summaries || [];
    const rows = summaries.map(r => `<tr><td>${escapeHtml(r.task)}</td><td>${escapeHtml(r.config)}</td><td>${r.n}</td><td>${(r.validPct * 100).toFixed(1)}%</td><td>${r.meanScore == null ? 'Ungraded' : r.meanScore.toFixed(3)}</td><td>${r.truncated}</td><td>${r.refusals}</td><td>${r.p50ms ?? '—'}</td><td>${r.p90ms ?? '—'}</td><td>${r.usdPerCall ?? 'Unavailable'}</td><td>${r.meanIn ?? '—'}</td></tr>`).join('');
    const cases = (results.dataset?.cases || []).map(c => `<li>${escapeHtml(c.task)} / ${escapeHtml(c.caseId)} · ${escapeHtml(c.config)} · score ${c.grade.score ?? 'Ungraded'} <a href="/api/benchmark/jobs/${job.id}/runs/${c.runId}/response">Raw output</a></li>`).join('');
    return `${head}<h1>Dataset benchmark #${job.id}</h1><p>Answer-key grading; human/judge cases remain ungraded until scored.</p><table><thead><tr><th>Task</th><th>Config</th><th>Calls</th><th>Valid</th><th>Score</th><th>Truncations</th><th>Refusals</th><th>p50 ms</th><th>p90 ms</th><th>$/call</th><th>Input tokens</th></tr></thead><tbody>${rows}</tbody></table><ul>${cases}</ul>${foot}`;
  }
  if (job.type === 'media' || job.config?.type === 'media') {
    const mode = job.config.media.mediaKind === 'video' ? 'sampled-frame perceptual review' : 'image perceptual review';
    const channels = reviewedPayload?.mediaReviews;
    const rows = (channels?.scorecards || []).map(row => `<tr><td>${row.runId}</td><td>${escapeHtml(row.source)}</td><td>${escapeHtml(row.evaluatorModel || '—')}</td><td>${row.reviewError ? escapeHtml(row.reviewError) : (row.scorecard.criteria.map(c => `${c.criterionIndex}: ${escapeHtml(c.verdict)} — ${escapeHtml(c.perceptualNote)}`).join('<br>') || 'No perceptual criteria scored')}</td></tr>`).join('');
    const agreement = (channels?.evaluatorAgreement || []).map(entry => `<p>${escapeHtml(entry.evaluatorModel)}: ${entry.agreed}/${entry.compared} shared criteria agree${entry.agreementRate == null ? ' (unscored)' : ` (${Math.round(entry.agreementRate * 100)}%)`}</p>`).join('');
    const measured = (reviewedPayload?.mechanicalVerdicts || []).map(run => `<p>Run ${run.runId}: ${run.criteria.map(c => `${escapeHtml(c.conformanceKey)}: ${escapeHtml(c.verdict || 'unmeasured')}`).join(', ')}</p>`).join('');
    return `${head}<h1>Benchmark #${job.id}</h1><p>${escapeHtml(mode)}</p><p>Mechanical facts: benchmark-media-verify</p>${measured}<p>Model and optional human perceptual scores are recorded independently.</p><table><thead><tr><th>Run</th><th>Source</th><th>Evaluator</th><th>Perceptual scores</th></tr></thead><tbody>${rows}</tbody></table>${agreement}${foot}`;
  }

  if (job.type === 'prose' || job.config?.type === 'prose') {
    const rubric = Array.isArray(job.rubric) ? job.rubric : [];
    const models = Array.isArray(reviewedPayload?.results) ? reviewedPayload.results : [];
    const criteriaHeader = models.map((model) => `<th>${escapeHtml(model.name || model.id)}</th>`).join('');
    const criteriaRows = rubric.map((criterion, index) => `<tr><td><strong>${escapeHtml(criterion.label)}</strong><br><span class="sub">${escapeHtml(criterion.passCondition)}</span></td>${models.map((model) => {
      const detail = (model.criterionDetail || []).find((item) => Number(item.index) === index);
      const verdicts = detail?.verdicts || [];
      const failed = verdicts.some((item) => item.verdict === 'fail');
      const verdict = verdicts.length ? (failed ? 'FAIL' : 'PASS') : 'NOT GRADED';
      const evidence = verdicts.map((item) => `<blockquote>${escapeHtml(item.evidence || '')}</blockquote>`).join('');
      return `<td><strong class="${failed ? 'fail' : verdicts.length ? 'pass' : 'pending'}">${verdict}</strong>${evidence}</td>`;
    }).join('')}</tr>`).join('');
    const rubricNote = rubric.length
      ? `Rubric verification: ${rubric.length} criteria graded per response.`
      : 'No rubric was supplied. Orbit did not invent criteria.';
    return `${head}<h1>Benchmark #${job.id} — prose</h1>
<div class="sub">${escapeHtml(job.project)} · plain-text responses · ${escapeHtml(rubricNote)}</div>
${rubric.length ? `<table><thead><tr><th>Criterion</th>${criteriaHeader}</tr></thead><tbody>${criteriaRows}</tbody></table>` : `<p class="note">${escapeHtml(rubricNote)}</p>`}${foot}`;
  }

  const v = results.verdict || {};
  const contextMode = job.mode === 'agentic'
    ? (job.contextMode || job.config?.contextMode || job.config?.context_mode || results.contextMode || v.contextMode || 'workspace')
    : null;
  const picks = v.picks || {};
  const pickRow = (label, pick) => pick ? `<div class="pick"><span class="gold">${label}:</span> ${escapeHtml(pick.label || pick.model)}</div>` : '';
  const notes = (v.notes || []).map((n) => `<div class="note">⚠ ${escapeHtml(n)}</div>`).join('');

  const rows = (results.perModel || []).map((m) => {
    const p1 = (m.pass_at_k || []).find((e) => e.k === 1);
    const passk = (m.pass_at_k || []).map((e) => `pass@${e.k}=${e.value}`).join(', ');
    return `<tr>
      <td>${escapeHtml(m.label || m.model)}</td>
      <td>${escapeHtml(m.provider || '—')}</td>
      <td>${m.runs_passed}/${m.runs_total}</td>
      <td>${escapeHtml(passk || '—')}</td>
      <td>$${(m.cost?.totalUSD ?? 0).toFixed(4)}</td>
      <td>${m.tokens?.total ?? 0}</td>
      <td>${m.timing?.medianMs ?? 0}ms</td>
      <td>+${m.staticHealth?.lines_added ?? 0}/-${m.staticHealth?.lines_removed ?? 0} (${m.staticHealth?.files_modified ?? 0}f)</td>
    </tr>`;
  }).join('');

  return `${head}<h1>Benchmark #${job.id} — ${escapeHtml(results.dataset || '')}${contextMode ? `<span class="chip">${escapeHtml(contextMode)} run</span>` : ''}</h1>
<div class="sub">${escapeHtml(job.project)} · mode: ${escapeHtml(results.mode)}${contextMode ? ` · context: ${escapeHtml(contextMode)}` : ''} · methodology: <code>${escapeHtml(results.methodologyVersion)}</code> · runs/model: ${results.runsPerModel}</div>
<div class="verdict">
  <div style="font-size:15px;margin-bottom:8px">🏁 ${escapeHtml(v.headline || 'Verdict')}</div>
  ${pickRow('🥇 Best overall', picks.bestOverall)}
  ${pickRow('🥈 Best quality', picks.bestQuality)}
  ${pickRow('🥉 Best cost (acceptable quality)', picks.bestCostAcceptableQuality)}
  ${notes}
</div>
<table>
  <thead><tr><th>Model</th><th>Provider</th><th>Passed</th><th>Pass@k</th><th>Cost</th><th>Tokens</th><th>Median time</th><th>Static health</th></tr></thead>
  <tbody>${rows}</tbody>
</table>${foot}`;
}
