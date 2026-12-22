import {
  PIPELINE_STATUS_CLASSIFICATIONS,
  VERDICT_VISIBLE_STATUS,
} from './pipeline-item-contract.js';

export const QUEUE_ALL_CONTENT_PARSE_CHARS = 1000;
export const QUEUE_ALL_UNKNOWN_STATUS_DIAGNOSTIC_LIMIT = 20;

const persistedClassifications = Object.entries(PIPELINE_STATUS_CLASSIFICATIONS)
  .filter(([, value]) => value.persisted || value.legacyPersisted);

export const QUEUE_ROW_STATUSES = Object.freeze(persistedClassifications
  .filter(([, value]) => value.persisted)
  .map(([status]) => status));

export const QUEUE_ACTIVE_FEED_STATUSES = Object.freeze(persistedClassifications
  .filter(([, value]) => value.persisted && value.ageBypassEligible)
  .map(([status]) => status));

export const QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS = Object.freeze(Object.fromEntries(
  persistedClassifications
    .filter(([, value]) => !value.ageBypassEligible)
    .map(([status]) => [status, `${status} is bounded by the shared Pipeline status classification.`]),
));

export const QUEUE_ALL_ACTIVE_ROW_STATUSES = QUEUE_ACTIVE_FEED_STATUSES;

export function queueActiveFeedCoverageErrors(writableStatuses, {
  activeStatuses = QUEUE_ACTIVE_FEED_STATUSES,
  terminalExclusions = QUEUE_ACTIVE_FEED_TERMINAL_EXCLUSIONS,
} = {}) {
  const active = new Set(activeStatuses);
  const excluded = new Map(Object.entries(terminalExclusions));
  const errors = [];
  for (const rawStatus of writableStatuses || []) {
    const status = String(rawStatus || '').trim().toLowerCase();
    if (!status) continue;
    if (active.has(status) && excluded.has(status)) {
      errors.push(`${status} is both returned by the authoritative active queue feed and terminal-and-excluded`);
    } else if (!active.has(status) && !excluded.has(status)) {
      errors.push(`${status} is writable but is neither returned by the authoritative active queue feed nor explicitly terminal-and-excluded with a reason`);
    } else if (excluded.has(status) && !String(excluded.get(status) || '').trim()) {
      errors.push(`${status} is terminal-and-excluded without a reason`);
    }
  }
  return errors;
}

// activeOnly historically admitted every non-success status. Keep the small
// terminal tail that can still render in the active feed, but never rescan the
// unbounded history table to produce a response that is capped at 100 items.
//
// launch_failed and failed_setup belong in this tail, not outside it. Evidence
// states remain active in queueAllActiveStatusCaseSql because they are unsettled
// work that needs a person and therefore must never age out of the feed.
export const QUEUE_ALL_ACTIVE_RECENT_TERMINAL_STATUSES = Object.freeze([
  'replaced', 'launch_failed', 'failed_setup',
]);
export const QUEUE_ALL_ACTIVE_RECENT_TERMINAL_LIMIT = 100;

function quotedStatuses(statuses) {
  return statuses.map(status => `'${status}'`).join(',');
}

export function queueActiveFeedRowsSql(projection = '*') {
  return `SELECT ${projection} FROM prompts
    WHERE status IN (${quotedStatuses(QUEUE_ACTIVE_FEED_STATUSES)})
    ORDER BY CASE status
      WHEN 'pending_confirmation' THEN 0
      WHEN 'pending_review' THEN 1
      WHEN 'pending_approval' THEN 2
      WHEN 'pending' THEN 3
      WHEN 'queued' THEN 3
      WHEN 'retrying' THEN 3
      WHEN 'launching' THEN 4
      WHEN 'running' THEN 4
      WHEN 'blocked_usage' THEN 4
      WHEN 'finalizing' THEN 4
      WHEN 'coordinating' THEN 4
      WHEN 'awaiting_input' THEN 4
      WHEN 'waiting' THEN 5
      ELSE 6
    END, created_at ASC, id ASC`;
}

// SQL adapter for the same classifier used by the renderer. Values are:
// 1 = known and deliberately age-bypassing, 0 = known and date-bounded,
// -1 = unknown and excluded. A recognized persisted verdict projects first,
// exactly as it does in classifyPipelineStatus().
export function queueAllActiveStatusCaseSql(statusExpression = 'status', verdictExpression = null) {
  const normalizedStatus = `LOWER(TRIM(COALESCE(${statusExpression}, '')))`;
  const knownStatuses = persistedClassifications.map(([status]) => `'${status}'`).join(',');
  // A verdict only projects for a row whose status has not settled, exactly as in
  // classifyPipelineStatus(). 2026-09-13: settled rows carrying a leftover
  // evidence_incomplete verdict (6 cleared_error, 8 failed, 2 partial from July)
  // were selected as age-bypassing and reappeared on the Pipeline.
  const terminalStatuses = persistedClassifications
    .filter(([, classification]) => classification.terminal)
    .map(([status]) => `'${status}'`)
    .join(',');
  const verdictCases = verdictExpression
    ? Object.entries(VERDICT_VISIBLE_STATUS).map(([verdict, visibleStatus]) => {
        const bypass = PIPELINE_STATUS_CLASSIFICATIONS[visibleStatus]?.ageBypassEligible === true ? 1 : 0;
        return `WHEN ${normalizedStatus} NOT IN (${terminalStatuses}) AND LOWER(TRIM(COALESCE(${verdictExpression}, ''))) = '${verdict}' THEN ${bypass}`;
      })
    : [];
  const statusCases = persistedClassifications.map(([status, classification]) => (
    `WHEN ${normalizedStatus} = '${status}' THEN ${classification.ageBypassEligible ? 1 : 0}`
  ));
  return `CASE
           WHEN ${normalizedStatus} NOT IN (${knownStatuses}) THEN -1
           ELSE CASE
             ${[...verdictCases, ...statusCases].join('\n             ')}
             ELSE 0
           END
         END`;
}

export function queueAllActiveRowsSql(projection, verdictExpression = null) {
  return `
    WITH active_rows AS (
      SELECT ${projection} FROM prompts
       WHERE status IS NOT NULL AND TRIM(status) <> ''
         AND ${queueAllActiveStatusCaseSql('status', verdictExpression)} = 1
    ),
    recent_terminal_rows AS (
      SELECT ${projection} FROM prompts
       WHERE LOWER(status) IN (${quotedStatuses(QUEUE_ALL_ACTIVE_RECENT_TERMINAL_STATUSES)})
       ORDER BY COALESCE(completed_at, updated_at, started_at, created_at) DESC, id DESC
       LIMIT ${QUEUE_ALL_ACTIVE_RECENT_TERMINAL_LIMIT}
    ),
    combined_rows AS (
      SELECT * FROM active_rows
      UNION ALL
      SELECT * FROM recent_terminal_rows
    )
    SELECT * FROM combined_rows
     ORDER BY CASE status
       WHEN 'pending_review' THEN 0
       WHEN 'pending_approval' THEN 1
       WHEN 'pending' THEN 2
       WHEN 'queued' THEN 2
       WHEN 'retrying' THEN 2
       WHEN 'launching' THEN 3
       WHEN 'running' THEN 3
       WHEN 'coordinating' THEN 3
       WHEN 'awaiting_input' THEN 3
       WHEN 'needs_input' THEN 3
       WHEN 'suspended' THEN 4
       WHEN 'waiting' THEN 4
       ELSE 5
     END, created_at ASC, id ASC
  `;
}

export function queueAllVerifiedOwnershipSql() {
  return `EXISTS (
      SELECT 1 FROM prompt_commit_ownership pco
       WHERE pco.project = prompts.project
         AND LOWER(pco.commit_hash) = LOWER(prompts.commit_verified_hash)
         AND pco.is_task_commit = 1
         AND (pco.queue_row_id = prompts.id OR pco.root_queue_row_id = COALESCE(prompts.root_queue_row_id, prompts.id))
    )`;
}

// Exact ownership required by manual integration; lineage ownership is not enough.
export function queueIntegrationOwnershipSql() {
  return `EXISTS (SELECT 1 FROM prompt_commit_ownership pco
    WHERE pco.queue_row_id = prompts.id AND pco.is_task_commit = 1
      AND LOWER(pco.commit_hash) = LOWER(TRIM(prompts.run_commit_hash)))`;
}

// Shared by the legacy /queue/all response builder and its read-only DB worker.
// Keep the projection in one dependency-free module so moving the SELECT off the
// server thread cannot silently change the response fields available to legacy
// overlays and finalization.
export function queueAllPromptProjectionSql() {
  return `
    id, project, prompt_number, substr(COALESCE(content, ''), 1, ${QUEUE_ALL_CONTENT_PARSE_CHARS}) AS content,
    status, verdict, verdict_source, verdict_source_canonical, created_at, updated_at, started_at, completed_at, cleared_at, error, metadata,
    preflight_json, retries, launch_failure_count, model, log_path,
    expected_outcome, outcome_paths, launch_state, next_recheck_at,
    terminal_reason, report_seen_at, reported_commit_hash, report_status,
    report_summary, commit_verified_at, commit_verified_hash,
    run_commit_hash, integrated_commit_hash,
    ${queueIntegrationOwnershipSql()} AS has_integration_ownership,
    (SELECT state FROM worktree_run_lifecycle wrl WHERE wrl.queue_row_id = prompts.id) AS lifecycle_state,
    (SELECT cleanup_error FROM worktree_run_lifecycle wrl WHERE wrl.queue_row_id = prompts.id) AS cleanup_error,
    (SELECT json_extract(ownership_json, '$.worktreePath') FROM worktree_run_lifecycle wrl WHERE wrl.queue_row_id = prompts.id) AS worktree_path,
    integration_content_state, integration_content_checked_at,
    integration_content_target_ref, integration_content_target_hash,
    integration_content_input_hash, integration_content_evidence,
    ${queueAllVerifiedOwnershipSql()} AS has_verified_owned_task_commit,
    is_fallback, fallback_from, root_queue_row_id, parent_queue_row_id,
    fallback_attempt, authoritative_prompt_number, replaced_by_queue_id, retry_of_queue_id, initial_head, initial_snapshot_id,
    attempt_launch_snapshot_id,
    pre_approved, coordinator_id, entry_type,
    approval_requirement, approval_policy_version, approval_receipt_id, approval_subject_hash,
    build_type, build_track, build_version, build_number, review_verdict,
    review_text, review_ack, review_skipped, review_ack_suggested,
    review_reconcile_original, sandbox_session_id, sandbox_diff_stat,
    needs_input_question, depends_on, resumed_from_id
  `;
}
