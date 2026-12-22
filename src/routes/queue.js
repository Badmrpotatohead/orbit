import { readDeliveredRunReportForRow } from '../run-report-delivery.js';
import { mergePromptEffortOverride, promptRoutingConfig, resolvePromptRoutingPlan } from '../prompt-routing-plan.js';
import { updatePromptEffort, updateMetadata as updateWorkQueueMetadata } from '../queue.js';
import { reserveStandardReviewRetry, cancelStandardReviewRetry, readStandardReview, standardReviewDisposition } from '../prompt-review-store.js';
import { serializeActiveProcessForQueueAll } from '../queue-all-active-process-snapshot.js';
import { attachLaunchAttemptHistory } from '../launch-attempt-settlement.js';
import { agentReviewItemState, reviewTagsForRows as agentReviewTagsForRows } from '../agent-review.js';
import { agentReviewMetadataPatch, agentReviewRequestValue } from '../agent-review-settings.js';
import { PLUGIN_QUEUE_PHASES as AGENT_REVIEW_QUEUE_PHASES } from '../plugins/plugin-queue-phase.js';

// A prompt's review toggle is read at its finish; until then it may change.
function _agentReviewToggleEditable(row) {
  return AGENT_REVIEW_QUEUE_PHASES[String(row?.status || '')] !== 'terminal';
}
// -- Queue management routes (Phase 2j modular split) --------------------
// Extracted from src/server.js - see context/audits/audit-1792-server-split.md section 33.
//
// THE MOST COUPLED EXTRACTION SO FAR. Queue routes are deeply stateful - they
// share state with the queue runner (poll loop), spawnClaudeCode, the coordinator
// state machine, and the MCP server. Per the Phase 2j brief, only HTTP route
// handlers move; everything else stays in server.js and is passed by reference.
//
// Mounts 26 routes from one contiguous block (formerly server.js 12564-14008):
//   * GET    /queue/all                              - global queue feed (5s hot endpoint)
//   * POST   /queue/unblock                          - release waiting prompts
//   * GET    /queue/summary                          - global summary counts
//   * GET    /queue/:project                         - per-project queue feed
//   * DELETE /queue/all/failed, /queue/:project/failed
//   * POST   /queue/:project/:id/{cancel,force-cancel,retry,requeue,approve,
//                                  force-pending,prioritize,bulk-cancel,bulk-approve}
//   * POST   /queue/:id/retry                        - retry by id only
//   * PATCH  /queue/:project/:id                     - update prompt content
//   * POST   /api/queue/:id/depends-on               - set depends_on
//   * PATCH  /api/queue/:id/depends-on               - set depends_on (legacy alias)
//   * POST   /queue/approve-all                      - approve all pending-approval
//   * POST   /api/prompts/:id/{review-ack,review-skip,review-reconcile,run-review}
//   * PATCH  /api/prompts/:id/metadata
//   * POST   /prompt/:project                        - queue a new prompt
//
// Inline helpers MOVED with the routes (defined inside the block, queue-only):
//   * _applyDependsOnToContent, _normalizeDependsOnInput, _getRowDependsOnText
//   * _normSortTime, _sortNowQA
//   * _apolloModel, _systemInstruction, _defaultSys
//   * _writeTimelineData, _readTimelineData, _getTimelinePath
//
// What deliberately STAYS in src/server.js (per Phase 2j hard rule - anything
// touched by the queue runner, spawn fast-path, coordinator, or MCP server):
//   * activeCodeProcesses - Map (audit's #4 hotspot). Queue runner reads/writes
//     it from poll(); /queue/:id/cancel and /queue/all read it. Mutation through
//     the captured ref reaches all consumers.
//   * _pipelineDismissedIds - Set, also written by /pipeline/dismiss routes.
//   * broadcastDeployEvent, spawnClaudeCode, killProcessTree - closure-bound.
//   * _appendCompletionEntry, isPromptShipped, _kickOffMemtracePreflight,
//     _getCompletionEntries, syncProjectsFromDisk, getLocalNodeName.
//   * callSivants, resolveSivantsJwt, resolveGoogleApiKey,
//     parseContentTag(Full), parseComplexityLevel - module-level helpers.
//   * _loadMemtraceValidationIndex (server.js:3684), _memtraceValidationKey
//     (server.js:3622) - used by validation-aware queue display.
//   * _queuePausedReasons (server.js:22886) - pause-state tracking.
//   * _sandboxSessionById, _sandboxSessionPromoteResolved (server.js:11020) -
//     sandbox session lookup.
//
// Bug-trap notes:
//   * The 1 dynamic import 'await import("./queue.js")' was rewritten to
//     '"../queue.js"' since src/routes/ is one level deeper.
//   * _buildMeta and _silentApolloMessage are OBJECT PROPERTIES on session/process
//     entries (e.g. session._buildMeta, entry._silentApolloMessage) - NOT
//     standalone identifiers. No factory dep needed.

import express from 'express';
import { buildVerificationRequest, recordVerificationAnswers } from '../verification-answers.js';
import { performQueueActions } from '../queue-native-actions.js';
import { createProjectFirstCommit, getProjectFirstCommitEligibility } from '../project-first-commit.js';
import { getGitCapability, assertGitCapability } from '../git-capability.js';
import { prepareRunClaimContextAsync } from '../worktree-run-isolation.js';
import stripAnsi from 'strip-ansi';
import { existsSync as fsExistsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validateNativeBypassOperation } from '../native-approval-authority.js';
import { isTerminalPipelineStatus } from '../pipeline-item-contract.js';
import { excludeArchivedPipelineItems } from '../pipeline-feed-visibility.js';
import {
  normalizeQueueProjectionItems,
  normalizeQueueProjectionRow,
} from '../queue-projection-normalizer.js';
import pipelineActionPolicy from '../modules/pipeline-action-policy.cjs';
import { killPid } from '../pid-utils.js';
import { invalidateWindowsProcess } from '../windows-process-inspector-dispatch.js';
import { getProcessTreeAuthority } from '../process-tree-authority.js';
import { log, logRouteException } from '../logger.js';
import { resolveReferenceDeltaPath } from '../reference-delta.js';
import { normalizeQueueRoutingRequest } from '../model-routing-truth.js';
import { parseSupersedes } from '../queue-prelaunch-deferral.js';
import { queueTimestampMs } from '../queue-activity.js';
import {
  applyQueueAllFinalizationPresentation,
  applyQueueAllProjectionOverride,
} from '../queue-all-placement.js';
import {
  buildDispatchApprovalProjection,
  buildUnavailableDispatchApprovalProjection,
  readProjectDispatchPolicy,
  resolveDispatchApproval,
  computeApprovalSubjectHash,
  isAgentSessionOriginRow,
  previewApprovalRevocation,
} from '../dispatch-approval-authority.js';
import { getSecret } from '../vault.js';
import { clearHeavyOp, setHeavyOp, updateHeavyOpLabel } from '../heavy-op-breadcrumb.js';
import { runGitInWorker } from '../git-executor.js';
import { evaluateBlockedRowCancellation } from '../quarantined-row-recovery.js';
import { createJsonRouteCache, registerJsonRouteCacheInvalidator } from '../route-response-cache.js';
import { applyRecoveryRef, inspectRecoveryRef } from '../recovery-ref.js';
import { describeParkedOverlay } from '../stale-overlay-guard.js';
import {
  ACTIVE_RUN_STATUSES,
  executionLaneRefusalMessage,
} from '../queue-live-slot-accounting.js';
import { buildNeedsYouInventory } from '../needs-you.js';
import {
  needsYouBulkConfirmation,
  needsYouConfirmationTier,
  runNeedsYouBulk,
} from '../needs-you-bulk.js';
import { GIT_PUBLISH_MODES, PUBLISH_STATES, publishAndInspectCommit } from '../git-publish-state.js';
import {
  // Same aliases server.js uses (see server.js queue.js import block ~line 1807):
  getById as queueGetById,
  getByPromptNumber as queueGetByPromptNumber,
  updateStatus as queueUpdateStatus,
  setVerdict as queueSetVerdict,
  editPendingPrompt as queueEditPendingPrompt,
  updateContent as queueUpdateContent,
  forceUpdateContent as queueForceUpdateContent,
  archivePrompt as queueArchivePrompt,
  resetToPending as queueResetToPending,
  resetToPendingWithRetry as queueResetWithRetry,
  resetToPendingApproval as queueResetToPendingApproval,
  getRetries as queueGetRetries,
  requeue as legacyQueueRequeueDefault,
  supersedeWithDisposition as queueSupersedeWithDisposition,
  retrySameRowNoWork as queueRetrySameRowNoWork,
  createRetrySuccessor as queueCreateRetrySuccessor,
  settleAutomaticRetryFailure as queueSettleAutomaticRetryFailure,
  approvePrompt as queueApprovePrompt,
  getManualQueuePauseState as queueGetManualPauseState,
  getQueueProjectPauseState as queueGetProjectPauseState,
  recordQueueBypassAudit,
  emitQueueChanged as queueEmitQueueChanged,
  approveAll as queueApproveAll,
  preApproveWaitingDependencyChain as queuePreApproveWaitingDependencyChain,
  getPendingApproval as queueGetPendingApproval,
  prioritize as queuePrioritize,
  enqueue as queueEnqueue,
  assignAndEnqueue as queueAssignAndEnqueue,
  setWaiting as queueSetWaiting,
  releaseFromWaiting as queueReleaseFromWaiting,
  recordDependencyBaselineWait as queueRecordDependencyBaselineWait,
  resetWaitingToPendingApproval as queueResetWaitingToPendingApproval,
  getWaiting as queueGetWaiting,
  // Direct names:
  setQueueMutationListener,
  getQueue, getAll as getQueueAll, getAllHistory as getQueueHistory, getDb, releaseSqliteWorkingMemory,
  resolveVerdict,
  PROMPT_HISTORY_EVIDENCE_COLUMNS,
  clearFailed as clearQueueFailed, clearAllFailed as clearQueueAllFailed,
  hasPending, hasRunning as queueHasRunning,
  getActiveWatchdogs, dismissWatchdog,
  getRecentTerminal, getRecentCompleted,
  getPending as queueGetPending,
  markCancelledByUser, logChatAction,
  unqueuePrompt as queueUnqueuePrompt,
  getActiveCoordinators, getCoordinator,
  getSubtasksByCoordinator as getCoordinatorSubtasks,
  parseDependsOn,
  getQueueEntryDependencies,
  cancelByPromptNumber,
  updatePromptReview, setReviewAck, setReviewSkipped, archiveReviewToMetadata, markReviewRevisionApplied,
  mergeMetadata as queueMergeMetadata,
  setPromptModel,
} from '../queue.js';
import {
  MODEL_COLUMN_SOURCE_KEY,
  modelColumnSourceRecord,
  operatorModelColumn,
} from '../model-column-authority.js';
import { MODEL_REGISTRY } from '../model-registry.js';
import { planLiveOperatorCancellation } from '../operator-cancellation-ownership.js';
import { createQueueHeartbeatMetadata } from '../heartbeat-watchdog.js';
import {
  getQaBatchResults, getQaEnabledDate,
} from '../qa.js';
import { chatOnce } from '../chat.js';
import { getAgentWorkService } from '../agent-work-service.js';
import { fireEvent } from '../journey.js';
import { clearRememberedDestructiveOpDenials, listPendingDestructiveOps, listRememberedDestructiveOpDenials, respondToDestructiveOp } from '../destructive-op-gate.js';
import { logMcpOp } from '../logger.js';
import { releaseLock } from '../spawn-lock.js';
import { orbitDir } from '../paths.js';
import {
  attachLatestVerdictCorrections,
  getVerdictRecantMetrics,
} from '../verdict-recant-metrics.js';
import { collectShippingDivergence, derivePipelineHealth } from '../ship-divergence.js';
import { getSivantsModel, loadConfig, getReviewTimeoutConfig } from '../config.js';
import {
  promptReviewTierForComplexity,
  recordPromptReviewAudit,
  resolveFreshPromptEditReviewPlan,
  resolvePromptReviewPolicy,
  resolveRetryReviewDispatch,
  scheduleFreshPromptEditReview,
  scheduleQueuedPromptReview,
} from '../prompt-review-flow.js';
import { applyReviewPatches, normalizeReviewPatches } from '../prompt-review-patches.js';
import { normalizeReviewerRewrite, parseStoredReviewPayload, promptContentHash, reviewCarryForwardDecision } from '../prompt-review-revision.js';
import { stripLeadingAuditAttributionComment as stripSharedAuditAttributionComment } from '../audit-attribution.js';
import { mergeReviewDecision, normalizeReviewDecisionPayload, selectedReviewPatches } from '../apollo-review-decisions.js';
import { buildResult, writeResultFileAtomic } from '../run-result.js';
import { handleCommitQuarantineRecovery } from '../commit-quarantine-recovery.js';
import { liveRunOwnershipForQuarantine } from '../protected-run.js';
import { isAuditPromptRequiringArtifact, resolveQueueFinalizationEvidence, reconcileExposedStatusTriple } from '../queue-finalization.js';
import { classifyProject as classifyCompletedProject } from '../completion-classifier.js';
import { getCompletionArchivePath } from '../completion-log.js';
import {
  buildProjectionNoteLookup,
  getCompletionArchiveNotesMap,
  isPlaceholderCompletionNote,
  isTitleEquivalentCompletionNote,
  canonicalManualTerminalHeadline,
  normalizeCompletionBaseNumber,
  normalizeCompletionNumber,
  realCompletionNote,
  resolveCompletionSummary,
} from '../completion-summary-resolver.js';
// #4681 IO Governor Phase 4A — MEASUREMENT ONLY. Records cache-hit vs cache-miss
// diagnostics for the /queue/all hot path; governs nothing (never touches ioGovernor).
import { queueAllDiagnostics } from '../queue-all-diagnostics.js';
import { resolveEventLoopGuardrailConfig, updateRequestInterval } from '../event-loop-guardrail.js';
import { snapshotActiveProcessesForQueueAll } from '../queue-all-active-process-snapshot.js';
import { buildQueueAllOffThread, canonicalQueueAllRequestKey } from '../queue-all-build-worker-client.js';
import { BoundedTtlCache } from '../bounded-ttl-cache.js';
import { ByteBudgetLruCache } from '../byte-budget-lru.js';
import { createQueueDataRevisionCache } from '../queue-data-revision-cache.js';
import { completionReportIntegrity } from '../completion-report-integrity.js';
import { isPipelineItemDismissed } from '../pipeline-dismissal.js';
import { applyQueuePositionContract } from '../queue-position-contract.js';
import { createQueueAllRowBuildToken, isSettledQueueRowStatus } from '../queue-all-builder.js';
import { describeApprovalDecision, resolveApprovalPolicy } from '../approval-actor-policy.js';
import {
  decideDependencyLaunch,
  resolveDependencySatisfaction,
} from '../dependency-satisfaction.js';
import {
  RETRY_CLASSIFICATIONS,
  RETRY_RESPONSE_CODES,
  classifyRetryIdentityAsync,
  decideRetryRoute,
  evaluateSameRowRetrySafety,
  executeRetryRouteDecision,
  normalizeSameRowRetryIdentity,
} from '../retry-identity.js';
import { runAutoRelaunchRecoveryCycle } from '../auto-relaunch-recovery.js';
import {
  dependencyBaselineBlockerFromRow,
  dependencyBaselineWaitUserMessage,
  isDependencyBaselineWaitRow,
} from '../dependency-baseline-wait.js';

const { evaluatePipelineAction } = pipelineActionPolicy;
const DEPENDS_ON_TOKEN_RE = /^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?(\d+[a-z]*)(?:\s+\([^)]*\))?$/i;
const COMPLEXITY_TAG_RE = /^complexity\s*:\s*(\w+)/i;
const STANDALONE_DEPENDS_ON_RE = /^\s*depends_on\s*:/i;
const QUEUE_ERROR_CODE = 'queue_limit_exceeded';
const QUEUE_ERROR_MESSAGE = 'Queue limit reached. Please wait a moment before trying again.';
const COMPLETION_LEDGER_CLASSIFIER_TTL_MS = 300_000; // 5 min — badges change rarely; classify runs in the background
const COMPLETION_LEDGER_MAX_HISTORY_DAYS = 30; // bound the git/DB scan to recent prompts (hot path)
const COMPLETION_LEDGER_MAX_COMMITS = 400;
const _completionLedgerClassifierCache = new Map();
const _completionLedgerRefreshQueue = new Set();
let _completionLedgerRefreshRunning = false;
let _completionLedgerRefreshConfig = null;
let _completionLedgerIoGovernor = null;
let _completionLedgerClassifier = classifyCompletedProject;

// ── #3507: GET /queue/all snapshot cache + single-flight ──────────────────────────────
// The dashboard's 5s poll rebuilds the whole board (22 projects x 200 items x 7
// days). Queue-INDEPENDENT background ticks (setup-checklist, diagnostics tunnel
// pings, every MCP tools/call) re-trigger that rebuild every 30-60s even while the
// queue is idle, causing ~700ms renderer freezes (181 [queue/all] SLOW hits in one
// log window). This cache absorbs those bursts: identical params within the TTL
// return the last built payload; concurrent misses share a single in-flight build.
// Correctness comes from setQueueMutationListener (queue.js) firing invalidate()
// on EVERY real mutation, so a hit can never serve post-mutation stale data.
// One dashboard/PWA polling generation. Real queue mutations synchronously
// invalidate this cache, so a longer quiet-period TTL avoids rebuilding an
// identical multi-project payload on every 5s client poll without hiding writes.
export const QUEUE_ALL_TTL_MS = 15_000;
const QUEUE_ALL_ROW_ITEM_CACHE_MAX = 5000;
export const QUEUE_ALL_RESPONSE_CACHE_BYTES = 8 * 1024 * 1024;
export const QUEUE_ALL_ROW_ITEM_CACHE_BYTES = 4 * 1024 * 1024;
// #4718 — Readiness-scoped completion-log overlay skip. History is withheld only
// while the completion-log read/parse has NOT yet completed successfully for this
// process ("not ready"), and only until a SHORT hard cap elapses. After the cap,
// /queue/all stops taking the cheap skip and attempts the real overlay so recent
// history can never be withheld for a multi-minute wall clock. Readiness is
// completion-log specific — it is not coupled to the projection cache (#4699).
export const QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS = 25 * 1000;
const QUEUE_ALL_STARTED_AT = Date.now();
// Flipped true the first time the completion-log overlay read/parse completes
// successfully this process — even with ZERO rows. A throw leaves it false.
let _queueAllCompletionLogOverlayReady = false;
export function isQueueAllCompletionLogOverlayReady() {
  return _queueAllCompletionLogOverlayReady;
}
export function markQueueAllCompletionLogOverlayReady() {
  _queueAllCompletionLogOverlayReady = true;
}
// Test-only: reset process readiness so unit tests don't leak state across cases.
export function _resetQueueAllCompletionLogOverlayReadyForTests() {
  _queueAllCompletionLogOverlayReady = false;
}
const _queueAllLastGood = new ByteBudgetLruCache({ maxBytes: QUEUE_ALL_RESPONSE_CACHE_BYTES, maxEntries: 8 });
// The production /queue/all worker already serializes off-thread. This cache is
// generation-fenced so a pre-mutation build may complete but can never republish
// over the cache invalidation caused by that mutation.
const _queueAllResponseCache = new BoundedTtlCache({ maxEntries: 8, maxBytes: QUEUE_ALL_RESPONSE_CACHE_BYTES });
const _queueAllRevisionCache = createQueueDataRevisionCache({ maxEntries: 8, maxBytes: QUEUE_ALL_RESPONSE_CACHE_BYTES });
let _queueDataVersion = 0;
const _queueAllRowItemCache = new ByteBudgetLruCache({ maxBytes: QUEUE_ALL_ROW_ITEM_CACHE_BYTES, maxEntries: QUEUE_ALL_ROW_ITEM_CACHE_MAX });
let _queueAllActiveRowsCache = null;
let _lastQueueAllCompletionLogSkipLogMs = 0;
function invalidateQueueAllRowCaches() {
  _queueAllRowItemCache.clear();
  _queueAllActiveRowsCache = null;
}
// Mutation listener for the /status semantic revision: every queue data
// mutation (row writes via setQueueMutationListener AND non-row mutations via
// the #4717 hook) funnels through invalidateQueueAllDataCaches, so this is the
// one choke point the server needs to bump its status revision without
// polling. DI'd, never throws — mirrors the #3507 listener convention.
let _queueDataInvalidationListener = null;
export function setQueueDataInvalidationListener(fn) {
  _queueDataInvalidationListener = typeof fn === 'function' ? fn : null;
}

function invalidateQueueAllDataCaches() {
  if (_queueDataInvalidationListener) {
    try { _queueDataInvalidationListener(); } catch { /* never throw from a mutation path */ }
  }
  _queueDataVersion += 1;
  _queueAllResponseCache.clear();
  _queueAllRevisionCache.clear();
  // Deliberately retain the last complete bytes across a mutation. They are
  // never republished into a fresh cache; they can only be sent with the
  // explicit stale marker if the replacement worker misses its deadline.
  // Clearing this made the documented stale fallback unreachable precisely
  // when a mutation forced a rebuild.
  invalidateQueueAllRowCaches();
  releaseIdleQueueWorkingMemory({ shrinkSqlite: true });
  return _queueDataVersion;
}

// Test-only seam: exercises the same mutation invalidation path that normally
// runs through setQueueMutationListener without opening the process-global DB.
export function _invalidateQueueAllDataCachesForTests() {
  return invalidateQueueAllDataCaches();
}

// The worker owns the canonical /queue/all JSON bytes. Register its existing
// serialized-response cache with the shared JSON-route broadcast seam so every
// queue/deploy publication evicts it before the next dashboard poll.
registerJsonRouteCacheInvalidator('queue-all', invalidateQueueAllDataCaches);

export function getQueueDataVersion() {
  return _queueDataVersion;
}
export function releaseIdleQueueWorkingMemory({ now = Date.now(), shrinkSqlite = true } = {}) {
  for (const [rowId, cached] of [..._queueAllRowItemCache.entries()]) {
    if (isSettledQueueRowStatus(cached?.item?.status)) _queueAllRowItemCache.delete(rowId);
  }
  if (shrinkSqlite) {
    try { releaseSqliteWorkingMemory(); } catch { /* optional native shrink */ }
  }
  return {
    rowItemCache: _queueAllRowItemCache.size,
  };
}
export function _getQueueAllCachedRowItem(rowId, token) {
  const cached = _queueAllRowItemCache.get(Number(rowId));
  return cached?.token === token ? { ...cached.item } : null;
}
export function _setQueueAllCachedRowItem(rowId, token, item) {
  const key = Number(rowId);
  if (!_queueAllRowItemCache.has(key) && _queueAllRowItemCache.size >= QUEUE_ALL_ROW_ITEM_CACHE_MAX) {
    _queueAllRowItemCache.delete(_queueAllRowItemCache.keys().next().value);
  }
  _queueAllRowItemCache.set(key, { token, item: { ...item } });
}
export function _resetQueueAllRowItemCacheForTests() {
  _queueAllRowItemCache.clear();
}

export function createQueueAllRowItemCacheToken(row, {
  session = null,
  blastRadiusDeferral = null,
  projectName = '',
  now = Date.now(),
} = {}) {
  const base = row?.__queueAllBuildToken || createQueueAllRowBuildToken(row);
  const sessionToken = session
    ? [
        session.sessionId || '', session.pid ?? '', session.exitCode ?? '',
        session.startTime || '', session.lastActivityTime || '', session.runner || '',
        session.source || '', session._silentAlerted ? 1 : 0,
        session._heartbeat?.lastBeatMs || '', session._costInputTokens || 0,
        session._costOutputTokens || 0, Math.floor(Number(now) / 1000),
      ].join(':')
    : 'none';
  return [
    base,
    projectName,
    sessionToken,
    blastRadiusDeferral ? JSON.stringify(blastRadiusDeferral) : 'none',
    row?.sandbox_session_id || 'none',
  ].join('\u001e');
}
export const QUEUE_ALL_PHASE_SLICE_MS = Math.max(5, Math.floor(resolveEventLoopGuardrailConfig().budgetMs / 2));
export function createQueueAllPhaseSlice(now = () => performance.now()) {
  return { now, startedAt: now(), maxBlockMs: 0, yields: 0 };
}
export async function _yieldQueueAllPhaseIfNeeded(slice, force = false, yieldNow = () => new Promise(resolve => setImmediate(resolve))) {
  const current = slice.now ? slice.now() : performance.now();
  const blockMs = Math.max(0, current - slice.startedAt);
  slice.maxBlockMs = Math.max(slice.maxBlockMs || 0, blockMs);
  if (!force && blockMs < QUEUE_ALL_PHASE_SLICE_MS) return false;
  if (blockMs <= 0 && !force) return false;
  await yieldNow();
  slice.yields = (slice.yields || 0) + 1;
  slice.startedAt = slice.now ? slice.now() : performance.now();
  return true;
}
function _resetQueueAllPhaseSlice(slice) {
  slice.startedAt = slice.now ? slice.now() : performance.now();
}
function _finishQueueAllPhaseSlice(slice) {
  const current = slice.now ? slice.now() : performance.now();
  slice.maxBlockMs = Math.max(slice.maxBlockMs || 0, Math.max(0, current - slice.startedAt));
  return { maxBlockMs: Math.round(slice.maxBlockMs), yields: slice.yields || 0 };
}

export function selectQueueAllCompletionOverlayProjects({ projects, showAll, items, activeCodeProcesses }) {
  if (showAll) return Object.entries(projects || {});
  const relevant = new Set();
  for (const item of items || []) {
    if (['pending_confirmation', 'pending_review', 'pending_approval', 'pending', 'queued', 'retrying', 'launching', 'running', 'awaiting_input', 'stuck', 'waiting', 'suspended', 'coordinating'].includes(item?.status)) {
      relevant.add(item.project);
    }
  }
  for (const [, process] of activeCodeProcesses || []) {
    if (process?.slug && process.pid !== null && process.exitCode === null) relevant.add(process.slug);
  }
  return [...relevant].map(slug => [slug, projects?.[slug]]).filter(([, project]) => project);
}

const QUEUE_ALL_PROJECTION_LIST_STATUSES = new Set(['completed', 'superseded']);

/**
 * Ensure recent terminal projection entries are represented in the global feed.
 * This is cache-only data supplied by the caller; it never performs projection
 * builds or filesystem work and remains bounded by each project's projection
 * window plus the route's existing day/limit filters.
 */
function _queueAllIsDateOnlyTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
}

function _queueAllIsValidTimestamp(value) {
  return value != null && String(value).trim() !== '' && Number.isFinite(queueTimestampMs(value));
}

function _queueAllPreferredTimestamp(values) {
  const candidates = (values || []).filter(_queueAllIsValidTimestamp);
  return candidates.find(value => !_queueAllIsDateOnlyTimestamp(value)) || candidates[0] || null;
}

export function resolveQueueAllHistoryTimestamps(entry = null, row = null) {
  return {
    startedAt: _queueAllPreferredTimestamp([
      row?.started_at,
      row?.startedAt,
      entry?.startedAt,
      entry?.started_at,
    ]),
    completedAt: _queueAllPreferredTimestamp([
      row?.completed_at,
      row?.completedAt,
      entry?.completedAt,
      entry?.completed_at,
      entry?.timestamp,
      entry?.date,
    ]),
  };
}

export function mergeQueueAllProjectionTerminals({
  items,
  projects,
  projectionEntriesByProject,
  cutoff = 0,
  showAll = false,
  queueRowsById = null,
  queueRowsByPrompt = null,
  queueRowsByPromptNumber = null,
}) {
  const target = Array.isArray(items) ? items : [];
  const byKey = new Map();
  for (const item of target) {
    if (item?.project == null || item?.promptNumber == null) continue;
    byKey.set(`${item.project}:${String(item.promptNumber).trim().toLowerCase()}`, item);
  }

  for (const [slug, entries] of projectionEntriesByProject || []) {
    const project = projects?.[slug];
    if (!project) continue;
    for (const entry of Array.isArray(entries) ? entries : []) {
      const status = String(entry?.status || '').toLowerCase();
      if (!QUEUE_ALL_PROJECTION_LIST_STATUSES.has(status) || entry?.number == null) continue;
      const matchedRow = entry?.queueRowId != null
        ? queueRowsById?.get(Number(entry.queueRowId)) || null
        : queueRowsByPrompt?.get(`${slug}:${_normalizePromptNum(String(entry.number))}`)
          || queueRowsByPromptNumber?.get(`${slug}:${_normalizePromptNum(String(entry.number))}`)?.[0]
          || null;
      const { startedAt, completedAt } = resolveQueueAllHistoryTimestamps(entry, matchedRow);
      const time = completedAt || entry.createdAt || null;
      const timeMs = time ? new Date(time).getTime() : 0;
      if (!showAll && timeMs > 0 && timeMs < cutoff) continue;
      const key = `${slug}:${String(entry.number).trim().toLowerCase()}`;
      const existing = byKey.get(key);
      if (existing) {
        if (!existing.commit && entry.commit) existing.commit = entry.commit;
        if (time) existing.time = time;
        if (startedAt) existing.startedAt = startedAt;
        if (completedAt) existing.completedAt = completedAt;
        continue;
      }
      const item = {
        id: entry.queueRowId ? `done-${slug}-q${entry.queueRowId}` : `done-${slug}-projection-${entry.number}`,
        project: slug,
        projectName: project.display_name || slug,
        status,
        promptNumber: entry.number,
        promptNumberParsed: true,
        description: entry.description || `Prompt #${entry.number}`,
        content: '',
        contentOmitted: true,
        time,
        startedAt,
        completedAt,
        commit: entry.commit || null,
        notes: entry.notes || entry.displaySummary || null,
        queueRowId: entry.queueRowId || undefined,
        finalState: entry.finalState || null,
        terminalReason: entry.terminalReason || null,
        model: entry.model || null,
        costInputTokens: entry.costInputTokens ?? null,
        costOutputTokens: entry.costOutputTokens ?? null,
        changedFiles: Array.isArray(entry.changedFiles) ? entry.changedFiles : undefined,
        source: 'projection-cache',
      };
      target.push(item);
      byKey.set(key, item);
    }
  }
  return target;
}

const QUEUE_ALL_STATUS_ORDER = { blocked_usage: -1, needs_input: -1, awaiting_input: -1, pending_approval: 0, running: 1, launching: 1, finalizing: 1, retrying: 1, executing: 1, coordinating: 1, stuck: 2, pending: 3, queued: 3, suspended: 3, pending_gate1: 3, approved_gate1: 3, pending_gate2: 3, pending_gate2_with_failures: 3, completed: 4, merged: 4, failed: 4, superseded: 4, replaced: 4, cancelled: 6 };
const QUEUE_ALL_TERMINAL_STATUSES = new Set(['completed', 'merged', 'failed', 'superseded', 'replaced', 'cancelled']);

function queueRowIdForDisplay(item) {
  const id = Number(item?.queueRowId);
  return Number.isFinite(id) && id > 0 ? id : null;
}

function promptNumberForDisplay(item) {
  const number = parseInt(String(item?.promptNumber ?? ''), 10);
  return Number.isFinite(number) ? number : null;
}

// Queue row IDs are the only global chronology. Completion-log-only prompts do
// not have one, so anchor them between their immediate numbered neighbours in
// their own project; prompt numbers are never compared across projects.
export function applyQueueRowDisplayOrder(items) {
  const byProject = new Map();
  for (const item of items || []) {
    const project = String(item?.project || '');
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(item);
  }
  for (const projectItems of byProject.values()) {
    const anchored = projectItems.map(item => ({ item, id: queueRowIdForDisplay(item), prompt: promptNumberForDisplay(item) }))
      .filter(entry => entry.id != null && entry.prompt != null);
    for (const item of projectItems) {
      const id = queueRowIdForDisplay(item);
      if (id != null) { item.__qo = id; continue; }
      const prompt = promptNumberForDisplay(item);
      if (prompt == null) { item.__qo = null; continue; }
      const lower = anchored.filter(entry => entry.prompt < prompt).sort((a, b) => b.prompt - a.prompt)[0];
      const upper = anchored.filter(entry => entry.prompt > prompt).sort((a, b) => a.prompt - b.prompt)[0];
      item.__qo = lower && upper ? (lower.id + upper.id) / 2 : lower ? lower.id + 0.5 : upper ? upper.id - 0.5 : null;
    }
  }
  return items;
}

export function compareQueueAllItemsForDisplay(a, b) {
  const aTerminal = QUEUE_ALL_TERMINAL_STATUSES.has(String(a?.status || '').toLowerCase());
  const bTerminal = QUEUE_ALL_TERMINAL_STATUSES.has(String(b?.status || '').toLowerCase());
  if (aTerminal && bTerminal && a.__qo != null && b.__qo != null && a.__qo !== b.__qo) return b.__qo - a.__qo;
  const statusDiff = (QUEUE_ALL_STATUS_ORDER[a.status] ?? 9) - (QUEUE_ALL_STATUS_ORDER[b.status] ?? 9);
  if (statusDiff !== 0) return statusDiff;
  if (a.__st !== b.__st) return b.__st - a.__st;
  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

// Review actions are safe until a prompt has launched or reached a final state.
// Keep this shared by both review endpoints so dependency-chained prompts can be
// reviewed while they are queued or waiting behind an earlier prompt.
const REVIEW_PRE_RUN_STATUSES = new Set([
  'pending_approval', 'pending_review', 'pending', 'queued', 'waiting',
  'staged', 'staged-approved', 'pending_confirmation', 'suspended',
]);

function canApplyReviewToStatus(status) {
  return REVIEW_PRE_RUN_STATUSES.has(String(status || '').toLowerCase());
}
export function shouldSkipQueueAllCompletionLogOverlay({
  activeOnly = false,
  now = Date.now(),
  startedAt = QUEUE_ALL_STARTED_AT,
  ready = _queueAllCompletionLogOverlayReady,
  capMs = QUEUE_ALL_COMPLETION_LOG_READINESS_CAP_MS,
} = {}) {
  // activeOnly views exclude history by design — never a "warming" state.
  if (activeOnly) return false;
  // Ready = the completion-log parse has completed at least once this process
  // (even with zero rows). Once ready, always include history.
  if (ready) return false;
  // Not ready: skip the cold parse only until the short hard cap elapses. After
  // the cap, STOP skipping and let /queue/all attempt the real overlay path.
  // The cap does NOT fake readiness — the attempt still has to succeed.
  return (now - startedAt) < capMs;
}

function _parseQueueJsonObject(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function _resolveQueueAllFinalization(row, { status = null, evidenceSource = 'queue-row', liveProcess = null, rawEvidence = {} } = {}) {
  return resolveQueueFinalizationEvidence({
    row,
    status: status || row?.status || null,
    terminalReason: _parseQueueJsonObject(row?.terminal_reason),
    commit: row?.commit_verified_hash || row?.reported_commit_hash || null,
    expectedOutcome: row?.expected_outcome || null,
    hasImplementationCommit: !!row?.commit_verified_hash,
    hasVerifiedOwnedTaskCommit: row?.has_verified_owned_task_commit === true
      || Number(row?.has_verified_owned_task_commit) === 1,
    evidenceSource,
    liveProcess,
    rawEvidence: {
      queueRowId: row?.id ?? null,
      status: row?.status ?? null,
      reportSeenAt: row?.report_seen_at ?? null,
      reportStatus: row?.report_status ?? null,
      launchState: row?.launch_state ?? null,
      ...rawEvidence,
    },
    report: {
      seenAt: row?.report_seen_at || null,
      status: row?.report_status || null,
      summary: row?.report_summary || null,
      reportedCommit: row?.reported_commit_hash || null,
      verifiedCommit: row?.commit_verified_hash || null,
    },
    source: 'queue-all',
  });
}

export function _applyQueueAllFinalization(item, finalization) {
  return applyQueueAllFinalizationPresentation(item, finalization);
}

export function isLiveQueueSessionEntry(entry) {
  return !!entry?.queueRowId && entry.pid !== null && entry.pid !== undefined && entry.exitCode === null;
}

// #5098 — A cache-only projection miss schedules its rebuild asynchronously.
// Preserve the distinction between that temporary warmup state and a loaded
// projection that legitimately has no entry for a prompt. Array support keeps
// injected legacy readers compatible while the server reader migrates to the
// explicit snapshot shape.
export function normalizeQueueAllProjectionSnapshot(value) {
  if (Array.isArray(value)) return { availability: 'loaded', entries: value };
  const availability = ['loaded', 'warming', 'unavailable'].includes(value?.availability)
    ? value.availability
    : 'unavailable';
  return { availability, entries: Array.isArray(value?.entries) ? value.entries : [] };
}

function _storedTerminalReason(row) {
  return _parseQueueJsonObject(row?.terminal_reason || row?.terminalReason);
}

function _isPositiveStoredFailure(row, item) {
  const status = String(row?.status || '').toLowerCase();
  const reason = _storedTerminalReason(row);
  const state = String(reason?.state || reason?.finalState || '').toUpperCase();
  return ['failed', 'launch_failed', 'failed_setup', 'guard_dead', 'partial', 'cancelled', 'orphaned', 'detachment_failed'].includes(status)
    || ['FAILED', 'PARTIAL', 'WORK_NOT_COMMITTED', 'LAUNCH_NOT_ACCEPTED', 'CANCELLED'].includes(state)
    || item?.completionVerdict === 'ghost';
}

// Only suppress the transient presentation demotion caused by a missing/stale
// cache. Once the cache is loaded this intentionally does nothing, so the
// existing authoritative verdict flow (including real demotions) takes over.
export function holdPersistedVerdictWhileProjectionWarming(item, row, availability) {
  if (!item || !row || availability === 'loaded' || _isPositiveStoredFailure(row, item)) return false;
  const storedReason = _storedTerminalReason(row);
  const storedStatus = String(row.status || '').toLowerCase();
  const storedState = String(storedReason?.state || storedReason?.finalState || '').toUpperCase();
  if (['VERIFICATION_UNREPORTED', 'VERIFICATION_FAILED'].includes(storedState)) return false;
  const storedShipped = storedStatus === 'completed' || ['SHIPPED', 'COMPLETED'].includes(storedState);
  if (!storedShipped) return false;

  item.status = 'completed';
  item.finalState = 'SHIPPED';
  item.terminalReason = ['SHIPPED', 'COMPLETED'].includes(storedState)
    ? storedReason
    : {
        state: 'SHIPPED',
        headline: 'Completed — verification warming',
        evidence: { source: 'queue-row', projectionAvailability: availability },
        provisional: true,
      };
  return true;
}
function _queueAllPhaseSummary(ms) {
  return [
    `prelude=${ms.prelude || 0}ms`,
    `dbQuery=${ms.dbQuery || 0}ms`,
    `rowParsing=${ms.rowParsing || 0}ms`,
    `projectionCacheRead=${ms.projectionCacheRead || 0}ms`,
    `projectionIndex=${ms.projectionIndex || 0}ms`,
    `projectionApply=${ms.projectionApply || 0}ms`,
    `historyNoteNormalization=${ms.historyNoteNormalization || 0}ms`,
    `qaSnapshot=${ms.qaSnapshot || 0}ms`,
    `payloadSanitize=${ms.payloadSanitize || 0}ms`,
    `responseCounters=${ms.responseCounters || 0}ms`,
    `workerInputTransfer=${ms.workerInputTransfer || 0}ms`,
    `workerSerialization=${ms.workerSerialization || ms.serialization || 0}ms`,
    `mainReceiptAndSend=${ms.mainReceiptAndSend || 0}ms`,
    `total=${ms.total || 0}ms`,
  ].join(' ');
}
export function sanitizeQueueAllPayloadItems(items) {
  if (!Array.isArray(items)) return items;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const promptBacked = item.queueRowId != null
      || String(item.id || '').startsWith('queued-')
      || String(item.id || '').startsWith('done-');
    if (!promptBacked || !Object.prototype.hasOwnProperty.call(item, 'content')) continue;
    item.content = '';
    item.contentOmitted = true;
  }
  return items;
}
function _sendQueueAllPayload(res, payload, deltaEntryCount = 0, verdictIntegrityCount = 0) {
  const { items, totalCount, capped, limit, activeOnly, historyWarming } = payload;
  let verdictRecantMetrics = null;
  try {
    attachLatestVerdictCorrections(items, getDb());
    verdictRecantMetrics = getVerdictRecantMetrics(getDb());
  } catch { /* observability enrichment must never break the queue feed */ }
  res.set('X-Queue-Limit', String(Number.isFinite(limit) && limit > 0 ? limit : 0));
  res.set('X-Queue-Limit-Hit', capped ? '1' : '0');
  const stringifyStarted = Date.now();
  const body = JSON.stringify({
    items,
    capped,
    limit: capped ? limit : null,
    total: totalCount,
    activeOnly,
    deltaEntryCount,
    ...(verdictRecantMetrics ? { verdictRecantMetrics } : {}),
    ...(verdictIntegrityCount > 0 ? { verdictIntegrityCount } : {}),
    // #4718 — the only additive field: present (true) ONLY while the boot
    // completion-log overlay is skipped/not-ready. Omitted once history is included.
    ...(historyWarming ? { historyWarming: true } : {}),
  });
  const stringifyMs = Date.now() - stringifyStarted;
  if (payload.phaseTimings) {
    payload.phaseTimings.serialization = stringifyMs;
    payload.phaseTimings.maxMainThreadBlock = Math.max(payload.phaseTimings.maxMainThreadBlock || 0, stringifyMs);
    payload.phaseTimings.total = Math.max(payload.phaseTimings.total || 0, (payload.phaseTimings.build || 0) + stringifyMs);
    res.set('X-Queue-All-Phase-Timings', _queueAllPhaseSummary(payload.phaseTimings));
  }
  if (stringifyMs > 50) {
    log(`[queue/all] JSON serialization ${stringifyMs}ms items=${Array.isArray(items) ? items.length : 0}`);
  }
  if (payload.phaseTimings && (payload.phaseTimings.total > 250 || stringifyMs > 50)) {
    log(`[queue/all] phase-breakdown ${_queueAllPhaseSummary(payload.phaseTimings)} items=${Array.isArray(items) ? items.length : 0}`);
  }
  res.type('application/json; charset=utf-8').send(body);
}

function _countOrbitReferenceDeltaEntries(config) {
  const project = config?.projects?.orbit;
  if (!project?.path) return 0;
  const deltaPath = join(
    project.path,
    ...resolveReferenceDeltaPath(project.slug || 'orbit', project.context_dir || 'context').split('/'),
  );
  try {
    const raw = readFileSync(deltaPath, 'utf8');
    const lines = raw.split(/\r?\n/);
    let inPendingEntries = false;
    let count = 0;
    for (const line of lines) {
      const trimmed = String(line || '').trim();
      if (!inPendingEntries) {
        if (trimmed === '## Pending entries') inPendingEntries = true;
        continue;
      }
      if (/^##\s+/.test(trimmed)) break;
      if (/^###\s+/.test(trimmed)) count++;
    }
    return count;
  } catch {
    return 0;
  }
}
// #4756 — read the latest verdict-integrity scan count (from the nightly scheduler).
// Returns the total disagreement count (false-fails + ghosts), or 0 if no scan yet.
function _readVerdictIntegrityCount() {
  const statusPath = join(homedir(), '.orbit', 'verdict-integrity-status.json');
  try {
    const s = JSON.parse(readFileSync(statusPath, 'utf8'));
    return typeof s.totalDisagreements === 'number' ? s.totalDisagreements : 0;
  } catch {
    return 0;
  }
}

// DI registration at module init: queue.js fires this on every mutation. The cache
// stays here; queue.js never imports it (one-way import preserved, no cycle).
setQueueMutationListener(invalidateQueueAllDataCaches);
const _queueIdleMemoryTimer = setInterval(() => {
  releaseIdleQueueWorkingMemory({ shrinkSqlite: true });
}, 30_000);
_queueIdleMemoryTimer.unref?.();

function queueError(extra = {}) {
  return { ...extra, error: QUEUE_ERROR_CODE, message: QUEUE_ERROR_MESSAGE };
}

function queueTechnicalErrorText(error) {
  if (error instanceof Error) return String(error.message || error.name || 'Unknown error');
  if (typeof error === 'string') return error;
  return 'Unknown error';
}

function _normalizeCompletionLedgerVerdict(classification) {
  const value = String(classification || '').trim().toUpperCase();
  if (value === 'SHIPPED') return 'shipped';
  if (value === 'LOG-GAP') return 'log-gap';
  if (value === 'GHOST') return 'ghost';
  return null;
}

function _normalizeCompletionLedgerEvidenceCategory(category) {
  const value = String(category || '').trim().toLowerCase();
  if (value.startsWith('ambiguous')) return 'ambiguous';
  if (value.startsWith('log-only')) return 'log-only';
  return 'no-commit';
}

function _buildCompletionLedgerClassifierMap(result) {
  const byRowId = new Map();
  const byPromptNumber = new Map();
  for (const list of [result?.shipped || [], result?.logGap || [], result?.ghost || []]) {
    for (const item of list) {
      const verdict = _normalizeCompletionLedgerVerdict(item.classification);
      if (!verdict) continue;
      const normalized = {
        completionVerdict: verdict,
        completionEvidenceCategory: verdict === 'ghost'
          ? _normalizeCompletionLedgerEvidenceCategory(item.evidenceCategory)
          : null,
        completionEvidence: item.evidence || null,
        completionClassifierSource: item.source || null,
      };
      if (item.queueRowId != null) byRowId.set(Number(item.queueRowId), normalized);
      if (item.promptNumber != null) byPromptNumber.set(String(item.promptNumber).trim().toLowerCase(), normalized);
    }
  }
  return { byRowId, byPromptNumber };
}

const _EMPTY_LEDGER_MAP = { byRowId: new Map(), byPromptNumber: new Map() };

// Background, serialized refresh of the ledger classifier cache. The classifier does a
// per-project git history scan + DB read that can take tens of seconds across all projects;
// running it inside the queue/all request would block the Node event loop and freeze the UI
// (regression that shipped with the git-aware ledger badges). Instead we process one project
// at a time off the request path, with a small yield between each so the loop stays responsive.
async function _runCompletionLedgerRefresh() {
  const slug = _completionLedgerRefreshQueue.values().next().value;
  if (slug === undefined) { _completionLedgerRefreshRunning = false; return; }
  _completionLedgerRefreshQueue.delete(slug);
  const classify = () => {
    const result = _completionLedgerClassifier(slug, {
      config: _completionLedgerRefreshConfig || undefined,
      maxHistoryDays: COMPLETION_LEDGER_MAX_HISTORY_DAYS,
      maxCommits: COMPLETION_LEDGER_MAX_COMMITS,
    });
    _completionLedgerClassifierCache.set(slug, {
      state: 'warm',
      at: Date.now(),
      map: _buildCompletionLedgerClassifierMap(result),
    });
  };
  try {
    if (_completionLedgerIoGovernor) {
      await _completionLedgerIoGovernor.run('completionLedger.refresh', classify, {
        coalesce: true,
        priority: 5,
      });
    } else {
      classify();
    }
  } catch (err) {
    log(`[queue/all] background ledger classify failed for ${slug}: ${err?.message || err}`);
    // A failure is not an empty, valid classification. Mark it separately so the
    // next request retries instead of treating a poisoned empty map as warm for TTL.
    _completionLedgerClassifierCache.set(slug, {
      state: 'failed',
      failedAt: Date.now(),
      error: String(err?.message || err),
    });
  }
  if (_completionLedgerRefreshQueue.size > 0) {
    setTimeout(_runCompletionLedgerRefresh, 250);
  } else {
    _completionLedgerRefreshRunning = false;
  }
}

function _scheduleCompletionLedgerRefresh(slug, config) {
  _completionLedgerRefreshQueue.add(slug);
  if (config) _completionLedgerRefreshConfig = config;
  if (_completionLedgerRefreshRunning) return;
  _completionLedgerRefreshRunning = true;
  setTimeout(_runCompletionLedgerRefresh, 0);
}

export function _getCompletionLedgerClassifierMap(slug, config) {
  const now = Date.now();
  const cached = _completionLedgerClassifierCache.get(slug);
  if (cached?.state === 'warm' && now - cached.at < COMPLETION_LEDGER_CLASSIFIER_TTL_MS) {
    return { state: 'warm', map: cached.map };
  }
  // Stale or cold: never classify synchronously here — it would block the event loop.
  // Kick a throttled background refresh and explicitly withhold a verdict meanwhile.
  _scheduleCompletionLedgerRefresh(slug, config);
  return { state: cached?.state === 'failed' ? 'failed' : 'cold', map: null };
}

export function _completionLedgerVerdictForRow(row, promptNumber, config) {
  if (!row?.project || row.status !== 'completed') {
    return { verdict: null, undetermined: false, reason: null };
  }
  const ledger = _getCompletionLedgerClassifierMap(row.project, config);
  if (ledger.state !== 'warm') {
    return { verdict: null, undetermined: true, reason: ledger.state };
  }
  const verdict = ledger.map.byRowId.get(Number(row.id))
    || ledger.map.byPromptNumber.get(String(promptNumber || '').trim().toLowerCase())
    || null;
  return { verdict, undetermined: false, reason: null };
}

export function _completionLedgerCardFields(ledgerVerdict) {
  if (ledgerVerdict?.undetermined) {
    return {
      completionVerdictUndetermined: true,
      completionVerdictUndeterminedReason: ledgerVerdict.reason,
    };
  }
  return ledgerVerdict?.verdict || {};
}

export function _resetCompletionLedgerClassifierForTests({ classify = classifyCompletedProject } = {}) {
  _completionLedgerClassifierCache.clear();
  _completionLedgerRefreshQueue.clear();
  _completionLedgerRefreshRunning = false;
  _completionLedgerRefreshConfig = null;
  _completionLedgerClassifier = classify;
}

export function _completionLedgerClassifierCacheEntryForTests(slug) {
  return _completionLedgerClassifierCache.get(slug) || null;
}

function writeQueueRouteResultFileObserveOnly({ slug, entry, projectRoot, parsePromptNumber, label }) {
  try {
    if (!entry?.id || !projectRoot) return null;
    const finalPath = join(projectRoot, '.orbit', 'runs', `${entry.id}.result.json`);
    if (fsExistsSync(finalPath)) return finalPath;
    const question = entry.needs_input_question || null;
    const answer = entry.needs_input_answer || null;
    const resultObj = buildResult({
      queueRowId: entry.id,
      promptNumber: entry.prompt_number || (typeof parsePromptNumber === 'function' ? parsePromptNumber(entry.content) : null) || null,
      exitCode: null,
      signal: null,
      headBefore: null,
      headAfter: null,
      commits: [],
      expectsCommit: isAuditPromptRequiringArtifact(entry.content || ''),
      needsInput: { pending: !!(question && !answer), question: question || null },
      agentSummary: null,
    });
    return writeResultFileAtomic(entry.id, resultObj, projectRoot);
  } catch (err) {
    log(`[run-result] ${slug}: ${label || 'queue-route'} result-file write failed (non-fatal, observe-only) - ${err?.message || err}`);
    return null;
  }
}

async function _queueRouteFilesForCommit(projectRoot, hash) {
  try {
    const res = await runGitInWorker(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', hash], {
      encoding: 'utf8',
      timeout: 5000,
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    return (res.stdout || '').trim().split(/\r?\n/).map(file => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function _queueRouteCommitsInWindow(projectRoot, startMs, endMs) {
  const start = Number(startMs);
  const end = Number(endMs);
  if (!projectRoot || !Number.isFinite(start) || !Number.isFinite(end)) return [];
  try {
    const res = await runGitInWorker(projectRoot, ['log', '-n200', '--no-merges', '--format=%h%x1f%cI%x1f%B%x1e'], {
      encoding: 'utf8',
      timeout: 8000,
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    if (res.status !== 0 || !res.stdout) return [];
    const commits = [];
    for (const rec of res.stdout.split('\x1e')) {
      const t = rec.replace(/^[\s\r\n]+/, '');
      if (!t.trim()) continue;
      const [hash = '', committedAt = '', message = ''] = t.split('\x1f');
      const committedMs = committedAt ? new Date(committedAt).getTime() : NaN;
      if (!hash.trim() || !Number.isFinite(committedMs) || committedMs < start || committedMs > end) continue;
      commits.push({
        hash: hash.trim(),
        committedAt: committedAt.trim(),
        message: message.trim(),
        files: await _queueRouteFilesForCommit(projectRoot, hash.trim()),
      });
    }
    return commits;
  } catch {
    return [];
  }
}

function _queueRouteIsCompletionLogOnlyFile(file) {
  return String(file || '').includes('COMPLETION_LOG');
}

async function markQueueRouteSupersededIfRealCommit({ slug, entry, projectRoot }) {
  const spawnTime = entry?.started_at ? queueTimestampMs(entry.started_at) : null;
  if (!entry?.id || !Number.isFinite(spawnTime) || !projectRoot) return false;
  try {
    const realCommit = (await _queueRouteCommitsInWindow(projectRoot, spawnTime - 60_000, Date.now()))
      .find(c => c.files?.some(f => !_queueRouteIsCompletionLogOnlyFile(f)));
    if (!realCommit?.hash) return false;
    const live = queueGetById(entry.id);
    if (!live || !['pending', 'pending_approval', 'pending_review', 'running', 'awaiting_input', 'needs_input', 'stuck', 'waiting'].includes(String(live.status || '').toLowerCase())) return false;
    const terminalReason = {
      state: 'SUPERSEDED',
      headline: 'Work shipped under a concurrent attempt',
      evidence: { source: 'queue-route-concurrent-commit', commit: realCommit.hash },
    };
    const settled = queueSetVerdict(entry.id, 'superseded', {
      source: 'manual',
      verdictSource: 'manual',
      evidence: { writer: 'markQueueRouteSupersededIfRealCommit', commit: realCommit.hash },
      terminalReason,
      correctionReason: live.verdict ? 'manual_override' : null,
      error: null,
      stderr: null,
    });
    if (settled?.changed) {
      log(`[queue-cancel] ${slug}: row=${entry.id} has real commit ${realCommit.hash} - marking superseded`);
      return true;
    }
  } catch {
    // Fail safe: preserve the normal cancel path if attribution cannot be checked.
  }
  return false;
}

function extractComplexityLevel(content) {
  if (!content) return null;
  const lines = String(content).split(/\r?\n/).slice(0, 10);
  for (const line of lines) {
    const match = line.trim().match(COMPLEXITY_TAG_RE);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

export function shouldReviewQueuedPrompt(content, complexity) {
  const normalizedComplexity = (
    extractComplexityLevel(content)
    || (typeof complexity === 'string' ? complexity.trim().toLowerCase() : null)
    || null
  );
  return normalizedComplexity === 'medium' || normalizedComplexity === 'high';
}

function splitDependsOnInput(raw) {
  const parts = [];
  let current = '';
  let depth = 0;
  for (const ch of raw) {
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function stripLeadingAuditAttributionComment(content) {
  return stripSharedAuditAttributionComment(content);
}

function _getCleanTitleLines(content) {
  if (typeof content !== 'string') return [];
  const rawLines = content.split(/\r?\n/);
  const cleanLines = [];
  let foundFirstContent = false;
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!foundFirstContent) {
      if (!trimmed) continue;
      if (trimmed.startsWith('<!--') || trimmed.endsWith('-->')) continue;
      if (/^[-=*_]{3,}$/.test(trimmed)) continue;
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) continue;
      if (trimmed.startsWith('[AUTO-INJECTED]')) continue;
      foundFirstContent = true;
    }
    cleanLines.push(rawLines[i]);
  }
  return cleanLines;
}

// Prefer a row's metadata.title (a readable label like "[Qubic] Prompt #1 — Theme Qubic:
// Baseball") over the raw content first-line — onboarding/themed builds have JSON content, so
// firstLine would show "{"project":"qubic",...}". Falls back to firstLine then a generic label.
function _rowDisplayDescription(row, firstLine) {
  let _m = row && row.metadata;
  if (_m && typeof _m === 'string') { try { _m = JSON.parse(_m); } catch { _m = null; } }
  const metadataTitle = _m && typeof _m === 'object' && !Array.isArray(_m) && _m.title
    ? String(_m.title)
    : null;
  if (metadataTitle && !stripLeadingAuditAttributionComment(metadataTitle).leadingComment) {
    return metadataTitle.substring(0, 80);
  }
  return (firstLine || '').substring(0, 80) || `Queue item #${row && row.id}`;
}

function _extractFirstLineDesc(content) {
  if (typeof content !== 'string') return '';
  const cleanLines = _getCleanTitleLines(content);
  if (cleanLines.length === 0) return '';
  const titlePattern = /^\[[^\]]+\]\s*(?:Prompt\s+)?#(?:\d+[a-z]*|NEXT)\b\s*[—–:-]/i;
  let titleLine = cleanLines.find(l => titlePattern.test(l.trim()));
  if (!titleLine) {
    titleLine = cleanLines[0];
  }
  const line1 = titleLine.replace(/^#+\s*/, '').trim();
  let line2 = '';
  const idx = cleanLines.findIndex(l => l.trim() === titleLine.trim());
  if (idx >= 0) {
    for (let i = idx + 1; i < cleanLines.length; i++) {
      const trimmed = cleanLines[i].trim();
      if (trimmed) {
        line2 = trimmed.replace(/^#+\s*/, '').trim();
        break;
      }
    }
  }

  // Header-only titles should surface the real description on the next line.
  const isHeaderOnly = /^\[[^\]]+\]\s*(Prompt\s+)?#[\w]+$/i.test(line1);
  const isMetaLine = /^(complexity|depends_on|model|##)\s*[:# ]/i.test(line2);

  if (isHeaderOnly && line2.length > 0 && !isMetaLine) {
    return (line1 + ' — ' + line2).substring(0, 80);
  }
  return line1.substring(0, 80);
}

export function normalizeQueueDependsOnInput(value, { strict = true } = {}) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const tokens = [];
  const invalid = [];
  for (const part of splitDependsOnInput(raw)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = trimmed.match(DEPENDS_ON_TOKEN_RE);
    if (match) {
      tokens.push(match[1] ? `${match[1].toLowerCase()}#${match[2].toLowerCase()}` : match[2].toLowerCase());
    } else {
      invalid.push(trimmed);
    }
  }
  if (strict && invalid.length) {
    throw new Error(`Invalid depends_on token "${invalid[0]}". Accepted forms: "1270" or "orbit#1270" (whitespace around # is allowed).`);
  }
  return tokens.length ? tokens.join(', ') : null;
}

export function preserveReconcileDependsOnInvariant(originalContent, reconciledContent) {
  const originalLines = String(originalContent || '').split(/\r?\n/);
  let reconciledLines = String(reconciledContent || '').split(/\r?\n/);

  const patterns = [
    { key: 'complexity', regex: /^\s*complexity\s*:/i },
    { key: 'depends_on', regex: /^\s*depends_on\s*:/i },
    { key: 'model', regex: /^\s*model\s*:/i },
    { key: 'auto_approved', regex: /^\s*auto_approved\s*:/i }
  ];

  // For each pattern, find if it exists in the first 10 lines of the original content
  const originalHeaders = [];
  for (let i = 0; i < Math.min(10, originalLines.length); i++) {
    const line = originalLines[i];
    for (const pat of patterns) {
      if (pat.regex.test(line)) {
        originalHeaders.push({ key: pat.key, line, originalIndex: i, pat });
        break; // a line matches at most one pattern
      }
    }
  }

  // Filter out any metadata lines matching these keys/patterns from reconciledLines to prevent duplicates/clashes
  reconciledLines = reconciledLines.filter(line => {
    for (const pat of patterns) {
      if (pat.regex.test(line)) {
        return false;
      }
    }
    return true;
  });

  // Re-insert the original headers at their original index relative to the cleaned reconciledLines
  // Sort originalHeaders by originalIndex so we insert them in order
  originalHeaders.sort((a, b) => a.originalIndex - b.originalIndex);

  for (const hdr of originalHeaders) {
    const idx = Math.min(hdr.originalIndex, reconciledLines.length);
    reconciledLines.splice(idx, 0, hdr.line);
  }

  return reconciledLines.join('\n');
}

/**
 * Patches are a convenience; the reviewer's complete revised prompt is the
 * artifact of record. Two rules follow from that:
 *
 *   - a patch that cannot be placed skips itself rather than discarding the
 *     patches beside it (partial apply), and
 *   - if NOTHING can be placed, the revised prompt is used instead of refusing.
 *
 * Before this, one unplaceable anchor returned 409 and the operator got nothing
 * — no patches and no rewrite — because every call site reached the rewrite
 * only through `else if (patches.length === 0)`, and a review essentially
 * always carries patches. The rewrite was unreachable in practice.
 */
/**
 * A review may only be applied to the exact prompt text it reviewed.
 *
 * reviewCarryForwardDecision already detects this, but it runs AFTER
 * queueUpdateContent — it only chooses between carrying the review forward and
 * scheduling a fresh one, so a stale review was applied first and questioned
 * second. Orbit #6391 on 2026-08-15: one review was accepted twice thirteen
 * seconds apart, the second time against content that already contained it. The
 * log shows the detection working and the write happening anyway —
 *
 *   14:30:34 content updated via patches  reason=reviewer-revision-applied
 *   14:30:47 content updated via patches  reason=review-source-changed
 *
 * — leaving the prompt 508 characters longer than the reviewer intended, and
 * triggering an auto re-review whose findings described the duplication it had
 * just caused.
 *
 * Refusing costs nothing: the review is either already applied or written
 * against text that has since moved, and in both cases re-applying it can only
 * corrupt the prompt. Reviews stored before this field existed carry no hash and
 * are left to the old behavior rather than blocked.
 */
export function staleReviewApplication(entry) {
  const payload = parseStoredReviewPayload(entry?.review_text);
  const reviewed = payload?.reviewedContentHash || null;
  if (!reviewed) return null;
  const current = promptContentHash(entry?.content || '');
  return reviewed === current ? null : {
    reviewed,
    current,
    cause: Number(entry?.review_ack) === 1 ? 'already_applied' : 'prompt_changed',
  };
}

export function reviewApplicationConflictMessage(conflict) {
  return conflict?.cause === 'already_applied'
    ? 'This review was already applied. No further action is needed.'
    : 'This prompt changed after this review was created. Review it again before applying.';
}

export function applyReviewPatchesWithPromptInvariants(originalContent, patches, { rewrittenContent = null } = {}) {
  const originalAudit = stripLeadingAuditAttributionComment(originalContent);
  const originalBase = originalAudit.leadingComment ? originalAudit.content : String(originalContent || '');
  const applied = applyReviewPatches(originalBase, patches, { partial: true });
  const fallbackRewrite = typeof rewrittenContent === 'string' && rewrittenContent.trim()
    ? rewrittenContent.trim()
    : null;
  const usedRewrite = applied.appliedCount === 0 && Boolean(fallbackRewrite);
  // Nothing placeable and no revised prompt to fall back to: report as before.
  if (applied.appliedCount === 0 && !usedRewrite) return applied;

  const originalLines = originalBase.split(/\r?\n/);
  let revised = usedRewrite ? fallbackRewrite : applied.content;
  let revisedLines = revised.split(/\r?\n/);
  revisedLines[0] = originalLines[0] || revisedLines[0] || '';
  if (originalLines[1] && originalLines[1].trim().startsWith('<!--')) {
    revisedLines[1] = originalLines[1];
  }
  revised = revisedLines.join('\n');
  revised = preserveReconcileDependsOnInvariant(originalBase, revised);

  return {
    ok: true,
    content: originalAudit.leadingComment ? `${originalAudit.leadingComment}\n${revised}` : revised,
    baseContent: revised,
    patches: applied.patches,
    // Surfaced, not swallowed: the operator is told which suggestions could not
    // be placed and whether the revised prompt carried them instead.
    failures: applied.failures || [],
    appliedCount: usedRewrite ? 0 : applied.appliedCount,
    skippedCount: applied.skippedCount || 0,
    usedRewrite,
  };
}


// #3382 Phase 1 (git-as-source): a TERMINAL pipeline row must read its
// status + commit from the git+DB projection (ship-truth), NOT the
// scrape-stamped queue-row status. IN-FLIGHT rows keep reading the live queue.
const PROJECTION_PROMOTABLE_PIPELINE_STATUSES = new Set(['completed', 'partial', 'failed', 'superseded']);
// Compatibility export for existing projection tests/importers. This is not the
// terminal authority; it is the narrower set eligible for projection promotion.
export const TERMINAL_PIPELINE_STATUSES = PROJECTION_PROMOTABLE_PIPELINE_STATUSES;
export const QUEUE_ALL_HISTORY_NOTE_STATUSES = new Set([
  'done',
  'completed',
  'partial',
  'failed',
  'failed_setup',
  'launch_failed',
  'guard_dead',
  'superseded',
  'replaced',
  'orphaned',
  'detachment_failed',
]);

function _queueAllRawNoteCandidates({ item = null, row = null, entry = null, projectionEntry = null } = {}) {
  const candidates = [];
  const add = (value) => {
    if (value != null && String(value).trim()) candidates.push(value);
  };
  add(item?.notes);
  add(row?.metadata?.notes);
  add(row?.metadata?.completion_notes);
  add(row?.completion_notes);
  add(row?.report_summary);
  add(projectionEntry?.fieldNotes?.text);
  add(projectionEntry?.notes);
  add(entry?.fieldNotes?.text);
  add(entry?.notes);
  return candidates;
}

function _queueAllMissingNoteReason({ item = null, row = null, entry = null, projectionEntry = null, projectionLookup = null, archiveNotes = null, number = null, description = null } = {}) {
  const context = { row, entry, projectionEntry, description, title: item?.description || description };
  const rawCandidates = _queueAllRawNoteCandidates({ item, row, entry, projectionEntry });
  if (rawCandidates.some((value) => isPlaceholderCompletionNote(value))) return 'placeholder_filtered';
  if (rawCandidates.some((value) => isTitleEquivalentCompletionNote(value, context))) return 'title_repeat_filtered';
  const normalizedNumber = normalizeCompletionNumber(number ?? item?.promptNumber ?? entry?.number);
  const projectionHadPrompt = !!projectionEntry || (!!projectionLookup && (
    projectionLookup.has(normalizedNumber)
    || projectionLookup.has(normalizeCompletionBaseNumber(normalizedNumber))
  ));
  if (projectionHadPrompt || entry || row?.status === 'completed' || item?.status === 'done' || item?.status === 'completed') {
    return 'completion_notes_missing';
  }
  if (row || item || archiveNotes) return 'capture_missing';
  return 'resolver_no_source';
}

export function buildCompletionReportDiagnostic({ item = null, row = null } = {}) {
  const status = String(row?.status || item?.status || '').toLowerCase();
  if (status !== 'completed' && status !== 'done') return null;
  const hasCommit = !!(row?.reported_commit_hash || row?.commit_verified_hash || item?.commit || item?.reportedCommitHash || item?.commitVerifiedHash);
  const expectedOutcome = String(row?.expected_outcome || item?.expectedOutcome || '').toLowerCase();
  if (expectedOutcome !== 'commit' && !hasCommit) return null;
  const reportStatus = String(row?.report_status || item?.reportStatus || '').trim();
  const reportSummary = String(row?.report_summary || item?.reportSummary || '').trim();
  if (reportStatus && reportSummary) return null;

  const metadata = row?.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
    ? row.metadata
    : (item?.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata) ? item.metadata : {});
  const model = metadata.unvalidatedTierModel || row?.model || item?.model || '(unknown)';
  const unsafe = !!metadata.modelValidationWarning || model === 'codex-auto-review';
  return `Completion report not captured — model=${model}${unsafe ? ' (unknown/uncurated tier model)' : ''}.`;
}

export function normalizeHistoryCardNotes({
  item,
  row = null,
  project = null,
  promptNumber = null,
  completionProjection = null,
  projectionLookup = null,
  entry = null,
  archiveNotes = null,
  description = null,
} = {}) {
  if (!item || typeof item !== 'object') return item;
  if (!QUEUE_ALL_HISTORY_NOTE_STATUSES.has(item.status)) return item;

  const number = promptNumber ?? item.promptNumber ?? row?.prompt_number ?? entry?.number;
  const summary = resolveCompletionSummary({
    row,
    projectionEntry: completionProjection,
    projectionLookup,
    entry,
    archiveNotes,
    number,
    description: description ?? item.description,
    title: item.description,
  }) || realCompletionNote(item.notes, { row, projectionEntry: completionProjection, entry, description: description ?? item.description, title: item.description });

  const reportDiagnostic = buildCompletionReportDiagnostic({ item, row });
  item.completionReportDiagnostic = reportDiagnostic;
  item.notes = reportDiagnostic ? `${reportDiagnostic}${summary ? `\n${summary}` : ''}` : (summary || null);
  if (item.notes) {
    delete item.notesMissingReason;
    return item;
  }

  item.notesMissingReason = _queueAllMissingNoteReason({
    item,
    row,
    entry,
    projectionEntry: completionProjection,
    projectionLookup,
    archiveNotes,
    number,
    description: description ?? item.description,
  });
  return item;
}

export function normalizeQueueAllHistoryCardNotes(items, context = {}) {
  if (!Array.isArray(items)) return items;
  const {
    getRow = null,
    getProjectionEntry = null,
    getProjectionLookup = null,
    getArchiveNotes = null,
  } = context;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (!QUEUE_ALL_HISTORY_NOTE_STATUSES.has(item.status)) continue;
    const row = typeof getRow === 'function' ? getRow(item) : null;
    const project = item.project || row?.project || null;
    const promptNumber = item.promptNumber ?? row?.prompt_number ?? null;
    normalizeHistoryCardNotes({
      item,
      row,
      project,
      promptNumber,
      completionProjection: typeof getProjectionEntry === 'function' ? getProjectionEntry(item, row) : null,
      projectionLookup: typeof getProjectionLookup === 'function' ? getProjectionLookup(project) : null,
      archiveNotes: typeof getArchiveNotes === 'function' ? getArchiveNotes(project) : null,
      description: item.description,
    });
  }
  return items;
}

async function normalizeQueueAllHistoryCardNotesCooperatively(items, context, checkpoint) {
  if (!Array.isArray(items)) return items;
  const {
    getRow = null,
    getProjectionEntry = null,
    getProjectionLookup = null,
    getArchiveNotes = null,
  } = context || {};
  let count = 0;
  for (const item of items) {
    if ((++count % 25) === 0) await checkpoint();
    if (!item || typeof item !== 'object' || !QUEUE_ALL_HISTORY_NOTE_STATUSES.has(item.status)) continue;
    const row = typeof getRow === 'function' ? getRow(item) : null;
    const project = item.project || row?.project || null;
    const promptNumber = item.promptNumber ?? row?.prompt_number ?? null;
    const projectionLookup = typeof getProjectionLookup === 'function' ? await getProjectionLookup(project) : null;
    normalizeHistoryCardNotes({
      item,
      row,
      project,
      promptNumber,
      completionProjection: typeof getProjectionEntry === 'function' ? getProjectionEntry(item, row) : null,
      projectionLookup,
      archiveNotes: typeof getArchiveNotes === 'function' ? getArchiveNotes(project) : null,
      description: item.description,
    });
  }
  return items;
}

// Pure: returns the { status, commit } to OVERRIDE a terminal pipeline item
// with, or null when no override applies — the row is in-flight, its prompt
// number isn't parsed, or the projection has no entry for that number (in which
// case the scrape status is left untouched, a safe no-regression fallback).
// Unit-testable in isolation (see tests/pipeline-projection-status.test.js).
export function resolveTerminalStatusFromProjection(item, projectionEntry) {
  if (!item || !isTerminalPipelineStatus(item.status)
      || !PROJECTION_PROMOTABLE_PIPELINE_STATUSES.has(item.status)) return null;
  // Superseded is terminal history for a specific queue attempt. A later retry
  // may share its base prompt number, but that sibling's projection cannot turn
  // the replaced attempt into another completed row.
  if (String(item.status || '').trim().toLowerCase() === 'superseded') return null;
  if (!item.promptNumberParsed || item.promptNumber == null) return null;
  if (!projectionEntry) return null;
  const canonicalReason = item.terminalReason && typeof item.terminalReason === 'object'
    ? item.terminalReason
    : null;
  const canonicalState = String(canonicalReason?.state || '').trim().toUpperCase();
  // A manual terminal row is newer canonical evidence than a cache entry. Keep
  // the projection's commit metadata when available, but preserve the agent's
  // report summary; manual provenance belongs in the status pill, not the note.
  if (String(item.verdictSource || '').trim().toLowerCase() === 'manual' && item.status === 'completed') {
    const headline = canonicalReason?.headline || 'Manually marked shipped';
    const preservedSummary = item.reportSummary
      || projectionEntry.displaySummary
      || projectionEntry.notes
      || item.displaySummary
      || item.notes
      || null;
    return {
      status: 'completed',
      commit: projectionEntry.commit || item.commit || null,
      finalState: 'SHIPPED',
      terminalReason: { ...canonicalReason, state: 'SHIPPED', headline },
      date: projectionEntry.date || projectionEntry.timestamp || null,
      changedFiles: Array.isArray(projectionEntry.changedFiles) ? projectionEntry.changedFiles : undefined,
      model: projectionEntry.model || item.model || null,
      costInputTokens: projectionEntry.costInputTokens ?? item.costInputTokens ?? null,
      costOutputTokens: projectionEntry.costOutputTokens ?? item.costOutputTokens ?? null,
      displaySummary: preservedSummary,
    };
  }
  // Operator supersession is also canonical terminal state. Do not let a stale
  // git projection promote it back to completed/shipped.
  if (canonicalState === 'SUPERSEDED_BY_OPERATOR') return null;
  // #3387 Phase 2a — PROMOTE-only. A projection entry carrying a real commit is
  // git ship-truth → render Shipped (completed) with that commit. Never DEMOTE a
  // row off the projection: the cache can lag a just-made commit, and the DB row
  // status is itself reconciled to ship-truth by the producers + startup pass, so
  // a no-commit projection entry must leave the (authoritative) DB status as-is.
  //
  // #4676 — evidence precedence: promote ONLY when the projection itself resolved
  // the number to a genuine ship (status='completed'). A projection entry that
  // carries an artifact/bookkeeping commit but is itself failed/partial must NOT
  // upgrade the row (artifact-only commits never flip failed work to completed).
  // When we DO promote, carry the projection's reconciled finalState + terminalReason
  // so the item never lands with status=completed but a stale finalState=FAILED.
  const dependencyEvidence = resolveDependencySatisfaction({ projectionEntry });
  if (dependencyEvidence.satisfied) {
    return {
      status: 'completed',
      commit: projectionEntry.commit,
      finalState: projectionEntry.finalState || 'SHIPPED',
      terminalReason: projectionEntry.terminalReason || null,
      date: projectionEntry.date || projectionEntry.timestamp || null,
      changedFiles: Array.isArray(projectionEntry.changedFiles) ? projectionEntry.changedFiles : undefined,
      model: projectionEntry.model || null,
      costInputTokens: projectionEntry.costInputTokens ?? null,
      costOutputTokens: projectionEntry.costOutputTokens ?? null,
      displaySummary: projectionEntry.displaySummary || null,
    };
  }
  return null;
}

// #4619 — strip a trailing collision-suffix letter so "4611a" and "4611" map to the same key.
function _normalizePromptNum(s) {
  return normalizeCompletionBaseNumber(s);
}

export function mountQueueRoutes({
  app,
  config,
  requireLocalhost,
  requireLocalhostStrict = requireLocalhost,
  requireLocalhostOrToken,
  requireLocalhostOrTokenOrSivantsJwt,
  // ── Shared state (passed by reference; mutation reaches all consumers) ──
  activeCodeProcesses,
  _pipelineDismissedIds,
  // ── Closure-bound functions ──
  broadcastDeployEvent,
  spawnClaudeCode,
  verifyNativeDispatchProof = () => false,
  recheckDependencyBaselineRow = null,
  terminateVerifiedRunner = async () => ({ ok: false, reason: 'verified-termination-authority-unavailable' }),
  markDashboardReady,
  getExecutionSlotStatus,
  _appendCompletionEntry,
  isPromptShipped,
  hasCompletionLogEntry,
  _kickOffMemtracePreflight,
  _getCompletionEntries,
  syncProjectsFromDisk,
  getLocalNodeName,
  // ── Module-level helpers (passed via factory to avoid circular import) ──
  callSivants,
  resolveSivantsJwt,
  resolveGoogleApiKey,
  parseContentTag,
  parseContentTagFull,
  parseComplexityLevel,
  normalizePromptReviewSettings,
  getPromptReviewCardConfig,
  callGeminiReview,
  callReviewFallback,
  computePrimaryIsDeepSeek,
  performQueuedPromptReview,
  hasPromptReviewRetryBackgroundTask,
  queuePromptReviewRetryBackgroundTask,
  // ── Out-of-block helpers used by queue routes ──
  _loadMemtraceValidationIndex,
  _memtraceValidationKey,
  _queuePausedReasons,
  setQueuePauseState,
  _sandboxSessionById,
  _sandboxSessionPromoteResolved,
  getProjectColor,
  parsePromptNumber,
  scanQueueMergeMarkers,
  recheckOperatorConcern,
  releasePrePullFailureHolds,
  stripGitOverrideEnv,
  queuePromptWithAtomicNumber,
  // The taken-label view dispatch checks for collisions; a retry successor's
  // label is allocated against it at creation (src/retry-successor.js).
  _getTakenPromptLabels = null,
  placeQueuedDependencyRow = null,
  shouldEscalateLowPromptReview,
  // #3839 — cache-only reader for the git+DB projection (number → status/commit).
  getProjectionStatusEntriesCacheOnly,
  getPartialMasterStatesForRows = () => new Map(),
  getProjectionViewEntries,
  getProjectionExpectedHeads,
  getBlastRadiusDeferral,
  pruneBlastRadiusDeferrals,
  getSlotAccountingHealth,
  ioGovernor,
  // Injectable only for route tests. Production always uses the persistent
  // queue build worker, which keeps SQLite and JSON work off the HTTP loop.
  queueAllBuild = buildQueueAllOffThread,
  releaseGateRunnerEnabled = false,
  releaseGateAcceptsQueueEntry = () => true,
  engageNodeThreadsForPrompt = () => ({ threads: [] }),
  classifyRetryIdentity = classifyRetryIdentityAsync,
  // Kept only for non-route compatibility. Retry routes never invoke the
  // physical-unaware legacy row clone.
  legacyQueueRequeue = legacyQueueRequeueDefault,
  supersedeDisposition = queueSupersedeWithDisposition,
}) {
  if (typeof getExecutionSlotStatus !== 'function') {
    throw new TypeError('mountQueueRoutes requires getExecutionSlotStatus(project)');
  }
  if (typeof shouldEscalateLowPromptReview !== 'function') {
    throw new TypeError('mountQueueRoutes requires shouldEscalateLowPromptReview(content)');
  }
  const readExecutionSlotStatus = getExecutionSlotStatus;
  app.get('/queue/:project/approval-revocation-preview', requireLocalhostOrToken, (req, res) => {
    try {
      const receiptIds = JSON.parse(req.query.receiptIds || 'null');
      const db = getDb();
      const preview = db.transaction(() => previewApprovalRevocation(db, { project: req.params.project, receiptIds })).deferred();
      return res.json(preview);
    } catch (error) { return res.status(409).json({ error: error.message }); }
  });
  app.get('/queue/:project/:id/approval-evidence', requireLocalhostOrToken, (req, res) => {
    const db = getDb(), row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(req.params.id));
    if (!row || row.project !== req.params.project) return res.status(404).json({ error: 'Queue row not found in this project.' });
    const receipts = db.prepare(`SELECT id, event_type, actor, approved_at, surface, approval_subject_hash, parent_receipt_id
      FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY rowid`).all(row.id);
    const audit = db.prepare(`SELECT event, source, detail FROM queue_dispatch_approval_audit
      WHERE queue_row_id = ? ORDER BY id`).all(row.id).map(item => ({ ...item,
      detail: (() => { try { return JSON.parse(item.detail || '{}'); } catch { return {}; } })() }));
    return res.json({ project: row.project, rowId: row.id, receipts, audit });
  });
  app.post('/queue/:project/approval-revocation', requireLocalhostOrToken, (_req, res) =>
    res.status(403).json({ code: 'native_confirmation_required', error: 'Revoke approval through the Orbit desktop native confirmation.' }));
  // Approval actor gate (#40 follow-up, 8/22). Every HTTP approve entry point
  // runs this before granting. An agent calling the approve endpoint used to be
  // recorded as `actor: operator, surface: dashboard` and simply worked; now it
  // is refused unless the target project has opted in, and where a project HAS
  // opted in the receipt records policy authority rather than claiming a human.
  const gateApprovalActor = (req, { project, queueRowId = null, row = null } = {}) => {
    // Read canonical policy on every request; a server config cache must not
    // continue granting after the operator disables the setting.
    const currentConfig = loadConfig();
    let receiptCount = 0;
    if (row && queueRowId) {
      try {
        receiptCount = getDb().prepare(
          'SELECT COUNT(*) AS c FROM queue_approval_receipts WHERE queue_row_id = ?',
        ).get(Number(queueRowId))?.c || 0;
      } catch { receiptCount = 0; }
    }
    const decision = resolveApprovalPolicy({
      headers: req?.headers || {},
      project,
      projectConfig: project ? currentConfig.projects?.[project] : null,
      row,
      receiptCount,
    });
    if (decision.allowed && queueRowId && isAgentSessionOriginRow(getDb(), queueRowId)) {
      decision.allowed = false;
      decision.code = 'automated_approval_not_permitted';
      decision.reason = 'Agent Session prompts require an Approve click in Orbit desktop.';
    }
    log(describeApprovalDecision(decision, { project, queueRowId }));
    return decision;
  };

  const recordHumanPromptApproval = (queueRowId) => {
    try { return engageNodeThreadsForPrompt(queueRowId); }
    catch (error) {
      log(`[node-notes] prompt approval engagement failed q=${queueRowId} code=${error?.code || 'ENGAGEMENT_FAILED'}`);
      return { threads: [] };
    }
  };

  // A selection is validated in full before any member changes. In particular,
  // an opted-in project cannot be used as the URL to approve another project's row.
  const gateApprovalSelection = (req, res, rows) => {
    for (const row of rows) {
      const actorGate = gateApprovalActor(req, { project: row.project, queueRowId: row.id, row });
      if (!actorGate.allowed) {
        res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
        return false;
      }
    }
    return true;
  };

  // Consume an already committed native operation; HTTP cannot grant one.
  // Cancellation and changed subjects reach this route too and fail closed.
  app.post('/queue/:project/:id/dispatch-approved', requireLocalhostOrToken, async (req, res) => {
    const row = queueGetById(Number(req.params.id));
    if (!row || row.project !== req.params.project) return res.status(404).json({ error: 'Queue entry not found.' });
    const resolution = resolveDispatchApproval(row, { db: getDb(),
      projectPolicy: readProjectDispatchPolicy(row.project, loadConfig()) });
    if (resolution.authority !== 'human_approved') return res.status(403).json({
      code: 'automated_approval_not_permitted', error: 'Click Approve on this exact prompt in Orbit desktop before running it.' });
    if (row.status === 'waiting') return res.json({ ok: true, preApproved: true, entry: normalizeQueueProjectionRow(row) });
    if (!['pending', 'queued', 'retrying'].includes(row.status)) return res.status(409).json({ error: 'Prompt is no longer waiting to run.' });
    const fileOp = await executeStagedFileOp(row);
    if (fileOp.executed) return res.status(fileOp.ok ? 200 : 409).json(fileOp);
    if (!_gateApprovalOnDependencies(row, { preApproved: true, existingAuthority: true }).ok) {
      return res.json({ ok: true, entry: normalizeQueueProjectionRow(queueGetById(row.id)) });
    }
    let launchError = null;
    try { await spawnClaudeCode(row.project, 'queue', row.id); }
    catch (error) { launchError = String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 500); }
    const refreshed = queueGetById(row.id);
    const started = refreshed?.status === 'running' && Number(refreshed.owner_pid) > 0;
    const preparing = refreshed?.status === 'launching';
    const terminal = ['completed', 'failed', 'partial', 'cancelled'].includes(refreshed?.status);
    return res.json({ ok: true, approved: true, launched: started, preparing, settled: terminal,
      launchMessage: terminal ? `Run settled: ${refreshed.status}.`
        : started ? 'Started.' : preparing ? 'Preparing to start.'
        : refreshed?.error || (launchError ? `Could not start: ${launchError}` : 'Waiting for an available launch lane or queue resume.'),
      entry: normalizeQueueProjectionRow(refreshed) });
  });

  const freshPromptEditReviewPlan = (content) => {
    const reviewCfg = normalizePromptReviewSettings(config.settings || {});
    return resolveFreshPromptEditReviewPlan({
      content,
      reviewCfg,
      parseComplexity: extractComplexityLevel,
      shouldEscalateLowPromptReview,
    });
  };

  const scheduleFreshReviewAfterContentChange = (editResult, content, reviewPlan) => {
    const reviewTimeouts = getReviewTimeoutConfig(loadConfig());
    const reviewPrimaryIsDeepSeek = computePrimaryIsDeepSeek(reviewPlan.reviewCfg);
    return scheduleFreshPromptEditReview({
      editResult,
      content,
      project: editResult.project,
      reviewPlan,
      callGeminiReview,
      callReviewFallback: reviewPrimaryIsDeepSeek ? callReviewFallback : null,
      queueUpdateStatus,
      updatePromptReview,
      broadcastDeployEvent,
      getQueueEntry: queueGetById,
      resolvePostReviewPlacement: typeof placeQueuedDependencyRow === 'function'
        ? ({ promptId, intendedStatus }) => placeQueuedDependencyRow(promptId, intendedStatus, { source: 'edited-review-complete-placement' })
        : null,
      log,
      reviewDeepseekTimeoutMs: reviewTimeouts.reviewDeepseekTimeoutMs,
      reviewOverallTimeoutMs: reviewTimeouts.reviewOverallTimeoutMs,
    });
  };
  _completionLedgerIoGovernor = ioGovernor || null;
  setQueueMutationListener(() => {
    invalidateQueueAllDataCaches();
    try { pruneBlastRadiusDeferrals?.(); } catch { /* best-effort deferral cleanup */ }
  });

  function _continuationFieldsForRow(row) {
    const parentId = Number(row?.resumed_from_id || 0);
    if (!parentId) return {};
    let parentRow = null;
    try { parentRow = queueGetById(parentId); } catch { /* optional enrichment */ }
    const parentPromptNumber = parentRow?.prompt_number
      || parentRow?.authoritative_prompt_number
      || parsePromptNumber(parentRow?.content)
      || parentId;
    return {
      resumedFromId: parentId,
      resumedFromPromptNumber: parentPromptNumber,
    };
  }

  function _promptDisplayFieldsForRow(row) {
    const continuation = _continuationFieldsForRow(row);
    const attemptPromptNumber = (Number(row?.fallback_attempt || 0) > 0 || row?.parent_queue_row_id != null || !!row?.is_fallback)
      ? (row.authoritative_prompt_number || null)
      : null;
    const parsed = attemptPromptNumber || (continuation.resumedFromId
      ? (row.prompt_number || null)
      : (row.prompt_number || parsePromptNumber(row.content)));
    return {
      // Queue ids are operational identifiers, never a substitute for a prompt
      // number. A retry must inherit its parent number or render as unassigned.
      promptNumber: parsed || null,
      promptNumberParsed: !!parsed,
      ...continuation,
    };
  }

  app.get('/api/queue/verdict-recant-metrics', requireLocalhostOrToken, (_req, res) => {
    try {
      res.json(getVerdictRecantMetrics(getDb()));
    } catch (error) {
      res.status(500).json({ error: `Verdict recant metrics unavailable: ${error?.message || error}` });
    }
  });

  function recoveryProjectRoot(slug) {
    const project = config.projects?.[slug];
    return project?.path || project?.rootPath || project?.projectPath || null;
  }

  app.get('/queue/:project/:id/first-commit-eligibility', requireLocalhostOrToken, async (req, res) => {
    const row = queueGetById(Number(req.params.id));
    const projectRoot = recoveryProjectRoot(req.params.project);
    if (!row || row.project !== req.params.project || !projectRoot) return res.status(404).json({ error: 'Queue row or project was not found.' });
    try { res.json(await getProjectFirstCommitEligibility(projectRoot)); }
    catch (error) { res.status(409).json({ eligible: false, error: error.message }); }
  });
  app.post('/queue/:project/:id/first-commit', requireLocalhostOrToken, async (req, res) => {
    const row = queueGetById(Number(req.params.id));
    const projectRoot = recoveryProjectRoot(req.params.project);
    if (!row || row.project !== req.params.project || !projectRoot) return res.status(404).json({ error: 'Queue row or project was not found.' });
    const terminal = typeof row.terminal_reason === 'string' ? JSON.parse(row.terminal_reason) : row.terminal_reason;
    if (row.status !== 'launch_failed' || !['project_has_no_commits', 'git_executable_absent', 'git_execution_failed', 'git_identity_missing'].includes(terminal?.reason)) {
      return res.status(409).json({ error: 'This prompt is not waiting for a first commit.' });
    }
    try {
      assertGitCapability(await getGitCapability({ directory: projectRoot }));
      const result = await createProjectFirstCommit(projectRoot);
      await prepareRunClaimContextAsync({ projectRoot, projectEntry: config.projects[row.project] });
      const ready = { state: 'LAUNCH_FAILED', reason: 'project_first_commit_ready', retryable: true,
        headline: 'The project has a starting commit. Click Launch prompt to continue.' };
      getDb().prepare('UPDATE prompts SET terminal_reason = ? WHERE id = ? AND status = ?')
        .run(JSON.stringify(ready), row.id, 'launch_failed');
      broadcastDeployEvent({ type: 'queue-updated', project: row.project });
      return res.json({ ok: true, ...result });
    } catch (error) {
      return res.status(409).json({ error: error.message });
    }
  });

  app.get('/api/queue/:queueRowId/recovery', requireLocalhostOrToken, (req, res) => {
    const row = queueGetById(Number(req.params.queueRowId));
    const projectRoot = recoveryProjectRoot(row?.project);
    if (!row || !projectRoot) return res.status(404).json({ ok: false, error: 'Queue row or project was not found.' });
    try { return res.json({ ok: true, recovery: inspectRecoveryRef(projectRoot, row.id) }); }
    catch (error) { return res.status(500).json({ ok: false, error: `Recovery inspection failed: ${error.message}` }); }
  });

  app.post('/api/queue/:queueRowId/recovery/apply', requireLocalhostOrToken, express.json(), (req, res) => {
    const row = queueGetById(Number(req.params.queueRowId));
    const projectRoot = recoveryProjectRoot(row?.project);
    if (!row || !projectRoot) return res.status(404).json({ ok: false, error: 'Queue row or project was not found.' });
    try {
      const activeRun = getDb().prepare(`
        SELECT id, status FROM prompts
         WHERE project = ?
           AND id != ?
           AND lower(status) IN (${ACTIVE_RUN_STATUSES.map(() => '?').join(', ')})
         LIMIT 1
      `).get(row.project, row.id, ...ACTIVE_RUN_STATUSES);
      if (activeRun) {
        return res.status(409).json({
          ok: false,
          code: 'PROJECT_RUN_ACTIVE',
          activeQueueRowId: activeRun.id,
          activeStatus: activeRun.status,
          error: 'A run is active in this project — apply after it finishes.',
        });
      }
      const result = applyRecoveryRef(projectRoot, row.id, {
        notify: parked => {
          const message = parked.stale
            ? describeParkedOverlay(parked)
            : `Orbit parked recovery work at ${parked.refName} without touching the index. Recover explicitly with: ${parked.operatorAction?.command}`;
          log(`[recovery-ref] ${row.project}: ${message}`);
          broadcastDeployEvent({
            type: parked.stale ? 'stale-overlay-parked' : 'recovery-ref-parked',
            project: row.project,
            message,
            ...parked,
          });
        },
      });
      if (!result.ok) return res.status(['RECOVERY_REF_PARKED', 'STALE_OVERLAY_PARKED'].includes(result.code) ? 409 : 422).json(result);
      invalidateQueueAllDataCaches();
      return res.json(result);
    } catch (error) { return res.status(500).json({ ok: false, error: `Recovery apply failed: ${error.message}` }); }
  });

  // Observation only: compare primitive evidence without changing any verdict.
  // Perf recovery: this handler read the ENTIRE history (live + archive UNION,
  // thousands of rows with per-row metadata JSON.parse) for every configured
  // project synchronously on the event loop — measured as a 60.8s block on the
  // 2026-08-25 boot. Divergence detection compares recent shipping evidence,
  // so a bounded recent window per project preserves the signal; the loop also
  // yields between projects.
  const SHIPPING_HEALTH_HISTORY_LIMIT = 200;
  // #6998 (heap): this handler was the single largest retainer in a live
  // allocation profile — 197.8MB of still-live bytes, 73% of all sampled heap
  // growth, every byte allocated inside getAllHistory on behalf of THIS route.
  //
  // Two compounding causes, both fixed here:
  //  1. Row weight. It read `SELECT *` history rows — full prompt `content`
  //     plus a JSON.parsed `metadata` object graph — 200 rows x every project,
  //     while reading only status/verdict/commit fields. It now reads the
  //     narrow evidence projection instead.
  //  2. Concurrency. The build is slow (per-row git probes), it had no cache
  //     and no in-flight coalescing, so each poll started a fresh build while
  //     earlier builds were still holding their entire row set live. Overlapping
  //     builds stacked their retained rows, which is why the floor rose instead
  //     of sawtoothing back down. The bounded TTL cache below both serves
  //     repeat polls from bytes and collapses concurrent misses onto one build.
  //
  // The cache stores the final serialized response, never the row graph, and is
  // bounded by entry count and byte budget, so it cannot become the next leak.
  const SHIPPING_HEALTH_CACHE_TTL_MS = 15_000;
  const shippingHealthCache = createJsonRouteCache('shipping-health', {
    ttlMs: SHIPPING_HEALTH_CACHE_TTL_MS,
    maxEntries: 2,
  });

  async function buildShippingHealthPayload() {
    const byProject = new Map();
    for (const slug of Object.keys(config.projects || {})) {
      const projectRows = getQueueHistory(slug, {
        limit: SHIPPING_HEALTH_HISTORY_LIMIT,
        columns: PROMPT_HISTORY_EVIDENCE_COLUMNS,
      });
      byProject.set(slug, projectRows);
      await new Promise(resolve => setImmediate(resolve));
    }
    const rows = [...byProject.values()].flat();
    const divergences = [];
    for (const [slug, projectRows] of byProject) {
      const project = config.projects?.[slug];
      const projectionEntries = typeof getProjectionStatusEntriesCacheOnly === 'function'
        ? (getProjectionStatusEntriesCacheOnly(slug)?.entries || []) : [];
      divergences.push(...await collectShippingDivergence({ rows: projectRows, project, projectionEntries }));
      await new Promise(resolve => setImmediate(resolve));
    }
    const recantMetrics = getVerdictRecantMetrics(getDb());
    const slotAccounting = typeof getSlotAccountingHealth === 'function'
      ? getSlotAccountingHealth()
      : null;
    const payload = {
      health: derivePipelineHealth({ rows, recantMetrics, divergences, slotAccounting }),
      recantMetrics,
      divergences: divergences.filter((row) => row.diverging),
    };
    // Drop the row references before the payload leaves this frame so a slow
    // consumer of the promise cannot keep the history alive behind it.
    byProject.clear();
    rows.length = 0;
    divergences.length = 0;
    return payload;
  }

  app.get('/api/queue/shipping-health', requireLocalhostOrToken, async (_req, res) => {
    try {
      await shippingHealthCache.send(res, 'default', buildShippingHealthPayload);
    } catch (error) {
      res.status(500).json({ error: `Shipping health unavailable: ${error?.message || error}` });
    }
  });

  // GET /queue/all — global queue feed across all projects
  // NOTE: Must be registered BEFORE /queue/:project so Express doesn't match "all" as a :project param
  // The worker is the sole /queue/all response builder and placement authority.
  const _queueAllWorkerHandler = async (req, res) => {
    updateRequestInterval(req.eventLoopInterval, { routeTemplate: '/queue/all', handlerPhase: 'queue-all' });
    const preludeStarted = performance.now();
    try { markDashboardReady?.(); } catch { /* non-fatal */ }
    // Project config is refreshed by the existing background/config mutation
    // paths. Never synchronously re-read every project from this hot request.
    const prelude = Math.max(0, Math.round(performance.now() - preludeStarted));

    const showAll = req.query.all === 'true' || req.query.tab === 'all';
    const hasExplicitWindow = req.query.days != null;
    const hasExplicitActiveOnly = req.query.activeOnly != null;
    const hasExplicitLimit = req.query.limit != null;
    const implicitLeanDefault = !showAll && !req.query.tab && !hasExplicitWindow && !hasExplicitActiveOnly && !hasExplicitLimit;
    const activeOnly = hasExplicitActiveOnly ? req.query.activeOnly === 'true' : implicitLeanDefault;
    const days = hasExplicitWindow ? parseInt(req.query.days, 10) : (implicitLeanDefault ? 1 : 7);
    const requestedLimit = req.query.limit ? parseInt(req.query.limit, 10) : null;
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? requestedLimit
      : (showAll ? null : (implicitLeanDefault ? 100 : 200));
    const params = { showAll, activeOnly, days, limit, tab: req.query.tab || null };
    // Read-your-writes callers (the Pipeline and any write verification) must
    // never be served a retained queue snapshot. They still use the off-thread
    // builder, but build from SQLite for this request and never fall back to a
    // last-good payload if that read fails.
    const authoritativeRead = req.query.fresh === '1' || req.query.fresh === 'true';
    const requestKey = canonicalQueueAllRequestKey(params, req.auth?.scope || 'local');
    const nowMs = Date.now();
    const cached = _queueAllResponseCache.get(requestKey);

    const sendResult = (result, { stale = false } = {}) => {
      const sendStarted = performance.now();
      const bodyBuffer = result.bodyBuffer;
      if (!Buffer.isBuffer(bodyBuffer)) throw new TypeError('queue/all worker result is missing canonical bodyBuffer');
      res.set('X-Queue-Limit', String(Number.isFinite(limit) && limit > 0 ? limit : 0));
      res.set('X-Queue-Limit-Hit', result.capped ? '1' : '0');
      res.set('X-Queue-All-Payload-Bytes', String(result.payloadBytes || bodyBuffer.byteLength));
      res.set('X-Queue-Data-Version', String(Number.isSafeInteger(result.dataVersion) ? result.dataVersion : 0));
      res.set('X-Queue-All-Worker-Ms', String(result.workerMs || 0));
      res.set('X-Queue-All-Transfer-Ms', String(result.transferMs || 0));
      if (stale) {
        const staleSeconds = Math.max(0, Math.round((nowMs - result.cachedAt) / 1000));
        res.set('X-Queue-All-Stale', '1');
        res.set('X-Queue-All-Stale-Age', String(staleSeconds));
        res.set('Warning', '199 Orbit \"Queue data is taking longer than usual, so Orbit is showing the last complete update. Your sessions are still running.\"');
      }
      res.set('Content-Type', 'application/json; charset=utf-8');
      res.set('Content-Length', String(bodyBuffer.byteLength));
      const mainReceiptAndSend = Math.max(0, Math.round(performance.now() - sendStarted));
      const phaseTimings = { ...(result.phaseTimings || {}), prelude, mainReceiptAndSend };
      res.set('X-Queue-All-Phase-Timings', _queueAllPhaseSummary(phaseTimings));
      res.set('X-Queue-All-Receipt-To-Send-Ms', String(mainReceiptAndSend));
      res.end(bodyBuffer);
    };

    const revisionCached = authoritativeRead ? { hit: false } : _queueAllRevisionCache.get(requestKey, _queueDataVersion);
    if (revisionCached.hit) {
      try {
        queueAllDiagnostics.record({
          category: 'CACHE_HIT', snapshotCacheHit: true, servedFrom: 'dataRevisionCache',
          totalMs: Date.now() - nowMs, itemCount: revisionCached.value.itemCount || 0,
          projectCount: Object.keys(config.projects || {}).length,
          activeOnly, showAll, days,
        });
      } catch { /* diagnostics must never break the hot path */ }
      sendResult(revisionCached.value);
      return;
    }

    if (!authoritativeRead && cached.hit) {
      try {
        queueAllDiagnostics.record({
          category: 'CACHE_HIT', snapshotCacheHit: true, servedFrom: 'snapshotCache',
          totalMs: Date.now() - nowMs, itemCount: cached.value.itemCount || 0,
          projectCount: Object.keys(config.projects || {}).length,
          activeOnly, showAll, days,
        });
      } catch { /* diagnostics must never break the hot path */ }
      sendResult(cached.value);
      return;
    }

    let result;
    try {
      const buildCurrentResult = async () => {
        const dataVersion = _queueDataVersion;
        const projects = Object.fromEntries(Object.entries(config.projects || {}).map(([slug, project]) => {
          const color = getProjectColor(slug);
          return [slug, {
            path: project?.path || null,
            completionLog: project?.completion_log || 'COMPLETION_LOG.md',
            display_name: project?.display_name || slug,
            settings: project?.settings || {},
            color: color?.hex || null,
          }];
        }));
        const input = {
          params,
          nowMs,
          config: {
            projects,
            modelTiers: config.modelTiers,
            settings: config.settings,
            curatedModels: promptRoutingConfig(config).curatedModels,
            routingEnvironment: promptRoutingConfig(config).routingEnvironment,
            deepseekCliRunner: config.deepseekCliRunner,
            promptReview: typeof getPromptReviewCardConfig === 'function'
              ? getPromptReviewCardConfig()
              : null,
          },
          expectedProjectionHeads: typeof getProjectionExpectedHeads === 'function'
            ? getProjectionExpectedHeads()
            : {},
          activeProcesses: snapshotActiveProcessesForQueueAll(activeCodeProcesses, nowMs),
          dismissedIds: [..._pipelineDismissedIds].map(String),
          dataVersion,
          updatedAt: new Date().toISOString(),
        };
        const built = await queueAllBuild(input, { requestKey: `${requestKey}|v${dataVersion}` });
        const cacheResult = { ...built, dataVersion, cachedAt: Date.now() };
        if (!authoritativeRead) {
          _queueAllRevisionCache.set(requestKey, dataVersion, cacheResult);
          // Keep exactly one mutation-fenced complete response after the short TTL
          // cache expires. A worker timeout may then serve this byte buffer without
          // rebuilding or serializing anything on the request thread.
          _queueAllLastGood.set(requestKey, cacheResult);
        }
        log(`[queue-all-build-worker] key=${requestKey} version=${dataVersion} worker_db_and_serialization_ms=${built.workerMs || 0} payload_bytes=${built.payloadBytes || 0} items=${built.itemCount || 0}`);
        return cacheResult;
      };
      result = authoritativeRead
        ? await buildCurrentResult()
        : await _queueAllResponseCache.getOrLoad(requestKey, buildCurrentResult, { ttlMs: QUEUE_ALL_TTL_MS });
      sendResult(result);
    } catch (error) {
      log(`[queue/all] worker unavailable for ${requestKey}: ${error?.message || error}`);
      const lastGood = authoritativeRead ? null : _queueAllLastGood.get(requestKey);
      if (lastGood?.bodyBuffer) {
        sendResult(lastGood, { stale: true });
        return;
      }
      res.status(503).type('application/json; charset=utf-8').send(
        '{"items":null,"capped":false,"limit":null,"total":null,"activeOnly":false,"error":"queue_temporarily_unavailable","message":"Queue data could not be loaded; Orbit is still running, try again in a moment."}'
      );
    }
  };
  // #5209/#7414 — the worker owns the canonical final bytes, including completion,
  // projection, status reconciliation, server-authored sections, history notes,
  // QA, and response-counter overlays. There is no in-process fallback builder.
  app.get(
    '/queue/all',
    requireLocalhostOrToken,
    _queueAllWorkerHandler,
  );

  // POST /queue/unblock — re-scan merge markers and resume a paused queue if clean.
  // Auth mirrors POST /api/sandbox/sessions: localhost-only mutation endpoint.
  app.post('/queue/unblock', requireLocalhost, express.json(), async (req, res) => {
    const project = String(req.body?.project || '').trim();
    if (!project) return res.status(400).json({ error: 'project is required' });
    if (!config.projects[project]) return res.status(404).json({ error: `Project '${project}' not found.`, available: Object.keys(config.projects) });
    const scan = await scanQueueMergeMarkers(project);
    if (scan.ok) {
      const releasedPrePullHolds = typeof releasePrePullFailureHolds === 'function'
        ? releasePrePullFailureHolds(project)
        : 0;
      broadcastDeployEvent({ type: 'queue-updated', project });
      // Phase 3c-2 (#1881b): typed queue:changed — waiting rows released.
      broadcastDeployEvent({ type: 'queue:changed', project, status: 'pending' });
      return res.json({ ok: true, releasedPrePullHolds });
    }
    return res.json({ ok: false, files: scan.files || [] });
  });

  // Operator concerns are evidence-scoped. Never substitute the merge-marker
  // scan above for a concern-specific check just because both actions say re-scan.
  app.post('/queue/operator-concern/recheck', requireLocalhost, express.json(), async (req, res) => {
    const project = String(req.body?.project || '').trim();
    const kind = String(req.body?.kind || '').trim();
    if (!project) return res.status(400).json({ ok: false, checked: false, error: 'project is required' });
    if (!config.projects[project]) return res.status(404).json({ ok: false, checked: false, error: `Project '${project}' not found.` });
    if (typeof recheckOperatorConcern !== 'function') {
      return res.status(503).json({ ok: false, checked: false, error: 'Operator concern re-check is unavailable.' });
    }
    const result = await recheckOperatorConcern(project, kind);
    return res.status(result.checked ? 200 : 409).json(result);
  });

  app.post('/api/queue/:project/quarantine/recover', requireLocalhost, express.json(), (req, res) => {
    return handleCommitQuarantineRecovery({
      req,
      res,
      config,
      queuePausedReasons: _queuePausedReasons,
      setQueuePauseState,
      broadcastDeployEvent,
      resolveOwnership: (projectPath, evidence) => liveRunOwnershipForQuarantine(projectPath, evidence?.classifications || []),
      log,
    });
  });

  app.post('/queue/merge-conflict-auto-fix', requireLocalhost, express.json(), async (req, res) => {
    const project = String(req.body?.project || '').trim();
    if (!project) return res.status(400).json({ error: 'project is required' });
    if (!config.projects[project]) return res.status(404).json({ error: `Project '${project}' not found.`, available: Object.keys(config.projects) });

    const reason = _queuePausedReasons.get(project);
    const files = Array.isArray(reason?.files) ? reason.files.filter(Boolean) : [];
    if (!files.length) {
      return res.status(409).json({ error: 'No merge-conflict pause is active for this project.' });
    }

    const fileList = files.join(', ');
    const numberedFiles = files.map((f, idx) => `${idx + 1}. ${f}`).join('\n');
    const content = [
      `[Orbit] Prompt #NEXT — Auto-fix merge conflicts`,
      'complexity: medium',
      'audit: false',
      '',
      '## Context',
      'Orbit paused this project because merge conflict markers are present in the working tree.',
      `Resolve merge conflicts in the following files:\n${numberedFiles}`,
      '',
      '## Task',
      '1. Run `git diff --name-only --diff-filter=U` and inspect the named files for real conflict markers.',
      '2. For each file, open it and resolve ALL conflict markers one by one. For each conflict, prefer the incoming change (theirs) unless the current change (ours) is clearly more recent or intentional based on surrounding context. Never leave a conflict marker unresolved.',
      '3. After all files are resolved, run `git add` on each resolved file only.',
      '4. Run `git stash list`. Only run `git stash drop` if the top stash message clearly starts with an Orbit conflict-stash prefix such as `Orbit conflict-stash:` or `orbit-conflict-stash:`. If the stash has any other message, leave it alone.',
      '5. Report exactly which resolution choice was made for each conflict.',
      '',
      '## Verification',
      '- `git diff --name-only --diff-filter=U` reports no unmerged files and no real conflict markers remain.',
      `- These files are staged after resolution: ${fileList}`,
      '- No stash is dropped unless its message has the Orbit conflict-stash prefix.',
    ].join('\n');

    const result = await queuePromptWithAtomicNumber(project, content, 'pending', null, {
      source: 'merge-conflict-autofix',
      kind: 'merge-conflict-autofix',
      conflictFiles: files,
      conflictReason: reason.reason || 'merge_conflict_markers',
    });
    if (!result.success) return res.status(500).json(result);

    _kickOffMemtracePreflight(result.id, project, result.content || content);
    broadcastDeployEvent({ type: 'queue-updated', project });
    spawnClaudeCode(project, 'merge-conflict-autofix', result.id);
    res.json({ ok: true, queueRowId: result.id, assignedNumber: result.assignedNumber, files });
  });

  // GET /queue/summary — local-calendar-day completion summary across all projects
  app.get('/queue/summary', async (req, res) => {
    syncProjectsFromDisk();
    const now = new Date();
    const cutoff = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const summary = [];

    for (const [slug, proj] of Object.entries(config.projects)) {
      try {
        const entries = await _getCompletionEntries(slug, config);
        const recentEntries = entries.filter(e => {
          if (!e.date) return false;
          const d = e.date.trim();
          // Date-only entries: use end-of-day so "2026-04-11" entries are included today
          const t = /^\d{4}-\d{2}-\d{2}$/.test(d)
            ? new Date(d + 'T23:59:59').getTime()
            : new Date(d).getTime();
          if (isNaN(t)) return false;
          return t >= cutoff.getTime();
        });
        if (recentEntries.length === 0) continue;
        const labels = recentEntries.map(e => e.number).filter(Boolean);
        const c = getProjectColor(slug);
        summary.push({
          project: slug,
          projectName: proj.display_name || slug,
          color: c.hex,
          count: recentEntries.length,
          minPrompt: labels.length ? labels[labels.length - 1] : null,
          maxPrompt: labels.length ? labels[0] : null,
          entries: recentEntries.map(e => ({ number: e.number, description: e.description, notes: e.notes || null, status: e.status || null })),
        });
      } catch { /* ignore */ }
    }

    summary.sort((a, b) => b.count - a.count);
    const total = summary.reduce((s, p) => s + p.count, 0);
    const generatedNow = new Date();
    const etParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'long', month: 'short', day: 'numeric', year: 'numeric',
      hour: 'numeric', minute: '2-digit', hour12: true,
    }).formatToParts(generatedNow);
    const get = type => (etParts.find(p => p.type === type) || {}).value || '';
    const generatedAt = `${get('weekday')}, ${get('month')} ${get('day')}, ${get('year')} at ${get('hour')}:${get('minute')} ${get('dayPeriod')} ET`;
    res.json({ projects: summary, total, generatedAt });
  });

  // GET /changelog/latest — read the last changelog saved before #8579 retired the
  // weekly AI changelog job. Nothing writes new ones; old files stay readable.
  app.get('/changelog/latest', (_req, res) => {
    const changelogsDir = join(orbitDir, 'changelogs');
    try {
      if (!fsExistsSync(changelogsDir)) return res.json({ changelog: null, generated_at: null });
      const files = readdirSync(changelogsDir)
        .filter(f => /^changelog-.*\.md$/.test(f))
        .sort()
        .reverse();
      if (!files.length) return res.json({ changelog: null, generated_at: null });
      const content = readFileSync(join(changelogsDir, files[0]), 'utf8');
      const dc = loadConfig();
      res.json({ changelog: content, generated_at: dc.last_changelog_generated || null, filename: files[0] });
    } catch (err) {
      res.json(queueError({ changelog: null, generated_at: null }));
    }
  });

  // POST /apollo/generate — the Daily Summary recap.
  // #8582 — the recap is agent work: Orbit records it for the connected agent
  // and returns the ready-made prompt; a recap the agent finished for the same
  // activity is returned as text. No model is called on any path.
  app.post('/apollo/generate', express.json({ limit: '1mb' }), async (req, res) => {
    const { prompt, systemPrompt: customSystemPrompt } = req.body || {};
    if (!prompt) return res.status(400).json({ error: '"prompt" field is required.' });
    const instructions = customSystemPrompt || 'You are a concise daily summary generator. Provide a specific, professional update based on completion stats.';
    const slugs = Object.keys(config.projects || {});
    const project = slugs.includes('orbit') ? 'orbit' : (slugs[0] || 'orbit');
    const target = `recap:${createHash('sha256').update(String(prompt)).digest('hex').slice(0, 24)}`;
    const agentWork = getAgentWorkService();
    const done = agentWork.latestResult({ project, kind: 'daily_summary', target, maxAgeMs: 24 * 60 * 60 * 1000 });
    if (done?.result?.text) return res.json({ text: done.result.text, source: 'agent' });
    const recorded = agentWork.record({
      project,
      kind: 'daily_summary',
      target,
      input: { mode: 'recap', instructions, activity: String(prompt).slice(0, 60_000) },
    });
    res.json({ text: '', awaitingAgent: true, agentWork: recorded.receipt, prompt: recorded.prompt });
  });

  // ==========================================================================
  // Timeline endpoints
  // ==========================================================================

  function _getTimelinePath(slug) {
    const p = config.projects[slug];
    if (!p?.path) return null;
    return join(p.path, p.context_dir || 'context', 'timeline.json');
  }

  function _readTimelineData(slug) {
    const tp = _getTimelinePath(slug);
    if (!tp) return { manualEvents: [] };
    try { return JSON.parse(readFileSync(tp, 'utf8')); } catch { return { manualEvents: [] }; }
  }

  function _writeTimelineData(slug, data) {
    const tp = _getTimelinePath(slug);
    if (!tp) throw new Error('No timeline path for project.');
    mkdirSync(dirname(tp), { recursive: true });
    writeFileSync(tp, JSON.stringify(data, null, 2), 'utf8');
  }

  // GET /timeline/:project — auto-detected + manual events
  app.get('/timeline/:project', requireLocalhostOrToken, async (req, res) => {
    const { project: slug } = req.params;

    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const autoEvents = [];

    // Parse completion log
    let entries = [];
    try { entries = await _getCompletionEntries(slug, config); } catch { /* empty */ }

    // Project started event
    const oldest = entries.length > 0 ? entries[entries.length - 1] : null;
    const startDate = project.created_at || (oldest?.date ? oldest.date.slice(0, 10) : null);
    autoEvents.push({
      id: 'auto:started',
      date: startDate,
      title: 'Project started',
      emoji: '🚀',
      status: 'completed',
      source: 'auto',
    });

    // First prompt shipped (oldest entry)
    if (oldest?.date) {
      autoEvents.push({
        id: 'auto:first-prompt',
        date: oldest.date.slice(0, 10),
        title: 'First prompt shipped',
        description: `#${oldest.number}: ${oldest.description}`,
        emoji: '✨',
        status: 'completed',
        source: 'auto',
      });
    }

    // Prompt milestones
    const totalCount = entries.length;
    for (const milestone of [50, 100, 200, 300, 400, 500, 750, 1000]) {
      if (totalCount >= milestone) {
        // entries sorted newest-first; entry at index (totalCount - milestone) was the milestone entry
        const mEntry = entries[totalCount - milestone];
        if (mEntry?.date) {
          autoEvents.push({
            id: `auto:milestone-${milestone}`,
            date: mEntry.date.slice(0, 10),
            title: `${milestone} prompts shipped`,
            emoji: milestone >= 500 ? '🎉' : milestone >= 100 ? '💯' : '📊',
            status: 'completed',
            source: 'auto',
          });
        }
      }
    }

    // Phase completions from roadmap.md
    const roadmapPath = join(project.path, project.context_dir || 'context', 'roadmap.md');
    try {
      const roadmapContent = readFileSync(roadmapPath, 'utf8');
      const lines = roadmapContent.split('\n');
      let currentPhase = null;
      const phases = [];
      for (const line of lines) {
        if (/^##\s/.test(line)) {
          currentPhase = { title: line.replace(/^##\s+/, '').trim(), items: [] };
          phases.push(currentPhase);
        } else if (/^-\s+\[[ xX]\]/.test(line) && currentPhase) {
          currentPhase.items.push({ checked: /^-\s+\[[xX]\]/.test(line) });
        }
      }
      for (const phase of phases) {
        if (phase.items.length === 0) continue;
        if (phase.items.every(i => i.checked)) {
          autoEvents.push({
            id: `auto:phase:${phase.title}`,
            date: null,
            title: `Phase complete: ${phase.title}`,
            description: `${phase.items.length} items`,
            emoji: '✅',
            status: 'completed',
            source: 'auto',
          });
        }
      }
    } catch { /* no roadmap */ }

    // Manual events
    const timelineData = _readTimelineData(slug);
    const manualEvents = (timelineData.manualEvents || []).map(e => ({ ...e, source: 'manual' }));

    const allEvents = [...autoEvents, ...manualEvents].filter(e => e.title);
    res.json({ events: allEvents, totalPrompts: totalCount });
  });

  // POST /timeline/:project/events — add manual event
  app.post('/timeline/:project/events', requireLocalhostOrToken, express.json(), (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: 'Project not found.' });
    const { date, title, description, status, emoji } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: 'Title is required.' });
    const data = _readTimelineData(slug);
    const event = {
      id: `evt_${randomUUID().slice(0, 8)}`,
      date: date || new Date().toISOString().slice(0, 10),
      title: title.trim(),
      description: description?.trim() || '',
      status: status || 'completed',
      emoji: emoji || '',
    };
    data.manualEvents = data.manualEvents || [];
    data.manualEvents.push(event);
    _writeTimelineData(slug, data);
    res.json({ ok: true, event });
  });

  // PUT /timeline/:project/events/:id — update manual event
  app.put('/timeline/:project/events/:id', requireLocalhostOrToken, express.json(), (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: 'Project not found.' });
    const { date, title, description, status, emoji } = req.body;
    if (!title?.trim()) return res.status(400).json({ error: 'Title is required.' });
    const data = _readTimelineData(slug);
    const idx = (data.manualEvents || []).findIndex(e => e.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Event not found.' });
    data.manualEvents[idx] = {
      ...data.manualEvents[idx],
      date: date || data.manualEvents[idx].date,
      title: title.trim(),
      description: description?.trim() || '',
      status: status || data.manualEvents[idx].status,
      emoji: emoji !== undefined ? emoji : data.manualEvents[idx].emoji,
    };
    _writeTimelineData(slug, data);
    res.json({ ok: true, event: data.manualEvents[idx] });
  });

  // DELETE /timeline/:project/events/:id — remove manual event
  app.delete('/timeline/:project/events/:id', requireLocalhostOrToken, (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: 'Project not found.' });
    const data = _readTimelineData(slug);
    const before = (data.manualEvents || []).length;
    data.manualEvents = (data.manualEvents || []).filter(e => e.id !== id);
    if (data.manualEvents.length === before) return res.status(404).json({ error: 'Event not found.' });
    _writeTimelineData(slug, data);
    res.json({ ok: true });
  });

  // POST /timeline/:project/graphic — generate shareable HTML via Apollo
  app.post('/timeline/:project/graphic', requireLocalhostOrToken, express.json(), async (req, res) => {
    const { project: slug } = req.params;
    const project = config.projects[slug];
    if (!project) return res.status(404).json({ error: 'Project not found.' });
    const { events = [], projectName } = req.body;

    const completedEvents = events.filter(e => e.status !== 'planned');
    const plannedEvents   = events.filter(e => e.status === 'planned');

    const eventsText  = completedEvents.length > 0
      ? completedEvents.map(e => `${e.date || 'Unknown date'}: ${e.emoji || ''} ${e.title}${e.description ? ' — ' + e.description : ''}`).join('\n')
      : 'No completed milestones yet.';
    const plannedText = plannedEvents.length > 0
      ? plannedEvents.map(e => `${e.date || 'TBD'}: ${e.emoji || ''} ${e.title}${e.description ? ' — ' + e.description : ''}`).join('\n')
      : '';

    const genDate = new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    const apolloPrompt = `Generate a self-contained, visually polished HTML page as a shareable "project story" timeline card for "${projectName || slug}".

COMPLETED MILESTONES:
${eventsText}
${plannedText ? `\nUPCOMING:\n${plannedText}` : ''}

Requirements:
- Single HTML file with all CSS inlined, zero external dependencies
- Dark navy background (#0f172a)
- Centered layout, max-width 680px, auto side margins, 40px top/bottom padding
- Large project name (white, 700 weight, ~2rem) and subtitle "Built with Orbit" in electric blue (#3b82f6)
- Vertical timeline: thin connecting line (#1e3a5f), each completed event gets a filled circle (#3b82f6)
- Year section dividers: "── 2026 ──────────────" styled in muted gray (#475569)
- Completed event rows: date in muted gray (#64748b, font-size 0.75rem), emoji, then bold white title, optional description in #94a3b8
- If upcoming events exist: "UPCOMING" header with dashed left border, hollow circle dots
- Subtle per-event background: rgba(255,255,255,0.02), border-radius 8px, padding 12px
- Footer: "Generated by Orbit · ${genDate}" in #334155
- Return ONLY the complete HTML document starting with <!DOCTYPE html>, no markdown fences, no explanation`;

    let apiKey = null, provider = 'google', model = getSivantsModel('other', loadConfig());
    for (const name of ['google', 'gemini', 'google-api', 'gemini-api', 'google_api_key', 'GOOGLE_API_KEY']) {
      try { apiKey = getSecret(name); if (apiKey) break; } catch { /* ignore */ }
    }
    if (!apiKey) {
      try { apiKey = getSecret('anthropic'); if (apiKey) { provider = 'anthropic'; model = 'claude-haiku-5-5'; } } catch { /* ignore */ }
    }
    if (!apiKey) return res.status(400).json({ error: 'No API key found for Apollo generation.' });

    try {
      const { text } = await chatOnce({
        messages: [{ role: 'user', content: apolloPrompt }],
        provider, model, apiKey,
        systemPrompt: 'You are an expert web designer. Return only valid HTML starting with <!DOCTYPE html>, no markdown fences.',
      });
      let html = text.trim();
      if (html.startsWith('```')) html = html.replace(/^```[a-z]*\n?/, '').replace(/\n?```$/, '').trim();

      const ctxDir = join(project.path, project.context_dir || 'context');
      mkdirSync(ctxDir, { recursive: true });
      const outPath = join(ctxDir, 'timeline-graphic.html');
      writeFileSync(outPath, html, 'utf8');
      log(`[timeline] Graphic saved: ${outPath}`);
      res.json({ ok: true, html, path: outPath });
    } catch (err) {
      log(`[timeline] Graphic generation error: ${err.message}`);
      res.status(500).json(queueError());
    }
  });

  // GET /queue/:project — all queue rows for a project (newest first)
  function _normalizeDependsOnInput(value) {
    return normalizeQueueDependsOnInput(value);
  }

  function _applyDependsOnToContent(content, dependsOn) {
    const lines = String(content || '').split(/\r?\n/);
    const depIndex = lines.findIndex((line, idx) => idx < 10 && /^depends_on\s*:/i.test(line.trim()));
    if (dependsOn) {
      const depLine = `depends_on: ${dependsOn}`;
      if (depIndex >= 0) lines[depIndex] = depLine;
      else lines.splice(Math.min(2, lines.length), 0, depLine);
    } else if (depIndex >= 0) {
      lines.splice(depIndex, 1);
    }
    return lines.join('\n');
  }

  function _getRowDependsOnText(row) {
    const fromColumn = normalizeQueueDependsOnInput(row?.depends_on, { strict: false });
    if (fromColumn) return fromColumn;
    const fromContent = parseDependsOn(row?.content || '').join(', ');
    return normalizeQueueDependsOnInput(fromContent, { strict: false });
  }

  function _getRowDependsOnList(row) {
    return getQueueEntryDependencies(row);
  }

  function _getDependencyQueueRows(project, promptNumber) {
    const match = String(promptNumber || '').trim().match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?(.+)$/i);
    const slug = String(match?.[1] || project || '').trim().toLowerCase();
    const base = String(match?.[2] || '').replace(/^#/, '').trim().toLowerCase().match(/^(\d+)/)?.[1] || null;
    if (!slug || !base) return [];
    return getDb().prepare(
      `SELECT * FROM prompts
        WHERE project = ?
          AND (lower(prompt_number) LIKE ? OR lower(authoritative_prompt_number) = ?)
        ORDER BY created_at ASC, id ASC`,
    ).all(slug, `${base}%`, base).filter(row => (
      String(row?.prompt_number || row?.authoritative_prompt_number || '').trim().toLowerCase().match(/^(\d+)/)?.[1] === base
    ));
  }

  function _dependencyProjectionLookup(project) {
    let entries = [];
    try {
      const payload = getProjectionStatusEntriesCacheOnly?.(project);
      entries = Array.isArray(payload) ? payload : (payload?.entries || []);
    } catch { entries = []; }
    const lookup = new Map();
    for (const entry of entries) {
      const label = String(entry?.number || '').replace(/^#/, '').trim().toLowerCase();
      if (!label) continue;
      lookup.set(label, entry);
      const base = label.match(/^(\d+)/)?.[1];
      if (base && !lookup.has(base)) lookup.set(base, entry);
    }
    return dep => {
      const label = String(dep || '').replace(/^#/, '').trim().toLowerCase();
      return lookup.get(label) || lookup.get(label.match(/^(\d+)/)?.[1]) || null;
    };
  }

  function _resolveQueueDependencies(row, decisionOptions = {}) {
    const supersededDeps = new Set(parseSupersedes(row?.content || '').map(dep => String(dep || '').replace(/^#/, '').trim().toLowerCase()));
    const deps = _getRowDependsOnList(row).filter(dep => !supersededDeps.has(String(dep || '').replace(/^#/, '').trim().toLowerCase()));
    if (!deps.length) return { ...decideDependencyLaunch([], decisionOptions), deps, evaluations: [] };
    const projectCfg = config.projects[row.project];
    const logPath = projectCfg ? join(projectCfg.path, projectCfg.completion_log || 'COMPLETION_LOG.md') : null;
    const projectionFor = _dependencyProjectionLookup(row.project);
    const evaluations = [];
    for (const dep of deps) {
      const depProject = String(dep).split('#')[0] !== String(dep) ? String(dep).split('#')[0].toLowerCase() : row.project;
      const depCfg = config.projects[depProject];
      const depLogPath = depCfg ? join(depCfg.path, depCfg.completion_log || 'COMPLETION_LOG.md') : null;
      const depRows = _getDependencyQueueRows(row.project, dep);
      evaluations.push(resolveDependencySatisfaction({
        dependency: dep,
        projectionEntry: projectionFor(dep),
        queueRows: depRows,
        logShipped: isPromptShipped(String(dep).split('#').pop(), depLogPath || logPath),
      }));
    }
    return { ...decideDependencyLaunch(evaluations, decisionOptions), deps, evaluations };
  }

  function _logDependencyLaunchDecisions(entry, resolution, source = 'initial-dispatch') {
    for (const evaluation of resolution.evaluations || []) {
      const action = evaluation.satisfied ? 'launch' : 'hold';
      log(`[dependency-decision] ${JSON.stringify({
        dependentQueueRow: Number(entry.id),
        dependency: String(evaluation.dependency || ''),
        dependencyProject: String(evaluation.dependency || '').includes('#')
          ? String(evaluation.dependency).split('#')[0].trim().toLowerCase()
          : String(entry.project || '').trim().toLowerCase(),
        resolvedState: String(evaluation.resolvedState || 'UNRESOLVED'),
        evidenceSource: String(evaluation.reason || 'unknown'),
        approvalAuthority: resolution.approvalAuthority,
        priorStatus: String(entry.status || ''),
        selectedNextStatus: resolution.nextStatus,
        source,
        action,
      })}`);
    }
  }

  function _probeApprovalGate(entry) {
    const resolution = _resolveQueueDependencies(entry, {
      approved: true,
      approvalAuthority: 'approval-action',
      freeSlotAvailable: true,
    });
    _logDependencyLaunchDecisions(entry, resolution, 'initial-dispatch');
    if (!resolution.ready) return { ok: false, kind: 'dependency', resolution };
    try {
      const slot = readExecutionSlotStatus(entry.project);
      const validConstraint = slot?.constraint === null || slot?.constraint === 'project' || slot?.constraint === 'global';
      const validFiniteCapacity = value => Number.isFinite(Number(value)) && Number(value) >= 0;
      const validGlobalCapacity = slot?.global?.monitoringOnly === true
        ? slot.global.limit === null && slot.global.remaining === null
        : validFiniteCapacity(slot?.global?.limit) && validFiniteCapacity(slot?.global?.remaining);
      if (typeof slot?.available !== 'boolean'
        || !validConstraint
        || !slot?.project
        || !slot?.global
        || !validFiniteCapacity(slot.project.occupied)
        || !validFiniteCapacity(slot.project.limit)
        || !validFiniteCapacity(slot.project.remaining)
        || typeof slot.project.available !== 'boolean'
        || !validFiniteCapacity(slot.global.occupied)
        || !validGlobalCapacity
        || typeof slot.global.available !== 'boolean') {
        throw new TypeError('getExecutionSlotStatus returned an invalid capacity snapshot');
      }
      return slot.available
        ? { ok: true, kind: 'ready', resolution, slot }
        : { ok: false, kind: 'capacity', resolution, slot };
    } catch (error) {
      return {
        ok: false,
        kind: 'capacity_error',
        resolution,
        error: error?.message || String(error),
      };
    }
  }

  function _gateApprovalOnDependencies(entry, options = {}) {
    const probe = options.probe || _probeApprovalGate(entry);
    const { resolution } = probe;
    if (probe.kind === 'capacity_error') return probe;
    const persistHeldApproval = () => {
      let mint;
      try {
        mint = options.existingAuthority === true ? { ok: true } : queueApprovePrompt(entry.id, {
          actor: options.actor || 'operator',
          surface: options.surface || 'dashboard',
          deferEmit: true,
        });
      } catch (mintError) {
        const error = mintError?.message || String(mintError);
        log(`[approval-receipt] q${entry.id}: held approval receipt write threw — ${error}`);
        return { ok: false, kind: 'approval_error', error };
      }
      if (!mint?.ok) {
        const error = mint?.error || 'durable approval receipt could not be recorded';
        log(`[approval-receipt] q${entry.id}: held approval could not mint receipt — ${error}`);
        return { ok: false, kind: 'approval_error', error };
      }
      recordHumanPromptApproval(entry.id);
      const cascade = queuePreApproveWaitingDependencyChain(
        entry.project,
        [entry.prompt_number || parsePromptNumber(entry.content)],
      );
      return { ok: true, mint, cascade };
    };
    if (probe.kind === 'dependency') {
      // Approval is authority, while the dependency is only a timing gate. The
      // old branch wrote pre_approved=1 without a receipt and returned success,
      // so the card said Approved until dependency release exposed the missing
      // authority and put the Approve button back (Store #182/#183, q827/q828).
      // Persist the receipt first and cascade it through the waiting chain.
      const heldApproval = persistHeldApproval();
      if (!heldApproval.ok) return heldApproval;
      queueSetWaiting(entry.id, resolution.waitingFor, {
        preApproved: true,
        reviewAcknowledged: options.reviewAcknowledged === true,
        status: resolution.nextStatus,
        reason: 'depends_on',
        deferEmit: options.deferEmit === true,
      });
      if (!options.deferEmit) broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
      return { ok: false, kind: 'dependency', resolution, cascade: heldApproval.cascade };
    }
    if (probe.ok) return probe;
    const { slot } = probe;
    // The person approved this row; capacity only defers WHEN it runs. Minting
    // the receipt here is what stops a capacity hold producing a permanently
    // undispatchable row: without it the row carries `pre_approved` but no
    // authority record, and dispatch rejects it forever with
    // `approval-receipt-missing` while the card shows it as approved.
    // Measured 8/22 on q10892/q10897: both flipped pending_approval -> pending
    // in the same second via approve-all's capacity branch, with zero receipts.
    const heldApproval = persistHeldApproval();
    if (!heldApproval.ok) return heldApproval;
    queueSetWaiting(entry.id, resolution.waitingFor, {
      preApproved: true,
      reviewAcknowledged: options.reviewAcknowledged === true,
      status: 'pending',
      reason: 'no_execution_slot',
      note: `Held (approved) — no execution slot (${slot.constraint}: ${slot[slot.constraint].occupied}/${slot[slot.constraint].limit})`,
      capacitySnapshot: slot,
      deferEmit: options.deferEmit === true,
    });
    if (!options.deferEmit) broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    return { ok: false, kind: 'capacity', resolution, slot, cascade: heldApproval.cascade };
  }

  function _approvalGateResponse(gate, extra = {}) {
    const normalizedExtra = extra.entry
      ? { ...extra, entry: normalizeQueueProjectionRow(extra.entry) }
      : extra;
    if (gate.kind === 'capacity_error') {
      return {
        status: 503,
        body: {
          ok: false,
          error: `Could not read live execution capacity: ${gate.error}`,
          code: 'execution_capacity_unavailable',
          ...normalizedExtra,
        },
      };
    }
    if (gate.kind === 'approval_error') {
      return {
        status: 500,
        body: {
          ok: false,
          error: `Approval could not be recorded durably: ${gate.error}`,
          code: 'approval_receipt_write_failed',
          ...normalizedExtra,
        },
      };
    }
    if (gate.kind === 'capacity') {
      return {
        status: 200,
        body: {
          ok: true,
          waiting: true,
          capacityBlocked: true,
          dependencyBlocked: false,
          waitingReason: 'no_execution_slot',
          capacity: gate.slot,
          occupants: gate.slot?.occupants || [],
          pre_approved: true,
          preApproved: true,
          ...normalizedExtra,
        },
      };
    }
    return {
      status: 200,
      body: {
        ok: true,
        waiting: true,
        capacityBlocked: false,
        dependencyBlocked: true,
        waitingReason: 'depends_on',
        waitingFor: gate.resolution.waitingFor,
        pre_approved: true,
        preApproved: true,
        ...normalizedExtra,
      },
    };
  }

  function _laneRefusal(entry, slots, accepted) {
    const occupants = Array.isArray(slots?.occupants) ? slots.occupants : [];
    return {
      error: executionLaneRefusalMessage(entry?.project, slots),
      code: 'no_lane_available',
      constraint: slots?.constraint || null,
      occupants,
      entry: normalizeQueueProjectionRow(accepted),
    };
  }

  function _safeGetRowDependsOnText(row) {
    try {
      return _getRowDependsOnText(row);
    } catch {
      return null;
    }
  }

  // GET /queue/:project/:id/content — narrow content lookup for an expanded
  // pipeline card. Keep this before the project feed so a single card never
  // has to deserialize every prompt body in the project.
  app.get('/queue/:project/:id/content', requireLocalhostOrToken, (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const rowId = Number(id);
    if (!Number.isSafeInteger(rowId) || rowId <= 0) return res.status(400).json({ error: 'valid numeric id required' });
    const row = queueGetById(rowId);
    if (!row || row.project !== slug) return res.status(404).json({ error: 'Queue row not found' });
    // The renderer owns the bounded prompt-content cache. This payload stays
    // deliberately small so retries cannot amplify a slow queue projection.
    res.json({ id: row.id, content: typeof row.content === 'string' ? row.content : String(row.content || '') });
  });

  app.get('/queue/:project', requireLocalhostOrToken, (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const requestedLimit = req.query.limit ? parseInt(req.query.limit, 10) : 50;
    // Perf recovery lane F: this handler enriches and stringifies every row on
    // the main loop, and `limit` was caller-controlled with NO upper bound —
    // measured 300-620ms response-flush event-loop blocks. Cap matches
    // orbit_queue_list's own 500-row ceiling.
    const QUEUE_PROJECT_MAX_LIMIT = 500;
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, QUEUE_PROJECT_MAX_LIMIT)
      : 50;
    const rows = getQueueHistory(slug, { limit });
    attachLaunchAttemptHistory(getDb(), rows);
    let agentReviewTags = {};
    try { agentReviewTags = agentReviewTagsForRows(getDb(), rows.map(row => row.id)); } catch { /* display-only */ }
    // Enrich rows with parsed prompt number + parallel session info + elapsed time
    const now = Date.now();
    for (const row of rows) {
      try {
        if (typeof row.metadata === 'string' && row.metadata) {
          try { row.metadata = JSON.parse(row.metadata); } catch { /* preserve malformed metadata for diagnostics */ }
        }
        row.effortPlan = resolvePromptRoutingPlan(row, promptRoutingConfig(config));
        row.agentReview = agentReviewItemState(row, config, agentReviewTags[Number(row.id)] || null);
        row.heartbeat = row.metadata && typeof row.metadata === 'object' ? row.metadata.heartbeat || null : null;
        row.heartbeatEnrolled = !!row.heartbeat?.enrolled;
        const parsed = row.authoritative_prompt_number || row.prompt_number || parsePromptNumber(row.content);
        row.promptNumber = parsed || row.id;
        row.promptNumberParsed = !!parsed;
        row.updatedAt = row.updated_at || null;
        row.launchFailureCount = row.launch_failure_count || 0;
        row.dependsOn = _safeGetRowDependsOnText(row);
        if (['pending_approval', 'pending_review', 'pending', 'queued', 'retrying', 'waiting'].includes(String(row.status || '').toLowerCase())) {
          try {
            Object.assign(row, buildDispatchApprovalProjection(resolveDispatchApproval(row, {
              db: getDb(),
              projectPolicy: readProjectDispatchPolicy(row.project, config),
            })));
          } catch {
            Object.assign(row, buildUnavailableDispatchApprovalProjection());
          }
        }
        if (row.status === 'running') {
          for (const [, entry] of activeCodeProcesses) {
            if (entry.queueRowId === row.id && entry.source === 'queue') {
              row.conflictWarning = entry._conflictWarning || null;
              row.silentStuck = entry._silentAlerted || false;
              row.silentApolloMessage = entry._silentApolloMessage || null;
              if (entry._heartbeat?.enrolled) {
                row.heartbeat = entry._heartbeat;
                row.heartbeatEnrolled = true;
                row.heartbeatAgeMinutes = entry._heartbeat.ageMinutes ?? null;
                row.heartbeatLastBeatAt = entry._heartbeat.lastBeatMs ? new Date(entry._heartbeat.lastBeatMs).toISOString() : null;
                row.heartbeatLostNotified = !!entry._heartbeat.notified;
                row.silentStuck = false;
              }
              if (entry.pid !== null && entry.exitCode === null) {
                row.elapsed = Math.round((now - entry.startTime) / 1000);
                row.startedAt = new Date(entry.startTime).toISOString();
                if (entry._silentAlerted) {
                  const lastActivity = entry.lastActivityTime || entry.startTime || Date.now();
                  row.silentMinutes = Math.round((now - lastActivity) / 60_000);
                }
              }
              break;
            }
          }
        }
      } catch (err) {
        row.promptNumber = row.id;
        row.promptNumberParsed = false;
        row.updatedAt = row.updated_at || null;
        row.launchFailureCount = row.launch_failure_count || 0;
        row.dependsOn = null;
        row.enrichmentError = 'Unable to enrich queue row.';
        log(`[queue/${slug}] Failed to enrich queue row #${row?.id || 'unknown'}: ${err.message}`);
      }
    }
    // Compute isParallel dynamically: true when 2+ rows are running simultaneously
    const runningCount = rows.filter(r => r.status === 'running').length;
    for (const row of rows) {
      if (row.status === 'running') row.isParallel = runningCount >= 2;
    }
    const projectedRows = rows.map(row => normalizeQueueProjectionRow(row));
    applyQueuePositionContract(projectedRows, { nowMs: now });
    const confirmedDisplays = new Map(_confirmedProjectQueueDisplays(slug)
      .map(entry => [Number(entry.queueRowId), entry.queueDisplay]));
    for (const row of projectedRows) {
      const confirmed = confirmedDisplays.get(Number(row.queueRowId ?? row.id));
      if (confirmed) row.queueDisplay = confirmed;
    }
    // Hover prefetches need volatile status fields, not every prompt body.
    // Keep the legacy response unchanged unless the caller explicitly opts out.
    const omitContent = req.query.omitContent === 'true' || req.query.omitContent === '1';
    const responseRows = omitContent
      ? projectedRows.map(({ content, ...row }) => ({ ...row, contentOmitted: true }))
      : projectedRows;
    res.type('application/json; charset=utf-8').send(JSON.stringify(responseRows));
  });

  // DELETE /queue/all/failed — remove all failed entries across all projects
  app.delete('/queue/all/failed', (req, res) => {
    const deleted = clearQueueAllFailed();
    broadcastDeployEvent({ type: 'queue-updated' });
    res.json({ ok: true, deleted });
  });

  // DELETE /queue/:project/failed — remove all failed entries for a project
  app.delete('/queue/:project/failed', (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const deleted = clearQueueFailed(slug);
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    res.json({ ok: true, deleted });
  });

  async function _requestLiveOperatorCancellation({
    slug,
    row,
    sessionId,
    proc,
    kind,
    message,
    archiveRowOnExit = false,
  }) {
    const activeEntry = activeCodeProcesses.get(sessionId);
    if (!activeEntry) return { retained: false, killRequested: false, reason: 'no-active-entry' };
    const currentRow = queueGetById(Number(row.id));
    const planned = planLiveOperatorCancellation({
      row: currentRow,
      entry: proc,
      activeEntry,
      sessionId,
      kind,
      message,
      archiveRowOnExit,
    });
    if (!planned.ok) {
      log(`[queue-cancel] ${slug}: preserving active ownership for q${row.id}; cancellation target was not exact (${planned.reason})`);
      return { retained: true, killRequested: false, reason: planned.reason };
    }
    if (planned.duplicate) {
      return { retained: true, killRequested: false, duplicate: true };
    }

    proc._operatorCancellationRequest = planned.request;
    proc.error = planned.request.message;
    try {
      const termination = await terminateVerifiedRunner(proc, `${kind}: ${sessionId}`, 'operator-cancel');
      if (!termination.ok) {
        planned.request.killError = termination.reason || 'verified-termination-refused';
        return { retained: true, killRequested: false, reason: planned.request.killError };
      }
      return { retained: true, killRequested: true, termination };
    } catch (error) {
      planned.request.killError = error?.message || String(error);
      log(`[queue-cancel] ${slug}: q${row.id} kill request failed; ownership retained for exit/recovery (${planned.request.killError})`);
      return { retained: true, killRequested: false, reason: 'kill-request-failed' };
    }
  }

  // POST /queue/:project/:id/cancel — cancel/delete a prompt (works for ALL statuses)
  app.post('/queue/:project/:id/cancel', async (req, res) => {
    const { project: slug, id } = req.params;
    const entry = queueGetById(Number(id));
    if (!entry) return res.status(400).json({ error: `Queue entry #${id} not found.` });
    // Queue rows outlive a project registration. Resolve the immutable row first
    // so an operator can still cancel an orphan, but never allow the route slug
    // to target a row from another project.
    if (entry.project !== slug) {
      return res.status(404).json({ error: `Queue entry #${id} was not found in '${slug}'.` });
    }
    if (entry.status === 'superseded') return res.json({ ok: true, cancelled: false, superseded: true, alreadySuperseded: true });
    if (entry.status === 'cancelled') return res.json({ ok: true, cancelled: true, alreadyCancelled: true });

    const sessionId = `${slug}--q${id}`;
    const proc = activeCodeProcesses.get(sessionId);
    const projectRoot = config.projects[slug]?.path || null;

    // #7835a — a finalizing_blocked row is cancellable only when it holds no
    // attributable commit and no unpublished work. Otherwise refuse with the
    // reason; Integrate / Abandon integration remain the ways out.
    if (entry.status === 'finalizing_blocked') {
      let blockedCancellation;
      try {
        blockedCancellation = await evaluateBlockedRowCancellation({ db: getDb(), row: entry, projectRoot });
      } catch (evaluationError) {
        blockedCancellation = { allowed: false, reason: `Orbit could not check this prompt for saved work (${evaluationError?.message || evaluationError}).` };
      }
      if (!blockedCancellation.allowed) {
        return res.status(409).json({ ok: false, cancelled: false, error: blockedCancellation.reason, evidence: blockedCancellation.evidence || null });
      }
    }

    // Mark as cancelled by user before killing the process
    const superseded = entry.status === 'finalizing_blocked'
      ? false
      : await markQueueRouteSupersededIfRealCommit({ slug, entry, projectRoot });
    if (!superseded) markCancelledByUser(Number(id));

    // Operator cancellation is durable immediately, but a live child retains
    // its process/session/lock ownership until the existing exit observer settles.
    const cancelMessage = entry.status === 'needs_input' || entry.status === 'awaiting_input'
      ? 'Cancelled by user while awaiting input.'
      : 'Cancelled by user before terminal success.';
    const liveCancel = proc
      ? await _requestLiveOperatorCancellation({
          slug,
          row: entry,
          sessionId,
          proc,
          kind: entry.status === 'needs_input' || entry.status === 'awaiting_input'
            ? 'cancel-needs-input'
            : 'cancel',
          message: cancelMessage,
          archiveRowOnExit: !superseded && entry.status === 'running' && !entry.coordinator_id,
        })
      : { retained: false, killRequested: false, reason: 'no-active-entry' };
    if (!liveCancel.retained) {
      releaseLock(sessionId);
    }
    // Pre-execution cancellation (pending/waiting/etc.): agent never started — no log entry written

    // Move ordinary cancelled rows to the cold history partition. Coordinator
    // children stay hot because durable subtask references keep them in place.
    let archived = false;
    let cleanupRequired = false;
    if (!superseded && !entry.coordinator_id && entry.status !== 'needs_input'
        && entry.status !== 'awaiting_input' && !liveCancel.retained) {
      try {
        archived = queueArchivePrompt(Number(id));
        cleanupRequired = !archived;
      } catch (delErr) {
        // Idempotent: the row is already marked cancelled. Surface cleanup_required, not 500.
        cleanupRequired = true;
        log(`[queue-cancel] ${slug}: row #${id} archive cleanup failed (${delErr?.message || delErr}) — left cancelled, cleanup_required`);
      }
    }
    broadcastDeployEvent({ type: 'queue-updated', project: slug });

    res.json({
      ok: true,
      cancelled: !superseded,
      superseded,
      archived,
      deleted: false,
      cleanupRequired,
      settling: liveCancel.retained,
    });
  });

  // POST /queue/:project/:id/stop-process — stop a specific descendant process (operator clicked only)
  app.post('/queue/:project/:id/stop-process', requireLocalhostOrToken, express.json(), async (req, res) => {
    const { project: slug, id } = req.params;
    const targetPid = Number(req.body?.pid);
    if (!Number.isSafeInteger(targetPid) || targetPid <= 0) {
      return res.status(400).json({ ok: false, error: 'Valid pid is required.' });
    }
    const entry = queueGetById(Number(id));
    if (!entry) return res.status(404).json({ ok: false, error: `Queue entry #${id} not found.` });
    if (entry.project !== slug) {
      return res.status(404).json({ ok: false, error: `Queue entry #${id} was not found in '${slug}'.` });
    }
    if (entry.status !== 'running') {
      return res.status(409).json({ ok: false, error: `Queue entry #${id} is not running (status: ${entry.status}).` });
    }

    const sessionId = `${slug}--q${id}`;
    const proc = activeCodeProcesses.get(sessionId);
    const rootPid = Number(entry.owner_pid ?? proc?.pid);

    // Prompt #7602 Failure condition: the agent process itself cannot be stopped from this control
    if (Number.isSafeInteger(rootPid) && targetPid === rootPid) {
      return res.status(403).json({ ok: false, error: 'Cannot stop the root agent process via stop-process. Use cancel instead.' });
    }

    // Verify target PID belongs to this run's process tree
    const runKey = proc?._processTreeRunKey || `${slug}:${id}:${sessionId}`;
    const job = getProcessTreeAuthority().get(runKey);
    let isMember = false;
    if (job?.owned && typeof job.memberPids === 'function') {
      try {
        const members = (await job.memberPids()) || [];
        isMember = members.map(Number).includes(targetPid);
      } catch (err) {
        log(`[stop-process] q${id}: memberPids check failed (${err?.message || err})`);
      }
    }

    // Also check metadata.runProgressEvidence.longestCommand if job lookup was unavailable
    let meta = {};
    try { meta = typeof entry.metadata === 'string' ? JSON.parse(entry.metadata) : (entry.metadata || {}); } catch { }
    const longestCmdPid = Number(meta.runProgressEvidence?.longestCommand?.pid);
    if (!isMember && longestCmdPid === targetPid) {
      isMember = true;
    }

    if (!isMember) {
      return res.status(403).json({ ok: false, error: `PID ${targetPid} does not belong to run q${id}'s active process tree.` });
    }

    try {
      killPid(targetPid);
      invalidateWindowsProcess(targetPid, 'operator-stop-process');
      log(`[stop-process] Operator stopped descendant process pid=${targetPid} for q${id} (${slug})`);
      res.json({ ok: true, stoppedPid: targetPid });
    } catch (err) {
      log(`[stop-process] Failed to stop pid=${targetPid} for q${id}: ${err?.message || err}`);
      res.status(500).json({ ok: false, error: `Failed to stop PID ${targetPid}: ${err?.message || err}` });
    }
  });

  // Unqueue preserves the original row and returns it to Launchpad in place.
  // Unlike cancel, it never enters terminal/error projections.
  app.post('/queue/:project/:id/unqueue', requireLocalhostOrToken, express.json(), (req, res) => {
    if (req.body?.workBoard === true && !app.locals.workBoardAuthorize?.(req, res)) return;
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ ok: false, error: `Project '${slug}' not found.` });
    const entry = queueGetById(Number(id));
    if (!entry || entry.project !== slug) return res.status(404).json({ ok: false, error: `Queue entry #${id} was not found in '${slug}'.` });
    const result = queueUnqueuePrompt(Number(id), {
      confirmDependents: req.body?.confirmDependents === true,
      actor: req.headers['x-orbit-actor'] || 'operator',
      surface: req.headers['x-orbit-surface'] || 'dashboard',
    });
    if (!result.ok) {
      const status = result.code === 'dependents_require_confirmation' ? 409 : (result.code === 'ineligible' ? 409 : 404);
      return res.status(status).json(result);
    }
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    return res.json(result);
  });

  // POST /queue/:project/:id/force-cancel — force-cancel a stale running prompt
  app.post('/queue/:project/:id/force-cancel', async (req, res) => {
    const { project: slug, id } = req.params;
    const entry = queueGetById(Number(id));
    if (!entry) return res.status(400).json({ error: `Queue entry #${id} not found.` });
    if (entry.project !== slug) {
      return res.status(404).json({ error: `Queue entry #${id} was not found in '${slug}'.` });
    }
    if (entry.status === 'superseded') return res.json({ ok: true, cancelled: false, superseded: true, alreadySuperseded: true });
    if (entry.status === 'cancelled') return res.json({ ok: true, cancelled: true, alreadyCancelled: true });
    const policy = evaluatePipelineAction('force-cancel', entry, {
      staleSinceMinutes: entry.staleSinceMinutes ?? entry.stale_since_minutes,
    });
    if (!policy.allowed) return res.status(409).json({ error: policy.disabledReason, policy });

    // Mark as cancelled by user before killing the process
    const projectRoot = config.projects[slug]?.path || null;
    const superseded = await markQueueRouteSupersededIfRealCommit({ slug, entry, projectRoot });
    if (!superseded) markCancelledByUser(Number(id));

    // Kill any associated process (entire process tree on Windows)
    // Force-cancel only reaches running/awaiting_input/needs_input/stuck — always post-execution
    const sessionId = `${slug}--q${Number(id)}`;
    const proc = activeCodeProcesses.get(sessionId);
    const liveCancel = proc
      ? await _requestLiveOperatorCancellation({
          slug,
          row: entry,
          sessionId,
          proc,
          kind: 'force-cancel',
          message: 'Force-cancelled by user before terminal success.',
          archiveRowOnExit: false,
        })
      : { retained: false, killRequested: false, reason: 'no-active-entry' };
    if (!liveCancel.retained && !superseded) {
      writeQueueRouteResultFileObserveOnly({
        slug,
        entry,
        projectRoot: config.projects[slug]?.path || null,
        parsePromptNumber,
        label: 'queue-force-cancel',
      });
      try {
        _appendCompletionEntry(slug, entry.content, 'applied_cancelled', 'Force-cancelled by user before terminal success.', 'queue-force-cancel', null, Number(id), {
          promptNumber: entry?.prompt_number,
          launchAttemptId: entry?.launch_attempt_id || null,
        });
      } catch { /* logged inside */ }
    }
    // Also clear silent-stuck state
    if (proc) { proc._silentAlerted = false; proc._silentApolloMessage = null; }

    if (!superseded) queueUpdateStatus(Number(id), 'cancelled', 'Force-cancelled by user');
    if (!liveCancel.retained) releaseLock(sessionId);

    log(`[force-cancel] Entry #${id} (${slug}) ${superseded ? 'marked superseded' : 'force-cancelled'}`);
    broadcastDeployEvent({ type: 'queue-updated', project: slug, id: Number(id) });
    broadcastDeployEvent({ type: 'queue:changed', project: slug, id: Number(id), status: superseded ? 'superseded' : 'cancelled' });
    res.json({ ok: true, cancelled: !superseded, superseded, settling: liveCancel.retained });
  });

  // #4033 — Strip stale model-resolution metadata from a failed/stuck row before
  // retry so the re-dispatch re-resolves model + provider from CURRENT tier config
  // instead of the values frozen at the original queue time. (Concrete case: a row
  // queued when High tier = gpt-5.5 must not re-run gpt-5.5 after the user switched
  // all tiers to Claude.) Re-scans prompt content for an explicit `model:` override
  // and re-applies it when present; otherwise leaves model unresolved (NULL column +
  // stripped metadata) so the runner's tier resolution runs fresh at dispatch.
  // Session-continuity state (sandbox_session_id column, resumed_from_id, etc.) is a
  // separate DB column the retry never touches, and the selective metadata strip
  // preserves any continuity keys that do live in metadata.
  function _sanitizeRetryMetadata(rawMetadata, content) {
    let metadata = null;
    if (rawMetadata) {
      try { metadata = JSON.parse(rawMetadata); } catch { metadata = null; }
    }
    const hadMetadata = metadata && typeof metadata === 'object';
    if (!hadMetadata) metadata = {};
    // Model-resolution + failure-diagnostic fields baked in at the original
    // dispatch. These must NOT survive into the retry or it re-runs the dead model.
    const STALE_KEYS = [
      'resolvedModel', 'resolvedProvider', 'modelOverride',
      'resolvedUltracode', 'codexEffortApplied',
      'fallback_to', 'fallback_model', 'fallback_provider',
      'failureReason', 'gitPreflightDirty',
      // Pre-existing strips kept for parity with the prior /:id/retry handler.
      'prePullFailureAttempts', 'prePullLastError',
      // Legacy retry-gate note (no longer written, #8579) describing the attempt
      // that just ended. A resumed row is a new attempt, so it must not carry the
      // old "Orbit stopped retrying" card.
      'jevRetryGate',
    ];
    for (const k of STALE_KEYS) delete metadata[k];

    // Re-scan content fresh for an explicit `model:` override. complexity: tags are
    // deliberately NOT baked in here — the runner resolves those from live tier
    // config at dispatch. Only a user-provided `model:` override is re-applied so an
    // explicit model requirement keeps being honored after retry.
    let modelColumn = null;
    try {
      const parsed = parseContentTagFull(content || '', config?.modelTiers || undefined);
      if (parsed && parsed.modelOverride && parsed.model) {
        metadata.resolvedModel = parsed.model;
        metadata.modelOverride = true;
        if (parsed.provider) metadata.resolvedProvider = parsed.provider;
        modelColumn = parsed.model;
      }
    } catch { /* best-effort: leave model unresolved; runner resolves at dispatch */ }

    // Only serialize metadata back if we actually had some or wrote an override.
    const serialized = (hadMetadata || Object.keys(metadata).length > 0)
      ? JSON.stringify(metadata)
      : (rawMetadata || null);
    return { metadataJson: serialized, modelColumn };
  }

  function _retryIdentityRow(id) {
    return queueGetById(Number(id), { decorateDispatch: false });
  }

  async function _classifyRetryIdentity(row, slug) {
    return await classifyRetryIdentity({
      row,
      db: getDb(),
      projectRoot: config.projects[slug]?.path || null,
      activeCodeProcesses,
    });
  }

  function _sendRetryDecision(res, decision) {
    return res.status(decision?.status || 409).json(decision?.body || {
      ok: false,
      error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      code: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      classification: RETRY_CLASSIFICATIONS.NOT_RETRYABLE,
      nextAction: 'none',
    });
  }

  function _policyRetryRefusal(res, classification) {
    return res.status(409).json({
      ok: false,
      error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      code: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      classification,
      nextAction: 'none',
    });
  }

  function _specificRetryRefusal(res, code, classification, reason) {
    return res.status(409).json({
      ok: false,
      error: code,
      code,
      classification,
      nextAction: 'none',
      reason,
    });
  }

  function _retrySafety(entry, identity) {
    return evaluateSameRowRetrySafety({ db: getDb(), row: entry, identity });
  }

  function _retrySafetyRefusal(res, safety, identity) {
    return safety.allowed || safety.code === RETRY_RESPONSE_CODES.ACTIVE_PROJECT_RUN
      ? null
      : _specificRetryRefusal(res, safety.code, identity.classification, safety.reason);
  }

  function _retryWaitsForProjectIdle(safety) {
    return !safety.allowed && safety.code === RETRY_RESPONSE_CODES.ACTIVE_PROJECT_RUN;
  }

  function _retryPolicyAllowsSameRow(entry, retryIdentity) {
    if (isDependencyBaselineWaitRow(entry)) return false;
    const retryPolicy = evaluatePipelineAction('retry', normalizeQueueProjectionRow(entry));
    const launchFailedSameRow = retryIdentity.classification === RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK
      && String(entry?.status || '').toLowerCase() === 'launch_failed';
    const pausedOwnerlessLaunch = retryIdentity.classification === RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK
      && String(entry?.status || '').toLowerCase() === 'launching'
      && String(entry?.launch_state || '').toLowerCase() === 'paused_launch_failed'
      && !Number(entry?.owner_pid);
    return retryPolicy.allowed || launchFailedSameRow || pausedOwnerlessLaunch;
  }

  function _sameRowRetryIdentity(identity) {
    return normalizeSameRowRetryIdentity(identity);
  }

  function _resumeSameRetryRow(row, routeLabel) {
    const { metadataJson, modelColumn } = _sanitizeRetryMetadata(row.metadata, row.content);
    return queueRetrySameRowNoWork(Number(row.id), {
      model: modelColumn,
      metadata: metadataJson,
      reason: routeLabel,
    });
  }

  function _createFreshRetry(row, routeLabel, { model = null, automatic = false, sendBack = null } = {}) {
    if (isDependencyBaselineWaitRow(row)) {
      return { ok: false, code: 'DEPENDENCY_WAIT_RECHECK_REQUIRED', predecessor: row };
    }
    const result = queueCreateRetrySuccessor(Number(row.id), {
      project: row.project,
      reason: routeLabel,
      model,
      automatic,
      sendBack,
      takenPromptLabels: typeof _getTakenPromptLabels === 'function'
        ? () => _getTakenPromptLabels(row.project)
        : null,
    });
    if (result?.ok) {
      broadcastDeployEvent({ type: 'queue-updated', project: row.project });
      if (!result.idempotent && !sendBack) {
        Promise.resolve()
          .then(() => spawnClaudeCode(row.project, 'queue'))
          .catch(error => log(`[retry-successor] q${row.id} -> q${result.newId}: ordinary dispatch failed: ${error?.message || error}`));
      }
    }
    return result;
  }

  function _createFreshRetryForRoute(row, routeLabel, options = {}) {
    try {
      return _createFreshRetry(row, routeLabel, options);
    } catch (error) {
      const { diagnosticId } = logRouteException(routeLabel, error, { rowId: row?.id });
      return { ok: false, code: 'RETRY_CREATION_FAILED', diagnosticId };
    }
  }

  // #7571 — the successor is a NEW row: it inherits neither the predecessor's
  // model column nor its rejected resolution metadata, so the response names what
  // it will actually run instead of leaving the operator to discover it at
  // launch. An explicit `model:` line is copied with the content and remains the
  // author's instruction; without one the model comes from the current tier at
  // launch, which is the point of the change (the retry follows the live picker,
  // not the model that just failed). The tier case deliberately does not predict
  // a model name: the launch path re-validates the tier model against the
  // catalog before dispatch, so a prediction here could be wrong.
  function _successorModelDisclosure(successor) {
    const operatorModel = operatorModelColumn(successor);
    if (operatorModel) {
      return {
        successorModel: operatorModel,
        successorModelSource: 'operator',
        successorModelMessage: `Will run on ${operatorModel} (operator-selected for this retry).`,
      };
    }
    let parsed = null;
    try {
      parsed = parseContentTagFull(successor?.content || '', config?.modelTiers || undefined);
    } catch { parsed = null; }
    if (parsed?.modelOverride && parsed.model) {
      return {
        successorModel: parsed.model,
        successorModelSource: 'content-tag',
        successorModelMessage: `Will run on ${parsed.model} (model: line in the prompt content).`,
      };
    }
    const tier = parsed?.complexityLevel || null;
    return {
      successorModel: null,
      successorModelSource: 'tier',
      successorModelMessage: tier
        ? `Model will be chosen from the current ${tier} tier at launch.`
        : 'Model will be chosen from the current tier at launch.',
    };
  }

  function _sendFreshRetryResponse(res, row, result) {
    if (!result?.ok) {
      if (result?.code === 'DEPENDENCY_WAIT_RECHECK_REQUIRED') {
        return res.status(409).json({
          ok: false,
          error: result.code,
          code: result.code,
          message: 'This prompt is waiting for an authoritative dependency baseline. Recheck the same row instead of creating a retry successor.',
          queueRowId: Number(row.id),
          nextAction: 'recheck_dependency',
        });
      }
      const notRetryable = result?.code === RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE;
      return res.status(notRetryable ? 409 : 500).json({
        ok: false,
        error: notRetryable ? RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE : 'RETRY_CREATION_FAILED',
        code: notRetryable ? RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE : 'RETRY_CREATION_FAILED',
        message: notRetryable ? 'This prompt is not currently retryable.' : 'Orbit could not create the retry successor.',
        ...(result?.diagnosticId ? { diagnosticId: result.diagnosticId } : {}),
      });
    }
    return res.status(200).json({
      success: true,
      ok: true,
      queueRowId: Number(result.newId),
      successorQueueRowId: Number(result.newId),
      retryOfQueueRowId: Number(row.id),
      resultingState: result.successor?.status || 'pending',
      nextAction: 'queued',
      attemptIdentity: 'assigned_on_dispatch',
      idempotent: result.idempotent === true,
      ..._successorModelDisclosure(result.successor),
    });
  }

  function _retryRequestedModel(req) {
    const requested = req?.body?.model;
    if (requested == null || requested === '') return { ok: true, model: null };
    if (typeof requested !== 'string' || !requested.trim()) {
      return { ok: false, message: '"model" must be a non-empty model id when supplied.' };
    }
    return { ok: true, model: requested.trim() };
  }

  // The desktop prompt editor and the PWA both draw their Retry on… picker
  // from the same registry. The client orders these groups around the failed
  // provider; this route intentionally does not mutate any tier configuration.
  app.get('/api/models/retry-picker', requireLocalhostOrToken, (_req, res) => {
    const providers = Object.entries(MODEL_REGISTRY).map(([provider, models]) => ({
      provider,
      models: models.filter(model => model.selectable || model.curated).map(model => model.id),
    })).filter(group => group.models.length > 0);
    return res.json({ providers });
  });

  // Shared manual-door maintenance entry point. The server invokes this on its
  // bounded recovery cadence; tests may invoke it directly without an HTTP
  // operator call.
  app._runAutoRelaunchRecoveryCycle = () => runAutoRelaunchRecoveryCycle({
    db: getDb(),
    classify: classifyRetryIdentity,
    activeCodeProcesses,
    projectRootFor: slug => config.projects?.[slug]?.path || null,
    normalizeIdentity: _sameRowRetryIdentity,
    policyAllows: (row, identity) => _retryPolicyAllowsSameRow(row, identity),
    retrySameRow: (row, evidence) => _createFreshRetry(
      row,
      `automatic maintenance retry; classification=${JSON.stringify(evidence)}`,
      { automatic: true },
    ),
    deferDependencyWait: (row, blocker) => queueRecordDependencyBaselineWait(row.id, { blocker }),
    settleFailure: (row, failure) => queueSettleAutomaticRetryFailure(row.id, failure),
    // _createFreshRetry schedules the ordinary queue dispatcher immediately.
    spawn: async () => {},
    log,
  });

  async function _recheckDependencyWaitForRoute(res, row, routeLabel) {
    if (typeof recheckDependencyBaselineRow !== 'function') {
      return res.status(503).json({
        ok: false,
        error: 'DEPENDENCY_WAIT_RESOLVER_UNAVAILABLE',
        code: 'DEPENDENCY_WAIT_RESOLVER_UNAVAILABLE',
        queueRowId: Number(row.id),
        resultingState: String(row.status || 'waiting'),
        nextAction: 'retry_recheck',
      });
    }

    let outcome;
    try {
      // The shared lifecycle resolver proves the prerequisite before it changes
      // the row to pending. This removes the former release-before-resolve
      // window, where another dispatcher could claim the row on stale evidence.
      outcome = await recheckDependencyBaselineRow(row, routeLabel);
    } catch (error) {
      log(`[dependency-baseline-recheck] q${row.id}: shared resolver failed: ${error?.message || error}`);
      return res.status(503).json({
        ok: false,
        error: 'DEPENDENCY_WAIT_RECHECK_FAILED',
        code: 'DEPENDENCY_WAIT_RECHECK_FAILED',
        queueRowId: Number(row.id),
        resultingState: String(queueGetById(Number(row.id))?.status || row.status || 'waiting'),
        nextAction: 'retry_recheck',
      });
    }

    const persisted = queueGetById(Number(row.id));
    const resultingState = String(persisted?.status || 'waiting');
    const blocker = dependencyBaselineBlockerFromRow(persisted || row);
    if (outcome?.state === 'recheck-error') {
      return res.status(503).json({
        ok: false,
        error: 'DEPENDENCY_WAIT_RECHECK_DEFERRED',
        code: 'DEPENDENCY_WAIT_RECHECK_DEFERRED',
        queueRowId: Number(row.id),
        resultingState,
        successorQueueRowId: null,
        nextAction: 'retry_recheck',
        attemptIdentity: 'same_row_dependency_recheck',
        lifecycleStage: blocker?.lifecycleStage || 'claim-context',
        registered: false,
      });
    }
    if (!outcome?.handled || !['released', 'waiting'].includes(outcome.state)) {
      return res.status(409).json({
        ok: false,
        error: 'DEPENDENCY_WAIT_RECHECK_CONFLICT',
        code: 'DEPENDENCY_WAIT_RECHECK_CONFLICT',
        queueRowId: Number(row.id),
        resultingState,
        successorQueueRowId: null,
        nextAction: 'refresh',
      });
    }
    return res.status(200).json({
      success: true,
      ok: true,
      queued: outcome.state === 'released',
      queueRowId: Number(row.id),
      successorQueueRowId: null,
      resultingState,
      nextAction: outcome.state === 'released' ? 'queued' : 'waiting_for_dependency',
      attemptIdentity: 'same_row_dependency_recheck',
      lifecycleStage: blocker?.lifecycleStage || 'claim-context',
      registered: outcome.state === 'released' ? null : false,
      unchanged: outcome.unchanged === true,
      ...(blocker ? { blocker, message: dependencyBaselineWaitUserMessage(blocker) } : {}),
    });
  }

  // Needs You dependency-chain action. Cancelled parents are intentionally not
  // part of the general Retry button policy, so this supported door is narrow:
  // terminal dependency parents only, with the exact shared identity and
  // active-run/commit/session refusals used by manual same-row retry.
  app.post('/queue/:project/:id/retry-parent', express.json({ limit: '4kb' }), async (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const row = _retryIdentityRow(id);
    if (!row || row.project !== slug || !['failed', 'superseded', 'cancelled'].includes(String(row.status || '').toLowerCase())) {
      return res.status(409).json({ ok: false, error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE });
    }
    const requestedModel = _retryRequestedModel(req);
    if (!requestedModel.ok) return res.status(400).json({ ok: false, error: 'INVALID_RETRY_MODEL', message: requestedModel.message });
    return _sendFreshRetryResponse(
      res,
      row,
      _createFreshRetryForRoute(row, 'POST /queue/:project/:id/retry-parent', { model: requestedModel.model }),
    );
  });

  // POST /queue/:project/:id/retry — atomically create/return one fresh successor.
  app.post('/queue/:project/:id/retry', express.json({ limit: '4kb' }), async (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const entry = _retryIdentityRow(id);
    if (!entry || entry.project !== slug) return res.status(404).json({
      ok: false,
      error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      code: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      classification: RETRY_CLASSIFICATIONS.NOT_RETRYABLE,
      nextAction: 'none',
    });
    let sendBack = null;
    if (req.body?.sendBack === true) {
      if (!app.locals.workBoardAuthorize?.(req, res)) return;
      const reason = req.body.reason;
      if (typeof reason !== 'string' || !reason.trim() || Buffer.byteLength(reason) > 2048) return res.status(400).json({ error: 'Send-back requires a reason (at most 2 KB).' });
      const board = app.locals.workBoardStore();
      const card = board.get(slug, String(req.body.cardKey || ''));
      if (Number(card.headQueueId) !== Number(id) || card.column !== 'Ready for human review') return res.status(409).json({ error: 'Refresh the card before sending it back.' });
      const delivered = readDeliveredRunReportForRow(entry);
      let metadata = {}; try { metadata = typeof entry.metadata === 'string' ? JSON.parse(entry.metadata) : entry.metadata || {}; } catch { /* legacy rows */ }
      sendBack = { reason: reason.trim(), cardKey: card.key, report: delivered.ok ? delivered.envelope.text : metadata.deliveredRunReport?.text || entry.completion_original_report || entry.report_summary };
    }
    if (isDependencyBaselineWaitRow(entry)) {
      return _recheckDependencyWaitForRoute(res, entry, 'operator dependency-baseline recheck');
    }
    const requestedModel = _retryRequestedModel(req);
    if (!requestedModel.ok) return res.status(400).json({ ok: false, error: 'INVALID_RETRY_MODEL', message: requestedModel.message });
    return _sendFreshRetryResponse(
      res,
      entry,
      _createFreshRetryForRoute(entry, 'POST /queue/:project/:id/retry', { model: requestedModel.model, sendBack }),
    );
  });

  // POST /queue/:id/retry — compatibility alias for the fresh-successor contract.
  app.post('/queue/:id/retry', express.json({ limit: '4kb' }), async (req, res) => {
    const id = parseInt(req.params.id);
    if (!id) return _policyRetryRefusal(res, RETRY_CLASSIFICATIONS.NOT_RETRYABLE);
    const row = _retryIdentityRow(id);
    if (!row || !config.projects[row.project]) return res.status(404).json({
      ok: false,
      error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      code: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      classification: RETRY_CLASSIFICATIONS.NOT_RETRYABLE,
      nextAction: 'none',
    });
    if (isDependencyBaselineWaitRow(row)) {
      return _recheckDependencyWaitForRoute(res, row, 'operator dependency-baseline recheck');
    }
    const requestedModel = _retryRequestedModel(req);
    if (!requestedModel.ok) return res.status(400).json({ ok: false, error: 'INVALID_RETRY_MODEL', message: requestedModel.message });
    return _sendFreshRetryResponse(
      res,
      row,
      _createFreshRetryForRoute(row, 'POST /queue/:id/retry', { model: requestedModel.model }),
    );
  });

  function _confirmedProjectQueueDisplays(project, targetId = null) {
    const candidates = queueGetPending(project).map((row) => {
      const decorated = queueGetById(Number(row.id)) || row;
      return {
        ...decorated,
        queueRowId: Number(row.id),
        createdAt: decorated.created_at || row.created_at || null,
        launchState: decorated.launch_state || row.launch_state || null,
        nextRecheckAt: decorated.next_recheck_at || row.next_recheck_at || null,
      };
    });
    if (targetId != null && !candidates.some(item => Number(item.queueRowId) === Number(targetId))) {
      const target = queueGetById(Number(targetId));
      if (target && target.project === project) {
        candidates.push({
          ...target,
          queueRowId: Number(target.id),
          createdAt: target.created_at || null,
          launchState: target.launch_state || null,
          nextRecheckAt: target.next_recheck_at || null,
        });
      }
    }
    applyQueuePositionContract(candidates);
    return candidates.map(item => ({ queueRowId: Number(item.queueRowId), queueDisplay: item.queueDisplay }));
  }

  function _prioritizeConfirmation(project, id) {
    const queuePositions = _confirmedProjectQueueDisplays(project, id);
    const target = queuePositions.find(item => Number(item.queueRowId) === Number(id)) || null;
    return {
      project,
      queueRowId: Number(id),
      newPosition: target?.queueDisplay?.position ?? null,
      queueDisplay: target?.queueDisplay || null,
      queuePositions,
      dataVersion: getQueueDataVersion(),
    };
  }

  // POST /queue/:id/prioritize — move a pending prompt to the front of its
  // project's queue (id-only; used by the pipeline "↑ Top" action). Sets
  // created_at to 1 second before the project's current oldest pending row so it
  // sorts first in `SELECT WHERE status='pending' ORDER BY created_at ASC`.
  // Scoped to the prompt's own project — other projects' ordering is untouched.
  app.post('/queue/:id/prioritize', (req, res) => {
    const id = parseInt(req.params.id);
    if (!id) return res.status(400).json({ error: 'id required' });
    try {
      const row = getDb().prepare(`SELECT id, project, status FROM prompts WHERE id=?`).get(id);
      if (!row) return res.status(404).json({ error: `Entry #${id} not found.` });
      if (row.status !== 'pending') {
        return res.status(400).json({ error: `Entry #${id} is '${row.status}'. Only pending prompts can be prioritized.` });
      }
      queuePrioritize(id);
      broadcastDeployEvent({ type: 'queue-updated', project: row.project });
      res.json({ success: true, ..._prioritizeConfirmation(row.project, id) });
    } catch (err) {
      res.status(500).json(queueError());
    }
  });

  // POST /queue/:project/:id/requeue — possible-work supersession through the
  // durable disposition coordinator. Exact chain members remain excluded.
  app.post('/queue/:project/:id/requeue', async (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const entry = _retryIdentityRow(id);
    if (!entry || entry.project !== slug) return res.status(404).json({
      ok: false,
      error: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      code: RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE,
      classification: RETRY_CLASSIFICATIONS.NOT_RETRYABLE,
      nextAction: 'none',
    });
    const identity = await _classifyRetryIdentity(entry, slug);
    const decision = decideRetryRoute({ route: 'requeue', ...identity, status: entry.status });
    if (!decision.allowed) return _sendRetryDecision(res, decision);
    const policy = evaluatePipelineAction('requeue', entry);
    if (!policy.allowed) return _policyRetryRefusal(res, identity.classification);
    try {
      const execution = executeRetryRouteDecision(decision, {
        legacyRequeue: legacyQueueRequeue,
        supersedeDisposition: () => supersedeDisposition(Number(id), {
          projectRoot: config.projects[slug]?.path,
          activeCodeProcesses,
        }),
      });
      const result = await execution.result;
      if (!result?.ok) {
        const code = result?.code || 'SUPERSEDE_DISPOSITION_FAILED';
        const reason = result?.evidence?.message || result?.error || queueTechnicalErrorText(result);
        const message = code === 'SUPERSEDE_RECOVERY_REQUIRED'
          ? 'A previous re-queue of this row did not finish. Restart Orbit so it can recover that attempt, then click Re-queue again.'
          : `This row could not be re-queued: ${reason}.`;
        return res.status(result?.status || 409).json({
          ok: false,
          error: code,
          code,
          classification: identity.classification,
          message,
          nextAction: 'none',
          dispositionOperationId: result?.operation?.disposition_operation_id || null,
          evidence: result?.evidence || null,
        });
      }
      spawnClaudeCode(slug, 'queue');
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      return res.json({
        ok: true,
        classification: identity.classification,
        queueRowId: Number(id),
        newId: Number(result.newId),
        dispositionOperationId: result.operation?.disposition_operation_id || result.dispositionOperationId || null,
        nextAction: 'dispatch',
      });
    } catch (error) {
      const { diagnosticId, message } = logRouteException('POST /queue/:project/:id/requeue', error, { rowId: id });
      return res.status(500).json({
        ok: false,
        error: 'SUPERSEDE_DISPOSITION_FAILED',
        code: 'SUPERSEDE_DISPOSITION_FAILED',
        classification: identity.classification,
        diagnosticId,
        message: `This row could not be re-queued: ${message}. Quote ${diagnosticId} if it happens again.`,
        nextAction: 'none',
      });
    }
  });

  // Execute a staged file_write/file_delete entry directly — used by single approve,
  // bulk-approve, and approve-all so those paths never hand file ops to an agent runner.
  // Returns { executed: true, ok, ...details } for file ops, or { executed: false } if
  // the entry is a regular prompt that should go through the normal approval path.
  async function executeStagedFileOp(entry) {
    const meta = entry.metadata || {};
    if (meta.type === 'file_write' || meta.type === 'file_delete') {
      const current = getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(Number(entry.id));
      const resolution = resolveDispatchApproval(current, { db: getDb(),
        projectPolicy: readProjectDispatchPolicy(entry.project, loadConfig()) });
      if (!['human_approved', 'policy_auto_approved'].includes(resolution.authority)) {
        return { executed: true, ok: false, error: 'automated_approval_not_permitted' };
      }
      if (computeApprovalSubjectHash(entry) !== resolution.subjectHash) {
        return { executed: true, ok: false, error: 'staged_operation_subject_changed' };
      }
      if (!['pending', 'queued', 'retrying'].includes(current.status)) {
        return { executed: true, ok: false, error: 'staged_operation_not_executable' };
      }
    }
    if (meta.type === 'file_write') {
      const { path: filePath, content, createDirectories } = meta;
      try {
        const resolvedPath = resolve(filePath);
        const parentDir = dirname(resolvedPath);
        if (!fsExistsSync(parentDir)) {
          if (!createDirectories) {
            queueSetVerdict(Number(entry.id), 'failed', {
              source: 'classifier',
              evidence: { writer: 'executeStagedFileOp', type: 'file_write', reason: 'missing-parent' },
              error: 'Parent directory does not exist and createDirectories was false.',
            });
            return { executed: true, ok: false, type: 'file_write', error: 'Parent directory does not exist.' };
          }
          mkdirSync(parentDir, { recursive: true });
        }
        const created = !fsExistsSync(resolvedPath);
        const bytes = Buffer.byteLength(content, 'utf8');
        log(`[write:staged-file] project=${entry.project || 'unknown'} path=${resolvedPath} bytes=${bytes} caller=${entry.id}`);
        const tmpPath = join(parentDir, `.orbit-tmp-${randomUUID()}`);
        writeFileSync(tmpPath, content, 'utf8');
        renameSync(tmpPath, resolvedPath);
        queueSetVerdict(Number(entry.id), 'shipped', {
          source: 'classifier',
          evidence: { writer: 'executeStagedFileOp', type: 'file_write', path: resolvedPath },
        });
        log(`[orbit_write_file] approved+executed | path: ${resolvedPath} | bytes: ${bytes} | created: ${created}`);
        const projectSlug = entry.project || 'unknown';
        logMcpOp('orbit_write_file', `project:${projectSlug}`, resolvedPath, bytes, 'session:local');
        try {
          // TODO(#NEXT): consider batching these MCP write commits into
          // the prompt finalization commit rather than committing
          // immediately. See audit #1958 for context - immediate commits
          // here can amplify .git/ thrash if an agent makes many sequential
          // write tool calls within one prompt.
          const cwd = dirname(resolvedPath);
          const _gitEnv = stripGitOverrideEnv({ ...process.env });
          const _wfOpts = { timeout: 10_000, env: _gitEnv, windowsHide: true };
          const _add = await runGitInWorker(cwd, ['add', resolvedPath], _wfOpts);
          if (_add.status !== 0) throw new Error(`git add failed: exit ${_add.status}`);
          const _commit = await runGitInWorker(cwd, ['commit', '-m', `MCP: orbit_write_file wrote ${basename(resolvedPath)}`], _wfOpts);
          if (_commit.status !== 0) throw new Error(`git commit failed: exit ${_commit.status}`);
          try {
            const projectConfig = config?.projects?.[entry.project] || {};
            const projectRoot = projectConfig.path || cwd;
            const head = await runGitInWorker(projectRoot, ['rev-parse', 'HEAD'], _wfOpts);
            const commitHash = head.status === 0 ? String(head.stdout || '').trim() : '';
            const publish = await publishAndInspectCommit({
              cwd: projectRoot,
              commit: commitHash,
              project: {
                ...projectConfig,
                gitPublish: {
                  ...(projectConfig.gitPublish || {}),
                  mode: GIT_PUBLISH_MODES.PUSH_UPSTREAM,
                },
              },
              runGit: (args, dir, options = {}) => runGitInWorker(dir, args, {
                timeout: options.timeoutMs || options.timeout || 15_000,
                env: _gitEnv,
                windowsHide: true,
              }),
            });
            queueSetVerdict(Number(entry.id), publish.state === PUBLISH_STATES.SHIPPED ? 'shipped' : 'partial', {
              source: 'git_commit',
              evidence: { writer: 'executeStagedFileOp', type: 'file_write', path: resolvedPath, publish },
              terminalReason: {
                state: publish.state,
                headline: publish.state === PUBLISH_STATES.SHIPPED ? `Shipped · ${commitHash.slice(0, 8)}` : `Committed locally · ${publish.state}`,
                evidence: { commit: commitHash, publish },
              },
            });
            log(`[orbit_write_file] Publish state: ${publish.state}`);
          } catch { log('[orbit_write_file] Publish verification failed'); }
        } catch {
          // Not a git repo, nothing to commit, or other git error — non-fatal
        }
        return { executed: true, ok: true, type: 'file_write', path: resolvedPath, bytes, created };
      } catch (err) {
        queueSetVerdict(Number(entry.id), 'failed', {
          source: 'classifier',
          evidence: { writer: 'executeStagedFileOp', type: 'file_write', error: err.message },
          error: queueTechnicalErrorText(err),
        });
        return {
          executed: true,
          ok: false,
          type: 'file_write',
          error: 'file_write_failed',
          message: "Couldn't write the file. Check folder permissions and retry.",
        };
      }
    }
    if (meta.type === 'file_delete') {
      const { path: filePath } = meta;
      try {
        const resolvedPath = resolve(filePath);
        unlinkSync(resolvedPath);
        queueSetVerdict(Number(entry.id), 'shipped', {
          source: 'classifier',
          evidence: { writer: 'executeStagedFileOp', type: 'file_delete', path: resolvedPath },
        });
        log(`[orbit_delete_file] approved+executed | path: ${resolvedPath}`);
        return { executed: true, ok: true, type: 'file_delete', path: resolvedPath };
      } catch (err) {
        queueSetVerdict(Number(entry.id), 'failed', {
          source: 'classifier',
          evidence: { writer: 'executeStagedFileOp', type: 'file_delete', error: err.message },
          error: queueTechnicalErrorText(err),
        });
        return {
          executed: true,
          ok: false,
          type: 'file_delete',
          error: 'file_delete_failed',
          message: "Couldn't delete the file. Check folder permissions and retry.",
        };
      }
    }
    return { executed: false };
  }

  // POST /queue/:project/:id/approve — approve a pending_approval prompt
  app.post('/queue/:project/:id/approve', requireLocalhostOrToken, async (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const entry = queueGetById(Number(id));
    if (!entry) return res.status(400).json({ error: `Queue entry #${id} not found.` });
    if (entry.project !== slug) return res.status(404).json({ error: 'Queue entry does not belong to this project.' });
    const actorGate = gateApprovalActor(req, { project: slug, queueRowId: Number(id), row: entry });
    if (!actorGate.allowed) {
      return res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
    }
    if (entry.status === 'waiting') {
      const waitingPolicy = evaluatePipelineAction('pre-approve', entry);
      if (!waitingPolicy.allowed) return res.status(409).json({ error: waitingPolicy.disabledReason, policy: waitingPolicy });
    } else if (entry.status === 'pending_approval' || entry.status === 'pending_review' || ['pending', 'queued', 'retrying'].includes(entry.status)) {
      const policy = evaluatePipelineAction('approve', entry, {
        firstObservedAt: req.headers['x-orbit-review-observed-at'],
      });
      if (!policy.allowed && (entry.status === 'pending_approval' || entry.status === 'pending_review')) {
        return res.status(409).json({ error: policy.disabledReason, policy });
      }
      if (!policy.allowed && ['pending', 'queued', 'retrying'].includes(entry.status)) {
        // A pending row with a valid receipt is already approved. A held
        // pending row still needs a receipt even though its status is pending.
        if (policy.disabledReason && !/not awaiting approval/i.test(String(policy.disabledReason))) {
          return res.status(409).json({ error: policy.disabledReason, policy });
        }
      }
    } else {
      return res.status(200).json({
        ok: true,
        alreadyApproved: true,
        entry: normalizeQueueProjectionRow(entry),
      });
    }

    if (releaseGateRunnerEnabled && !releaseGateAcceptsQueueEntry(entry)) {
      return res.status(409).json({
        error: 'Release-gate fixture refuses non-agent queue entries before approval.',
        code: 'release_gate_non_agent_rejected',
      });
    }

    if (['file_write', 'file_delete'].includes(entry.metadata?.type)) {
      const grant = queueApprovePrompt(Number(id), { actor: actorGate.actor, surface: 'policy_claim' });
      if (!grant.ok) return res.status(403).json({ error: grant.error, code: 'automated_approval_not_permitted' });
    }
    const fileOp = await executeStagedFileOp(entry);
    if (fileOp.executed) {
      if (!fileOp.ok) return res.status(500).json({ error: fileOp.error });
      recordHumanPromptApproval(entry.id);
      return res.json({ ok: true, executed: true, ...fileOp });
    }

    if (entry.status === 'waiting') {
      const result = queueApprovePrompt(Number(id), {
        actor: actorGate.actor,
        surface: actorGate.surface,
        authority: actorGate.authority,
      });
      if (!result.ok) return res.status(400).json({ error: result.error });
      recordHumanPromptApproval(entry.id);
      const cascade = queuePreApproveWaitingDependencyChain(slug, [entry.prompt_number || parsePromptNumber(entry.content)]);
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      broadcastDeployEvent({
        type: 'queue:approval',
        project: slug,
        id: Number(id),
        promptNumber: entry.prompt_number || null,
        preApproved: true,
      });
      // #4565 — approving a still-blocked waiting prompt only records pre-approval; it
      // never advances the item. Flag it so the UI can say so plainly instead of erroring.
      return res.json({
        ok: true,
        pre_approved: true,
        preApproved: true,
        dependencyBlocked: true,
        cascadedPreApproved: cascade.count,
        entry: normalizeQueueProjectionRow(queueGetById(Number(id))),
      });
    }

    // Standard prompt approval — set to pending and spawn Claude Code
    const depGate = _gateApprovalOnDependencies(entry, {
      preApproved: true,
      reviewAcknowledged: true,
      actor: actorGate.actor,
      surface: actorGate.surface,
    });
    if (!depGate.ok) {
      // #4565 — a pending_approval prompt whose dependency is unmet is parked in
      // 'waiting' (pre-approved) rather than launched. Idempotent 200, not an error.
      const response = _approvalGateResponse(depGate, {
        entry: queueGetById(Number(id)),
      });
      return res.status(response.status).json(response.body);
    }

    const result = queueApprovePrompt(Number(id), {
      actor: actorGate.actor,
      surface: actorGate.surface,
      authority: actorGate.authority,
    });
    if (!result.ok) return res.status(400).json({ error: result.error });
    recordHumanPromptApproval(entry.id);
    const cascade = queuePreApproveWaitingDependencyChain(slug, [entry.prompt_number || parsePromptNumber(entry.content)]);
    fireEvent('step-1', 'prompt_approved');
    // Phase 3c-2 (#1881b): typed queue:approval — user granted approval. queue:changed
    // was already emitted by queueApprovePrompt() via the queue.js broadcaster.
    broadcastDeployEvent({
      type: 'queue:approval',
      project: slug,
      id: Number(id),
      promptNumber: entry.prompt_number || null,
    });
    if (cascade.count > 0) {
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
    }
    spawnClaudeCode(slug, 'queue');
    res.json({
      ok: true,
      cascadedPreApproved: cascade.count,
      entry: normalizeQueueProjectionRow(queueGetById(Number(id))),
    });
  });

  // ── Review acknowledgment endpoints (#1482) ──────────────────────────────────
  app.post('/api/prompts/:id/review-ack', (req, res) => {
    const id = Number(req.params.id);
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    setReviewAck(id);
    res.json({ ok: true, entry: normalizeQueueProjectionRow(queueGetById(id)) });
  });

  app.post('/api/prompts/:id/review-skip', (req, res) => {
    const id = Number(req.params.id);
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    setReviewSkipped(id);
    res.json({ ok: true, entry: normalizeQueueProjectionRow(queueGetById(id)) });
  });

  app.post('/api/prompts/:id/review-text', express.json({ limit: '1mb' }), (req, res) => {
    const id = Number(req.params.id);
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    const text = String(req.body?.text || '').trim();
    if (!text) return res.status(400).json({ error: 'Review text is required.' });
    updatePromptReview(id, 'NEEDS_CLARIFICATION', text, { silent: true });
    res.json({ ok: true });
  });

  app.post('/api/prompts/:id/run-review', requireLocalhost, async (req, res) => {
    const id = Number(req.params.id);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid id' });
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Prompt not found' });
    if (!['pending_approval', 'pending_review'].includes(entry.status)) {
      return res.status(400).json({ error: `Prompt is ${entry.status} — can only review pending prompts` });
    }
    try {
      const reviewCfg = normalizePromptReviewSettings(config.settings || {});
      const result = await callGeminiReview(entry.content, reviewCfg, { project: entry.project, promptId: id });
      if (!result || result.verdict === 'REVIEW_UNAVAILABLE') {
        return res.status(503).json({ error: 'Review unavailable — check review model config' });
      }
      const reviewText = result.findings != null
        ? JSON.stringify({
            verdict: result.verdict,
            findings: result.findings,
            patches: Array.isArray(result.patches) ? result.patches : [],
            patchApplication: result.patchApplication || null,
            reviewedContentHash: promptContentHash(entry.content),
            proposedContentHash: result.patchApplication?.ok
              ? promptContentHash(result.patchApplication.content)
              : result.rewrittenPrompt
                ? promptContentHash(normalizeReviewerRewrite(entry.content, result.rewrittenPrompt))
                : null,
            legacyRewrittenPrompt: result.rewrittenPrompt || null,
            recovery: result.recovery || null,
            ...(result.rewrittenPrompt && result.verdict !== 'READY' ? { rewrittenPrompt: result.rewrittenPrompt } : {}),
          })
        : result.fullText;
      updatePromptReview(id, result.verdict, reviewText, { silent: false });
      if (entry.status !== 'pending_approval') {
        queueUpdateStatus(id, 'pending_approval');
      }
      res.json({ ok: true, verdict: result.verdict, reviewText });
    } catch (err) {
      res.status(500).json(queueError());
    }
  });

  app.post('/api/queue/:queueRowId/retry-review', requireLocalhostOrToken, async (req, res) => {
    const queueRowId = Number(req.params.queueRowId);
    if (!Number.isInteger(queueRowId) || queueRowId <= 0) {
      return res.status(400).json({ error: 'Invalid queue row id.' });
    }

    const entry = queueGetById(queueRowId);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    if (entry.status !== 'pending_approval') {
      return res.status(409).json({ ...standardReviewDisposition(readStandardReview(getDb(), queueRowId)), queued: false, error: `Entry #${queueRowId} is '${entry.status}'. Only pending_approval prompts can retry review.` });
    }
    const isDeep = req.body?.deep === true || req.query?.deep === 'true';
    if (isDeep) return res.status(409).json({ error: 'Use the retained Deep Review action for this prompt.' });
    if (hasPromptReviewRetryBackgroundTask?.(queueRowId)) {
      return res.status(409).json({ error: `Entry #${queueRowId} already has a review retry in flight.` });
    }

    const reviewCfg = normalizePromptReviewSettings(config.settings || {});
    const _retryRTimeouts = getReviewTimeoutConfig(loadConfig());
    let reservation;
    try {
      reservation = reserveStandardReviewRetry(getDb(), {
        promptId: queueRowId, content: entry.content, hasSession: Boolean(resolveSivantsJwt()),
      });
      if (!reservation.queued) return res.status(409).json({ ...reservation, error: reservation.fullText });
    } catch (err) {
      log(`[queue] retry-review reservation failed for #${queueRowId}: ${err.message}`);
      return res.status(409).json({ queued: false, reviewState: 'blocked', error: err.code || 'Could not reserve review retry.' });
    }

    // #4704 — Only an explicit Deep Review changes the primary dispatch.
    const { isDeepReview: _retryRDeep } = resolveRetryReviewDispatch(isDeep);
    let queued = false;
    try {
      queued = queuePromptReviewRetryBackgroundTask?.(queueRowId, () => {
        const currentEntry = queueGetById(queueRowId) || entry;
        return performQueuedPromptReview({
          promptId: queueRowId,
          retryInvocationId: reservation.invocationId,
          promptContent: currentEntry.content || '',
          project: currentEntry.project,
          promptNumber: currentEntry.prompt_number || null,
          reviewCfg,
          allowedStatuses: ['pending_review'],
          callGeminiReview,
          queueUpdateStatus,
          updatePromptReview,
          broadcastDeployEvent,
          getQueueEntry: queueGetById,
          log,
          reviewDeepseekTimeoutMs: _retryRTimeouts.reviewDeepseekTimeoutMs,
          reviewOverallTimeoutMs: _retryRTimeouts.reviewOverallTimeoutMs,
          isDeepReview: _retryRDeep,
        });
      });
    } catch (err) {
      log(`[queue] retry-review enqueue failed for #${queueRowId}: ${err.message}`);
    }

    if (!queued) {
      try {
        getDb().transaction(() => {
          if (!cancelStandardReviewRetry(getDb(), reservation)) throw new Error('Review reservation already started');
          getDb().prepare(`
            UPDATE prompts
               SET status = 'pending_approval',
                   review_status = 'failed',
                   review_verdict = 'REVIEW_UNAVAILABLE',
                   review_text = ?,
                   review_ack = ?,
                   review_skipped = ?
             WHERE id = ?
          `).run(entry.review_text || null, entry.review_ack || 0, entry.review_skipped || 0, queueRowId);
        })();
      } catch (err) {
        log(`[queue] retry-review failed to restore review state for #${queueRowId}: ${err.message}`);
      }
      return res.status(500).json({ error: 'Could not enqueue review retry.' });
    }

    broadcastDeployEvent?.({ type: 'queue-updated', project: entry.project });
    res.json({
      ok: true,
      queued: true,
      reviewState: 'queued',
      invocationId: reservation.invocationId,
      idempotentRetry: reservation.idempotentRetry === true,
    });
  });

  app.patch('/api/prompts/:id/metadata', requireLocalhostOrTokenOrSivantsJwt, async (req, res) => {
    const id = Number(req.params.id);
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    const metadata = req.body?.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return res.status(400).json({ error: '"metadata" must be an object.' });
    }
    try {
      const { updateMetadata: queueUpdateMetadata } = await import('../queue.js');
      const result = queueUpdateMetadata(id, metadata);
      if (!result.ok) return res.status(400).json({ error: result.error });
      res.json({ ok: true, metadata: result.metadata });
    } catch (err) {
    res.status(500).json(queueError());
    }
  });

  // Individual Apollo finding decisions are durable review records, not an
  // approval path.  This endpoint intentionally never calls setReviewAck,
  // queueUpdateStatus, or an approval/launch helper.
  app.post('/api/prompts/:id/apollo-review-decisions', requireLocalhostOrTokenOrSivantsJwt, (req, res) => {
    const id = Number(req.params.id);
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    if (!entry.review_text) return res.status(409).json({ error: 'Apollo review is no longer available for this prompt.' });

    const body = req.body || {};
    let metadata = entry.metadata && typeof entry.metadata === 'object' && !Array.isArray(entry.metadata)
      ? entry.metadata : {};
    if (typeof entry.metadata === 'string') {
      try { metadata = JSON.parse(entry.metadata) || {}; } catch { metadata = {}; }
    }
    const decisionState = body.decision && typeof body.decision === 'object'
      ? mergeReviewDecision({
        reviewText: entry.review_text,
        decision: body.decision,
        previousState: metadata.apolloReviewDecisions,
      })
      : Array.isArray(body.decisions)
        ? normalizeReviewDecisionPayload({
          reviewText: entry.review_text,
          decisions: body.decisions,
          previousState: metadata.apolloReviewDecisions,
        })
        // Applying an exact prompt edit must never clear or rewrite review
        // decisions. It is intentionally a separate action.
        : metadata.apolloReviewDecisions || normalizeReviewDecisionPayload({ reviewText: entry.review_text, decisions: [] });
    const patches = selectedReviewPatches(entry.review_text, body.stagedPatches);
    let revisedContent = null;
    if (patches.length) {
      const applied = applyReviewPatchesWithPromptInvariants(entry.content || '', patches);
      if (!applied.ok) {
        return res.status(409).json({
          error: applied.failures?.[0]?.message || 'The proposed Apollo revision no longer matches this prompt. Edit it manually instead.',
          patchFailures: applied.failures || [],
        });
      }
      revisedContent = applied.content;
      queueUpdateContent(id, revisedContent);
    }
    queueMergeMetadata(id, { apolloReviewDecisions: decisionState });
    if (revisedContent != null) {
      // The current review described the old prompt. Preserve both it and its
      // per-finding decisions as history instead of presenting stale findings.
      archiveReviewToMetadata(id, { acceptedVia: 'apollo-finding-decisions' });
      updatePromptReview(id, null, null);
    }
    const updated = queueGetById(id);
    broadcastDeployEvent?.({ type: 'queue-updated', project: entry.project });
    res.json({ ok: true, applied: revisedContent != null, entry: normalizeQueueProjectionRow(updated) });
  });

  // ── Flash reconciliation endpoint (#1486) ───────────────────────────────────
  app.post('/api/prompts/:id/review-reconcile', async (req, res) => {
    const rawId = String(req.params.id || '').trim();
    const bodyQueueRowId = Number(req.body?.queueRowId ?? req.body?.queue_row_id ?? req.body?.id);
    const resolvedQueueRowId = Number.isFinite(bodyQueueRowId) ? bodyQueueRowId : null;

    let entry = null;
    if (rawId && Number.isFinite(Number(rawId))) {
      entry = queueGetById(Number(rawId));
    }
    if (!entry && resolvedQueueRowId != null) {
      entry = queueGetById(resolvedQueueRowId);
    }
    if (!entry && rawId) {
      entry = queueGetByPromptNumber(rawId);
    }
    if (!entry) return res.status(404).json({ error: 'Could not find prompt to reconcile — try refreshing the queue' });
    if (!entry.review_text) return res.status(400).json({ error: 'No review text to reconcile.' });

    const originalContent = entry.content || '';
    const originalAudit = stripLeadingAuditAttributionComment(originalContent);
    const reconcileOriginalContent = originalAudit.leadingComment ? originalAudit.content : originalContent;

    try {
      const systemPrompt = `You are a prompt editor. You will receive an original queued development prompt and a reviewer's feedback. Rewrite the prompt body to incorporate the feedback by providing localized patches.

HARD CONSTRAINTS — never violate these:
- Never change line 1 (the [Project] Prompt #N — Title line)
- Never change line 2 (complexity: low|medium|high|ludicrous|local)
- Never change line 3 (depends_on: #N) if present
- Never remove or modify any FAILURE CONDITIONS section already present
- Never change the complexity tier, even if the reviewer suggests the prompt is too large or should be split — scope changes are the user's decision, not yours
- Only modify body content (## Context, ## Task, ## Verification sections) based on the reviewer's gaps and scope feedback

Respond ONLY with a JSON object containing a "patches" array. Each patch must have an "anchor" (the exact original text to replace) and a "replacement" (the new text).

{
  "patches": [
    {
      "anchor": "exact original text",
      "replacement": "new text"
    }
  ]
}`;
      const reconcileDependsOnInstruction = 'Do NOT add, remove, or modify any depends_on: line.';
      const data = await Promise.race([
        callSivants('apollo_review', {
          systemInstruction: { parts: [{ text: `${systemPrompt}\n- ${reconcileDependsOnInstruction}` }] },
          contents: [{ parts: [{ text: `Original prompt:\n${reconcileOriginalContent}\n\nReviewer feedback:\n${entry.review_text}\n\nRevised prompt:` }] }],
          generationConfig: { maxOutputTokens: 3072, temperature: 0.2 }
        }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Reconcile timed out (15s)')), 15000))
      ]);

      const responseText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!responseText) return res.status(500).json({ error: 'Flash returned empty response.' });
      let parsed = null;
      try {
        const stripped = responseText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
        parsed = JSON.parse(stripped);
      } catch (e) {
        log(`[review-reconcile] Failed to parse JSON patches: ${e.message}`);
        return res.status(500).json({ error: 'Failed to parse JSON patches from Apollo.' });
      }

      const patches = normalizeReviewPatches(parsed.patches);
      const applied = applyReviewPatchesWithPromptInvariants(originalContent, patches, { rewrittenContent: parsed.rewrittenPrompt });
      if (!applied.ok) {
        const firstFailure = applied.failures[0];
        log(`[review-reconcile] Patch validation failed for prompt ${entry.id}: ${firstFailure?.code || 'unknown'}`);
        return res.status(409).json({
          error: firstFailure?.message || 'Could not apply this suggested patch because the matching text was not found. Please edit manually.',
          patchFailures: applied.failures,
          entry: normalizeQueueProjectionRow(queueGetById(entry.id)),
        });
      }
      const reconciledContent = applied.content;

      const origHasFC = originalContent.toUpperCase().includes('FAILURE CONDITION');
      const revisedHasFC = reconciledContent.toUpperCase().includes('FAILURE CONDITION');
      // Advisory only — FC loss in reconcile never blocks the user from proceeding
      const reconcileDroppedFC = origHasFC && !revisedHasFC;
      if (reconcileDroppedFC) {
        log(`[review-reconcile] Prompt ${entry.id} reconcile dropped FAILURE CONDITIONS — proceeding anyway (advisory)`);
      }

      getDb().prepare('UPDATE prompts SET review_reconcile_original = ? WHERE id = ?').run(originalContent, entry.id);
      queueUpdateContent(entry.id, reconciledContent);
      setReviewAck(entry.id);
      // 9c — preserve the reasoning before invalidating the stale review.
      archiveReviewToMetadata(entry.id, { acceptedVia: 'review-reconcile' });
      updatePromptReview(entry.id, null, null);
      queueUpdateStatus(entry.id, 'pending_approval');

      log(`[review-reconcile] Prompt ${entry.id} reconciled via Flash — content updated, status → pending_approval`);
      res.json({
        ok: true,
        revised: true,
        noFailureConditions: reconcileDroppedFC,
        entry: normalizeQueueProjectionRow(queueGetById(entry.id)),
      });
      broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    } catch (err) {
      log(`[review-reconcile] Error for prompt ${entry?.id ?? rawId}: ${err.message}`);
    res.status(500).json(queueError());
    }
  });

  // Review decisions only resolve the review hold. Queue dispatch remains a
  // separate operator decision through the card's primary Approve control.
  // Legacy action names are accepted for compatibility but never authorize a
  // status transition or runner spawn here.
  app.post('/api/prompts/:id/review-apply', (req, res) => {
    const id = Number(req.params.id);
    const { rewrittenContent, patches: rawPatches, action = 'apply-only' } = req.body || {};

    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    if (action !== 'apply-only') {
      const actorGate = gateApprovalActor(req, { project: entry.project, queueRowId: entry.id, row: entry });
      if (!actorGate.allowed) return res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
    }
    if (!canApplyReviewToStatus(entry.status)) {
      return res.status(400).json({ error: `Cannot apply review — prompt already ${entry.status}` });
    }
    // Refuse before any write. See staleReviewApplication.
    const staleApply = action === 'run-original' ? null : staleReviewApplication(entry);
    if (staleApply) {
      log(`[review-apply] Prompt ${id} refused: review targets ${staleApply.reviewed}, prompt is ${staleApply.current}`);
      return res.status(409).json({
        error: reviewApplicationConflictMessage(staleApply),
        reviewedContentHash: staleApply.reviewed,
        currentContentHash: staleApply.current,
        entry: normalizeQueueProjectionRow(entry),
      });
    }

    let applyDroppedFC = false;
    let reviewAppliedContent = null;
    const patches = normalizeReviewPatches(rawPatches);
    if (action !== 'run-original' && patches.length > 0) {
      const originalContent = entry.content || '';
      const applied = applyReviewPatchesWithPromptInvariants(originalContent, patches, { rewrittenContent });
      if (!applied.ok) {
        const firstFailure = applied.failures[0];
        log(`[review-apply] Patch validation failed for prompt ${id}: ${firstFailure?.code || 'unknown'}`);
        return res.status(409).json({
          error: firstFailure?.message || 'Could not apply this suggested patch because the matching text was not found. Please edit manually.',
          patchFailures: applied.failures,
          entry: normalizeQueueProjectionRow(queueGetById(id)),
        });
      }

      const origHasFC = originalContent.toUpperCase().includes('FAILURE CONDITION');
      const revisedHasFC = applied.content.toUpperCase().includes('FAILURE CONDITION');
      if (origHasFC && !revisedHasFC) {
        applyDroppedFC = true;
        log(`[review-apply] Prompt ${id} patch application dropped FAILURE CONDITIONS (advisory)`);
      }

      getDb().prepare('UPDATE prompts SET review_reconcile_original = ? WHERE id = ?').run(originalContent, id);
      queueUpdateContent(id, applied.content);
      reviewAppliedContent = applied.content;
      log(`[review-apply] Prompt ${id} content updated via patches`);
    } else if (action !== 'run-original' && typeof rewrittenContent === 'string' && rewrittenContent.trim()) {
      const originalContent = entry.content || '';
      const originalAudit = stripLeadingAuditAttributionComment(originalContent);
      const originalBase = originalAudit.leadingComment ? originalAudit.content : originalContent;
      const originalLines = originalBase.split(/\r?\n/);

      let revised = rewrittenContent.trim();
      let revisedLines = revised.split(/\r?\n/);
      revisedLines[0] = originalLines[0] || revisedLines[0] || '';
      if (originalLines[1] && originalLines[1].trim().startsWith('<!--')) {
        revisedLines[1] = originalLines[1];
      }
      revised = revisedLines.join('\n');
      revised = preserveReconcileDependsOnInvariant(originalBase, revised);

      const origHasFC = originalContent.toUpperCase().includes('FAILURE CONDITION');
      const revisedHasFC = revised.toUpperCase().includes('FAILURE CONDITION');
      // Advisory only — missing FC in rewrite is noted but never blocks human approval
      if (origHasFC && !revisedHasFC) {
        applyDroppedFC = true;
        log(`[review-apply] Prompt ${id} rewrite dropped FAILURE CONDITIONS (advisory)`);
      }

      const finalContent = originalAudit.leadingComment
        ? `${originalAudit.leadingComment}\n${revised}`
        : revised;
      getDb().prepare('UPDATE prompts SET review_reconcile_original = ? WHERE id = ?').run(originalContent, id);
      queueUpdateContent(id, finalContent);
      reviewAppliedContent = finalContent;
      log(`[review-apply] Prompt ${id} content updated via ${action}`);
    }

    setReviewAck(id);
    const carryDecision = reviewAppliedContent == null
      ? { carryForward: false, reason: 'review-not-revised' }
      : reviewCarryForwardDecision({
        originalContent: entry.content || '',
        revisedContent: reviewAppliedContent,
        reviewText: entry.review_text,
      });
    if (carryDecision.carryForward) {
      markReviewRevisionApplied(id, {
        originalContent: entry.content || '',
        revisedContent: reviewAppliedContent,
        proposalHash: carryDecision.proposalHash,
      });
      log(`[review-trace] id=${id} auditStatus=review_carried_forward reason=reviewer-revision-applied contentHash=${carryDecision.revisedHash}`);
    } else {
      // 9c — preserve the reasoning before invalidating the stale review.
      archiveReviewToMetadata(id, { acceptedVia: 'review-apply' });
      updatePromptReview(id, null, null);
    }

    // Applying a review never triggers another review. The content changed
    // because the reviewer asked for it, so re-reviewing is circular: it bills a
    // second model call per prompt and re-reviews the reviewer's own output.
    // It also flipped the row to pending_review and wiped review_verdict/
    // review_text, which is why the card emptied and dropped out of the pipeline
    // for minutes after an apply (Orbit #6391). One click applies the revision,
    // the review is done, and the card stays put.
    //
    // A hand edit by the operator is a different trigger and still schedules a
    // review; only the apply paths are exempt.

    broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    log(`[review-apply] Prompt ${id} review resolved (action: ${action}) — awaiting explicit prompt approval`);

    res.json({
      ok: true,
      reviewCarriedForward: carryDecision.carryForward,
      noFailureConditions: applyDroppedFC || false,
      entry: normalizeQueueProjectionRow(queueGetById(id)),
    });
  });

  // Accept the review and any proposed content without authorizing dispatch.
  app.post('/api/prompts/:id/review-approve-only', (req, res) => {
    const id = Number(req.params.id);
    const { rewrittenContent, patches: rawPatches } = req.body || {};

    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    const actorGate = gateApprovalActor(req, { project: entry.project, queueRowId: entry.id, row: entry });
    if (!actorGate.allowed) return res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
    if (!canApplyReviewToStatus(entry.status)) {
      return res.status(400).json({ error: `Cannot apply review — prompt already ${entry.status}` });
    }

    // Refuse before any write. See staleReviewApplication. This is the exact
    // path that double-applied #6391 thirteen seconds after its first accept.
    const staleApproveOnly = staleReviewApplication(entry);
    if (staleApproveOnly) {
      log(`[review-approve-only] Prompt ${id} refused: review targets ${staleApproveOnly.reviewed}, prompt is ${staleApproveOnly.current}`);
      return res.status(409).json({
        error: reviewApplicationConflictMessage(staleApproveOnly),
        reviewedContentHash: staleApproveOnly.reviewed,
        currentContentHash: staleApproveOnly.current,
        entry: normalizeQueueProjectionRow(entry),
      });
    }

    let reviewAppliedContent = null;
    const patches = normalizeReviewPatches(rawPatches);
    if (patches.length > 0) {
      const originalContent = entry.content || '';
      const applied = applyReviewPatchesWithPromptInvariants(originalContent, patches, { rewrittenContent });
      if (!applied.ok) {
        const firstFailure = applied.failures[0];
        log(`[review-approve-only] Patch validation failed for prompt ${id}: ${firstFailure?.code || 'unknown'}`);
        return res.status(409).json({
          error: firstFailure?.message || 'Could not apply this suggested patch because the matching text was not found. Please edit manually.',
          patchFailures: applied.failures,
          entry: normalizeQueueProjectionRow(queueGetById(id)),
        });
      }
      getDb().prepare('UPDATE prompts SET review_reconcile_original = ? WHERE id = ?').run(originalContent, id);
      queueUpdateContent(id, applied.content);
      reviewAppliedContent = applied.content;
      log(`[review-approve-only] Prompt ${id} content updated via patches`);
    } else if (typeof rewrittenContent === 'string' && rewrittenContent.trim()) {
      const originalContent = entry.content || '';
      const originalAudit = stripLeadingAuditAttributionComment(originalContent);
      const originalBase = originalAudit.leadingComment ? originalAudit.content : originalContent;
      const originalLines = originalBase.split(/\r?\n/);

      let revised = rewrittenContent.trim();
      let revisedLines = revised.split(/\r?\n/);
      revisedLines[0] = originalLines[0] || revisedLines[0] || '';
      if (originalLines[1] && originalLines[1].trim().startsWith('<!--')) {
        revisedLines[1] = originalLines[1];
      }
      revised = revisedLines.join('\n');
      revised = preserveReconcileDependsOnInvariant(originalBase, revised);

      const finalContent = originalAudit.leadingComment
        ? `${originalAudit.leadingComment}\n${revised}`
        : revised;
      getDb().prepare('UPDATE prompts SET review_reconcile_original = ? WHERE id = ?').run(originalContent, id);
      queueUpdateContent(id, finalContent);
      reviewAppliedContent = finalContent;
      log(`[review-approve-only] Prompt ${id} content updated via approve-only`);
    }

    setReviewAck(id);
    const carryDecision = reviewAppliedContent == null
      ? { carryForward: false, reason: 'review-not-revised' }
      : reviewCarryForwardDecision({
        originalContent: entry.content || '',
        revisedContent: reviewAppliedContent,
        reviewText: entry.review_text,
      });
    if (carryDecision.carryForward) {
      markReviewRevisionApplied(id, {
        originalContent: entry.content || '',
        revisedContent: reviewAppliedContent,
        proposalHash: carryDecision.proposalHash,
      });
      log(`[review-trace] id=${id} auditStatus=review_carried_forward reason=reviewer-revision-applied contentHash=${carryDecision.revisedHash}`);
    } else {
      // 9c — preserve the reasoning before invalidating the stale review.
      archiveReviewToMetadata(id, { acceptedVia: 'approve-only' });
      updatePromptReview(id, null, null);
    }

    // See the matching note on the review-apply route: applying a review never
    // schedules another one. This is the exact path that re-reviewed #6391 and
    // took its card out of the pipeline while it ran.

    broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    log(`[review-approve-only] Prompt ${id} review accepted — awaiting explicit prompt approval`);

    res.json({ ok: true, reviewCarriedForward: carryDecision.carryForward, entry: normalizeQueueProjectionRow(queueGetById(id)) });
  });

  // ── Destructive-op approval gate endpoints (#1407, #5414) ───────────────────
  app.get('/api/destructive-op/pending', requireLocalhost, (_req, res) => {
    res.json({ pending: listPendingDestructiveOps() });
  });

  // Remembered denials: list, and clear the stored refusals (non-blocked by
  // default; `{ includeBlocked: true }` also clears "block future" entries).
  app.get('/api/destructive-op/denials', requireLocalhost, (_req, res) => {
    res.json({ denials: listRememberedDestructiveOpDenials() });
  });
  app.post('/api/destructive-op/denials/clear', requireLocalhost, express.json(), (req, res) => {
    res.json({ ok: true, ...clearRememberedDestructiveOpDenials({ includeBlocked: req.body?.includeBlocked === true }) });
  });

  // ── Destructive-op approval gate response endpoint (#1407) ──────────────────
  // The dashboard calls this after the user clicks Approve or Reject in the popup.
  // Auth: requireLocalhost — only the dashboard on localhost can settle an approval.
  app.post('/api/destructive-op/:requestId/respond', requireLocalhost, express.json(), (req, res) => {
    const { requestId } = req.params;
    const { approved, blockFuture } = req.body || {};

    // Log all response attempts for audit trail
    log(`[destructive-op-respond] requestId=${requestId} approved=${approved} auth=ok`);

    if (typeof approved !== 'boolean') {
      return res.status(400).json({ error: '"approved" (boolean) is required.' });
    }

    const result = respondToDestructiveOp(requestId, approved, { blockFuture: blockFuture === true });

    if (result.status === 'not_found') {
      return res.status(404).json({ error: 'Request not found or already expired.' });
    }
    if (result.status === 'already_settled') {
      return res.status(409).json({ error: 'Request already settled.', approved: result.approved });
    }

    res.json({ ok: true, approved });
  });

  // POST /queue/approve-all — approve all pending_approval prompts (optionally filtered by project)
  app.post('/queue/approve-all', async (req, res) => {
    const { project } = req.body || {};
    const staged = queueGetPendingApproval(project || null);
    if (!gateApprovalSelection(req, res, staged)) return;
    // Execute staged operations only after their policy receipt commits.
    let fileOpsExecuted = 0;
    let fileOpsFailed = 0;
    for (const entry of staged) {
      const policy = evaluatePipelineAction('approve', entry);
      if (!policy.allowed) continue;
      if (['file_write', 'file_delete'].includes(entry.metadata?.type)) {
        const grant = queueApprovePrompt(entry.id, { actor: 'automation', surface: 'policy_claim' });
        if (!grant.ok) { fileOpsFailed++; continue; }
      }
      const r = await executeStagedFileOp(entry);
      if (r.executed) {
        if (r.ok) fileOpsExecuted++;
        else fileOpsFailed++;
      }
    }
    let count = 0;
    let waiting = 0;
    let capacityBlocked = 0;
    let capacityCheckFailed = 0;
    let policyBlocked = 0;
    const approvedPromptNumbersByProject = new Map();
    for (const entry of staged) {
      const refreshed = queueGetById(entry.id);
      if (!refreshed || (refreshed.status !== 'pending_approval' && refreshed.status !== 'pending_review')) continue;
      const policy = evaluatePipelineAction('approve', refreshed);
      if (!policy.allowed) {
        policyBlocked++;
        continue;
      }
      const depGate = _gateApprovalOnDependencies(refreshed, { preApproved: true });
      if (!depGate.ok) {
        if (depGate.kind === 'capacity_error') capacityCheckFailed++;
        else {
          waiting++;
          if (depGate.kind === 'capacity') capacityBlocked++;
        }
        continue;
      }
      const result = queueApprovePrompt(refreshed.id, {
        actor: req.headers['x-orbit-actor'] || 'operator',
        surface: 'approve_all',
      });
      if (result.ok) {
        recordHumanPromptApproval(refreshed.id);
        count++;
        const promptNumber = refreshed.prompt_number || parsePromptNumber(refreshed.content);
        if (promptNumber) {
          const existing = approvedPromptNumbersByProject.get(refreshed.project) || [];
          existing.push(promptNumber);
          approvedPromptNumbersByProject.set(refreshed.project, existing);
        }
      }
    }
    let cascadedPreApproved = 0;
    for (const [slug, promptNumbers] of approvedPromptNumbersByProject.entries()) {
      cascadedPreApproved += queuePreApproveWaitingDependencyChain(slug, promptNumbers).count;
    }
    if (count > 0) {
      const slugs = project ? [project] : Object.keys(config.projects);
      for (const slug of slugs) {
        if (hasPending(slug)) spawnClaudeCode(slug, 'queue');
      }
    }
    res.status(capacityCheckFailed > 0 ? 503 : 200).json({
      ok: capacityCheckFailed === 0,
      approved: count,
      waiting,
      capacityBlocked,
      capacityCheckFailed,
      policyBlocked,
      cascadedPreApproved,
      fileOpsExecuted,
      fileOpsFailed,
    });
  });

  // POST /queue/:project/:id/force-pending — release only the wait/dependency
  // gate on the same row. This is not an execution retry.
  async function executeQueueActionRequest(req, res, targets, native = false) {
    if (native && verifyNativeDispatchProof(req) !== true) return res.status(403).json({ ok: false, error: 'An exact Orbit desktop click is required.' });
    if (!native) {
      const target = targets[0];
      const row = getDb().prepare('SELECT * FROM prompts WHERE id = ?').get(target.rowId);
      if (!row || row.project !== target.project) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
      const gate = gateApprovalActor(req, { project: row.project, queueRowId: row.id, row });
      if (!gate.allowed) return res.status(403).json({ error: gate.reason, code: gate.code, surface: gate.surface });
    }
    try {
      const result = await performQueueActions({ db: getDb(), targets,
        nativeOperationId: native ? req.body?.nativeOperationId : null,
        normalizeDependency: _normalizeDependsOnInput, applyDependency: _applyDependsOnToContent,
        resolveDependencies: _resolveQueueDependencies,
        classifyForcePending: async row => {
          const identity = await _classifyRetryIdentity(row, row.project);
          const decision = decideRetryRoute({ route: 'force-pending', ...identity, status: row.status });
          if (!decision.allowed) throw Object.assign(new Error(decision.body?.error || 'This wait cannot be released.'), { status: decision.status || 409 });
        },
      });
      for (const item of result.results) {
        broadcastDeployEvent({ type: 'queue-updated', project: item.project });
        broadcastDeployEvent({ type: 'queue:changed', project: item.project, id: item.rowId });
        if (['pending', 'retrying'].includes(item.status)) void Promise.resolve(spawnClaudeCode(item.project,
          item.action === 'override-parallel-guard' ? 'parallel-guard-override' : 'queue', item.rowId)).catch(error => log('[queue-action] dispatch failed: ' + error.message));
      }
      const first = result.results[0];
      return res.json({ ok: true, results: result.results.map(({ receiptId, beforeHash, afterHash, ...item }) => item),
        id: first.rowId, queueRowId: first.rowId, status: first.status, prompt: queueGetById(first.rowId),
        depends_on: queueGetById(first.rowId)?.depends_on || null });
    } catch (error) { return res.status(error.status || 400).json({ ok: false, error: error.message }); }
  }
  app.post('/api/queue/native-actions', requireLocalhost, express.json(), (req, res) => {
    if (typeof req.body?.nativeOperationId !== 'string') return res.status(403).json({ ok: false, error: 'Desktop operation required.' });
    return executeQueueActionRequest(req, res, req.body?.targets, true);
  });
  app.post('/queue/:project/:id/force-pending', (req, res) => executeQueueActionRequest(req, res, [{
    action: 'force-pending', project: req.params.project, rowId: Number(req.params.id),
    parameters: { force: req.query.force === 'true' || req.query.force === '1' },
  }]));

  // POST /queue/:project/:id/reset — kill the running session and return prompt to pending_approval
  app.post('/queue/:project/:id/reset', async (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });

    const entry = queueGetById(Number(id));
    if (!entry) return res.status(400).json({ error: `Queue entry #${id} not found.` });
    if (entry.status !== 'running' && entry.status !== 'awaiting_input' && entry.status !== 'needs_input' && entry.status !== 'stuck') {
      return res.status(400).json({ error: `Entry #${id} is '${entry.status}'. Reset requires running, awaiting_input, needs_input, or stuck status.` });
    }

    const sessionId = `${slug}--q${Number(id)}`;
    try {
      const proc = activeCodeProcesses.get(sessionId);
      if (proc && proc.pid !== null && proc.exitCode === null) {
        const termination = await terminateVerifiedRunner(proc, `reset: ${sessionId}`, 'queue-reset');
        if (!termination.ok) return res.status(409).json({ error: termination.reason, evidence: termination.evidence || null });
      }
      releaseLock(sessionId);
    } catch (err) {
      log(`[reset] Failed to terminate session ${sessionId}: ${err.message}`);
      return res.status(500).json(queueError());
    }

    queueResetToPendingApproval(Number(id));
    broadcastDeployEvent({ type: 'queue-updated', project: slug });

    log(`[reset] Entry #${id} (${slug}) reset to pending_approval`);
    res.json({ ok: true });
  });

  // POST /queue/:project/:id/prioritize — move a pending prompt to the front of the queue
  app.post('/queue/:project/:id/prioritize', (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const entry = queueGetById(Number(id));
    if (!entry) return res.status(400).json({ error: `Queue entry #${id} not found.` });
    if (entry.status !== 'pending' && entry.status !== 'pending_approval') {
      return res.status(400).json({ error: `Entry #${id} is '${entry.status}'. Only pending prompts can be prioritized.` });
    }
    queuePrioritize(Number(id));
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    res.json({ ok: true, ..._prioritizeConfirmation(slug, Number(id)) });
  });

  // POST /queue/:project/bulk-cancel — cancel multiple pending/pending_approval prompts
  app.post('/queue/:project/bulk-cancel', async (req, res) => {
    const { project: slug } = req.params;
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '"ids" array is required.' });
    let cancelled = 0;
    for (const id of ids) {
      const entry = queueGetById(Number(id));
      if (!entry) continue;
      if (entry.project !== slug) continue;
      if (entry.status !== 'pending' && entry.status !== 'pending_approval') continue;
      const superseded = await markQueueRouteSupersededIfRealCommit({
        slug,
        entry,
        projectRoot: config.projects[slug]?.path || null,
      });
      if (!superseded) markCancelledByUser(Number(id));
      cancelled++;
    }
    res.json({ ok: true, cancelled });
  });

  // POST /queue/:project/bulk-approve — approve multiple pending_approval prompts
  app.post('/queue/:project/bulk-approve', async (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '"ids" array is required.' });
    const actorGate = gateApprovalActor(req, { project: slug });
    if (!actorGate.allowed) {
      return res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
    }
    const selected = ids.map(id => queueGetById(Number(id)));
    if (selected.some(row => !row || row.project !== slug)) return res.status(404).json({ error: 'Selection contains a missing row or another project.' });
    if (!gateApprovalSelection(req, res, selected)) return;
    let approved = 0;
    let waiting = 0;
    let capacityBlocked = 0;
    let capacityCheckFailed = 0;
    let policyBlocked = 0;
    let fileOpsExecuted = 0;
    let fileOpsFailed = 0;
    const BATCH_YIELD_EVERY = 10;
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index];
      const entry = queueGetById(Number(id));
      if (entry && entry.status === 'pending_approval') {
        const policy = evaluatePipelineAction('approve', entry);
        if (!policy.allowed) {
          policyBlocked++;
          continue;
        }
        if (['file_write', 'file_delete'].includes(entry.metadata?.type)) {
          const grant = queueApprovePrompt(entry.id, { actor: actorGate.actor, surface: 'policy_claim' });
          if (!grant.ok) { fileOpsFailed++; continue; }
        }
        const fileOp = await executeStagedFileOp(entry);
        if (fileOp.executed) {
          if (fileOp.ok) fileOpsExecuted++;
          else fileOpsFailed++;
        } else {
          const depGate = _gateApprovalOnDependencies(entry, { preApproved: true, deferEmit: true });
          if (!depGate.ok) {
            if (depGate.kind === 'capacity_error') capacityCheckFailed++;
            else {
              waiting++;
              if (depGate.kind === 'capacity') capacityBlocked++;
            }
          } else {
            const result = queueApprovePrompt(Number(id), {
              deferEmit: true,
              actor: req.headers['x-orbit-actor'] || 'operator',
              surface: 'approve_all',
            });
            if (result.ok) {
              recordHumanPromptApproval(entry.id);
              approved++;
            }
          }
        }
      }
      // SQLite mutations and dependency/file-op handling are synchronous enough to
      // starve the shared server loop in a large selection. Yield between chunks
      // without changing approval order or runner parallelism.
      if ((index + 1) % BATCH_YIELD_EVERY === 0 && index + 1 < ids.length) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
    if (approved > 0 || waiting > 0) {
      queueEmitQueueChanged(slug, approved > 0 ? 'pending' : 'waiting');
      log(`[queue-bulk-approve] project=${slug} rows=${approved + waiting} queue_changed_emits=1 recompute_count=1`);
    }
    if (approved > 0) spawnClaudeCode(slug, 'queue');
    res.status(capacityCheckFailed > 0 ? 503 : 200).json({
      ok: capacityCheckFailed === 0,
      approved,
      waiting,
      capacityBlocked,
      capacityCheckFailed,
      policyBlocked,
      fileOpsExecuted,
      fileOpsFailed,
    });
  });

  // Needs You spans projects and must retain a result for every selected row.
  // Unlike the legacy project toolbar routes, stale or ineligible rows are
  // failures in the response rather than silently skipped.
  app.post('/api/needs-you/bulk/pending-approval/:action', requireLocalhostOrToken, express.json(), async (req, res) => {
    const action = String(req.params.action || '').trim();
    if (!['approve', 'cancel'].includes(action)) return res.status(404).json({ error: 'Unsupported pending approval bulk action.' });
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).map(item => ({
      queueRowId: Number(item?.queueRowId),
      project: String(item?.project || '').trim(),
      title: `q${Number(item?.queueRowId)}`,
    }));
    if (!items.length || items.some(item => !Number.isInteger(item.queueRowId) || item.queueRowId <= 0 || !item.project)) {
      return res.status(400).json({ error: 'Every selected approval requires a project and queue row ID.' });
    }
    const expected = needsYouBulkConfirmation({ kind: 'pending_approval', action, count: items.length });
    if (needsYouConfirmationTier(action) !== 'typed'
      || req.body?.confirm !== true
      || String(req.body?.confirmText || '').trim() !== expected) {
      return res.status(400).json({ error: `Type "${expected}" to confirm this bulk ${action}.`, expectedConfirmation: expected });
    }
    if (action === 'approve') {
      const selected = items.map(item => queueGetById(item.queueRowId));
      if (selected.some((row, index) => !row || row.project !== items[index].project)) return res.status(404).json({ error: 'Selection contains a missing or moved row.' });
      if (!gateApprovalSelection(req, res, selected)) return;
    }
    const summary = await runNeedsYouBulk(items, async item => {
      const entry = queueGetById(item.queueRowId);
      if (!entry) throw new Error('Queue row no longer exists.');
      if (entry.project !== item.project) throw new Error(`Queue row now belongs to '${entry.project}'.`);
      if (entry.status !== 'pending_approval') throw new Error(`Queue row is now '${entry.status}'.`);
      if (action === 'cancel') {
        const superseded = await markQueueRouteSupersededIfRealCommit({
          slug: entry.project, entry, projectRoot: config.projects[entry.project]?.path || null,
        });
        if (!superseded) markCancelledByUser(item.queueRowId);
        return { queueRowId: item.queueRowId, status: superseded ? 'superseded' : 'cancelled' };
      }
      const policy = evaluatePipelineAction('approve', entry);
      if (!policy.allowed) throw new Error(policy.reason || 'Approval policy currently blocks this row.');
      if (['file_write', 'file_delete'].includes(entry.metadata?.type)) {
        const grant = queueApprovePrompt(entry.id, { actor: 'automation', surface: 'policy_claim' });
        if (!grant.ok) throw new Error(grant.error);
      }
      const fileOp = await executeStagedFileOp(entry);
      if (fileOp.executed) {
        if (!fileOp.ok) throw new Error(fileOp.error || 'Staged file operation failed.');
        return { queueRowId: item.queueRowId, status: 'file-operation-complete' };
      }
      const gate = _gateApprovalOnDependencies(entry, { preApproved: true, deferEmit: true });
      if (!gate.ok) {
        if (gate.kind === 'capacity_error') throw new Error(`Could not read live execution capacity: ${gate.error}`);
        return { queueRowId: item.queueRowId, status: 'waiting', reason: gate.kind };
      }
      const approved = queueApprovePrompt(item.queueRowId, {
        deferEmit: true,
        actor: req.headers['x-orbit-actor'] || 'operator',
        surface: 'approve_all',
      });
      if (!approved.ok) throw new Error(approved.error || 'Prompt was not approved.');
      recordHumanPromptApproval(item.queueRowId);
      return { queueRowId: item.queueRowId, status: 'pending' };
    });
    const succeeded = summary.results.filter(result => result.ok);
    for (const project of new Set(succeeded.map(result => result.project).filter(Boolean))) {
      queueEmitQueueChanged(project, action === 'approve' ? 'pending' : 'cancelled');
      broadcastDeployEvent({ type: 'queue-updated', project });
      if (action === 'approve' && succeeded.some(result => result.project === project && result.value?.status === 'pending')) {
        spawnClaudeCode(project, 'queue');
      }
    }
    return res.json(summary);
  });

  // PATCH /queue/:project/:id — edit content or model of a prompt
  app.patch('/queue/:project/:id', (req, res) => {
    const { project: slug, id } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.` });
    const rowId = Number(id);
    const existing = queueGetById(rowId);
    if (!existing) return res.status(404).json({ error: 'Prompt not found.' });
    const {
      content,
      model,
      expected_content_hash: expectedContentHash,
      expected_content_revision: expectedContentRevision,
    } = req.body || {};
    if ((content === undefined || content === null || !String(content).trim()) &&
        (model === undefined || model === null || !String(model).trim())) {
      return res.status(400).json({ error: '"content" or "model" field is required.' });
    }
    if (content !== undefined && content !== null
        && expectedContentHash == null && expectedContentRevision == null) {
      return res.status(428).json({
        edited: false,
        code: 'EXPECTED_CONTENT_REVISION_REQUIRED',
        error: 'expected_content_hash or expected_content_revision is required for content replacement.',
      });
    }

    const replacementContent = content !== undefined && content !== null
      ? String(content).trim()
      : existing.content;
    const reviewPlan = freshPromptEditReviewPlan(replacementContent);
    const result = queueEditPendingPrompt({
      id: rowId,
      project: slug,
      content: content !== undefined && content !== null ? replacementContent : undefined,
      model,
      expectedContentHash,
      expectedContentRevision,
      actor: req.headers['x-orbit-actor'] || 'operator',
      actingNode: getLocalNodeName?.() || null,
      surface: 'dashboard',
      freshReviewScheduled: reviewPlan.policy.shouldRunReview,
    });
    if (!result.ok) {
      return res.status(result.statusCode || 400).json(result);
    }
    const reviewRunning = scheduleFreshReviewAfterContentChange(result, result.content, reviewPlan);
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    res.json({ ...result, ok: true, reviewRunning, freshReviewScheduled: reviewRunning });
  });

  function updateQueueDependsOn(req, res) {
    const row = queueGetById(Number(req.params.id));
    if (!row) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
    return executeQueueActionRequest(req, res, [{ action: 'depends-on', project: row.project,
      rowId: Number(req.params.id), parameters: { depends_on: req.body?.depends_on } }]);
  }

  app.post('/api/queue/:id/depends-on', requireLocalhost, express.json(), updateQueueDependsOn);
  app.patch('/api/queue/:id/depends-on', requireLocalhost, express.json(), updateQueueDependsOn);

  app.get('/api/queue/:id/effort', requireLocalhostOrToken, (req, res) => {
    const row = queueGetById(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Queue entry not found.' });
    return res.json({ effortPlan: resolvePromptRoutingPlan(row, promptRoutingConfig(config)) });
  });
  app.patch('/api/queue/:id/effort', requireLocalhost, express.json(), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, applied: false, error: 'invalid queue row id' });
    const patch = Object.fromEntries(['effort', 'ultracode', 'reset'].filter(key => Object.hasOwn(req.body || {}, key)).map(key => [key, req.body[key]]));
    const result = updatePromptEffort({ ...patch, id, config, actor: 'queue-card' });
    if (!result.ok) return res.status(result.statusCode || 400).json(result);
    broadcastDeployEvent({ type: 'queue-updated', project: queueGetById(id).project, queueRowId: id });
    return res.json(result);
  });

  // #8479 — the per-prompt agent review toggle. It is read when the prompt
  // finishes, so it may change while the prompt waits or runs. null returns the
  // prompt to its tier's default.
  app.patch('/api/queue/:id/agent-review', requireLocalhost, express.json(), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'invalid queue row id' });
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
    const value = req.body?.enabled;
    if (value !== null && typeof value !== 'boolean') return res.status(400).json({ ok: false, error: '"enabled" must be true, false or null.' });
    const state = agentReviewItemState(entry, config);
    if (value === true && !state.reviewerConfigured) return res.status(409).json({ ok: false, error: state.disabledReason });
    if (!_agentReviewToggleEditable(entry)) {
      return res.status(409).json({ ok: false, error: 'This prompt has already finished; its review was decided when it finished.' });
    }
    queueMergeMetadata(id, { agentReview: value });
    const refreshed = queueGetById(id);
    broadcastDeployEvent({ type: 'queue-updated', project: entry.project, queueRowId: id });
    return res.json({ ok: true, agentReview: agentReviewItemState(refreshed, config) });
  });

  app.patch('/api/queue/:id/model', requireLocalhost, express.json(), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'invalid queue row id' });
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    if (entry.status === 'running') {
      return res.status(403).json({ error: `Entry #${id} is 'running'. Cannot change model on running prompts.` });
    }
    const { model } = req.body || {};
    if (typeof model !== 'string' || !model.trim()) {
      return res.status(400).json({ error: '"model" field is required (string).' });
    }
    const newModel = model.trim();
    setPromptModel(id, newModel);
    // #7571 — record that this column value is the operator's choice for THIS
    // row, so a later attempt cannot mistake it for an Orbit tier stamp (and,
    // symmetrically, so a stamp is never mistaken for this).
    try {
      queueMergeMetadata(id, {
        [MODEL_COLUMN_SOURCE_KEY]: modelColumnSourceRecord(newModel, newModel),
      });
    } catch (error) {
      log(`[queue-model] q${id}: failed to record model column provenance — ${error?.message || error}`);
    }

    if (entry.content && /^model\s*:\s*\S+/im.test(entry.content)) {
      const lines = entry.content.split(/\r?\n/);
      let changed = false;
      for (let i = 0; i < Math.min(lines.length, 10); i++) {
        if (/^model\s*:\s*\S+/i.test(lines[i].trim())) {
          lines[i] = `model: ${newModel}`;
          changed = true;
          break;
        }
      }
      if (changed) {
        queueUpdateContent(id, lines.join('\n'));
      }
    }

    const refreshed = queueGetById(id);
    broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    return res.json({ ok: true, row: refreshed, model: refreshed?.model || newModel });
  });

  app.post('/api/queue/:id/reset-waiting-approval', requireLocalhost, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'invalid queue row id' });
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
    if (String(entry.status || '').toLowerCase() !== 'waiting') {
      return res.status(409).json({ ok: false, error: 'Only Waiting prompts with a missing approval receipt can be moved back to Launchpad.' });
    }
    const eligibility = entry.dispatchEligibility;
    const authority = String(entry.dispatchApprovalAuthority || eligibility?.authority || '').trim().toLowerCase();
    if (eligibility?.eligible === true || authority !== 'missing') {
      return res.status(409).json({ ok: false, error: 'This Waiting prompt has a verified approval receipt and does not need anomaly recovery.' });
    }
    const changed = queueResetWaitingToPendingApproval(id, 'Approval receipt missing; moved back to Launchpad for approval.');
    if (!changed) return res.status(409).json({ ok: false, error: 'Queue entry changed before it could be moved back to Launchpad.' });
    broadcastDeployEvent({ type: 'queue-updated', project: entry.project });
    return res.json({ ok: true, status: 'pending_approval', queueRowId: id });
  });

  // A bypass is intentionally a one-row launch request. It never flips either
  // pause flag, so the normal dispatcher remains stopped for every other row.
  app.post('/api/queue/:id/bypass', requireLocalhostOrToken, express.json(), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'valid queue row id required' });
    const entry = queueGetById(id);
    if (!entry) return res.status(404).json({ error: 'Queue entry not found.' });
    if (req.body?.project && req.body.project !== entry.project) return res.status(404).json({ error: 'Queue project/row mismatch.' });
    const nativeOperationId = req.body?.nativeOperationId;
    // Operation IDs are public audit identities, never bearer authority.
    // Main signs this exact action using the existing desktop transport proof.
    if (nativeOperationId && verifyNativeDispatchProof(req) !== true) return res.status(403).json({
      error: 'Bypass requires the exact Orbit desktop click or this project\'s automation policy.', code: 'native_dispatch_required' });
    const nativeDecision = nativeOperationId ? validateNativeBypassOperation(getDb(), nativeOperationId, entry) : null;
    if (nativeDecision && !nativeDecision.ok) return res.status(403).json(nativeDecision);
    const actorGate = nativeDecision?.ok ? { allowed: true, actor: 'operator', surface: 'native' }
      : gateApprovalActor(req, { project: entry.project, queueRowId: id, row: entry });
    if (!actorGate.allowed) return res.status(403).json({ error: actorGate.reason, code: actorGate.code, surface: actorGate.surface });
    const actor = actorGate.actor || 'operator';
    const sourceSurface = nativeDecision?.ok ? 'native' : actorGate.surface;
    const audit = (outcome, reason) => recordQueueBypassAudit({
      queueRowId: id, project: entry.project, actor, sourceSurface, outcome, reason,
    });
    const globalPause = queueGetManualPauseState();
    const projectPause = queueGetProjectPauseState(entry.project);
    if (projectPause.systemPaused === true) {
      audit('refused', 'system pause remains a dispatch barrier');
      return res.status(409).json({ error: 'This project is held by a system safety pause; bypass is available only for manual or user pauses.' });
    }
    if (globalPause.paused !== true && projectPause.userPaused !== true) {
      audit('refused', 'queue is not manually or user paused');
      return res.status(409).json({ error: 'Bypass is available only while this queue is manually or user paused.' });
    }
    if (entry.status === 'pending_approval') {
      const policy = evaluatePipelineAction('approve', entry, {
        firstObservedAt: req.headers['x-orbit-review-observed-at'],
      });
      if (!policy.allowed) {
        audit('refused', policy.disabledReason || 'approval policy refused');
        return res.status(409).json({ error: policy.disabledReason, policy });
      }
      const approved = queueApprovePrompt(id, {
        actor: actorGate.actor,
        surface: sourceSurface,
        authority: actorGate.authority,
      });
      if (!approved.ok) {
        audit('refused', approved.error || 'approval failed');
        return res.status(409).json({ error: approved.error || 'Prompt could not be approved.' });
      }
      recordHumanPromptApproval(id);
    }
    const accepted = queueGetById(id);
    if (!accepted || !['pending', 'queued', 'retrying'].includes(String(accepted.status || ''))) {
      audit('refused', `row is not launchable after approval: ${accepted?.status || 'missing'}`);
      return res.status(409).json({ error: 'This prompt cannot be launched in its current state.', status: accepted?.status || null });
    }
    const dependencies = _resolveQueueDependencies(accepted, { approved: true, approvalAuthority: 'approval-action', freeSlotAvailable: true });
    if (!dependencies.ready) {
      audit('refused', 'dependency restrictions still apply');
      return res.status(409).json({ error: 'This prompt is held by dependencies; Bypass cannot release them.', code: 'dependency_hold' });
    }
    const slots = readExecutionSlotStatus(entry.project);
    if (slots?.available === false) {
      audit('no_lane', 'no execution lane is available');
      return res.status(409).json({ ..._laneRefusal(entry, slots, accepted), code: 'no_lane_available' });
    }
    audit('requested', 'run while paused');
    const launch = await spawnClaudeCode(entry.project, 'queue-bypass', id, { nativeOperationId });
    const refreshed = queueGetById(id);
    if (launch?.reason === 'provider_capacity') {
      audit('no_lane', 'provider concurrency lane unavailable');
      let refusalSlots = slots;
      try { refusalSlots = readExecutionSlotStatus(entry.project); } catch { /* keep the pre-launch snapshot for a truthful refusal */ }
      return res.status(409).json({ ..._laneRefusal(entry, refusalSlots, refreshed || accepted), code: 'no_lane_available' });
    }
    if (!['launching', 'running'].includes(String(refreshed?.status || ''))) {
      audit('deferred', launch?.reason || `launch did not claim row (status=${refreshed?.status || 'missing'})`);
      return res.status(409).json({ error: 'This prompt could not enter its launch lane and remains waiting.', code: 'bypass_not_launched', entry: normalizeQueueProjectionRow(refreshed || accepted) });
    }
    audit('launched', 'run while paused');
    broadcastDeployEvent({ type: 'queue-updated', project: entry.project, id });
    return res.status(202).json({ ok: true, queueRowId: id, launched: true, entry: normalizeQueueProjectionRow(refreshed || accepted) });
  });

  // A parallel hold is a guard decision, not a global setting. This explicit,
  // one-shot escape remains attached to this row so the defensive dequeue-time
  // guard can see it too; it is consumed only after that second check passes.
  app.post('/api/queue/:id/override-parallel-guard', requireLocalhost, express.json(), (req, res) => {
    const row = queueGetById(Number(req.params.id));
    if (!row) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
    return executeQueueActionRequest(req, res, [{ action: 'override-parallel-guard', project: row.project, rowId: row.id, parameters: {} }]);
  });
  app.patch('/api/queue/:id/clear-dependency', requireLocalhost, express.json(), (req, res) => {
    const row = queueGetById(Number(req.params.id));
    if (!row) return res.status(404).json({ ok: false, error: 'Queue entry not found.' });
    return executeQueueActionRequest(req, res, [{ action: 'clear-dependency', project: row.project, rowId: row.id, parameters: {} }]);
  });

  app.patch('/api/queue/:id/heartbeat', requireLocalhost, express.json(), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ ok: false, error: 'Invalid id' });
    const row = queueGetById(id);
    if (!row) return res.status(404).json({ ok: false, error: 'Queue item not found.' });
    if (!['pending', 'pending_approval', 'pending_review', 'waiting', 'staged', 'staged-approved'].includes(row.status)) {
      return res.status(409).json({ ok: false, error: 'Heartbeat enrollment can only change before launch.' });
    }
    const enabled = req.body?.enabled === true;
    const path = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (enabled && !path) return res.status(400).json({ ok: false, error: 'A heartbeat path or glob is required.' });
    const heartbeat = enabled ? createQueueHeartbeatMetadata({ explicitEnabled: true, heartbeatPath: path }) : null;
    const result = queueMergeMetadata(id, { heartbeat });
    if (!result.ok) return res.status(400).json(result);
    broadcastDeployEvent({ type: 'queue-updated', project: row.project });
    return res.json({ ok: true, heartbeat });
  });

  // Queue a prompt — respects requireQueueApproval setting
  app.post('/api/queue/:id/verification-answer', requireLocalhost, express.json(), (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid row ID.' });
    if (!['pass', 'fail', 'not-run'].includes(req.body?.status) || typeof req.body?.item !== 'string'
      || (req.body.note != null && (typeof req.body.note !== 'string' || req.body.note.length > 10000))) {
      return res.status(400).json({ error: 'Invalid verification answer.' });
    }
    try {
      const result = recordVerificationAnswers(getDb(), id, [{ item: req.body.item, status: req.body.status, evidence: req.body.note }],
        { provenance: 'operator', actor: 'dashboard-operator' });
      if (!result.ok) return res.status(409).json(result);
      broadcastDeployEvent({ type: 'queue:changed', project: result.project, id });
      return res.json(result);
    } catch (error) { return res.status(409).json({ error: error.message }); }
  });

  app.post('/api/queue/:id/verification-request', requireLocalhost, express.json(), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid row ID.' });
    const row = queueGetById(id);
    if (!row || !config.projects[row.project]) return res.status(404).json({ error: 'Queue row not found.' });
    try {
      const request = buildVerificationRequest(row);
      const reviewCfg = normalizePromptReviewSettings(config.settings || {});
      const escalated = shouldEscalateLowPromptReview(request.content);
      const needsApproval = config.settings?.requireQueueApproval !== false;
      const policy = escalated
        ? resolvePromptReviewPolicy({ reviewCfg, tier: 'low', needsApproval, securityFlag: true })
        : { status: needsApproval ? 'pending_approval' : 'pending', shouldRunReview: false };
      const result = await queuePromptWithAtomicNumber(row.project, request.content, policy.status, null, {
        ...request.metadata, sourceNode: getLocalNodeName(), complexity: 'low', expected_outcome: 'none',
      });
      if (!result.success) return res.status(500).json(result);
      if (policy.shouldRunReview) {
        const timeouts = getReviewTimeoutConfig(loadConfig());
        scheduleQueuedPromptReview({ promptId: result.id, promptContent: result.content || request.content,
          project: row.project, promptNumber: result.assignedNumber, reviewCfg, lowPromptEscalated: escalated,
          lowPromptEscalationNote: 'Security-sensitive verification requires review.', callGeminiReview,
          callReviewFallback: computePrimaryIsDeepSeek(reviewCfg) ? callReviewFallback : null,
          queueUpdateStatus, updatePromptReview, broadcastDeployEvent, getQueueEntry: queueGetById,
          resolvePostReviewPlacement: typeof placeQueuedDependencyRow === 'function'
            ? ({ promptId, intendedStatus }) => placeQueuedDependencyRow(promptId, intendedStatus, { source: 'review-complete-placement' }) : null,
          log, reviewDeepseekTimeoutMs: timeouts.reviewDeepseekTimeoutMs, reviewOverallTimeoutMs: timeouts.reviewOverallTimeoutMs });
      } else if (!needsApproval && result.status === 'pending') spawnClaudeCode(row.project, 'queue');
      broadcastDeployEvent({ type: 'queue-updated', project: row.project });
      if (result.status === 'pending_approval') broadcastDeployEvent({ type: 'queue:approval', project: row.project, id: result.id, promptNumber: result.assignedNumber });
      return res.json({ ...result, verifyingRunId: result.id });
    } catch (error) { return res.status(409).json({ error: error.message }); }
  });

  app.post('/prompt/:project', requireLocalhostOrToken, async (req, res) => {
    const { project: slug } = req.params;
    if (!config.projects[slug]) return res.status(404).json({ error: `Project '${slug}' not found.`, available: Object.keys(config.projects) });
    if (req.body?.workQueueRowId) {
      if (!app.locals.workBoardAuthorize?.(req, res)) return;
      const row = queueGetById(Number(req.body.workQueueRowId), { decorateDispatch: false });
      let metadata = {}; try { metadata = typeof row?.metadata === 'string' ? JSON.parse(row.metadata) : row?.metadata || {}; } catch { /* legacy */ }
      if (!row || row.project !== slug || row.status !== 'pending_approval' || !metadata.unqueueReturn) return res.status(409).json({ error: 'This prompt is no longer in the backlog. Refresh Work.' });
      const result = updateWorkQueueMetadata(row.id, { unqueueReturn: null });
      if (!result.ok) return res.status(409).json({ error: result.error });
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      return res.json({ success: true, id: row.id, status: row.status });
    }
    let workCard = null;
    let workClaim = null;
    if (req.body?.workCardId) {
      if (!app.locals.workBoardAuthorize?.(req, res)) return;
      const store = app.locals.workBoardStore();
      const saved = store.db.prepare('SELECT * FROM work_cards WHERE id = ? AND project = ?').get(String(req.body.workCardId), slug);
      if (!saved) return res.status(404).json({ error: 'Backlog card not found.' });
      if (saved.prompt_id) return res.json({ success: true, id: saved.prompt_id, alreadyQueued: true });
      const recovered = store.db.prepare(`SELECT id FROM prompts WHERE project = ? AND json_valid(metadata) AND json_extract(metadata, '$.workCardId') = ? ORDER BY id LIMIT 1`).get(slug, saved.id);
      if (recovered) { store.link(slug, saved.id, recovered.id); return res.json({ success: true, id: recovered.id, alreadyQueued: true }); }
      workClaim = `${slug}:${saved.id}`;
      if (app.locals.workBoardQueueClaims.has(workClaim)) return res.status(409).json({ error: 'Card queueing is already in progress.' });
      app.locals.workBoardQueueClaims.add(workClaim);
      workCard = saved;
      req.body.content = `[${slug}] Prompt #NEXT — ${saved.title.replace(/[\r\n]/g, ' ')}\ncomplexity: ${['low','medium','high','ludicrous'].includes(req.body.complexity) ? req.body.complexity : 'medium'}\naudit: false\n\n\n\n\n\n\n## Task\n${saved.body}`;
    }
    try {
    const { content, model, complexity } = req.body || {};
    if (!content) return res.status(400).json({ error: '"content" field is required.' });
    const agentReviewRequest = agentReviewRequestValue(req.body || {});
    if (!agentReviewRequest.ok) return res.status(400).json({ success: false, error: agentReviewRequest.error });
    const routing = normalizeQueueRoutingRequest({ content, complexity, model });
    if (!routing.ok) return res.status(400).json({ success: false, code: routing.code, error: routing.error });
    const effortRequest = mergePromptEffortOverride({ project: slug, content: routing.content, model: routing.requestedModel }, config, req.body || {}, { actor: 'rest-submitter' });
    const hasEffort = Object.hasOwn(req.body || {}, 'effort') || Object.hasOwn(req.body || {}, 'ultracode');
    if (hasEffort && !effortRequest.ok) return res.status(400).json(effortRequest);
    const requestedModel = routing.requestedModel;
    const requestedComplexity = routing.requestedComplexity;
    const reviewCfg = normalizePromptReviewSettings(config.settings || {});
    const reviewTier = extractComplexityLevel(routing.content) || requestedComplexity;
    const lowPromptEscalated = reviewTier === 'low' && shouldEscalateLowPromptReview(routing.content);
    const needsApproval = Boolean(workCard) || config.settings?.requireQueueApproval !== false;
    const policy = shouldReviewQueuedPrompt(content, complexity) || lowPromptEscalated
      ? resolvePromptReviewPolicy({ reviewCfg, tier: reviewTier, needsApproval, securityFlag: lowPromptEscalated })
      : { status: needsApproval ? 'pending_approval' : 'pending', shouldRunReview: false, auditStatus: 'not_review_eligible', auditText: 'Prompt review not required for this prompt.' };
    const status = policy.status;
    const source = req.body?.source === 'cli' ? 'cli' : null;
    const heartbeat = createQueueHeartbeatMetadata({
      complexity: requestedComplexity,
      explicitEnabled: req.body?.heartbeatEnabled === true || req.body?.heartbeat_enabled === true,
      heartbeatPath: req.body?.heartbeatPath || req.body?.heartbeat_path || null,
      projectSettings: config.projects?.[slug]?.settings || {},
    });
    const result = await queuePromptWithAtomicNumber(slug, routing.content, status, requestedModel, {
      sourceNode: getLocalNodeName(),
      ...(workCard ? { requiresHumanReceipt: true, workCardId: workCard.id } : {}),
      ...(source ? { source } : {}),
      complexity: requestedComplexity,
      routingRequest: routing.routingRequest,
      ...(hasEffort ? { effortOverride: effortRequest.override } : {}),
      ...(heartbeat ? { heartbeat } : {}),
      ...agentReviewMetadataPatch(req.body || {}),
    });
    if (!result.success) return res.status(500).json(result);
    if (workCard) app.locals.workBoardStore().link(slug, workCard.id, result.id);
    _kickOffMemtracePreflight(result.id, slug, content);
    broadcastDeployEvent({ type: 'queue-updated', project: slug });
    if (policy.mode === 'manual') {
    }
    if (!policy.shouldRunReview && policy.auditStatus !== 'not_review_eligible') {
      recordPromptReviewAudit({ promptId: result.id, policy, updatePromptReview, setReviewSkipped, log });
    }
    if (policy.shouldRunReview) {
      const _qRTimeouts = getReviewTimeoutConfig(loadConfig());
      const _qRIsDs = computePrimaryIsDeepSeek(reviewCfg);
      scheduleQueuedPromptReview({
        promptId: result.id,
        promptContent: result.content || content,
        project: slug,
        promptNumber: result.assignedNumber || null,
        reviewCfg,
        lowPromptEscalated,
        lowPromptEscalationNote: 'Security-sensitive prompt forced to manual review.',
        callGeminiReview,
        callReviewFallback: _qRIsDs ? callReviewFallback : null,
        queueUpdateStatus,
        updatePromptReview,
        broadcastDeployEvent,
        getQueueEntry: queueGetById,
        resolvePostReviewPlacement: typeof placeQueuedDependencyRow === 'function'
          ? ({ promptId, intendedStatus }) => placeQueuedDependencyRow(promptId, intendedStatus, { source: 'review-complete-placement' })
          : null,
        log,
        reviewDeepseekTimeoutMs: _qRTimeouts.reviewDeepseekTimeoutMs,
        reviewOverallTimeoutMs: _qRTimeouts.reviewOverallTimeoutMs,
      });
      broadcastDeployEvent({
        type: 'queue:approval',
        project: slug,
        id: result.id,
        promptNumber: result.assignedNumber || null,
      });
    } else if (result.status === 'pending_approval') {
      broadcastDeployEvent({
        type: 'queue:approval',
        project: slug,
        id: result.id,
        promptNumber: result.assignedNumber || null,
      });
    } else if (!needsApproval && result.status === 'pending') {
      spawnClaudeCode(slug, 'queue');
    }
    res.json({
      ...result,
      requestedModel,
      requestedComplexity,
      resolvedModel: null,
      resolvedRunner: null,
    });
    } finally {
      if (workClaim) app.locals.workBoardQueueClaims.delete(workClaim);
    }
  });
}
