(function installOrbitPipelineItemContract(root) {
  'use strict';

  // #7413 — one status authority shared by SQL selection, server projection,
  // and renderer placement. `persisted` identifies the current prompts.status
  // vocabulary; `legacyPersisted` keeps a retired value recognizable without
  // reopening it as an actionable state. Age bypass is explicit and never a
  // fall-through: only classifications marked true may escape a date window.
  const STATUS_GROUPS = Object.freeze([
    { section: 'approval', ageBypassEligible: true, persisted: ['pending_review', 'pending_approval'], aliases: ['pending_gate1'] },
    { section: 'launchpad', ageBypassEligible: true, persisted: ['pending_confirmation', 'pending', 'queued', 'retrying', 'failed_retrying', 'launching', 'staged', 'staged-approved'], aliases: ['awaiting_approval', 'approved_gate1', 'decomposing', 'executing_starting', 'sending', 'delivering'] },
    { section: 'waiting', ageBypassEligible: true, persisted: ['waiting', 'suspended'] },
    { section: 'running', ageBypassEligible: true, persisted: ['running', 'coordinating', 'moved'], aliases: ['executing', 'processing'] },
    { section: 'verifying', ageBypassEligible: true, persisted: ['finalizing'], aliases: ['verifying', 'pending_gate2', 'pending_gate2_with_failures'] },
    { section: 'needs-attention', terminal: true, ageBypassEligible: true, persisted: ['evidence_incomplete'] },
    { section: 'needs-attention', ageBypassEligible: true, persisted: ['finalizing_blocked', 'blocked_usage', 'awaiting_input', 'needs_input', 'stuck', 'stalled', 'paused', 'cancel_requested', 'failed_to_cancel', 'detachment_failed', 'orphaned', 'orphaned_after_parent_cancel', 'cleanup_required', 'evidence_conflict'], aliases: ['blocked_by_failed_subtask', 'decompose_failed'] },
    { section: 'history', terminal: true, persisted: ['completed', 'integrated_not_published', 'partial', 'failed', 'failed_setup', 'launch_failed', 'guard_dead', 'cancelled', 'superseded', 'replaced', 'cleared_error', 'timeout', 'canceled-by-parent', 'cancelled_with_parent', 'orphaned_discarded'], legacyPersisted: ['unqueued', 'done', 'canceled', 'error', 'archived', 'rejected', 'completed_with_failures'] },
  ]);

  const PIPELINE_STATUS_CLASSIFICATIONS = Object.freeze(Object.fromEntries(
    STATUS_GROUPS.flatMap((group) => [
      ...(group.persisted || []).map((status) => [status, Object.freeze({ section: group.section, terminal: group.terminal === true, ageBypassEligible: group.ageBypassEligible === true, persisted: true, legacyPersisted: false })]),
      ...(group.legacyPersisted || []).map((status) => [status, Object.freeze({ section: group.section, terminal: group.terminal === true, ageBypassEligible: group.ageBypassEligible === true, persisted: false, legacyPersisted: true })]),
      ...(group.aliases || []).map((status) => [status, Object.freeze({ section: group.section, terminal: group.terminal === true, ageBypassEligible: group.ageBypassEligible === true, persisted: false, legacyPersisted: false })]),
    ]),
  ));

  const VERDICT_VISIBLE_STATUS = Object.freeze({
    shipped: 'completed',
    integrated_not_published: 'integrated_not_published',
    partial: 'partial',
    failed: 'failed',
    evidence_incomplete: 'evidence_incomplete',
    evidence_conflict: 'evidence_conflict',
    cancelled: 'cancelled',
    superseded: 'superseded',
  });

  const TERMINAL_PIPELINE_STATUSES = new Set(Object.entries(PIPELINE_STATUS_CLASSIFICATIONS)
    .filter(([, classification]) => classification.terminal)
    .map(([status]) => status));

  function canonicalPipelineStatus(value) {
    const status = String(value ?? '').trim().toLowerCase();
    if (status === 'canceled') return 'cancelled';
    return status || 'unknown';
  }

  function isTerminalPipelineStatus(value) {
    return TERMINAL_PIPELINE_STATUSES.has(canonicalPipelineStatus(value));
  }

  function projectedStatusForVerdict(value) {
    return VERDICT_VISIBLE_STATUS[canonicalPipelineStatus(value)] || null;
  }

  function hasActiveEvidenceReconciliation(row = {}, now = Date.now()) {
    let reason = row.terminalReason ?? row.terminal_reason ?? {};
    if (typeof reason === 'string') { try { reason = JSON.parse(reason); } catch { reason = {}; } }
    const evidence = reason?.evidence || {};
    if (evidence.verificationTerminal === true) return false;
    if (evidence.verificationInFlight === true) return true;
    const scheduled = Date.parse(row.nextRecheckAt || row.next_recheck_at || evidence.verificationScheduledAt || '');
    return (Number.isFinite(scheduled) && scheduled > now)
      || canonicalPipelineStatus(row.rawStatus ?? row.status) === 'finalizing';
  }

  function classifyPipelineStatus({ rawStatus, verdict = null, visibleStatus = null, row = {} } = {}) {
    const raw = canonicalPipelineStatus(rawStatus);
    const rawClassification = PIPELINE_STATUS_CLASSIFICATIONS[raw] || null;
    // A settled status stays settled. A leftover non-terminal verdict (for example
    // evidence_incomplete on a row the operator already cleared) must not reopen it:
    // 2026-09-13, six rows settled in July reappeared under Verifying this way.
    const verdictProjection = projectedStatusForVerdict(verdict);
    const reopensSettledRow = rawClassification?.terminal === true
      && verdictProjection
      && (PIPELINE_STATUS_CLASSIFICATIONS[verdictProjection]?.terminal !== true
        || (verdictProjection === 'evidence_incomplete' && raw !== 'evidence_incomplete'));
    const projected = reopensSettledRow ? null : verdictProjection;
    const visible = projected || canonicalPipelineStatus(visibleStatus ?? raw);
    const visibleClassification = PIPELINE_STATUS_CLASSIFICATIONS[visible] || null;
    // A bare historical moved row is settled. A transfer with receiver evidence
    // follows that receiver's state, retaining the origin's attribution.
    let movedClassification = null;
    if (visible === 'moved') {
      let metadata = row.metadata || {};
      if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch { metadata = {}; } }
      const move = row.relayMove || metadata.relayMove;
      const moveState = canonicalPipelineStatus(move?.state);
      movedClassification = !move ? PIPELINE_STATUS_CLASSIFICATIONS.completed
        : PIPELINE_STATUS_CLASSIFICATIONS[moveState] || PIPELINE_STATUS_CLASSIFICATIONS.running;
    }
    const effectiveClassification = movedClassification || (visible === 'evidence_incomplete' && hasActiveEvidenceReconciliation({ status: raw, ...row })
      ? PIPELINE_STATUS_CLASSIFICATIONS.finalizing
      : visibleClassification || rawClassification);
    return Object.freeze({
      rawStatus: raw,
      persistedVerdict: verdict == null ? null : canonicalPipelineStatus(verdict),
      visibleStatus: visible,
      knownRawStatus: rawClassification?.persisted === true || rawClassification?.legacyPersisted === true,
      knownPresentationStatus: rawClassification !== null,
      section: effectiveClassification?.section || null,
      terminal: effectiveClassification?.terminal === true,
      ageBypassEligible: effectiveClassification?.ageBypassEligible === true,
    });
  }

  // #7579 — run dating authority. A History date window ("Today", "This week",
  // days=N) must place a row by when its WORK ended: never by when an operator
  // repaired the row, and never by "no data at all". One ordered vocabulary is
  // shared by the server's window SQL and the item-level resolution, so the two
  // cannot disagree about which window a row belongs to.
  //
  // End evidence first, then the activity fallbacks that put a row with no end
  // stamp in exactly one window instead of every window. `updatedAt` is
  // deliberately absent, for the same reason it is absent from the server's
  // activity SQL: an AFTER UPDATE trigger stamps it on any write, and on
  // 2026-09-05 four never-run rows rendered as "15h ago" after one batch write
  // brushed them.
  const RUN_END_EVIDENCE_FIELDS = Object.freeze([
    'completedAt',
    'lastStreamActivityAt',
    'reportSeenAt',
    'commitVerifiedAt',
    'launchFailureAt',
  ]);

  const RUN_ACTIVITY_FALLBACK_FIELDS = Object.freeze([
    'clearedAt',
    'startedAt',
    'createdAt',
  ]);

  // The end-evidence fields an operator repair writes. resolve-shipped stamps
  // report_seen_at and commit_verified_at with the repair moment, and the
  // pre-#7579 verdict writer stamped completed_at with it too, so a row that
  // records a resolution must not read those three as its run's end.
  const RESOLUTION_STAMPED_FIELDS = Object.freeze([
    'completedAt',
    'reportSeenAt',
    'commitVerifiedAt',
  ]);

  // A resolution is recorded in the row's own provenance — the verdict source
  // that wrote it, or the adjudication the operator door left in
  // terminal_reason. New repair doors must extend this list rather than invent
  // a second marker.
  const RESOLUTION_EVIDENCE_KEYS = Object.freeze([
    'resolvedAt', 'resolved_at',
    'repairedAt', 'repaired_at',
    'manualResolvedAt', 'manual_resolved_at',
    'manualOverride', 'manual_override',
    'correctionReason', 'correction_reason',
  ]);

  // What the canonical verdict writer may fill completed_at from. `?` is the
  // write moment: the last resort, for a row that never ran at all.
  const RUN_COMPLETED_AT_LADDER = Object.freeze([
    'completedAt',
    'lastStreamActivityAt',
    'startedAt',
  ]);

  function columnNameFor(field) {
    return String(field).replace(/[A-Z]/g, (character) => `_${character.toLowerCase()}`);
  }

  // Accepts either an item (camelCase) or a raw row (snake_case columns).
  function fieldValue(record, field) {
    if (!record || typeof record !== 'object') return null;
    if (field === 'launchFailureAt') {
      // A pre-registration launch can end without ever earning started_at or
      // completed_at. Its owner already records the actual failure moment.
      const status = canonicalPipelineStatus(record.status);
      let metadata = record.metadata || {};
      if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch { return null; } }
      const failure = metadata?.launchRetry;
      if (!['launch_failed', 'failed_setup', 'failed'].includes(status)
        || failure?.failureClass !== 'pre_registration_failure'
        || !['paused_launch_failed', 'terminal'].includes(failure.state)) return null;
      return typeof failure.failedAt === 'string' ? failure.failedAt : null;
    }
    const camel = record[field];
    if (camel !== undefined && camel !== null && camel !== '') return camel;
    const snake = record[columnNameFor(field)];
    if (snake !== undefined && snake !== null && snake !== '') return snake;
    return null;
  }

  // Milliseconds for any timestamp these columns carry, 0 when there is none we
  // can read. A bare `YYYY-MM-DD` is a whole day and resolves to its end, the
  // same reading src/queue-all-builder.js sortTime() uses.
  function timestampMs(value) {
    if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
    const raw = String(value ?? '').trim();
    if (!raw) return 0;
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const endOfDay = Date.parse(`${raw}T23:59:59Z`);
      return Number.isFinite(endOfDay) && endOfDay > 0 ? endOfDay : 0;
    }
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw)
      ? raw.replace(' ', 'T') + (raw.includes('Z') || /[+-]\d{2}:?\d{2}$/.test(raw) ? '' : 'Z')
      : raw;
    const parsed = Date.parse(normalized);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function normalizeEvidenceKey(key) {
    return String(key ?? '').trim().toLowerCase().replace(/[_-]/g, '');
  }

  function isResolutionEvidenceKey(key) {
    const normalized = normalizeEvidenceKey(key);
    if (!normalized) return false;
    return RESOLUTION_EVIDENCE_KEYS.some((candidate) => normalizeEvidenceKey(candidate) === normalized);
  }

  // resolve-shipped's adjudication sits at terminal_reason.evidence.adjudication
  // .provenance.resolvedAt: three levels below the root, whose own keys are still
  // visited (the object at depth 3 is the last one walked).
  function containsResolutionEvidence(value, depth = 0) {
    if (depth > 3 || value === null || value === undefined) return false;
    if (typeof value === 'string') {
      const raw = value.trim();
      if (raw[0] !== '{' && raw[0] !== '[') return false;
      try {
        return containsResolutionEvidence(JSON.parse(raw), depth);
      } catch {
        return false;
      }
    }
    if (typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.some((entry) => containsResolutionEvidence(entry, depth + 1));
    for (const [key, entry] of Object.entries(value)) {
      if (isResolutionEvidenceKey(key)) return true;
      if (containsResolutionEvidence(entry, depth + 1)) return true;
    }
    return false;
  }

  function hasRecordedResolution(record) {
    const source = fieldValue(record, 'verdictSource') ?? fieldValue(record, 'verdictSourceCanonical');
    if (String(source ?? '').trim().toLowerCase() === 'manual') return true;
    return containsResolutionEvidence(fieldValue(record, 'terminalReason'), 0);
  }

  function runEndEvidenceFor(record, resolutionRecorded) {
    for (const field of RUN_END_EVIDENCE_FIELDS) {
      if (resolutionRecorded && RESOLUTION_STAMPED_FIELDS.includes(field)) continue;
      const value = fieldValue(record, field);
      const ms = timestampMs(value);
      if (ms > 0) return { ms, field, value };
    }
    return null;
  }

  /**
   * When the row's run ended, or null when the row carries no evidence of its
   * own. A repair's stamps are skipped when the row records a resolution.
   */
  function resolveRunEndTime(record) {
    const resolutionRecorded = hasRecordedResolution(record);
    const evidence = runEndEvidenceFor(record, resolutionRecorded);
    if (!evidence) return null;
    return Object.freeze({ ...evidence, resolutionRecorded });
  }

  /**
   * When something HAPPENED to this row, which is what a date window asks. End
   * evidence wins; the fallbacks exist so a row with no end stamp lands in one
   * window instead of matching every window. Returns null only for a row that
   * carries no usable timestamp at all, which must then match no bounded
   * window rather than all of them.
   */
  function resolveRunActivityTime(record) {
    const resolutionRecorded = hasRecordedResolution(record);
    const end = runEndEvidenceFor(record, resolutionRecorded);
    if (end) return Object.freeze({ ...end, isEndEvidence: true, resolutionRecorded });
    for (const field of RUN_ACTIVITY_FALLBACK_FIELDS) {
      const value = fieldValue(record, field);
      const ms = timestampMs(value);
      if (ms > 0) {
        return Object.freeze({ ms, field, value, isEndEvidence: false, resolutionRecorded });
      }
    }
    return null;
  }

  /**
   * The same vocabulary as SQL, in the same order, over the columns a snapshot
   * actually has — an archive may lag the live prompts schema. Bare column
   * names, so the caller's FROM alias decides the table.
   */
  function runActivityTimeSql(availableColumns = null) {
    const columns = Array.isArray(availableColumns)
      ? new Set(availableColumns.map((column) => String(column).trim().toLowerCase()))
      : null;
    const chain = [...RUN_END_EVIDENCE_FIELDS, ...RUN_ACTIVITY_FALLBACK_FIELDS]
      .flatMap((field) => {
        if (field === 'launchFailureAt') {
          if (columns && (!columns.has('metadata') || !columns.has('status'))) return [];
          // Keep the SQL preselection and renderer on the same event evidence.
          // CASE protects legacy malformed JSON; unrelated row updates cannot
          // re-date history, and an archive without metadata still works.
          return [`CASE WHEN status IN ('launch_failed','failed_setup','failed') THEN
            CASE WHEN json_valid(metadata) THEN
              CASE WHEN json_extract(metadata, '$.launchRetry.failureClass') = 'pre_registration_failure'
                AND json_extract(metadata, '$.launchRetry.state') IN ('paused_launch_failed','terminal')
                AND json_type(metadata, '$.launchRetry.failedAt') = 'text'
                AND CAST(strftime('%s', json_extract(metadata, '$.launchRetry.failedAt')) AS INTEGER) > 0
              THEN json_extract(metadata, '$.launchRetry.failedAt') END
            END END`];
        }
        const column = columnNameFor(field);
        return !columns || columns.has(column) ? [column] : [];
      });
    if (chain.length === 0) return null;
    if (chain.length === 1) return chain[0];
    return `COALESCE(${chain.join(', ')})`;
  }

  /**
   * The completed_at assignment of the one canonical verdict writer. Keeping it
   * here means the ladder SQL and the item resolution above cannot drift.
   */
  function runCompletedAtSql() {
    return `COALESCE(${RUN_COMPLETED_AT_LADDER.map(columnNameFor).join(', ')}, ?)`;
  }

  function numericQueueRowId(item) {
    const raw = item?.queueRowId ?? item?.queue_row_id ?? null;
    if (raw === null || raw === '') return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  function explicitBoolean(value) {
    return value === true || value === 1 || value === '1' || value === 'true';
  }

  function normalizeLiveProcess(value) {
    if (!value || typeof value !== 'object') return { alive: false, pid: null };
    const rawPid = value.pid ?? value.processId ?? value.process_id ?? null;
    const pid = rawPid === '' || rawPid == null ? null : rawPid;
    return {
      alive: value.alive === true && pid !== null,
      pid,
    };
  }

  function immutableSyntheticIdentity(item) {
    const coordinatorId = item?.coordinatorId ?? item?.coordinator_id;
    if (coordinatorId != null && String(coordinatorId).trim()) {
      return `coordinator:${encodeURIComponent(String(coordinatorId).trim())}`;
    }
    const outboundId = item?.promptId
      ?? item?.remotePromptId
      ?? item?.remote_prompt_id
      ?? (item?._outbound && String(item?.id || '').replace(/^outbound-/, ''));
    if (outboundId != null && String(outboundId).trim()) {
      return `outbound:${encodeURIComponent(String(outboundId).trim())}`;
    }
    const sessionId = item?.sessionId ?? item?.session_id;
    if (sessionId != null && String(sessionId).trim()) {
      return `session:${encodeURIComponent(String(sessionId).trim())}`;
    }
    const sourceId = item?.sourceId ?? item?.source_id ?? item?.syntheticId ?? item?.synthetic_id;
    if (sourceId != null && String(sourceId).trim()) {
      const source = String(item?.source || 'synthetic').trim().toLowerCase() || 'synthetic';
      return `${encodeURIComponent(source)}:${encodeURIComponent(String(sourceId).trim())}`;
    }
    const project = String(item?.project ?? item?.projectName ?? '').trim();
    const promptNumber = item?.promptNumber ?? item?.prompt_number ?? item?.prompt ?? null;
    if (project && promptNumber != null && String(promptNumber).trim()) {
      return `prompt:${encodeURIComponent(project)}:${encodeURIComponent(String(promptNumber).trim())}`;
    }
    // A producer-declared synthetic type plus its own id IS an immutable identity
    // — `queue-pause-<project>` is as stable as any row id and does not depend on
    // status, ordering, or time. Without this, every project-level synthetic card
    // (queue-pause among them) collapses onto the sentinel below, and a sentinel
    // that deliberately folds collisions into ONE record cannot be matched back to
    // the item that owns it. So when the pause clears and the item leaves state,
    // the reconciler cannot remove the node: the card outlives its cause and
    // survives refresh AND restart, with the server reporting nothing wrong.
    const syntheticType = String(item?.syntheticType ?? item?.synthetic_type ?? '').trim();
    const syntheticItemId = String(item?.id ?? '').trim();
    if (syntheticType && syntheticItemId) {
      return `${encodeURIComponent(syntheticType)}:${encodeURIComponent(syntheticItemId)}`;
    }
    // This sentinel is deterministic and never depends on status, ordering, time,
    // randomness, or a lifecycle-prefixed compatibility id. Producers should
    // provide one of the immutable identities above; collisions are then folded
    // into one intentionally unidentified synthetic record.
    return 'synthetic:unidentified';
  }

  function pipelineRenderKey(item) {
    const queueRowId = numericQueueRowId(item);
    return queueRowId !== null ? `queue:${queueRowId}` : immutableSyntheticIdentity(item);
  }

  function normalizePipelineItem(input) {
    const item = input && typeof input === 'object' ? input : {};
    const queueRowId = numericQueueRowId(item);
    const status = canonicalPipelineStatus(item.status ?? item.state);
    const hasLiveProcess = !!item.liveProcess && typeof item.liveProcess === 'object';
    const terminal = classifyPipelineStatus({ rawStatus: status, row: item }).terminal;
    const normalizedProcess = hasLiveProcess ? normalizeLiveProcess(item.liveProcess) : null;
    const parkedFinalization = status === 'finalizing_blocked';
    const liveProcess = (terminal || parkedFinalization) && normalizedProcess
      ? { ...normalizedProcess, alive: false }
      : normalizedProcess;
    const requestedLive = explicitBoolean(
      item.liveSession ?? item.live_session ?? item.sessionAlive ?? item.session_alive,
    );
    const liveSession = terminal || parkedFinalization
      ? false
      : hasLiveProcess
        ? liveProcess.alive
        : requestedLive;
    const sessionId = item.sessionId ?? item.session_id ?? null;
    const project = item.project ?? item.projectName ?? item.project_name ?? null;
    const promptNumber = item.promptNumber ?? item.prompt_number ?? item.prompt ?? null;
    const finalState = item.finalState ?? item.final_state ?? item.terminalState ?? item.terminal_state;
    const terminalReason = item.terminalReason ?? item.terminal_reason;
    const terminalEvidence = item.terminalEvidence ?? item.terminal_evidence;

    const normalized = {
      ...item,
      renderKey: pipelineRenderKey(item),
      queueRowId,
      status,
      liveSession,
      liveProcess,
      sessionId: sessionId == null ? null : sessionId,
      project: project == null ? null : project,
      promptNumber: promptNumber == null ? null : promptNumber,
    };
    if (finalState !== undefined) normalized.finalState = finalState;
    if (terminalReason !== undefined) normalized.terminalReason = terminalReason;
    if (terminalEvidence !== undefined) normalized.terminalEvidence = terminalEvidence;
    if (item.report_status === undefined && item.reportStatus !== undefined) {
      normalized.report_status = item.reportStatus;
    }
    return normalized;
  }

  function mergeDefined(base, patch) {
    const merged = { ...(base || {}) };
    for (const [key, value] of Object.entries(patch || {})) {
      if (value !== undefined) merged[key] = value;
    }
    return merged;
  }

  function mergeCanonicalPipelineItems(previous, incoming) {
    const byKey = new Map();
    const order = [];
    for (const raw of [...(previous || []), ...(incoming || [])]) {
      const next = normalizePipelineItem(raw);
      const prior = byKey.get(next.renderKey);
      if (!prior) {
        order.push(next.renderKey);
        byKey.set(next.renderKey, next);
      } else {
        byKey.set(next.renderKey, normalizePipelineItem(mergeDefined(prior, raw)));
      }
    }
    return order.map((key) => byKey.get(key));
  }

  function normalizePipelineItems(items) {
    return mergeCanonicalPipelineItems([], Array.isArray(items) ? items : []);
  }

  function normalizePipelineTransition(payload, row) {
    const combined = mergeDefined(row || {}, payload || {});
    if (combined.queueRowId == null && combined.queue_row_id == null) {
      const transitionRowId = row?.id ?? (
        Number.isSafeInteger(Number(payload?.id)) && Number(payload.id) > 0
          ? Number(payload.id)
          : null
      );
      if (transitionRowId != null) combined.queueRowId = transitionRowId;
    }
    const item = normalizePipelineItem(combined);
    return {
      ...(payload || {}),
      queueRowId: item.queueRowId,
      renderKey: item.renderKey,
      status: item.status,
      liveSession: item.liveSession,
      liveProcess: item.liveProcess,
      sessionId: item.sessionId,
      project: item.project,
      promptNumber: item.promptNumber,
      ...(item.verdict !== undefined ? { verdict: item.verdict } : {}),
      ...(item.finalState !== undefined ? { finalState: item.finalState } : {}),
      ...(item.report_status !== undefined ? { report_status: item.report_status } : {}),
      ...(item.terminalReason !== undefined ? { terminalReason: item.terminalReason } : {}),
      ...(item.terminalEvidence !== undefined ? { terminalEvidence: item.terminalEvidence } : {}),
    };
  }

  root.OrbitPipelineItemContract = Object.freeze({
    PIPELINE_STATUS_CLASSIFICATIONS,
    RESOLUTION_EVIDENCE_KEYS,
    RESOLUTION_STAMPED_FIELDS,
    RUN_ACTIVITY_FALLBACK_FIELDS,
    RUN_COMPLETED_AT_LADDER,
    RUN_END_EVIDENCE_FIELDS,
    TERMINAL_PIPELINE_STATUSES,
    VERDICT_VISIBLE_STATUS,
    canonicalPipelineStatus,
    classifyPipelineStatus,
    hasActiveEvidenceReconciliation,
    columnNameFor,
    hasRecordedResolution,
    isTerminalPipelineStatus,
    mergeCanonicalPipelineItems,
    normalizeLiveProcess,
    normalizePipelineItem,
    normalizePipelineItems,
    normalizePipelineTransition,
    pipelineRenderKey,
    projectedStatusForVerdict,
    resolveRunActivityTime,
    resolveRunEndTime,
    runActivityTimeSql,
    runCompletedAtSql,
    timestampMs,
  });
}(typeof globalThis !== 'undefined' ? globalThis : window));
