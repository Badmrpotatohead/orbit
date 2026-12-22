function isReviewFlagSet(value) {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/**
 * Preserve the server's queue projection contract for every mobile surface.
 * Placement is intentionally copied from `section`; it is never derived from
 * status on the client.
 */
export function mapServerEntry(item) {
  const rawNeedsInput = item.needsInput ?? item.needs_input;
  const rawMetadata = item.metadata;
  const metadata = rawMetadata && typeof rawMetadata === 'object' && !Array.isArray(rawMetadata)
    ? rawMetadata
    : typeof rawMetadata === 'string'
      ? (() => { try { const parsed = JSON.parse(rawMetadata); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null; } catch { return null; } })()
      : null;
  return {
    id: String(item.id ?? ''),
    project: String(item.project ?? item.projectName ?? ''),
    prompt: String(item.content ?? item.prompt ?? ''),
    contentOmitted: item.contentOmitted === true || item.content_omitted === true,
    status: String(item.status ?? ''),
    section: String(item.section ?? ''),
    dispatchEligibility: item.dispatchEligibility ?? item.dispatch_eligibility ?? null,
    approvalProvenance: item.approvalProvenance ?? item.approval_provenance ?? null,
    approvalReconciliation: item.approvalReconciliation ?? item.approval_reconciliation ?? null,
    queueDisplay: item.queueDisplay ?? item.queue_display ?? null,
    title: item.description ?? item.title,
    number: item.promptNumber ?? item.number,
    sessionId: item.sessionId ?? item.session_id ?? item.activeSessionId,
    promptNumber: item.promptNumber ?? item.number,
    queueRowId: item.queueRowId ?? item.queue_row_id ?? item.id,
    description: item.description ?? item.title,
    slug: item.slug ?? item.project,
    complexity: item.complexity,
    model: item.model,
    needsInput: typeof rawNeedsInput === 'boolean'
      ? rawNeedsInput
      : typeof rawNeedsInput === 'number'
        ? rawNeedsInput !== 0
        : typeof rawNeedsInput === 'string'
          ? rawNeedsInput.toLowerCase() === 'true'
          : undefined,
    created: item.time ?? item.created,
    updated: item.updatedAt ?? item.updated_at ?? item.updated,
    startedAt: item.startedAt ?? item.started_at,
    completedAt: item.completedAt ?? item.completed_at ?? item.time,
    sourceNode: item.sourceNode ?? item.source_node ?? null,
    notes: item.notes ?? item.summary ?? item.displaySummary,
    reportIntegrity: item.reportIntegrity ?? item.report_integrity ?? null,
    commitDisplay: item.commitDisplay ?? item.commit_display ?? null,
    terminalReason: item.terminalReason ?? item.terminal_reason ?? null,
    retryFailureClass: item.retryFailureClass ?? item.retry_failure_class ?? null,
    verdictCorrection: item.verdictCorrection ?? item.verdict_correction ?? null,
    isFallback: item.isFallback === true || item.is_fallback === true || item.is_fallback === 1,
    fallbackFrom: item.fallbackFrom ?? item.fallback_from ?? null,
    fallbackAttempt: Number(item.fallbackAttempt ?? item.fallback_attempt ?? 0),
    authoritativePromptNumber: item.authoritativePromptNumber ?? item.authoritative_prompt_number ?? null,
    retryRecovery: item.retryRecovery ?? item.retry_recovery ?? null,
    retryLineage: item.retryLineage ?? item.retry_lineage ?? metadata?.retryLineage ?? null,
    retrySuperseded: item.retrySuperseded ?? item.retry_superseded ?? metadata?.retrySuperseded ?? null,
    reviewVerdict: item.reviewVerdict ?? item.review_verdict ?? null,
    reviewText: item.reviewText ?? item.review_text ?? null,
    reviewAck: isReviewFlagSet(item.reviewAck ?? item.review_ack),
    reviewSkipped: isReviewFlagSet(item.reviewSkipped ?? item.review_skipped),
    requiresReviewAck: isReviewFlagSet(item.requiresReviewAck ?? item.requires_review_ack),
    reviewReconcileOriginal: item.reviewReconcileOriginal ?? item.review_reconcile_original ?? null,
    pipelineOutcome: item.pipelineOutcome ?? null,
    metadata: rawMetadata ?? null,
  };
}
