import { getDatabase } from './db-driver.js';
import { attachLaunchAttemptHistory } from './launch-attempt-settlement.js';
import { getQueueReadSchema, initializeQueueReadSchema } from './queue-history.js';
import { evaluatePreApprovalClosure } from './chain-eligibility.js';
import { readPromptSubmissionRevision } from './prompt-submission-revisions.js';
import { resolveDispatchApproval } from './dispatch-approval-authority.js';
import { runActivityTimeSql } from './pipeline-item-contract.js';
import {
  QUEUE_ALL_CONTENT_PARSE_CHARS,
  QUEUE_ALL_UNKNOWN_STATUS_DIAGNOSTIC_LIMIT,
  queueAllActiveRowsSql,
  queueAllActiveStatusCaseSql,
  queueAllPromptProjectionSql,
  queueAllVerifiedOwnershipSql,
  queueIntegrationOwnershipSql,
} from './queue-all-row-schema.js';

export function openQueueAllReadOnlyDb(dbPath) {
  // Retained-history views are created by getDatabase before query_only. The
  // pragma rejects CREATE TEMP, which is what turned /queue/all into a 503.
  const db = getDatabase(dbPath, { readonly: true, fileMustExist: true });
  db.pragma('query_only = ON');
  const queryOnly = Number(db.pragma('query_only', { simple: true }));
  if (queryOnly !== 1) {
    db.close();
    throw new Error('queue/all worker failed to enforce PRAGMA query_only');
  }
  return db;
}

// When something last HAPPENED to a prompt, which is not when its row was last
// written. An AFTER UPDATE trigger stamps updated_at on every write to prompts,
// including writes that change nothing an operator would recognise as activity.
// History filtered and ordered on updated_at, so any background touch of an old
// row resurrected it at the top of "today": four prompts unqueued on 2026-09-05
// reappeared as "just now" after a single batch write brushed all four in the
// same millisecond, with no completion, no verdict and no clear.
//
// #7579 moved the ordered vocabulary itself into the shared item contract
// (RUN_END_EVIDENCE_FIELDS then RUN_ACTIVITY_FALLBACK_FIELDS), because History
// now dates a row by when its run ended and the item-level resolution the client
// uses must not be able to disagree with this filter. `updated_at` is still
// deliberately absent from both. The expression is built per snapshot in
// createQueueAllDbReader, over the columns that snapshot actually has.

function quoteSqlIdentifier(value) {
  return `"${String(value).replaceAll('"', '""')}"`;
}

/**
 * `datetime(<epochSeconds>, 'unixepoch', '-<days> days')` computed in JS.
 * SQLite renders that as UTC `YYYY-MM-DD HH:MM:SS`, which is exactly the first
 * 19 characters of an ISO string with the `T` replaced.
 */
export function sqliteDateTimeDaysBefore(epochSeconds, days) {
  const seconds = Math.floor(Number(epochSeconds) || 0) - (Math.max(0, Math.floor(Number(days) || 0)) * 86_400);
  return new Date(seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
}

// Columns the canonical /queue/all build never reads, but which carry the
// largest per-row payloads in the prompts table (captured agent stderr, push
// transcripts, raw verdict evidence). Reading them costs SQLite page reads and
// worker heap on every poll and is discarded microseconds later, so the
// snapshot projects them as NULL. The column NAMES stay in the result set: a
// dropped name would silently change row shape for every downstream consumer.
export const QUEUE_ALL_SNAPSHOT_DISCARDED_COLUMNS = Object.freeze([
  'stderr',
  'push_result',
  'verdict_evidence',
]);

/**
 * Projection for the canonical snapshot: every column of `prompts` by name,
 * with the discarded columns nulled and `content` truncated to the same window
 * the legacy projection already parses. Derived from the live schema so a new
 * column is carried through automatically.
 */
export function queueAllSnapshotProjectionSql(promptColumns) {
  const discarded = new Set(QUEUE_ALL_SNAPSHOT_DISCARDED_COLUMNS);
  return promptColumns.map((column) => {
    const quoted = quoteSqlIdentifier(column);
    if (discarded.has(column)) return `NULL AS ${quoted}`;
    if (column === 'content') {
      return `substr(COALESCE(prompts.${quoted}, ''), 1, ${QUEUE_ALL_CONTENT_PARSE_CHARS}) AS ${quoted}, `
        + `(length(COALESCE(prompts.${quoted}, '')) > ${QUEUE_ALL_CONTENT_PARSE_CHARS}) AS "__queueAllContentTruncated"`;
    }
    return `prompts.${quoted}`;
  }).join(', ');
}

function promptHistorySourceSql(db) {
  const descriptor = getQueueReadSchema(db);
  const promptColumns = descriptor.prompts;
  if (promptColumns.length === 0) throw new Error('queue/all worker could not read the prompts schema');

  const hasPromptArchive = !!descriptor.archive;
  if (!hasPromptArchive) return 'prompts';

  const archiveColumns = new Set(descriptor.archive);
  const promptProjection = promptColumns.map(quoteSqlIdentifier).join(', ');
  const archiveProjection = promptColumns.map(column => (
    archiveColumns.has(column)
      ? quoteSqlIdentifier(column)
      : `NULL AS ${quoteSqlIdentifier(column)}`
  )).join(', ');

  // Archive migrations are additive, while live-table migrations can rename
  // columns. That leaves older archives with extra, missing, or differently
  // ordered columns. SELECT * makes any one of those states either fail the
  // entire Pipeline query or, worse, silently attach values to the wrong
  // column names. Project both sides into the current prompts schema instead.
  return `(
    SELECT ${promptProjection} FROM prompts
    UNION ALL
    SELECT ${archiveProjection} FROM prompts_archive
  )`;
}

export function createQueueAllDbReader(db) {
  initializeQueueReadSchema(db);
  let descriptor = getQueueReadSchema(db);
  let reader = _createQueueAllDbReader(db);
  // Prepared statements and computed projections belong to the same schema
  // generation as retained sources. Rebuild them after a migration, on demand,
  // without inspecting or repairing schema from the reader.
  return Object.fromEntries(Object.keys(reader).map(name => [name, (...args) => {
    const current = getQueueReadSchema(db);
    if (current !== descriptor) {
      reader = _createQueueAllDbReader(db);
      descriptor = current;
    }
    return reader[name](...args);
  }]));
}

function _createQueueAllDbReader(db) {
  const promptHistorySource = promptHistorySourceSql(db);
  const promptColumns = getQueueReadSchema(db).prompts;
  const snapshotProjection = queueAllSnapshotProjectionSql(promptColumns);
  let readMergeOwner;
  // #7586 — lazily prepared, keyed by placeholder count, so the deep review read
  // prepares one statement per distinct batch size instead of one per poll.
  let deepReviewColumns = null;
  const deepReviewStatements = new Map();
  const DEEP_REVIEW_READ_BATCH = 400;
  // #7579 — the recency window and both orderings below date a row by when its
  // run ended, falling back to the activity stamps only so a row with no end
  // stamp lands in one window instead of every window. This is the same ordered
  // vocabulary resolveRunActivityTime() applies to the built items, and it is a
  // superset of it: the item-level pass may only ever tighten this selection.
  const promptActivityTimeSql = runActivityTimeSql(promptColumns)
    || 'COALESCE(created_at)';
  let fullApprovalRowById = null;
  let dependencyRow = null;
  const dependencyLabels = (row) => {
    const raw = String(row?.depends_on || '').trim()
      || String(row?.content || '').match(/^\s*depends_on\s*:\s*(.+)$/im)?.[1]
      || '';
    return raw.split(',').map(value => value.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
  };
  // #6021: delegates to the shared iterative traversal so this copy can never
  // drift from queue.js's isPromptChainPreApproved semantics again.
  const isPromptChainPreApproved = (row, visited = new Set()) => {
    dependencyRow ||= db.prepare(
      'SELECT * FROM prompts WHERE project = ? AND lower(prompt_number) = ? ORDER BY created_at ASC, id ASC LIMIT 1',
    );
    return evaluatePreApprovalClosure(row, {
      visited,
      dependencyLabels,
      isApproved: candidate => resolveDispatchApproval(candidate, { db }).authority === 'human_approved',
      loadDependency: (project, number) => dependencyRow.get(project, number) || null,
    });
  };

  return {
    readMergeOwnership(id) {
      readMergeOwner ||= db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = ?');
      const record = readMergeOwner.get(id);
      return record ? JSON.parse(record.ownership_json) : null;
    },
    assertReadOnly() {
      return Number(db.pragma('query_only', { simple: true })) === 1;
    },
    attemptWriteForTest() {
      return db.prepare("UPDATE prompts SET updated_at = updated_at WHERE id = -1").run();
    },
    resolveDispatchApprovalForProjection(row, options = {}) {
      let approvalRow = row;
      if (Number(row?.__queueAllContentTruncated) === 1) {
        fullApprovalRowById ||= db.prepare(`
          SELECT * FROM ${promptHistorySource} AS prompts
           WHERE prompts.id = ? AND prompts.project = ?
           LIMIT 1
        `);
        approvalRow = fullApprovalRowById.get(row.id, row.project);
        if (!approvalRow) {
          throw new Error(`queue/all could not reload the full approval subject for row ${row?.id ?? 'unknown'}`);
        }
      }
      return resolveDispatchApproval(approvalRow, { ...options, db });
    },
    // #7586 — the retained Deep Review outcome for exactly the rows in this
    // payload, so a card can say what a review already did to its prompt.
    //
    // `prompt_deep_review_sessions.prompt_id` is the queue row id (the store
    // writes `promptId` straight into `prompts.id`), so the map the caller
    // builds from these rows is keyed by the same value rowToItem() has.
    //
    // Three properties this read is built around:
    //   * it is scoped to the payload's own prompt ids, so its result set cannot
    //     grow with the sessions table's history — the read is bounded by the
    //     request, like every other read on this path;
    //   * it never materializes review_json or integration_json: an integration
    //     receipt carries the entire revised prompt (up to 1 MB), and this runs
    //     on the polling path. The counts are computed in SQLite instead, which
    //     is the same contract deepReviewFindingCounts() derives in JavaScript
    //     for callers that already hold the parsed row;
    //   * `ORDER BY rowid ASC` with last-write-wins per prompt matches the
    //     store's own `ORDER BY rowid DESC LIMIT 1` (forPrompt), so the item
    //     field and the coordinator can never name different sessions.
    readPromptSubmissionRevisions({ promptIds = [] } = {}) {
      return new Map(promptIds.map(id => {
        const row = db.prepare('SELECT id, content FROM prompts WHERE id = ?').get(id);
        return [Number(id), row ? readPromptSubmissionRevision(db, row) : null];
      }));
    },
    readDeepReviewSessions({ promptIds = [] } = {}) {
      const ids = [...new Set((Array.isArray(promptIds) ? promptIds : [])
        .map(Number)
        .filter(id => Number.isSafeInteger(id) && id > 0))];
      if (ids.length === 0) return [];
      // The store creates this table lazily, and this connection is read-only.
      if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'prompt_deep_review_sessions'").get()) return [];
      if (!deepReviewColumns) {
        // This optional store can be created later by its own writer. Column
        // metadata from a zero-row SELECT initializes its prepared read once;
        // it performs no schema PRAGMA or migration on this connection.
        deepReviewColumns = new Set(db.prepare('SELECT * FROM main.prompt_deep_review_sessions LIMIT 0').columns().map(column => column.name));
      }
      const updatedAtProjection = deepReviewColumns.has('updated_at') ? 'updated_at' : 'NULL AS updated_at';
      const byPrompt = new Map();
      for (let index = 0; index < ids.length; index += DEEP_REVIEW_READ_BATCH) {
        const batch = ids.slice(index, index + DEEP_REVIEW_READ_BATCH);
        const placeholders = batch.map(() => '?').join(',');
        let statement = deepReviewStatements.get(batch.length);
        if (!statement) {
          // json_valid() guards malformed text: json_extract() raises on it, and
          // one corrupt review row must not fail the whole queue payload.
          statement = db.prepare(`
            SELECT prompt_id, state, disposition, active, model, ${updatedAtProjection},
                   (SELECT COALESCE(MAX(revision), 0) FROM prompt_content_revisions WHERE queue_row_id = prompt_id) AS latest_revision,
                   json_extract(CASE WHEN json_valid(integration_json) THEN integration_json ELSE '{}' END, '$.promptRevision') AS integration_revision,
                   json_array_length(json_extract(CASE WHEN json_valid(review_json) THEN review_json ELSE '{}' END, '$.findings')) AS findings_total,
                   json_array_length(json_extract(CASE WHEN json_valid(integration_json) THEN integration_json ELSE '{}' END, '$.integratedFindingIds')) AS applied_count,
                   json_array_length(json_extract(CASE WHEN json_valid(integration_json) THEN integration_json ELSE '{}' END, '$.unresolvedFindingIds')) AS unresolved_count
              FROM prompt_deep_review_sessions
             WHERE prompt_id IN (${placeholders})
             ORDER BY rowid ASC`);
          deepReviewStatements.set(batch.length, statement);
        }
        for (const row of statement.all(...batch)) byPrompt.set(Number(row.prompt_id), row);
      }
      return [...byPrompt.values()];
    },
    readNeedsYouSnapshot({ candidateStatuses = [] } = {}) {
      const has = table => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table);
      const statuses = [...new Set(candidateStatuses.map(String).filter(Boolean))];
      const placeholders = statuses.map(() => '?').join(',');
      const hasReplacementLink = promptColumns.includes('replaced_by_queue_id');
      const rowProjection = `
        id, project, prompt_number, authoritative_prompt_number, status,
        metadata, error, terminal_reason, needs_input_question, next_recheck_at,
        integrated_commit_hash, integration_push_state, push_confirmed_at,
        push_error, push_result, commit_verified_hash, reported_commit_hash,
        verdict_source, verdict_source_canonical, report_summary, report_seen_at, report_status,
        completed_at, started_at, created_at, updated_at, depends_on,
        run_commit_hash, content${hasReplacementLink ? ', replaced_by_queue_id' : ''}`;
      // This is intentionally stricter than an age cutoff: settled history is
      // never a candidate at any age. Every OR below maps to a still-actionable
      // Needs You producer (live candidate status, launch recovery, failed
      // verification, or an unpublished integration). Terminal history is
      // loaded separately and only when a currently waiting row names it.
      const candidateRows = has('prompts') && statuses.length > 0
        ? db.prepare(`SELECT ${rowProjection} FROM prompts
            WHERE status IN (${placeholders})
               OR (status IN ('pending', 'queued', 'retrying')
                 AND json_valid(metadata)
                 AND (
                   json_extract(metadata, '$.launchPreparation.operatorMessage.actionRequired') = 1
                   OR json_extract(metadata, '$.launchRetry.state') = 'scheduled'
                 ))
               OR (terminal_reason IS NOT NULL
                 AND json_valid(terminal_reason)
                 AND lower(COALESCE(json_extract(terminal_reason, '$.evidence.verificationState'), '')) = 'verification_failed')
               OR (integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL)
               OR integration_push_state = 'publication-abandoned-local-only'
            ORDER BY project, id`).all(...statuses)
        : [];
      // Terminal history is too large to include wholesale. Resolve only the
      // failed/superseded/cancelled parents named by currently waiting rows so
      // the Needs You builder can produce one dependency-chain decision. This
      // is a second input scope: an old settled parent without a live waiting
      // dependent cannot produce an entry and is never loaded or scanned.
      const rowsById = new Map(candidateRows.map(row => [Number(row.id), row]));
      // A retried parent hands its dependency to the successor named by
      // replaced_by_queue_id. Load the terminal rows of that chain (bounded)
      // so Needs You decides on the row the dispatch gate actually waits for.
      // A successor that is still in flight is deliberately not loaded: an
      // absent successor reads as "the retry owns this chain", never as a
      // terminal parent.
      const lineageRow = hasReplacementLink
        ? db.prepare(`SELECT ${rowProjection} FROM prompts WHERE id = ?`)
        : null;
      const loadTerminalLineage = (start) => {
        const seen = new Set([Number(start.id)]);
        let nextId = Number(start.replaced_by_queue_id || 0);
        for (let hop = 0; hop < 50 && nextId > 0 && !seen.has(nextId); hop += 1) {
          seen.add(nextId);
          const next = rowsById.get(nextId) || lineageRow.get(nextId);
          if (!next) return;
          if (!['failed', 'superseded', 'cancelled'].includes(String(next.status || '').toLowerCase())) return;
          rowsById.set(nextId, next);
          nextId = Number(next.replaced_by_queue_id || 0);
        }
      };
      if (has('prompts')) {
        const terminalParent = db.prepare(`SELECT ${rowProjection} FROM prompts
          WHERE lower(project) = ?
            AND lower(COALESCE(NULLIF(authoritative_prompt_number, ''), prompt_number)) = ?
            AND status IN ('failed', 'superseded', 'cancelled')
          ORDER BY id DESC LIMIT 1`);
        for (const dependent of candidateRows) {
          if (String(dependent.status || '').toLowerCase() !== 'waiting') continue;
          const raw = String(dependent.depends_on || '').trim()
            || String(dependent.content || '').match(/^\s*depends_on\s*:\s*(.+)$/im)?.[1]
            || '';
          for (const token of raw.split(',').map(value => value.trim()).filter(Boolean)) {
            const match = token.match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?([0-9]+(?:[a-z]+|~[0-9]+)?)/i);
            if (!match) continue;
            const project = String(match[1] || dependent.project || '').toLowerCase();
            const parent = terminalParent.get(project, String(match[2]).toLowerCase());
            if (parent) {
              rowsById.set(Number(parent.id), parent);
              if (hasReplacementLink) loadTerminalLineage(parent);
            }
          }
        }
      }
      const rows = [...rowsById.values()].sort((left, right) => (
        String(left.project || '').localeCompare(String(right.project || '')) || Number(left.id) - Number(right.id)
      ));
      const incidentFilter = has('mechanical_stall_heals')
        ? `AND NOT EXISTS (
            SELECT 1 FROM mechanical_stall_heals h
             WHERE json_valid(h.evidence_json)
               AND CAST(json_extract(h.evidence_json, '$.au1Alarm.incidentId') AS INTEGER) = autonomy_stall_incidents.id
          )`
        : '';
      const incidents = has('autonomy_stall_incidents')
        ? db.prepare(`SELECT * FROM autonomy_stall_incidents
            WHERE alarmed_at IS NOT NULL AND cleared_at IS NULL AND suppressed_at IS NULL
            ${incidentFilter} ORDER BY alarmed_at, id`).all()
        : [];
      const resolvedIncidents = has('autonomy_stall_incidents')
        ? db.prepare(`SELECT * FROM autonomy_stall_incidents
            WHERE cleared_at IS NOT NULL AND suppressed_at IS NULL
            ORDER BY cleared_at DESC, id DESC LIMIT 100`).all()
        : [];
      const dismissedAlarmRows = has('autonomy_stall_incidents')
        ? db.prepare(`SELECT id, condition_id, instance_key, project, entity, diagnosis,
              metadata_json, alarmed_at, cleared_at, suppressed_at, suppressed_by, suppression_reason
            FROM autonomy_stall_incidents WHERE suppressed_at IS NOT NULL
            ORDER BY suppressed_at DESC, id DESC LIMIT 100`).all()
        : [];
      const dismissals = has('needs_you_dismissals')
        ? db.prepare('SELECT * FROM needs_you_dismissals ORDER BY dismissed_at DESC LIMIT 500').all()
        : [];
      // Third input scope, same shape as the terminal-parent lookup above. A
      // stall incident stores only { queueRowId, status }, but the Needs You
      // admission policy has to read the row's recorded verification grade to
      // tell a blocking omission from one Orbit already graded advisory against
      // a git-supported verdict. Alarmed rows are settled (completed/shipped)
      // and so are never in the candidate window, which left the policy blind
      // and admitted every advisory row as a decision. Load ONLY the evidence
      // column for rows an open incident already names — bounded by the
      // incident count, never a history scan.
      const incidentRowIds = [...new Set(incidents.map(incident => {
        try {
          return Number(JSON.parse(incident.metadata_json || '{}')?.queueRowId);
        } catch { return NaN; }
      }).filter(id => Number.isInteger(id) && id > 0 && !rowsById.has(id)))];
      const verificationAdvisoryByQueueRowId = {};
      if (has('prompts') && incidentRowIds.length > 0) {
        const evidenceStatement = db.prepare(`SELECT id,
            json_extract(terminal_reason, '$.evidence.verificationAdvisory') AS advisory
          FROM prompts WHERE id = ? AND terminal_reason IS NOT NULL AND json_valid(terminal_reason)`);
        for (const id of incidentRowIds) {
          const record = evidenceStatement.get(id);
          if (record && (record.advisory === 1 || record.advisory === true)) {
            verificationAdvisoryByQueueRowId[id] = true;
          }
        }
      }
      return {
        rows, incidents, resolvedIncidents, dismissedAlarmRows, dismissals,
        verificationAdvisoryByQueueRowId,
      };
    },
    readSnapshot({
      activeOnly = false, showAll = false, days = 7, limit = null,
      nowMs = Date.now(), includeTotal = true,
    } = {}) {
      db.exec('BEGIN');
      try {
        const cutoff = Math.max(0, Math.floor(Number(showAll ? 0 : days) || 0));
        const frozenNowSeconds = Math.floor(Number(nowMs) / 1000);
        // A row still awaiting action (pending_approval, waiting, running, ...) is
        // not history and must survive the recency window no matter its age - only
        // rows in a terminal status may legitimately age out. Without this OR, a
        // prompt that sat unapproved for longer than the selected window silently
        // vanished from every "/queue/all" caller (the Pipeline feed) while still
        // showing correctly anywhere that queries without a days filter (the Queue
        // tab). Reuses the same terminal/active classification as the parity
        // "legacy" active-rows query so the two paths cannot drift apart again.
        // The recency boundary is computed once here instead of calling
        // datetime() for every scanned row. The string is byte-identical to
        // SQLite's `datetime(<epoch>, 'unixepoch', '-N days')` output, which is
        // what the stored timestamps are compared against.
        const classificationSql = queueAllActiveStatusCaseSql('prompts.status', 'prompts.verdict');
        const whereClassification = ` AND (${classificationSql}) >= 0`;
        const whereTime = cutoff > 0
          ? ` AND ((${classificationSql}) = 1 OR ${promptActivityTimeSql} >= ?)`
          : '';
        const timeArgs = cutoff > 0 ? [sqliteDateTimeDaysBefore(frozenNowSeconds, cutoff)] : [];
        // Default/bounded dashboard shapes are constrained in SQL. Explicit
        // all-history remains unbounded and complete inside the worker.
        const sourceLimit = !showAll && Number.isFinite(limit) && limit > 0
          ? Math.max(500, Math.floor(limit) * 5)
          : null;
        const snapshotSource = activeOnly ? 'prompts' : promptHistorySource;
        // The history budget must never become an active-row budget. Select
        // every actionable id first, then add only the bounded recent terminal
        // ids. This replaces the old single LIMIT that could hide an older
        // running row behind 500 newer history rows.
        const boundedSelectionSql = sourceLimit
          ? activeOnly
            ? `WITH selected_ids AS (
                SELECT prompts.id FROM ${snapshotSource} AS prompts
                 WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''
                   AND (${classificationSql}) = 1
              )`
            : `WITH selected_ids AS (
                SELECT prompts.id FROM ${snapshotSource} AS prompts
                 WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''
                   AND (${classificationSql}) = 1
                UNION ALL
                SELECT id FROM (
                  SELECT prompts.id AS id FROM ${snapshotSource} AS prompts
                   WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''
                     AND (${classificationSql}) = 0${cutoff > 0 ? ` AND ${promptActivityTimeSql} >= ?` : ''}
                   ORDER BY ${promptActivityTimeSql} DESC, prompts.id DESC
                   LIMIT ?
                )
              )`
          : '';
        const rows = db.prepare(`
          ${boundedSelectionSql}
          SELECT ${snapshotProjection}, ${queueAllVerifiedOwnershipSql()} AS has_verified_owned_task_commit,
            ${queueIntegrationOwnershipSql()} AS has_integration_ownership
            FROM ${snapshotSource} AS prompts
            ${sourceLimit ? 'JOIN selected_ids ON selected_ids.id = prompts.id' : ''}
           ${sourceLimit ? '' : `WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''${whereClassification}${whereTime}`}
           ORDER BY ${promptActivityTimeSql} DESC, prompts.id DESC
        `).all(...(sourceLimit && !activeOnly ? [...timeArgs, sourceLimit] : sourceLimit ? [] : timeArgs));
        // The payload's `total` is the post-selection item count, not this
        // pre-selection row count, so the response builders opt out. Left
        // available for callers (parity fixtures, diagnostics) that ask for it:
        // it is a second full scan of an 8k+ row table.
        const total = includeTotal
          ? db.prepare(`
            SELECT COUNT(*) AS count FROM ${snapshotSource} AS prompts
             WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''${whereClassification}${whereTime}
          `).get(...timeArgs)?.count || 0
          : null;
        const unknownStatusRows = db.prepare(`
          SELECT SUBSTR(TRIM(prompts.status), 1, 64) AS status,
                 COUNT(*) AS row_count,
                 MAX(prompts.id) AS newest_queue_row_id
            FROM ${snapshotSource} AS prompts
           WHERE prompts.status IS NOT NULL AND TRIM(prompts.status) <> ''
             AND (${classificationSql}) < 0
           GROUP BY LOWER(TRIM(prompts.status))
           ORDER BY newest_queue_row_id DESC
           LIMIT ?
        `).all(QUEUE_ALL_UNKNOWN_STATUS_DIAGNOSTIC_LIMIT + 1);
        const unknownStatusDiagnostics = unknownStatusRows
          .slice(0, QUEUE_ALL_UNKNOWN_STATUS_DIAGNOSTIC_LIMIT)
          .map(row => ({
            status: row.status,
            rowCount: Number(row.row_count) || 0,
            newestQueueRowId: Number(row.newest_queue_row_id) || null,
          }));
        attachLaunchAttemptHistory(db, rows);
        db.exec('COMMIT');
        return {
          rows,
          total,
          unknownStatusDiagnostics,
          unknownStatusDiagnosticsTruncated: unknownStatusRows.length > QUEUE_ALL_UNKNOWN_STATUS_DIAGNOSTIC_LIMIT,
        };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* best effort */ }
        throw error;
      }
    },
    readLegacyRows({ activeOnly = false, showAll = false, days = 7 } = {}) {
      const projection = queueAllPromptProjectionSql();
      const boundedDays = Math.max(0, Math.floor(Number(showAll ? 0 : days) || 0));
      const recentTerminalWhere = boundedDays > 0
        ? `WHERE completed_at IS NOT NULL AND completed_at >= datetime('now', '-${boundedDays} days')`
        : `WHERE completed_at IS NOT NULL`;
      const completedDays = Math.max(0, Math.floor(Number(showAll ? 0 : Math.max(days, 30)) || 0));
      const completedWhere = completedDays > 0
        ? `WHERE status = 'completed' AND completed_at >= datetime('now', '-${completedDays} days')`
        : `WHERE status = 'completed'`;
      const startedWhere = boundedDays > 0
        ? `WHERE started_at IS NOT NULL
             AND (started_at >= datetime('now', '-${boundedDays} days')
               OR completed_at >= datetime('now', '-${boundedDays} days'))`
        : `WHERE started_at IS NOT NULL`;

      db.exec('BEGIN');
      try {
        const recentTerminalRows = activeOnly ? [] : db.prepare(`
          SELECT ${projection} FROM ${promptHistorySource} AS prompts ${recentTerminalWhere}
          ORDER BY completed_at DESC LIMIT 100
        `).all();
        const queueRows = db.prepare(queueAllActiveRowsSql(projection, 'verdict')).all();
        for (const row of queueRows) row._preApprovedChain = isPromptChainPreApproved(row);
        const recentCompletedRows = activeOnly ? [] : db.prepare(`
          SELECT id, project, prompt_number, status, terminal_reason,
                 substr(COALESCE(content, ''), 1, ${QUEUE_ALL_CONTENT_PARSE_CHARS}) AS content,
                 completed_at, created_at, updated_at, sandbox_session_id, metadata
            FROM ${promptHistorySource} AS prompts ${completedWhere}
           ORDER BY completed_at DESC
           LIMIT 500
        `).all();
        const startedRows = activeOnly ? [] : db.prepare(`
          SELECT ${projection}
            FROM ${promptHistorySource} AS prompts
            ${startedWhere}
           ORDER BY ${promptActivityTimeSql} DESC
           LIMIT 500
        `).all();
        attachLaunchAttemptHistory(db, [...recentTerminalRows, ...queueRows, ...recentCompletedRows, ...startedRows]);
        db.exec('COMMIT');
        return { recentTerminalRows, queueRows, recentCompletedRows, startedRows };
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* best effort */ }
        throw error;
      }
    },
  };
}
