import { resolvePromptRoutingPlan } from './prompt-routing-plan.js';
import { reconcileExposedStatusTriple, resolveQueueFinalizationEvidence } from './queue-finalization.js';
import { buildProjectionNoteLookup, resolveCompletionSummary } from './completion-summary-resolver.js';
import { resolveDependencySatisfaction } from './dependency-satisfaction.js';
import { _alphaSuffix, getDb, resolveVerdict, statusForVerdict } from './queue.js';
import {
  buildDispatchApprovalProjection,
  buildUnavailableDispatchApprovalProjection,
  readProjectDispatchPolicy,
  resolveDispatchApproval,
} from './dispatch-approval-authority.js';
import { resolvePromptOutcomeRow } from './prompt-outcome-row.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';
import { canonicalDismissKey, isPipelineItemDismissed } from './pipeline-dismissal.js';
import { classifyPipelineStatus, isTerminalPipelineStatus, resolveRunActivityTime, timestampMs } from './pipeline-item-contract.js';
import { assignPipelineSections } from './pipeline-section-authority.js';
import { excludeArchivedPipelineItems } from './pipeline-feed-visibility.js';
import { normalizeQueueProjectionItems } from './queue-projection-normalizer.js';
import { completionReportIntegrity } from './completion-report-integrity.js';
import { applyPromptCommitDisplay } from './prompt-commit-display.js';
import { promptReviewTierForComplexity } from './prompt-review-flow.js';
import { applyPipelineOutcome } from './pipeline-error-authority.js';
import { QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS } from './queue-all-row-schema.js';
import { applyQueuePositionContract } from './queue-position-contract.js';
import { projectLaunchFailureEvidence } from './launch-failure-pipeline-evidence.js';
import { createHash } from 'node:crypto';
import { internDiagnosticStrings } from './diagnostic-string-pool.js';
import { stripLeadingAuditAttributionComment } from './audit-attribution.js';
import { deepReviewItemSummary } from './deep-review-summary.js';
import { classifyRetryFailure } from './retry-identity.js';
import { createMergePredictions } from './run-merge-prediction.js';
import { attachAgentReviewState } from './agent-review.js';

const SETTLED_QUEUE_STATUSES = new Set(Object.keys(QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS));
const QUEUE_METADATA_KEEP_KEYS = Object.freeze([
  'title',
  'effortOverride',
  'modelColumnSource',
  'reportWorkTiming',
  'prelaunchDeferral',
  'preLaunchHold',
  'launchRetry',
  'needsYou',
  'dependencyReleaseStuck',
  'onboardingAction',
]);

// Server-side run bookkeeping that queue rows accumulate in `metadata`. None of
// it is read by any dashboard surface (verified by source scan), and together it
// dominated the bytes of a standard 1-day active poll — the payload the
// dashboard re-fetches every few seconds. Full-detail requests (History,
// showAll, explicit windows) still receive the complete metadata object; only
// the lean active poll drops these keys.
//
// Adding a key here is a claim that no renderer reads it. Removing one is
// always safe.
export const QUEUE_ALL_ACTIVE_POLL_METADATA_DROP_KEYS = Object.freeze([
  'agentPromptComposition',
  'canonicalCommitAssociation',
  'canonicalRunIdentity',
  'cleanWorktreeResolutionHistory',
  'cleanWorktreeResolutionRecord',
  'cleanWorktreeRevision',
  'cleanWorktreeTechnicalDetails',
  'commitAttributionRecord',
  'destructiveCommandGuard',
  'launchPreparation',
  'spawnModeCapture',
  'worktreeGuardRetirement',
  'worktreeIsolationApprovalLoop',
  'worktreeRunIsolation',
  'worktreeRunOwnership',
  'worktreePoolSalvage',
]);

const ACTIVE_POLL_METADATA_DROP = new Set(QUEUE_ALL_ACTIVE_POLL_METADATA_DROP_KEYS);

export function assignQueueAllSections(items = []) {
  return assignPipelineSections(items, { unresolved: 'throw' });
}

/**
 * True when the request is the dashboard's standard lean poll rather than a
 * full-detail view. Only these responses are trimmed.
 */
export function isLeanActiveQueueRequest(params = {}) {
  return params?.activeOnly === true && params?.showAll !== true;
}

/**
 * Drop run-bookkeeping metadata from a lean active poll payload. Items whose
 * metadata carries nothing droppable are left byte-identical, so this cannot
 * churn the response for the common case.
 */
export function stripActivePollItemDetail(items = []) {
  let stripped = 0;
  for (const item of items) {
    const metadata = item?.metadata;
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
    const dropped = Object.keys(metadata).filter(key => ACTIVE_POLL_METADATA_DROP.has(key));
    if (dropped.length === 0) continue;
    const next = {};
    for (const [key, value] of Object.entries(metadata)) {
      if (!ACTIVE_POLL_METADATA_DROP.has(key)) next[key] = value;
    }
    item.metadata = next;
    item.metadataTrimmed = true;
    stripped += dropped.length;
  }
  return stripped;
}

export function isSettledQueueRowStatus(status) {
  return SETTLED_QUEUE_STATUSES.has(String(status || '').toLowerCase());
}

export function boundQueueRowWorkingMemory(row, { idle = false } = {}) {
  if (!row || typeof row !== 'object') return row;
  const settled = isSettledQueueRowStatus(row.status);
  if (!settled && !idle) return row;
  if (row.preflight_json != null) row.preflight_json = null;
  if (typeof row.report_summary === 'string' && row.report_summary.length > 280) {
    row.report_summary = row.report_summary.slice(0, 280);
  }
  if (settled && typeof row.content === 'string' && row.content.length > 160) {
    row.content = row.content.slice(0, 160);
  }
  if (settled || idle) row.review_text = null;
  if (typeof row.terminal_reason === 'string' && row.terminal_reason.length > 8 * 1024) {
    try {
      const parsed = JSON.parse(row.terminal_reason);
      const compact = {
        state: parsed?.state || null,
        headline: parsed?.headline ? String(parsed.headline).slice(0, 512) : null,
        reason: parsed?.reason ? String(parsed.reason).slice(0, 512) : null,
        evidence: parsed?.evidence && typeof parsed.evidence === 'object'
          ? Object.fromEntries(Object.entries(parsed.evidence).filter(([, value]) => (
            value == null || typeof value === 'number' || typeof value === 'boolean'
            || (typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= 512)
          )))
          : undefined,
      };
      row.terminal_reason = JSON.stringify(internDiagnosticStrings(compact));
    } catch {
      row.terminal_reason = `${row.terminal_reason.slice(0, 8 * 1024)}…`;
    }
  }
  if (row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)) {
    const next = {};
    for (const key of QUEUE_METADATA_KEEP_KEYS) {
      if (row.metadata[key] != null) next[key] = row.metadata[key];
    }
    row.metadata = next;
  }
  return row;
}

// These are the only persisted states intentionally hidden by an active-only
// request. Unknown states stay visible, even when finalization normalizes their
// display verdict to a known terminal state.
const ACTIVE_ONLY_HIDDEN_STATUSES = new Set(['completed', 'failed', 'cancelled', 'superseded', 'archived']);
// A canonical terminal verdict may replace these ordinary persisted lifecycle
// states (for example a completed row proven unshipped). Other states retain
// their recorded settlement label when they carry a durable headline.
const FINALIZATION_OVERRIDE_STATUSES = new Set(['completed', 'partial', 'failed', 'cancelled', 'superseded', 'archived', 'shipped']);
// Keep this in lockstep with PROMPT_STATUS_CATEGORY_MAP in pipeline-store.js.
// Unknown persisted states are intentionally treated as needs-attention: a new
// lifecycle state should surface ahead of history until it receives a rank.
export const STATUS_ORDER = Object.freeze({
  needs_input: -1, awaiting_input: -1,
  pending_confirmation: 0, awaiting_approval: 0, pending_review: 0,
  pending_approval: 0, pending_gate1: 0, pending: 0, queued: 0,
  retrying: 0, failed_retrying: 0, launching: 0, approved_gate1: 0,
  decomposing: 0, executing_starting: 0, sending: 0, delivering: 0,
  staged: 0, 'staged-approved': 0,
  running: 1, executing: 1, coordinating: 1, processing: 1,
  finalizing: 1, verifying: 1, evidence_incomplete: 1, pending_gate2: 1,
  pending_gate2_with_failures: 1,
  stuck: 2, stalled: 2, paused: 2, cancel_requested: 2,
  failed_to_cancel: 2, detachment_failed: 2, orphaned: 2,
  orphaned_after_parent_cancel: 2, cleanup_required: 2, evidence_conflict: 2,
  blocked_by_failed_subtask: 2, decompose_failed: 2,
  finalizing_blocked: 2,
  waiting: 3, suspended: 3,
  partial: 2,
  completed: 4, done: 4, integrated_not_published: 4,
  failed: 4, failed_setup: 4, launch_failed: 4, guard_dead: 4,
  cleared_error: 4, timeout: 4, orphaned_discarded: 4, error: 4,
  archived: 4, rejected: 4, completed_with_failures: 4, superseded: 4,
  replaced: 4,
  cancelled: 6, canceled: 6, 'canceled-by-parent': 6,
  cancelled_with_parent: 6,
});

function parseJson(value) {
  if (!value || typeof value === 'object') return value || null;
  try { return JSON.parse(value); } catch { return null; }
}

export function createQueueAllRowBuildToken(row = {}) {
  const metadata = typeof row.metadata === 'string'
    ? row.metadata
    : JSON.stringify(row.metadata || null);
  const source = [
    row.id,
    row.updated_at || '',
    row.status || '',
    row.verdict || '',
    row.verdict_source || '',
    row.terminal_reason || '',
    row.report_seen_at || '',
    row.report_status || '',
    row.implementation_completeness || '',
    row.missing_scope || '',
    row.delivery_status || '',
    row.verification_status || '',
    row.reported_commit_hash || '',
    row.commit_verified_at || '',
    row.commit_verified_hash || '',
    row.run_commit_hash || '',
    row.has_integration_ownership || 0,
    row.integrated_commit_hash || '',
    row.integration_content_state || '',
    row.integration_content_checked_at || '',
    row.integration_content_target_hash || '',
    row.integration_content_input_hash || '',
    row.integration_content_evidence || '',
    row.integration_push_state || '',
    row.push_confirmed_at || '',
    row.review_verdict || '',
    row.review_ack || 0,
    row.review_skipped || 0,
    row.review_ack_suggested || 0,
    row.pre_approved || 0,
    metadata,
  ].join('\u001f');
  return createHash('sha256').update(source).digest('hex');
}

export function createQueueAllPreparedRowToken(row = {}, lineageRows = [row]) {
  const token = createQueueAllRowBuildToken(row);
  const family = Array.isArray(lineageRows) && lineageRows.length > 0 ? lineageRows : [row];
  if (family.length === 1) return token;
  const lineageToken = family.map(createQueueAllRowBuildToken).sort().join('\u001e');
  return `${token}\u001d${lineageToken}`;
}

export function resolveQueueAllStaticFinalization(row = {}, lineageRows = []) {
  const parsedTerminalReason = parseJson(row.terminal_reason);
  return resolveQueueFinalizationEvidence({
    row,
    lineageRows,
    status: row.status || null,
    terminalReason: parsedTerminalReason && typeof parsedTerminalReason === 'object' && !Array.isArray(parsedTerminalReason)
      ? parsedTerminalReason
      : null,
    commit: row.commit_verified_hash || row.reported_commit_hash || null,
    expectedOutcome: row.expected_outcome || null,
    hasImplementationCommit: !!row.commit_verified_hash,
    hasVerifiedOwnedTaskCommit: row.has_verified_owned_task_commit === true
      || Number(row.has_verified_owned_task_commit) === 1,
    evidenceSource: row.report_seen_at || row.terminal_reason
      ? 'queue-row-terminal-evidence'
      : 'queue-row',
    liveProcess: null,
    rawEvidence: {
      queueRowId: row.id ?? null,
      status: row.status ?? null,
      reportSeenAt: row.report_seen_at ?? null,
      reportStatus: row.report_status ?? null,
      launchState: row.launch_state ?? null,
    },
    report: {
      seenAt: row.report_seen_at || null,
      status: row.report_status || null,
      summary: row.report_summary || null,
      reportedCommit: row.reported_commit_hash || null,
      verifiedCommit: row.commit_verified_hash || null,
    },
    source: 'queue-all',
  });
}

function queueLineageKey(row) {
  const rootId = Number(row?.root_queue_row_id || row?.rootQueueRowId || row?.id);
  if (!Number.isInteger(rootId) || rootId <= 0) return null;
  return `${String(row?.project || '')}:${rootId}`;
}

function buildLineageRows(rows = []) {
  const byLineage = new Map();
  for (const row of rows) {
    const key = queueLineageKey(row);
    if (!key) continue;
    if (!byLineage.has(key)) byLineage.set(key, []);
    byLineage.get(key).push(row);
  }
  return byLineage;
}

export function prepareLegacyQueueAllRows(snapshot = {}) {
  const prepared = { ...snapshot };
  const sourceRows = ['recentTerminalRows', 'queueRows', 'recentCompletedRows', 'startedRows']
    .flatMap(key => Array.isArray(snapshot[key]) ? snapshot[key] : []);
  const lineageRows = buildLineageRows(sourceRows);
  for (const key of ['recentTerminalRows', 'queueRows', 'recentCompletedRows', 'startedRows']) {
    if (!Array.isArray(snapshot[key])) continue;
    prepared[key] = snapshot[key].map((row) => {
      if (!row || typeof row !== 'object') return row;
      const family = lineageRows.get(queueLineageKey(row)) || [row];
      const metadata = typeof row.metadata === 'string' ? parseJson(row.metadata) : row.metadata;
      const preparedRow = {
        ...row,
        metadata: metadata == null && row.metadata ? row.metadata : metadata,
        __queueAllBuildToken: createQueueAllPreparedRowToken(row, family),
        __queueAllFinalization: resolveQueueAllStaticFinalization(row, family),
      };
      return boundQueueRowWorkingMemory(preparedRow);
    });
  }
  return prepared;
}

function promptNumber(row) {
  if (row?.prompt_number != null && String(row.prompt_number).trim()) return row.prompt_number;
  const isManualRetry = row?.parent_queue_row_id != null
    && Number(row?.is_fallback || 0) !== 1;
  if (isManualRetry && row?.authoritative_prompt_number != null && String(row.authoritative_prompt_number).trim()) {
    return row.authoritative_prompt_number;
  }
  const first = String(row?.content || '').split(/\r?\n/, 1)[0];
  return first.match(/Prompt\s+#([\d]+[a-z]*)/i)?.[1] || row?.id || null;
}

function fallbackDisplayPromptNumber(row) {
  const authoritative = String(row?.authoritative_prompt_number ?? '').trim();
  const attempt = Number(row?.fallback_attempt);
  const isFallback = Number(row?.is_fallback) === 1 || row?.is_fallback === true || row?.prompt_number == null;
  if (!isFallback || !authoritative || !Number.isInteger(attempt) || attempt < 1) return null;
  const suffix = _alphaSuffix(attempt);
  return suffix ? `${authoritative}${suffix}` : null;
}

function complexity(content) {
  return String(content || '').match(/^complexity\s*:\s*(\w+)/im)?.[1]?.toLowerCase() || null;
}

function rowDescription(row) {
  const metadata = parseJson(row?.metadata);
  const metadataTitle = metadata?.title ? String(metadata.title) : null;
  if (metadataTitle && !stripLeadingAuditAttributionComment(metadataTitle).leadingComment) {
    return metadataTitle.slice(0, 80);
  }
  const content = stripLeadingAuditAttributionComment(row?.content).content;
  const first = String(content || '').split(/\r?\n/).find(line => line.trim()) || `Queue item #${row?.id}`;
  return first.replace(/^\[[^\]]+\]\s*Prompt\s+#\S+\s*[—-]\s*/i, '').trim().slice(0, 80);
}

function onboardingAction(row) {
  const metadata = parseJson(row?.metadata);
  const action = metadata?.onboardingAction;
  return typeof action === 'string' && action.trim() ? action.trim() : null;
}

export function resolvedPipelineIdentity(row, verdict = resolveVerdict(row)) {
  const bucket = verdict ? 'done' : 'queued';
  const id = bucket === 'done'
    ? `done-${row.project}-q${row.id}`
    : `queued-${row.project}-${row.id}`;
  return { id, bucket, dismissKey: canonicalDismissKey(id) };
}

function sortTime(value, nowMs) {
  if (!value) return 0;
  const raw = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
    ? `${raw.replace(' ', 'T')}${raw.includes('+') || raw.includes('Z') ? '' : 'Z'}`
    : raw;
  const ms = new Date(/^\d{4}-\d{2}-\d{2}$/.test(normalized) ? `${normalized}T23:59:59` : normalized).getTime();
  return Number.isFinite(ms) ? Math.min(ms, nowMs) : 0;
}

/**
 * #7579 — the item-level half of the recency window. One derivation, shared by
 * the completion-log overlays and the History re-check below, in the same units
 * the worker's SQL window uses (queue-all-worker-db.js readSnapshot): whole days
 * back from now, 0 when the request asked for all history or for no window at
 * all. The `?? 7` matches the reader's destructuring default, so an omitted
 * window can never tighten a selection the reader left at its own default.
 */
function windowCutoffMs(params = {}, nowMs) {
  const days = Math.max(0, Math.floor(Number(params.showAll ? 0 : (params.days ?? 7)) || 0));
  return days > 0 ? nowMs - (days * 86_400_000) : 0;
}

export function rowToItem(row, process, config, nowMs, resolveApprovalForProjection = null, rowsById = null, deepReviewSession = null) {
  const metadata = parseJson(row.metadata);
  const terminalReason = parseJson(row.terminal_reason);
  const launchFailureEvidence = projectLaunchFailureEvidence({
    ...row,
    metadata,
    terminalReason,
  });
  const action = onboardingAction(row);
  const isLiveLifecycle = row.status === 'running' || row.status === 'awaiting_input';
  const isUnverifiedLiveReport = isLiveLifecycle
    && !!row.report_seen_at
    && !row.commit_verified_hash;
  const live = isLiveLifecycle && process?.pid != null && process?.exitCode == null;
  const number = promptNumber(row);
  const displayPromptNumber = fallbackDisplayPromptNumber(row);
  // When something HAPPENED to this prompt, not when its row was last written.
  // An AFTER UPDATE trigger stamps updated_at on every write to prompts, so any
  // background touch of an old row re-dated its card: prompts 7192-7195,
  // unqueued on 2026-09-05 and never run, rendered as "15h ago" because one
  // batch write brushed them. #7579 resolves the date through the shared
  // run-dating vocabulary: the run's own end evidence (completed_at when it
  // reflects the run, else last stream activity, report time, verified commit
  // time), then the activity stamps. updated_at stays out of the vocabulary for
  // the reason above.
  //
  // There is deliberately no `now` fallback. Handing an undateable row `now` is
  // what let orbit #7259 - stalled on 2026-09-07 with completed_at NULL - match
  // every window including "Today" for nine days. A row with no usable stamp
  // resolves to null here and is dropped from bounded windows below.
  const runActivity = live ? null : resolveRunActivityTime(row);
  const time = live ? process.startedAt : (runActivity ? runActivity.value : null);
  const finalState = parseJson(row.terminal_reason)?.finalState || null;
  const reportIntegrity = completionReportIntegrity(row);
  const promptComplexity = complexity(row.content);
  const reviewTier = promptReviewTierForComplexity(promptComplexity);
  const reviewConfig = config?.promptReview || {};
  const configuredReviewMode = reviewConfig.enabled === false
    ? 'skip'
    : (reviewConfig.modes?.[reviewTier] || null);
  const liveProcess = process ? { alive: live, pid: process.pid || null } : null;
  // A successful report is only one half of the PTY completion gate. Until its
  // exact commit is verified, keep the live row in the active projection even
  // though resolveVerdict() can interpret report_status alone as "shipped".
  const outcomeResolution = completionVerdictForRow(row);
  const relayMove = metadata?.relayMove || null;
  const relayMoveOrigin = String(row.status || '').toLowerCase() === 'moved' && !!relayMove;
  const relayMoveState = String(relayMove?.state || '').toLowerCase();
  const relayMoveTerminal = relayMoveOrigin && isTerminalPipelineStatus(relayMoveState);
  const relayMoveVerdict = relayMoveTerminal
    ? (String(relayMove?.verdict || '').toLowerCase() || (relayMoveState === 'completed' ? 'shipped' : relayMoveState))
    : null;
  const verdict = relayMoveVerdict || (isUnverifiedLiveReport ? null : outcomeResolution.verdict);
  const identity = resolvedPipelineIdentity(row, verdict);
  const statusClassification = classifyPipelineStatus({
    row,
    rawStatus: row.status,
    verdict,
    visibleStatus: relayMoveTerminal
      ? (statusForVerdict(relayMoveVerdict) || relayMoveState)
      : row.status === 'running' && row.report_seen_at
      ? 'verifying'
      : (row.status === 'stuck' ? 'stuck' : row.status),
  });
  // The predecessor of a retry carries this link once Retry (or an automatic
  // retry, e.g. the maintenance recovery cycle) creates a successor row — see
  // src/retry-successor.js. pipeline-error-authority.js reads it to keep a
  // retried row out of the Errors projection even when its stale legacy
  // verdict still says FAILED. rowsById lets a superseded row resolve the
  // successor's own prompt number for display; when the successor has aged
  // out of the current snapshot window, the raw queue row id is the fallback.
  const outcome = resolvePromptOutcomeRow({ row, rows: rowsById || [] });
  const replacedByRow = outcome.row !== row ? outcome.row : null;
  const replacedByQueueId = outcome.successorQueueRowId ?? replacedByRow?.id ?? null;
  const dispatchApprovalProjection = (() => {
    try {
      const projectPolicy = readProjectDispatchPolicy(row.project, config);
      if (typeof resolveApprovalForProjection === 'function') {
        const resolution = resolveApprovalForProjection(row, { projectPolicy });
        return buildDispatchApprovalProjection(resolution);
      }
      if (Number(row.__queueAllContentTruncated) === 1) {
        throw new Error('queue/all approval projection requires the full prompt content');
      }
      let db = null;
      try { db = getDb(); } catch { db = null; }
      const resolution = resolveDispatchApproval(row, {
        db,
        projectPolicy,
      });
      return buildDispatchApprovalProjection(resolution);
    } catch {
      return buildUnavailableDispatchApprovalProjection();
    }
  })();
  const dispatchApproved = dispatchApprovalProjection.dispatchEligibility?.eligible === true;
  return {
    ...identity,
    project: row.project,
    projectName: config?.projects?.[row.project]?.display_name || row.project,
    color: config?.projects?.[row.project]?.color || null,
    status: statusClassification.visibleStatus,
    section: statusClassification.section,
    verdict,
    verdictRank: outcomeResolution.rank,
    // #7579 — the raw written source, next to the canonical one the resolver
    // derives. A 'manual' source is one half of the repair marker the run-dating
    // authority reads (the other half is terminal_reason's adjudication), so the
    // item must carry what the row actually recorded.
    verdictSource: row.verdict_source || null,
    verdictSourceCanonical: outcomeResolution.source,
    verdictEvidence: row.verdict_evidence || null,
    outcomeResolution,
    promptNumber: number,
    displayPromptNumber,
    // Onboarding actions intentionally have no project prompt number. Keep the
    // queue-row fallback visibly distinct so their cards cannot be confused
    // with (or merged into) a numbered code prompt.
    promptNumberParsed: action ? false : number != null,
    complexity: promptComplexity,
    promptReviewTier: reviewTier,
    promptReviewMode: configuredReviewMode,
    promptReviewModel: reviewConfig.model || null,
    promptReviewProvider: reviewConfig.provider || null,
    promptReviewProviderLabel: reviewConfig.providerLabel || reviewConfig.model || null,
    description: rowDescription(row),
    content: '',
    contentOmitted: true,
    preflight_json: row.preflight_json || null,
    preApproved: dispatchApproved,
    preApprovedReason: dispatchApproved ? dispatchApprovalProjection.dispatchApprovalAuthority : null,
    dependsOn: row.depends_on || metadata?.depends_on || null,
    time,
    queueRowId: row.id,
    elapsed: live ? process.elapsed : undefined,
    liveProcess,
    retries: row.retries || 0,
    launchFailureCount: row.launch_failure_count || 0,
    launchAttempts: row.launchAttempts || [],
    startedAt: live ? process.startedAt : (row.started_at || null),
    createdAt: row.created_at || null,
    completedAt: row.completed_at || null,
    lastStreamActivityAt: row.last_stream_activity_at || null,
    clearedAt: row.cleared_at || null,
    updatedAt: row.updated_at || null,
    launchState: row.launch_state || null,
    launchStage: row.launch_stage || null,
    launchStageReason: row.launch_stage_reason || null,
    launchStageEventLoopHoldMs: row.launch_stage_event_loop_hold_ms == null
      ? null
      : Number(row.launch_stage_event_loop_hold_ms),
    launchFailureEvidence,
    nextRecheckAt: row.next_recheck_at || null,
    error: row.error || null,
    needsInputQuestion: ['needs_input', 'awaiting_input'].includes(row.status) ? (row.needs_input_question || row.error || null) : null,
    needsInputMessage: ['needs_input', 'awaiting_input'].includes(row.status) ? (row.needs_input_question || row.error || null) : null,
    model: process?.resolvedModel || metadata?.resolvedModel || row.model || null,
    selectedModel: metadata?.resolvedModel || row.model || null,
    effortPlan: resolvePromptRoutingPlan(row, config),
    harnessModelFallback: metadata?.harnessModelFallback || null,
    usageBlock: metadata?.usageBlock || null,
    modelOverride: !!row.model,
    sessionId: process?.sessionId || null,
    runner: process?.runner || metadata?.resolvedRunner || null,
    log_path: row.log_path || null,
    source: metadata?.source || 'queue',
    onboardingAction: action,
    metadata: metadata && !Array.isArray(metadata) ? metadata : null,
    isFallback: !!row.is_fallback,
    fallbackFrom: row.fallback_from || null,
    authoritativePromptNumber: row.authoritative_prompt_number || row.prompt_number || null,
    rootQueueRowId: row.root_queue_row_id || row.id,
    parentQueueRowId: row.parent_queue_row_id || null,
    retryOfQueueId: row.retry_of_queue_id != null ? Number(row.retry_of_queue_id) : null,
    replacedByQueueId,
    replacedByPromptNumber: replacedByQueueId != null
      ? (replacedByRow ? promptNumber(replacedByRow) : replacedByQueueId)
      : null,
    fallbackAttempt: Number(row.fallback_attempt || 0),
    initialHead: row.initial_head || null,
    initialSnapshotId: row.initial_snapshot_id || null,
    attemptLaunchSnapshotId: row.attempt_launch_snapshot_id || row.initial_snapshot_id || null,
    attributableTaskCommit: row.commit_verified_hash || null,
    unrelatedCommitObserved: !!parseJson(row.terminal_reason)?.evidence?.unrelatedCommitObserved,
    fallbackTo: metadata?.fallback_to || null,
    fallbackModel: metadata?.fallback_model || null,
    retryRecovery: metadata?.retryRecovery || null,
    // Retry failure classification is owned by src/retry-identity.js. Cards read
    // this projection rather than re-parsing terminal output independently.
    retryFailureClass: classifyRetryFailure(row),
    terminalReason,
    finalState,
    reportSeenAt: row.report_seen_at || null,
    reportWorkEndedAt: metadata?.reportWorkTiming && metadata.reportWorkTiming.launchAttemptId === row.launch_attempt_id
      ? metadata.reportWorkTiming.endedAt : null,
    reportedDurationSeconds: metadata?.reportWorkTiming && metadata.reportWorkTiming.launchAttemptId === row.launch_attempt_id
      ? metadata.reportWorkTiming.durationSeconds : null,
    reportedCommitHash: row.reported_commit_hash || null,
    implementationCompleteness: row.implementation_completeness || null,
    missingScope: row.missing_scope || null,
    verificationStatus: row.verification_status || null,
    dimensionEvidence: row.completion_dimension_evidence || null,
    reportStatus: row.report_status || null,
    reportSummary: reportIntegrity.safeSummary,
    reportIntegrity,
    commitVerifiedAt: row.commit_verified_at || null,
    commitVerifiedHash: row.commit_verified_hash || null,
    runCommitHash: row.run_commit_hash || null,
    hasIntegrationOwnership: Boolean(row.has_integration_ownership),
    integrationProjectAvailable: Boolean(config?.projects?.[row.project]?.path),
    lifecycleState: row.lifecycle_state || null,
    cleanupError: row.cleanup_error || null,
    worktreePath: row.worktree_path || null,
    integratedCommitHash: row.integrated_commit_hash || null,
    integrationContentState: row.integration_content_state || null,
    integrationContentCheckedAt: row.integration_content_checked_at || null,
    integrationContentTargetRef: row.integration_content_target_ref || null,
    integrationContentTargetHash: row.integration_content_target_hash || null,
    integrationContentEvidence: parseJson(row.integration_content_evidence),
    integrationPushState: row.integration_push_state || null,
    pushConfirmedAt: row.push_confirmed_at || null,
    pushError: row.push_error || null,
    expectedOutcome: row.expected_outcome || null,
    reviewVerdict: row.review_verdict || null,
    reviewText: row.review_text || null,
    reviewAck: row.review_ack || 0,
    reviewStatus: row.review_status || null,
    reviewSkipped: row.review_skipped || 0,
    reviewAckSuggested: row.review_ack_suggested || 0,
    reviewReconcileOriginal: row.review_reconcile_original || null,
    // #7586 — what a retained Deep Review already did to this prompt, derived
    // from the stored session (src/deep-review-summary.js). null = no review has
    // ever run for this prompt. It is part of the payload, not renderer memory,
    // so the chip it draws survives a full dashboard reload.
    deepReview: deepReviewItemSummary(deepReviewSession),
    sandboxSessionId: row.sandbox_session_id || null,
    sandboxDiffStat: row.sandbox_diff_stat || null,
    // #7838 — node re-routing: where this prompt moved and what that node reports.
    relayMove,
    relayMoveOrigin,
    relayMoveFailure: metadata?.relayMoveFailure || null,
    relayMoveConflict: metadata?.relayMoveConflict || null,
    ...dispatchApprovalProjection,
  };
}

function applyStaticFinalization(item, row, lineageRows = []) {
  const finalization = row?.__queueAllFinalization || resolveQueueAllStaticFinalization(row, lineageRows);
  const rawTerminalReason = parseJson(row?.terminal_reason);
  const relayMoveState = String(item?.relayMove?.state || '').toLowerCase();
  const relayMoveTerminal = item?.relayMoveOrigin === true && isTerminalPipelineStatus(relayMoveState);
  if (item?.relayMoveOrigin === true && !relayMoveTerminal) {
    // The receiving node owns the verdict. Until it sends a terminal relay
    // result, this origin row remains active rather than entering the local
    // no-verified-commit failure path.
    item.verdict = null;
    item.status = 'moved';
    item.displayStatus = 'moved';
    item.retryable = false;
    return item;
  }
  // A recorded settlement headline is evidence for the row, not permission to
  // hide it. Preserve every persisted settlement state by default; there is no
  // visible-state allowlist for this path.
  const rawStatus = String(row?.status || '').toLowerCase();
  const isUnverifiedLiveReport = ['running', 'awaiting_input'].includes(rawStatus)
    && !!row?.report_seen_at
    && !row?.commit_verified_hash;
  const projectedFinalization = isUnverifiedLiveReport
    ? {
        ...finalization,
        verdict: null,
        finalState: null,
        displayStatus: item.status,
        status: rawStatus,
        terminalReason: rawTerminalReason,
        verifiedOwnedTaskCommit: null,
        canonicalVerdict: null,
        retryable: false,
      }
    : finalization;
  const preserveVisibleSettlement = Boolean(rawTerminalReason?.headline)
    && !FINALIZATION_OVERRIDE_STATUSES.has(rawStatus);
  const remoteVerdict = relayMoveTerminal
    ? (String(item?.relayMove?.verdict || '').toLowerCase() || (relayMoveState === 'completed' ? 'shipped' : relayMoveState))
    : null;
  const outcomeResolution = completionVerdictForRow(row);
  item.outcomeResolution = outcomeResolution;
  item.verdict = remoteVerdict || (isUnverifiedLiveReport ? null : outcomeResolution.verdict);
  item.finalState = projectedFinalization.finalState || item.finalState || null;
  item.displayStatus = projectedFinalization.displayStatus || item.status || null;
  item.terminalReason = projectedFinalization.terminalReason || item.terminalReason || null;
  item.terminalReasonNormalized = projectedFinalization;
  item.canonicalVerdict = projectedFinalization.canonicalVerdict || item.canonicalVerdict || null;
  item.retryable = projectedFinalization.displayStatus === 'completed' ? false : projectedFinalization.retryable;
  if (projectedFinalization.verifiedOwnedTaskCommit) item.commit = projectedFinalization.verifiedOwnedTaskCommit;
  if (projectedFinalization.authoritativeModel) item.model = projectedFinalization.authoritativeModel;
  if (!item.notes && projectedFinalization.note) item.notes = projectedFinalization.note;
  // Settling evidence is deliberately not a terminal verdict. Keep its durable
  // state and recorded headline intact even if the generic finalizer lacks a
  // specialized display mapping, so the card explains why it is still visible.
  if (preserveVisibleSettlement && rawTerminalReason?.headline) {
    item.status = row.status;
    item.displayStatus = row.status;
    item.finalState = rawTerminalReason.state || item.finalState;
    item.terminalReason = rawTerminalReason;
  }
  // The canonical verdict outranks the legacy displayStatus. Without this, a row
  // whose canonical verdict is 'shipped' but whose legacy finalizer still says
  // 'failed' — a stall-sweep write over the legacy columns, say — was displayed
  // as failed, discarding the 'completed' that statusForVerdict() already
  // resolved further up. item.verdict is null for unverified live reports, so
  // those still fall through to the legacy status exactly as before.
  const legacyFinalStatus = String(projectedFinalization.displayStatus || '').toLowerCase();
  const finalStatus = statusForVerdict(item.verdict) || legacyFinalStatus;
  if (!preserveVisibleSettlement && ['completed', 'integrated_not_published', 'partial', 'failed', 'cancelled'].includes(finalStatus)
    && !['pending', 'running', 'awaiting_input', 'needs_input', 'waiting', 'pending_approval', 'pending_review'].includes(String(item.status || '').toLowerCase())) {
    item.status = finalStatus;
  }
  if (relayMoveTerminal) {
    item.status = statusForVerdict(item.verdict) || relayMoveState;
    item.displayStatus = item.status;
    item.retryable = false;
    item.commit = item.relayMove.commit || null;
    item.reportStatus = item.relayMove.resultEvidence?.reportStatus || null;
    item.reportSummary = item.relayMove.resultEvidence?.reportSummary || item.relayMove.reason || null;
  }
  Object.assign(item, resolvedPipelineIdentity(row, item.verdict));
  return item;
}

function projectionKey(project, number) {
  return project != null && number != null
    ? `${project}:${String(number).replace(/^#/, '').trim().toLowerCase()}`
    : null;
}

const PROJECTION_REGRESSIVE_FINAL_STATES = new Set([
  'FAILED', 'PARTIAL', 'CANCELLED', 'CANCELED', 'NEEDS_RECOVERY', 'STUCK', 'TIMEOUT',
  'EVIDENCE_INCOMPLETE', 'NEEDS_INPUT', 'VERIFICATION_FAILED', 'VERIFICATION_UNREPORTED',
  'WORK_NOT_COMMITTED', 'COMPLETED_UNVERIFIED', 'NEEDS_REVIEW',
]);

export function projectionOverride(item, entry) {
  if (!item || !entry) return null;
  // A superseded queue row identifies an attempt that did not produce the
  // projected work. Prompt numbers can be reused by its successor (including
  // collision suffixes), so number-only projection evidence must never revive
  // the superseded attempt as a second completed row.
  if (String(item.status || '').trim().toLowerCase() === 'superseded') return null;
  if (item.verdict !== 'shipped') return null;
  const evidence = resolveDependencySatisfaction({ projectionEntry: entry });
  if (!evidence.satisfied) return null;
  const resolvedFinalState = entry.finalState || evidence.resolvedState || 'SHIPPED';
  // Projection data may enrich a shipped result, never decide the result.
  if (PROJECTION_REGRESSIVE_FINAL_STATES.has(String(resolvedFinalState).trim().toUpperCase())) {
    return null;
  }
  return {
    status: 'completed',
    commit: entry.commit || null,
    finalState: resolvedFinalState,
    terminalReason: entry.terminalReason || null,
    date: entry.date || entry.timestamp || null,
    changedFiles: Array.isArray(entry.changedFiles) ? entry.changedFiles : undefined,
    model: entry.model || null,
    costInputTokens: entry.costInputTokens ?? null,
    costOutputTokens: entry.costOutputTokens ?? null,
    displaySummary: entry.displaySummary || entry.agentSummary || null,
  };
}

export function holdPersistedShippedWhileProjectionWarms(item, row, availability) {
  if (!item || !row || availability === 'loaded') return false;
  if (['running', 'awaiting_input'].includes(String(row.status || '').toLowerCase())
    && row.report_seen_at
    && !row.commit_verified_hash) {
    return false;
  }
  const reason = parseJson(row.terminal_reason);
  const storedState = String(reason?.state || reason?.finalState || '').toUpperCase();
  if (['VERIFICATION_UNREPORTED', 'VERIFICATION_FAILED'].includes(storedState)) return false;
  if (resolveVerdict(row) !== 'shipped') return false;
  const supersededFinalizationNote = item.terminalReasonNormalized?.note || null;
  item.verdict = 'shipped';
  item.finalState = 'SHIPPED';
  item.terminalReason = ['SHIPPED', 'COMPLETED'].includes(storedState)
    ? reason
    : { state: 'SHIPPED', headline: 'Completed — verification warming', evidence: { source: 'queue-row', projectionAvailability: availability }, provisional: true };
  item.displayStatus = 'completed';
  // item.status was left behind here. Every other field this function writes is
  // upgraded to the shipped reading — verdict, displayStatus, and the nested
  // status in both terminalReasonNormalized and persistence below all say
  // completed — but item.status kept whatever applyStaticFinalization derived
  // from the legacy finalizer. A row could therefore report verdict 'shipped'
  // and status 'failed' at the same time, and the card rendered as failed.
  item.status = 'completed';
  item.retryable = false;
  item.terminalReasonNormalized = {
    verdict: 'shipped',
    finalState: 'SHIPPED',
    displayStatus: 'completed',
    status: 'completed',
    terminalReason: item.terminalReason,
    retryable: false,
    evidenceSource: 'queue-row',
    rawEvidence: {
      queueRowId: row.id ?? null,
      status: row.status ?? null,
      reportSeenAt: row.report_seen_at ?? null,
      reportStatus: row.report_status ?? null,
      launchState: row.launch_state ?? null,
    },
    persistence: {
      status: 'completed',
      terminal_reason: item.terminalReason ? JSON.stringify(item.terminalReason) : null,
      report_seen_at: row.report_seen_at ?? null,
      report_status: row.report_status ?? null,
      report_summary: row.report_summary ?? null,
      reported_commit_hash: row.reported_commit_hash ?? null,
      commit_verified_hash: row.commit_verified_hash ?? null,
    },
    note: item.reportSummary || item.terminalReason?.headline || 'Completed.',
    source: 'queue-all',
    provisional: true,
  };
  if (!item.notes || item.notes === supersededFinalizationNote) {
    item.notes = item.reportSummary || item.terminalReason?.headline || 'Completed.';
  }
  return true;
}

function completionStatus(entry) {
  if (entry?.needsInput) return 'needs_input';
  if (entry?.deliveryStatus) return { shipped: 'completed', partial_implementation: 'partial', not_shipped: 'failed', cancelled: 'cancelled', superseded: 'superseded' }[entry.deliveryStatus] || null;
  return statusForVerdict(resolveVerdict({ report_status: entry?.status })) || null;
}

// Logged headings such as "✅ Shipped" are not verdict tokens, so
// completionStatus returns null and assignPipelineSections would throw.
// This map is only for an entry that did not resolve to a queue row.
const LOGGED_COMPLETION_STATUSES = [
  [/✅|\b(?:shipped|completed)\b/i, 'completed'],
  [/❌|\bfailed\b/i, 'failed'],
  [/🚫|\bcancell?ed\b/i, 'cancelled'],
  [/⚠|\bpartial\b/i, 'partial'],
  [/\bsuperseded\b/i, 'superseded'],
];

function pipelineStatusForLoggedCompletion(entry) {
  if (entry?.deliveryStatus) return completionStatus(entry);
  const raw = String(entry?.status || '').trim();
  if (!raw || /needs[\s_]*input/i.test(raw)) return null;
  for (const [pattern, status] of LOGGED_COMPLETION_STATUSES) {
    if (pattern.test(raw)) return status;
  }
  return null;
}

const ROWLESS_COMMIT_RE = /^[0-9a-f]{7,64}$/;
const ROWLESS_NO_COMMIT = new Set(['', 'none', '(none)', 'n/a', 'pending', '(pending)', 'no commit detected']);

function rowlessCommitToken(value) {
  const token = String(value ?? '').trim().toLowerCase();
  if (ROWLESS_NO_COMMIT.has(token) || !ROWLESS_COMMIT_RE.test(token)) return null;
  return token;
}

function rowlessCommitsMatch(left, right) {
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function rowlessHistoryIdentity(project, token) {
  const id = `done-${project}-c${token.slice(0, 12)}`;
  return { id, bucket: 'done', dismissKey: canonicalDismissKey(id) };
}

function rememberRowlessCommit(claimed, value) {
  const token = rowlessCommitToken(value);
  if (!token || claimed.some(existing => rowlessCommitsMatch(existing, token))) return;
  claimed.push(token);
}

function rowlessCommitClaimed(claimed, token) {
  return !!token && claimed.some(existing => rowlessCommitsMatch(existing, token));
}

function itemRank(item) {
  if (!item) return 0;
  if (!isTerminalPipelineStatus(item.status)) return 100;
  if (String(item.id || '').startsWith('done-')) return item.status === 'completed' ? 90 : 80;
  return item.status === 'completed' ? 70 : item.status === 'partial' ? 65 : 50;
}

function dedupeItems(items) {
  const best = new Map();
  for (const item of items) {
    const key = item?.queueRowId != null
      ? `${item.project}:q${item.queueRowId}`
      : projectionKey(item?.project, item?.promptNumber) || item?.id;
    const current = best.get(key);
    if (!current || itemRank(item) > itemRank(current)) best.set(key, item);
  }
  return [...best.values()];
}

function compareScalar(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function promptNumberSortValue(value) {
  const match = String(value ?? '').trim().match(/^#?(\d+)/);
  return match ? Number(match[1]) : 0;
}

// This is exported for the ordering contract tests. It mutates only the input
// array's order and never leaves its derived sort keys on returned items.
//
// CONTRACT CHANGE (2026-08-21): the History feed is reverse-chronological
// FIRST. The previous contract (#6402) ordered same-rank rows by a
// per-project running-minimum of completion times down a prompt-number-desc
// chain, so one stale healed projection dragged every later-chain item to its
// own ancient timestamp and popped 15h-old rows into the middle of Today
// (measured live, 2026-08-21 batch). Within an identical timestamp the
// original tiebreaks still apply: project, then prompt number, then row id.
export function normalizeSortKeys(items, nowMs) {
  for (const item of items) {
    const sortKey = {
      statusRank: STATUS_ORDER[String(item.status || '').toLowerCase()] ?? 2,
      sortTime: sortTime(item.time, nowMs),
      promptNumber: promptNumberSortValue(item.promptNumber),
      promptText: String(item.promptNumber ?? ''),
      project: String(item.project || ''),
      queueRowId: Number(item.queueRowId) || 0,
    };
    Object.defineProperty(item, '__queueAllSortKey', { value: sortKey, configurable: true });
  }

  items.sort((a, b) => {
    const left = a.__queueAllSortKey;
    const right = b.__queueAllSortKey;
    return (left.statusRank - right.statusRank)
      || (right.sortTime - left.sortTime)
      || compareScalar(left.project, right.project)
      || (right.promptNumber - left.promptNumber)
      || compareScalar(right.promptText, left.promptText)
      || (right.queueRowId - left.queueRowId);
  });
  for (const item of items) delete item.__queueAllSortKey;
}

function sanitizeItems(items) {
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.queueRowId != null || /^(queued|done)-/.test(String(item.id || ''))) {
      item.content = '';
      item.contentOmitted = true;
    }
  }
}

// A completion can have a queue identity without ever having been launched.
// Keep launch provenance independent of the completion's outcome and source.
export function resolveQueueAllRunProvenance(row, entry = {}) {
  const metadata = typeof row?.metadata === 'string' ? parseJson(row.metadata) : row?.metadata;
  const source = String(metadata?.source || entry.source || '').toLowerCase();
  if (row?.started_at && row?.log_path) {
    return { kind: 'orbit-run', label: 'Orbit run', detail: 'Orbit recorded a start and an agent log.' };
  }
  if (entry.completionSemantics === 'external' || entry.flags?.includes('external-completion')
      || /external|git-import/.test(source)) {
    return { kind: 'external-record', label: 'External completion record' };
  }
  if (row) {
    return { kind: 'unconfirmed', label: 'Queue record — Orbit launch unconfirmed' };
  }
  return { kind: 'history-record', label: 'History record — Orbit launch unconfirmed' };
}

function buildFromSnapshot({
  snapshot, activeProcesses = [], params = {}, config = {}, nowMs,
  dismissedIds = [], overlays = null, phaseTimings = {}, dataVersion = 0, updatedAt = null,
  resolveApprovalForProjection = null, deepReviewSessionByRowId = null, promptSubmissionRevisions = null,
}) {
  const started = performance.now();
  const parsingStarted = performance.now();
  const byQueueRow = new Map(activeProcesses.filter(p => p.queueRowId != null).map(p => [Number(p.queueRowId), p]));
  const rowsById = new Map(snapshot.rows.map(row => [Number(row.id), row]));
  // #7586 — keyed by queue row id (the store's `prompt_id` is that same id),
  // read once per build and shared by every item that resolves to a row (row,
  // completion-log overlay, projection cache): a card must not lose its review
  // chip because a different producer won the dedupe for the same prompt.
  const deepReviewById = deepReviewSessionByRowId instanceof Map ? deepReviewSessionByRowId : new Map();
  const deepReviewFor = row => (row?.id == null ? null : deepReviewById.get(Number(row.id)) ?? null);
  const lineageRows = buildLineageRows(snapshot.rows);
  const rowsByNumber = new Map();
  for (const row of snapshot.rows) {
    const key = projectionKey(row.project, promptNumber(row));
    if (key) rowsByNumber.set(key, row);
  }
  // An active-only response drops every row in a hidden terminal status further
  // down, after each one has already paid for JSON parsing, report-integrity
  // analysis and finalization. Skip building those items at all. Lineage,
  // rowsById and rowsByNumber above still see every snapshot row, so a surviving
  // row's finalization evidence is unchanged; only the discarded items' work
  // disappears. (The filter mirrors the post-selection filters exactly, and
  // selection already happens before totalCount and the limit.)
  const hidesTerminalRows = params.activeOnly || params.tab === 'active';
  const itemSourceRows = hidesTerminalRows
    ? snapshot.rows.filter(row => !ACTIVE_ONLY_HIDDEN_STATUSES.has(String(row?.status ?? '').toLowerCase()))
    : snapshot.rows;
  let items = itemSourceRows
    .filter(row => !row.coordinator_id)
    .map(row => applyStaticFinalization(
      rowToItem(row, byQueueRow.get(Number(row.id)), config, nowMs, resolveApprovalForProjection, rowsById, deepReviewFor(row)),
      row,
      lineageRows.get(queueLineageKey(row)) || [row],
    ));

  for (const process of activeProcesses) {
    if (process.queueRowId != null) continue;
    if (process.pid != null && process.exitCode == null) {
      items.push({
        id: `running-${process.sessionId}`,
        project: process.slug,
        projectName: config.projects?.[process.slug]?.display_name || process.slug,
        color: config.projects?.[process.slug]?.color || null,
        status: 'running',
        description: 'Claude Code session', content: 'Claude Code session',
        time: process.startedAt, elapsed: process.elapsed, retries: 0,
        startedAt: process.startedAt, queueRowId: null,
      });
    } else if (!params.activeOnly && process.exitCode != null && process.exitCode !== 0) {
      items.push({
        id: `failed-${process.sessionId}-${new Date(process.startedAt).getTime()}`,
        project: process.slug,
        projectName: config.projects?.[process.slug]?.display_name || process.slug,
        color: config.projects?.[process.slug]?.color || null,
        status: 'failed',
        description: process.error || `Exited with code ${process.exitCode}`,
        content: process.error || `Exited with code ${process.exitCode}`,
        time: process.startedAt,
      });
    }
  }

  const projectionEntriesByProject = overlays?.projections || new Map();
  // A selected row owns its commit. A later rowless entry for that same
  // commit must not become a second History card. Prompt numbers are not ids.
  const claimedRowlessCommits = [];
  const emittedRowlessIds = new Set();
  for (const row of snapshot.rows) {
    rememberRowlessCommit(claimedRowlessCommits, row?.commit_verified_hash);
    rememberRowlessCommit(claimedRowlessCommits, row?.reported_commit_hash);
  }

  function pushRowlessHistory(slug, projectConfig, entry, { status, verdict, source, time, description, archiveNotes = null }) {
    const token = rowlessCommitToken(entry?.commit);
    if (!status || !token || rowlessCommitClaimed(claimedRowlessCommits, token)) return false;
    const identity = rowlessHistoryIdentity(slug, token);
    if (emittedRowlessIds.has(identity.id)) return false;
    emittedRowlessIds.add(identity.id);
    rememberRowlessCommit(claimedRowlessCommits, token);
    items.push({
      ...identity,
      implementationCompleteness: entry.implementationCompleteness || null,
      missingScope: entry.missingScope || null,
      verificationStatus: entry.verificationStatus || null,
      project: slug,
      projectName: projectConfig.display_name || slug,
      color: projectConfig.color || null,
      status,
      verdict: verdict || null,
      promptNumber: entry.number ?? null,
      promptNumberParsed: entry.number != null,
      description,
      content: '', contentOmitted: true,
      time,
      commit: token,
      // No prompt row verified this hash. promptRowPresent false is what
      // lets applyPromptCommitDisplay keep a git-native commit.
      promptRowPresent: false,
      canonicalGitHash: token,
      notes: source === 'projection-cache'
        ? resolveCompletionSummary({ projectionEntry: entry, number: entry.number, description })
        : resolveCompletionSummary({
          row: null, entry, number: entry.number, description, archiveNotes,
        }),
      model: entry.model || null,
      changedFiles: Array.isArray(entry.changedFiles) ? entry.changedFiles : undefined,
      flags: Array.isArray(entry.flags) ? entry.flags : [],
      completionSemantics: entry.completionSemantics || null,
      source,
      ...(source === 'projection-cache' ? {
        finalState: entry.finalState || null,
        terminalReason: entry.terminalReason || null,
      } : {}),
    });
    return true;
  }

  if (!params.activeOnly && overlays?.completions) {
    const cutoff = windowCutoffMs(params, nowMs);
    for (const [slug, completion] of overlays.completions) {
      const project = config.projects?.[slug];
      if (!project) continue;
      for (const entry of completion.entries || []) {
        let status = completionStatus(entry);
        if (status === 'needs_input') continue;
        const row = entry.queueRowId != null
          ? rowsById.get(Number(entry.queueRowId))
          : rowsByNumber.get(projectionKey(slug, entry.number));
        // Same rule as the row path above: updated_at is when the row was
        // written, not when the prompt acted, and using it resurrects old rows.
        const time = entry.date || row?.completed_at || row?.cleared_at || row?.started_at || row?.created_at || null;
        const timeMs = time ? timestampMs(time) : 0;
        // #7579 — an entry that cannot be dated belongs to no bounded window.
        // Keeping it because the date was missing is what made every window
        // match; only explicit all-history still shows it.
        if (!params.showAll && (timeMs <= 0 || timeMs < cutoff)) continue;
        const description = entry.description || rowDescription(row || { id: entry.number });
        const verdict = row ? resolveVerdict(row) : resolveVerdict({ report_status: entry.status });
        if (row) {
          status = statusForVerdict(verdict) || row.status;
          const identity = resolvedPipelineIdentity(row, verdict);
          const item = {
            ...identity,
            project: slug,
            projectName: project.display_name || slug,
            color: project.color || null,
            status,
            verdict,
            promptNumber: entry.number ?? promptNumber(row),
            promptNumberParsed: entry.number != null,
            complexity: complexity(row?.content),
            description,
            content: '', contentOmitted: true,
            time,
            commit: entry.commit || row?.commit_verified_hash || row?.reported_commit_hash || null,
            notes: resolveCompletionSummary({
              row, entry, number: entry.number, description,
              archiveNotes: completion.archiveNotes,
            }),
            model: entry.model || row?.model || null,
            queueRowId: entry.queueRowId || row?.id || undefined,
            changedFiles: Array.isArray(entry.changedFiles) ? entry.changedFiles : undefined,
            source: 'completion-log',
            flags: Array.isArray(entry.flags) ? entry.flags : [],
            completionSemantics: entry.completionSemantics || null,
            deepReview: deepReviewItemSummary(deepReviewFor(row)),
          };
          applyStaticFinalization(item, row, lineageRows.get(queueLineageKey(row)) || [row]);
          rememberRowlessCommit(claimedRowlessCommits, entry.commit);
          items.push(item);
          continue;
        }
        // #7937a — no queue row. The commit's first 12 hex chars are the
        // dismissal identity. A prompt number, or an unresolved queue row id,
        // is never used as that identity. An entry with no commit stays out.
        pushRowlessHistory(slug, project, entry, {
          status: status || pipelineStatusForLoggedCompletion(entry),
          verdict,
          source: 'completion-log',
          time,
          description,
          archiveNotes: completion.archiveNotes,
        });
      }
    }
  }

  // A persisted projection can contain terminal history that has not reached a
  // completion-log snapshot yet. Merge those entries before selection/limit.
  if (!params.activeOnly && params.tab !== 'active') {
    // #7579 — one derivation for both overlays (see windowCutoffMs).
    const cutoff = windowCutoffMs(params, nowMs);
    const existing = new Set(items.map(item => projectionKey(item.project, item.promptNumber)).filter(Boolean));
    for (const [slug, projection] of projectionEntriesByProject) {
      const project = config.projects?.[slug];
      if (!project) continue;
      for (const entry of projection.entries || []) {
        const verdict = resolveVerdict({ report_status: entry?.status });
        const projectionStatus = String(entry?.status || '').toLowerCase();
        const status = statusForVerdict(verdict) || projectionStatus;
        if (!['completed', 'superseded'].includes(status) || entry?.number == null) continue;
        const time = entry.date || entry.completedAt || entry.createdAt || null;
        const timeMs = time ? timestampMs(time) : 0;
        // #7579 — same rule as the completion-log overlay above: a terminal
        // entry with no usable date belongs to no bounded window.
        if (!params.showAll && (timeMs <= 0 || timeMs < cutoff)) continue;
        const key = projectionKey(slug, entry.number);
        if (existing.has(key)) continue;
        const row = entry.queueRowId != null
          ? rowsById.get(Number(entry.queueRowId))
          : rowsByNumber.get(key);
        const description = entry.description || `Prompt #${entry.number}`;
        if (!row) {
          // #7937a — same commit identity as the completion-log overlay. The
          // completion card already claimed this commit when both exist.
          if (pushRowlessHistory(slug, project, entry, {
            status, verdict, source: 'projection-cache', time, description,
          })) existing.add(key);
          continue;
        }
        const identity = resolvedPipelineIdentity(row, verdict);
        items.push({
          ...identity,
          project: slug, projectName: project.display_name || slug, status,
          verdict,
          color: project.color || null,
          promptNumber: entry.number, promptNumberParsed: true,
          description,
          content: '', contentOmitted: true, time,
          commit: entry.commit || null,
          notes: resolveCompletionSummary({ projectionEntry: entry, number: entry.number, description: entry.description }),
          queueRowId: row.id,
          finalState: entry.finalState || null,
          terminalReason: entry.terminalReason || null,
          model: entry.model || null,
          changedFiles: Array.isArray(entry.changedFiles) ? entry.changedFiles : undefined,
          source: 'projection-cache',
          flags: Array.isArray(entry.flags) ? entry.flags : [],
          completionSemantics: entry.completionSemantics || null,
          deepReview: deepReviewItemSummary(deepReviewFor(row)),
        });
        rememberRowlessCommit(claimedRowlessCommits, entry.commit);
        existing.add(key);
      }
    }
  }

  const dismissed = new Set(dismissedIds.map(String));
  items = dedupeItems(items).filter(item => !isPipelineItemDismissed(item.id, dismissed));
  for (const item of items) {
    const row = item.queueRowId != null ? rowsById.get(Number(item.queueRowId)) : null;
    item.runProvenance = resolveQueueAllRunProvenance(row, item);
    if (row) {
      const metadata = typeof row.metadata === 'string' ? parseJson(row.metadata) : row.metadata;
      const rawDirty = metadata?.gitPreflightDirty ?? item.gitPreflightDirty;
      const dirty = typeof rawDirty === 'string' ? parseJson(rawDirty) : rawDirty;
      // Pattern details show a count and the first path. Do not copy a full
      // backlog of paths into every history overlay (or duplicate metadata).
      if (dirty != null) item.patternPreflight = dirty && typeof dirty === 'object'
        ? { dirty: dirty.dirty, warning: dirty.warning, fileCount: dirty.fileCount,
            paths: Array.isArray(dirty.paths) ? dirty.paths.slice(0, 1) : [] }
        : dirty;
    }
  }
  const persistedStatus = (item) => {
    const row = item?.queueRowId != null ? rowsById.get(Number(item.queueRowId)) : null;
    return String(row?.status ?? item?.status ?? '').toLowerCase();
  };
  items = excludeArchivedPipelineItems(
    items,
    new Map([...rowsById].map(([id, row]) => [id, row?.status])),
  );
  if (params.activeOnly) items = items.filter(item => !ACTIVE_ONLY_HIDDEN_STATUSES.has(persistedStatus(item)));
  if (params.tab === 'active') items = items.filter(item => !ACTIVE_ONLY_HIDDEN_STATUSES.has(persistedStatus(item)));
  applyQueuePositionContract(items, { nowMs });
  normalizeSortKeys(items, nowMs);
  const totalCount = items.length;
  const capped = Number.isFinite(params.limit) && params.limit > 0 && items.length > params.limit;
  if (capped) items = items.slice(0, params.limit);
  const rowParsing = Math.round(performance.now() - parsingStarted);

  // Selection happens before indexing. Only projection keys that can affect a
  // returned row are indexed; explicit all-history still remains complete.
  const projectionIndexStarted = performance.now();
  const requestedProjectionKeys = new Map();
  for (const item of items) {
    if (item?.project == null || item?.promptNumber == null) continue;
    if (!requestedProjectionKeys.has(item.project)) requestedProjectionKeys.set(item.project, new Set());
    requestedProjectionKeys.get(item.project).add(String(item.promptNumber).replace(/^#/, '').trim().toLowerCase());
  }
  const projectionIndexes = new Map();
  const projectionLookups = new Map();
  for (const [slug, keys] of requestedProjectionKeys) {
    const byNumber = new Map();
    for (const entry of projectionEntriesByProject.get(slug)?.entries || []) {
      const number = entry?.number == null ? '' : String(entry.number).replace(/^#/, '').trim().toLowerCase();
      if (number && keys.has(number)) byNumber.set(number, entry);
    }
    projectionIndexes.set(slug, byNumber);
    projectionLookups.set(slug, buildProjectionNoteLookup([...byNumber.values()]));
  }
  const projectionIndex = Math.round(performance.now() - projectionIndexStarted);

  const projectionApplyStarted = performance.now();
  for (const item of items) {
    const row = item.queueRowId != null ? rowsById.get(Number(item.queueRowId)) : rowsByNumber.get(projectionKey(item.project, item.promptNumber));
    const projectionSnapshot = projectionEntriesByProject.get(item.project);
    const entry = projectionIndexes.get(item.project)?.get(String(item.promptNumber).replace(/^#/, '').trim().toLowerCase()) || null;
    const override = projectionOverride(item, entry);
    if (override) {
      item.displayStatus = override.status;
      item.commit = override.commit;
      // applyPromptCommitDisplay() (run later, over `item` itself) only trusts
      // commit_verified_hash/commitVerifiedHash, never plain `commit` — without
      // this, a row healed purely from projection evidence (no DB-side
      // commit_verified_hash of its own) would have its just-restored commit
      // wiped back to null by that later pass.
      if (override.commit && !item.commitVerifiedHash) item.commitVerifiedHash = override.commit;
      item.finalState = override.finalState;
      item.terminalReason = override.terminalReason;
      if (override.date) item.time = override.date;
      if (!item.model && override.model) item.model = override.model;
      if (override.displaySummary) item.displaySummary = override.displaySummary;
      if (override.changedFiles?.length) item.changedFiles = override.changedFiles;
      if (item.costInputTokens == null) item.costInputTokens = override.costInputTokens;
      if (item.costOutputTokens == null) item.costOutputTokens = override.costOutputTokens;
    } else {
      holdPersistedShippedWhileProjectionWarms(item, row, projectionSnapshot?.availability);
    }
    if (item.finalState != null || item.terminalReason != null) {
      const reconciled = reconcileExposedStatusTriple({
        status: item.status, finalState: item.finalState, terminalReason: item.terminalReason,
        commit: item.commit || item.commitVerifiedHash || item.reportedCommitHash || null,
      });
      item.finalState = reconciled.finalState;
      item.terminalReason = reconciled.terminalReason;
    }
    if (['completed', 'shipped'].includes(String(item.displayStatus || item.status || '').toLowerCase())) {
      item.retryable = false;
    }
  }
  for (const item of items) {
    const row = item.queueRowId != null ? rowsById.get(Number(item.queueRowId)) : null;
    const projectedVerdict = item.verdict || ({ completed: 'shipped', partial: 'partial', failed: 'failed', cancelled: 'cancelled', superseded: 'superseded' }[item.status]);
    const outcome = completionVerdictForRow({ ...item, verdict: projectedVerdict, ...(row || {}) });
    if (!outcome.verdict && !isTerminalPipelineStatus(item.status)) continue;
    Object.assign(item, { implementationCompleteness: outcome.implementationCompleteness,
      missingScope: outcome.missingScope, deliveryStatus: outcome.deliveryStatus,
      verificationStatus: outcome.verificationStatus, deliveryLabel: outcome.deliveryLabel,
      verificationLabel: outcome.verificationLabel, outcomeLabel: outcome.outcomeLabel,
      legacyStatusExplanation: outcome.legacyStatusExplanation });
  }
  const projectionApply = Math.round(performance.now() - projectionApplyStarted);

  const noteStarted = performance.now();
  for (const item of items) {
    if (!isTerminalPipelineStatus(item.status)) continue;
    const row = item.queueRowId != null ? rowsById.get(Number(item.queueRowId)) : rowsByNumber.get(projectionKey(item.project, item.promptNumber));
    const entry = projectionIndexes.get(item.project)?.get(String(item.promptNumber).replace(/^#/, '').trim().toLowerCase()) || null;
    const summary = resolveCompletionSummary({
      row, projectionEntry: entry, projectionLookup: projectionLookups.get(item.project),
      number: item.promptNumber, description: item.description,
    });
    if (summary) item.notes = summary;
    else if (!item.notes) item.notesMissingReason = 'completion_notes_missing';
  }
  const historyNoteNormalization = Math.round(performance.now() - noteStarted);

  if (!params.activeOnly && overlays?.qa) {
    for (const item of items) {
      if (item.promptNumber == null || !item.promptNumberParsed) continue;
      const qa = overlays.qa.get(item.project);
      if (!qa) continue;
      item.qa_enabled_date = qa.enabledDate;
      item.qa_result = Object.prototype.hasOwnProperty.call(qa.results, String(item.promptNumber))
        ? qa.results[String(item.promptNumber)]
        : null;
    }
  }

  items = normalizeQueueProjectionItems(items);
  for (const item of items) applyPromptCommitDisplay(item);
  // After every status/verdict/projection/final-state reconciliation. The
  // client Errors filter consumes this server-owned disposition only.
  for (const item of items) applyPipelineOutcome(item, items);
  assignQueueAllSections(items);
  // #7579 — the bounded window is re-checked on the built items, after every
  // pass that can still change a status or a date. SQL can only filter on the
  // RAW status, and the actionable statuses are age-bypass eligible by design,
  // so a stalled row that git evidence promotes into History was admitted with
  // no date check at all: orbit #7259 stalled on 2026-09-07 and then sat in the
  // dashboard's "Today" for nine days. A History card must now be datable
  // inside the window by its run's own end; a row that still resolves to an
  // actionable section keeps the documented bypass (#5954) untouched, and
  // explicit all-history is never filtered.
  const windowCutoff = windowCutoffMs(params, nowMs);
  if (windowCutoff > 0) {
    items = items.filter(item => item.section !== 'history' || timestampMs(item.time) >= windowCutoff);
  }
  const sanitizeStarted = performance.now();
  // #8479 — the agent review toggle and the review's plain-word tag.
  let agentReviewDb = null;
  try { agentReviewDb = getDb(); } catch { /* snapshot builds without a live queue carry no review tags */ }
  attachAgentReviewState(agentReviewDb, items.filter(item => item.queueRowId != null), config, item => rowsById.get(Number(item.queueRowId)) || item);
  for (const item of items) {
    if (!item.effortPlan) item.effortPlan = resolvePromptRoutingPlan(
      item.queueRowId != null && rowsById.get(Number(item.queueRowId)) || item, config);
    const revision = promptSubmissionRevisions?.get(Number(item.queueRowId));
    if (revision?.changedAfterSubmission) item.contentRevisions = revision;
  }
  sanitizeItems(items);
  if (isLeanActiveQueueRequest(params)) stripActivePollItemDetail(items);
  const payloadSanitize = Math.round(performance.now() - sanitizeStarted);
  const payload = {
    items,
    capped,
    limit: capped ? params.limit : null,
    total: totalCount,
    activeOnly: !!params.activeOnly,
    dataVersion,
    ...(updatedAt ? { updatedAt } : {}),
    deltaEntryCount: overlays?.counters?.deltaEntryCount || 0,
    ...((overlays?.counters?.verdictIntegrityCount || 0) > 0 ? { verdictIntegrityCount: overlays.counters.verdictIntegrityCount } : {}),
    ...(snapshot.unknownStatusDiagnostics?.length ? {
      unknownStatusDiagnostics: snapshot.unknownStatusDiagnostics,
      unknownStatusDiagnosticsTruncated: snapshot.unknownStatusDiagnosticsTruncated === true,
    } : {}),
    ...(overlays?.historyWarming ? { historyWarming: true } : {}),
  };
  return {
    payload,
    itemCount: items.length,
    totalCount,
    capped,
    limit: params.limit,
    phaseTimings: {
      ...phaseTimings,
      rowParsing,
      projectionIndex,
      projectionApply,
      historyNoteNormalization,
      payloadSanitize,
      projectOverlay: projectionIndex + projectionApply + historyNoteNormalization,
      total: Math.round(performance.now() - started),
    },
  };
}

function serializeQueueAll({ payload, ...result }) {
  const started = performance.now();
  const body = JSON.stringify(payload);
  const elapsed = Math.round(performance.now() - started);
  Object.assign(result.phaseTimings, { serialization: elapsed, workerSerialization: elapsed });
  result.phaseTimings.total += elapsed;
  return { ...result, body };
}

/** Pure queue payload build retained as a direct parity oracle for fixtures. */
export function buildQueueAllPayload({
  dbReader, activeProcesses = [], params = {}, config = {}, nowMs = Date.now(),
  dismissedIds = [], deltaEntryCount = 0, verdictIntegrityCount = 0,
}) {
  const dbStarted = performance.now();
  const snapshot = dbReader.readSnapshot({ ...params, nowMs, includeTotal: false });
  const dbQuery = Math.round(performance.now() - dbStarted);
  return serializeQueueAll(buildFromSnapshot({
    snapshot, activeProcesses, params, config, nowMs, dismissedIds,
    resolveApprovalForProjection: dbReader.resolveDispatchApprovalForProjection,
    deepReviewSessionByRowId: readDeepReviewSessionsByRowId(dbReader, snapshot),
    promptSubmissionRevisions: readPromptSubmissionRevisionsForSnapshot(dbReader, snapshot),
    overlays: { counters: { deltaEntryCount, verdictIntegrityCount } },
    phaseTimings: { dbQuery },
  }));
}

/**
 * #7586 — the payload's own rows are the read scope for the retained review
 * outcome, keyed by queue row id. Reading it from the same reader the snapshot
 * came from keeps the in-process build and the worker build byte-identical (the
 * parity oracle above and the worker both call this).
 */
function readDeepReviewSessionsByRowId(dbReader, snapshot) {
  if (typeof dbReader?.readDeepReviewSessions !== 'function') return null;
  const promptIds = (snapshot?.rows || []).map(row => Number(row?.id)).filter(id => Number.isSafeInteger(id) && id > 0);
  if (promptIds.length === 0) return null;
  const sessions = dbReader.readDeepReviewSessions({ promptIds });
  return new Map((sessions || []).map(session => [Number(session.prompt_id), session]));
}

function readPromptSubmissionRevisionsForSnapshot(dbReader, snapshot) {
  // Only actionable cards need approval evidence. Do not fetch complete prompt
  // bodies/diffs for the retained terminal history on every active poll.
  const promptIds = (snapshot.rows || []).filter(row => !isTerminalPipelineStatus(row.status)).map(row => row.id);
  return dbReader.readPromptSubmissionRevisions?.({ promptIds });
}

const attachMergePredictions = createMergePredictions();

/** Worker-only canonical build: persisted overlays are loaded after DB selection. */
export async function buildQueueAllCanonicalPayload({
  dbReader, readSnapshots, activeProcesses = [], params = {}, config = {}, nowMs = Date.now(),
  dismissedIds = [], expectedProjectionHeads = {}, orbitDir, qaDbPath, dataVersion = 0, updatedAt = null,
}) {
  const canonicalStarted = performance.now();
  const dbStarted = performance.now();
  const snapshot = dbReader.readSnapshot({ ...params, nowMs, includeTotal: false });
  const dbQuery = Math.round(performance.now() - dbStarted);
  const deepReviewSessionByRowId = readDeepReviewSessionsByRowId(dbReader, snapshot);
  const overlays = await readSnapshots({
    projects: config.projects || {}, expectedProjectionHeads, params,
    rows: snapshot.rows, activeProcesses, orbitDir, qaDbPath,
  });
  const result = buildFromSnapshot({
    snapshot, activeProcesses, params, config, nowMs, dismissedIds, overlays,
    resolveApprovalForProjection: dbReader.resolveDispatchApprovalForProjection,
    deepReviewSessionByRowId,
    promptSubmissionRevisions: readPromptSubmissionRevisionsForSnapshot(dbReader, snapshot),
    dataVersion, updatedAt,
    phaseTimings: { dbQuery, ...(overlays.phaseTimings || {}) },
  });
  if (dbReader.readMergeOwnership) {
    await attachMergePredictions(result.payload.items, config.projects || {}, dbReader.readMergeOwnership);
  }
  const serialized = serializeQueueAll(result);
  serialized.phaseTimings.total = Math.max(0, Math.round(performance.now() - canonicalStarted));
  return serialized;
}
