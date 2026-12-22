import { appendReviewWarnings, detectPromptReviewWarnings } from './queue-prelaunch-deferral.js';
import { normalizeReviewerRewrite, promptContentHash } from './prompt-review-revision.js';
import { sanitizeProxyErrorText } from './sivants-proxy-error.js';

// ── #4071 — Configurable review timeouts ─────────────────────────────────────
// These defaults match DEFAULT_REVIEW_TIMEOUTS in config.js. Call sites read
// getReviewTimeoutConfig(diskConfig) and pass the values in; these are the
// fallback for any caller that does not supply them.
//
// DeepSeek gets the first window; the review fallback gets the remaining
// overall budget when the primary review stalls or returns REVIEW_UNAVAILABLE.
const DEFAULT_REVIEW_DEEPSEEK_TIMEOUT_MS = 120_000;
const DEFAULT_REVIEW_OVERALL_TIMEOUT_MS = 150_000;

export function formatReviewFallbackAttribution(model) {
  const dispatchedModel = String(model || '').trim() || 'unknown';
  return `Reviewed on ${dispatchedModel} fallback after the primary review did not complete.`;
}

const PROMPT_REVIEW_MODES = new Set(['skip', 'auto', 'manual']);

// Single complexity-to-review-tier mapping shared by queue admission and every
// queue-card projection. Keeping this next to resolvePromptReviewPolicy prevents
// the UI from drifting from the policy that actually scheduled the review.
export function promptReviewTierForComplexity(complexity) {
  // #7615 — a local-tier prompt is never escalated to review: dispatch on a
  // local tier is chosen precisely so nothing paid runs. An unrecognized value
  // still defaults to the medium review tier.
  if (String(complexity || '').trim().toLowerCase() === 'local') return 'local';
  const tier = { high: 'high', low: 'low', ludicrous: 'ludicrous' }[complexity];
  return tier || 'medium';
}

const VERIFICATION_SECTION_PATTERN = /^(?:\s{0,3}#{1,6}\s+verification\s*:?\s*|[^\S\r\n]*verification[^\S\r\n]*:?[^\S\r\n]*\r?)$/im;
const FAILURE_CONDITIONS_SECTION_PATTERN = /^(?:\s{0,3}#{1,6}\s+failure\s+conditions\s*:?\s*|[^\S\r\n]*failure[^\S\r\n]+conditions[^\S\r\n]*:?[^\S\r\n]*\r?)$/im;

// This is intentionally a binary heading check. It never judges the quality,
// specificity, or coverage of either section.
export function lintPromptReviewStructure(promptContent) {
  const content = String(promptContent || '');
  const hasVerificationSection = VERIFICATION_SECTION_PATTERN.test(content);
  const hasFailureConditionsSection = FAILURE_CONDITIONS_SECTION_PATTERN.test(content);
  return {
    hasVerificationSection,
    hasFailureConditionsSection,
    missingFailureConditionsEscalated: !hasFailureConditionsSection,
  };
}

function applyPromptReviewStructuralLint(result, promptContent) {
  const structuralLint = lintPromptReviewStructure(promptContent);
  const linted = { ...result, structuralLint };
  // Demoted 2026-08-05: a missing FAILURE CONDITIONS heading is advisory and
  // must not outrank the actual review verdict — the override made every
  // ordinary prompt HIGH_RISK (188/188 in the 2026-08-04 gate batches),
  // reducing the verdict badge to zero signal. The lint now surfaces as a
  // visible finding; the flag keeps its name for existing display consumers.
  if (structuralLint.missingFailureConditionsEscalated) {
    linted.findings = [
      ...(Array.isArray(linted.findings) ? linted.findings : []),
      {
        severity: 'OPTIONAL',
        category: 'structure',
        message: 'Prompt has no FAILURE CONDITIONS section — reviewers could not check failure handling.',
        source: 'structural-lint',
      },
    ];
  }
  return linted;
}

// ── #4704 — Retry-review dispatch resolution ─────────────────────────────────
// A plain "Retry review" (isDeep !== true) runs the configured primary review,
// exactly like the initial automated review. Only an explicit Deep Review
// (isDeep === true) changes the primary dispatch; provider fallback remains
// owned by the review dispatcher rather than this retry route.
export function resolveRetryReviewDispatch(isDeep) {
  const deep = isDeep === true;
  return { isDeepReview: deep };
}

export function resolvePromptReviewPolicy({
  reviewCfg = {},
  tier = 'medium',
  needsApproval = true,
  securityFlag = false,
} = {}) {
  const requestedTier = String(tier || '').toLowerCase();
  // #7615 — the local tier never dispatches a prompt review. Escalating a
  // `complexity: local` prompt to a frontier reviewer would spend exactly what
  // the tier exists to avoid, so the tier is resolved before the mode lookup.
  if (requestedTier === 'local') {
    return {
      tier: 'local',
      mode: 'skip',
      status: needsApproval ? 'pending_approval' : 'pending',
      shouldRunReview: false,
      auditStatus: 'skipped_local_tier',
      auditText: 'Prompt review skipped: this prompt is tagged complexity: local and runs on the operator\'s local model server at $0.',
    };
  }
  const normalizedTier = ['low', 'medium', 'high', 'ludicrous'].includes(requestedTier)
    ? requestedTier
    : 'medium';
  const defaultMode = normalizedTier === 'low' ? 'skip' : normalizedTier === 'medium' ? 'auto' : 'manual';
  // Ludicrous has no defaulted stored mode of its own (additive, no migration):
  // an install that never saved a ludicrous value inherits whatever High is
  // configured to, not a fresh 'manual' default that ignores their High choice.
  const configuredMode = normalizedTier === 'ludicrous'
    ? (reviewCfg?.modes?.ludicrous ?? reviewCfg?.modes?.high)
    : reviewCfg?.modes?.[normalizedTier];
  const mode = PROMPT_REVIEW_MODES.has(configuredMode) ? configuredMode : defaultMode;
  if (securityFlag) {
    return {
      tier: normalizedTier,
      mode: 'manual',
      status: 'pending_approval',
      shouldRunReview: false,
      auditStatus: 'manual_security_required',
      auditText: 'Manual review required because a security flag was detected. Configuration cannot override this prompt.',
    };
  }
  if (reviewCfg?.enabled === false) {
    return {
      tier: normalizedTier,
      mode: 'skip',
      status: needsApproval ? 'pending_approval' : 'pending',
      shouldRunReview: false,
      auditStatus: 'skipped_by_global_config',
      auditText: 'Prompt review skipped by global configuration. The switch applies only to newly queued prompts.',
    };
  }
  if (mode === 'auto') {
    return {
      tier: normalizedTier,
      mode,
      status: 'pending_review',
      shouldRunReview: true,
      auditStatus: 'auto_review_scheduled',
      auditText: 'Automatic prompt review scheduled.',
    };
  }
  if (mode === 'manual') {
    return {
      tier: normalizedTier,
      mode,
      status: 'pending_approval',
      shouldRunReview: false,
      auditStatus: 'manual_config_required',
      auditText: 'Manual prompt review required by tier configuration.',
    };
  }
  return {
    tier: normalizedTier,
    mode: 'skip',
    status: needsApproval ? 'pending_approval' : 'pending',
    shouldRunReview: false,
    auditStatus: 'skipped_by_tier_config',
    auditText: 'Prompt review skipped by tier configuration.',
  };
}

export function recordPromptReviewAudit({
  promptId,
  policy,
  updatePromptReview,
  setReviewSkipped = null,
  log = () => {},
} = {}) {
  if (!promptId || !policy || typeof updatePromptReview !== 'function') return;
  try {
    updatePromptReview(promptId, policy.auditStatus, policy.auditText, { silent: true });
    if (policy.mode === 'skip' && typeof setReviewSkipped === 'function') setReviewSkipped(promptId);
  } catch (err) {
    log(`[review] failed to record review audit for prompt ${promptId}: ${err.message}`);
  }
}

export function resolveFreshPromptEditReviewPlan({
  content,
  reviewCfg,
  parseComplexity,
  shouldEscalateLowPromptReview,
} = {}) {
  const complexity = (typeof parseComplexity === 'function' ? parseComplexity(content) : null) || 'medium';
  const tier = promptReviewTierForComplexity(complexity);
  const lowPromptEscalated = tier === 'low'
    && typeof shouldEscalateLowPromptReview === 'function'
    && shouldEscalateLowPromptReview(content);
  const policy = resolvePromptReviewPolicy({
    reviewCfg,
    tier,
    needsApproval: true,
    securityFlag: lowPromptEscalated,
  });
  return { complexity, tier, lowPromptEscalated, policy: { ...policy, shouldRunReview: false }, reviewCfg };
}

export function scheduleFreshPromptEditReview() {
  // Compatibility entry point for older callers. Editing never purchases a turn.
  return false;
}

function promptReviewUnavailable(model, reason) {
  return {
    verdict: 'REVIEW_UNAVAILABLE',
    fullText: `Review unavailable: ${reason || 'verify manually before approving.'}`,
    model,
    skipReason: reason || 'verify manually before approving.',
  };
}

export async function performQueuedPromptReview({
  promptId,
  promptContent,
  project,
  promptNumber = null,
  reviewCfg,
  allowedStatuses = ['pending_review'],
  lowPromptEscalated = false,
  lowPromptEscalationNote = '',
  shippedWorkWarning = '',
  callGeminiReview,
  callReviewFallback = null,         // #4071: review fallback fn; null = no fallback
  queueUpdateStatus,
  updatePromptReview,
  broadcastDeployEvent,
  getQueueEntry = null,
  resolvePostReviewPlacement = null,
  log = () => {},
  reviewDeepseekTimeoutMs = DEFAULT_REVIEW_DEEPSEEK_TIMEOUT_MS,  // #4071
  reviewOverallTimeoutMs = DEFAULT_REVIEW_OVERALL_TIMEOUT_MS,    // #4071
  timeoutMs = null,                  // deprecated; overrides reviewOverallTimeoutMs if set
  isDeepReview = false,
  retryInvocationId = null,
}) {
  const effectiveOverallMs = timeoutMs != null ? timeoutMs : reviewOverallTimeoutMs;
  const reviewSessionId = project && promptId != null ? `${project}--q${promptId}` : null;

  const placeAfterReview = () => {
    if (typeof resolvePostReviewPlacement === 'function') {
      const placement = resolvePostReviewPlacement({
        promptId,
        project,
        intendedStatus: 'pending_approval',
      });
      if (placement?.handled === true) return placement;
    }
    queueUpdateStatus(promptId, 'pending_approval');
    return { handled: true, status: 'pending_approval' };
  };

  const shouldApplyReview = () => {
    if (typeof getQueueEntry !== 'function') return true;
    const allowedStatusSet = new Set(
      (Array.isArray(allowedStatuses) && allowedStatuses.length ? allowedStatuses : ['pending_review'])
        .map(status => String(status || '').trim())
        .filter(Boolean),
    );
    const current = getQueueEntry(promptId);
    if (!current) {
      log(`[review] Prompt ${promptId} no longer exists; skipping review result`);
      return false;
    }
    if (!allowedStatusSet.has(current.status)) {
      log(`[review] Prompt ${promptId} is ${current.status}; skipping stale review result`);
      return false;
    }
    if (typeof current.content === 'string' && current.content !== promptContent) {
      log(`[review] Prompt ${promptId} changed during review; keeping the receipt on its original revision`);
      return false;
    }
    return true;
  };

  // ── Shared helpers for applying review outcomes ──────────────────────────

  function applySuccess(result) {
    if (['queued', 'already-running'].includes(result?.reviewState)) {
      return { ok: false, skipped: true, reason: result.reviewState };
    }
    result = applyPromptReviewStructuralLint(result, promptContent);
    const queueWarnings = detectPromptReviewWarnings(promptContent);
    let reviewText;
    if (result.findings != null || result.verdict === 'REVIEW_UNAVAILABLE') {
      // #4078 — fused JSON: store structured payload so UI renders single-card with diff
      const payload = {
        verdict: result.verdict,
        fullText: result.fullText || null,
        skipReason: result.skipReason || null,
        reasonCode: result.reasonCode || null,
        httpStatus: result.httpStatus ?? null,
        provider: result.provider || null,
        callType: result.callType || null,
        contentType: result.contentType || null,
        correlationIds: result.correlationIds || null,
        executionPhase: result.executionPhase || null,
        retryable: result.retryable === true,
        idempotencyConflict: result.idempotencyConflict === true,
        idempotentRetry: result.idempotentRetry === true,
        providerCode: result.providerCode || null,
        providerMessage: result.providerMessage || null,
        includedReviewSpent: result.includedReviewSpent ?? null,
        recoveryAction: result.recoveryAction || null,
        reviewState: result.reviewState || null,
        findings: result.findings || [],
        patches: Array.isArray(result.patches) ? result.patches : [],
        rubricChecks: result.rubricChecks || null,
        structuralLint: result.structuralLint,
        patchApplication: result.patchApplication || null,
        legacyRewrittenPrompt: result.rewrittenPrompt || null,
        reviewAttribution: result.reviewAttribution || null,
        recovery: result.recovery || null,
        reviewedContentHash: promptContentHash(promptContent),
        proposedContentHash: result.patchApplication?.ok
          ? promptContentHash(result.patchApplication.content)
          : result.rewrittenPrompt
            ? promptContentHash(normalizeReviewerRewrite(promptContent, result.rewrittenPrompt))
            : null,
        escalationNote: lowPromptEscalated ? lowPromptEscalationNote : null,
        shippedWorkWarning: shippedWorkWarning || null,
      };
      // READY is no longer excluded. A READY review still files OPTIONAL
      // findings, and those are exactly the ones whose improvements have no
      // exact quotable anchor — roughly half of them fail to place as patches.
      // Dropping the rewrite on READY is what left them with nothing the
      // operator could actually apply.
      if (result.rewrittenPrompt) {
        payload.rewrittenPrompt = result.rewrittenPrompt;
      }
      reviewText = appendReviewWarnings(JSON.stringify(payload), queueWarnings);
    } else {
      // legacy plain-text review path
      reviewText = lowPromptEscalated
        ? `${lowPromptEscalationNote}\n\n${result.fullText}`
        : result.fullText;
      if (shippedWorkWarning) reviewText = `${shippedWorkWarning}\n${reviewText}`;
      reviewText = appendReviewWarnings(reviewText, queueWarnings);
    }
    if (!shouldApplyReview()) return { ok: false, skipped: true, reason: 'status_changed' };
    updatePromptReview(promptId, result.verdict, reviewText, { silent: true });
    const placement = placeAfterReview();
    if (broadcastDeployEvent) {
      broadcastDeployEvent({ type: 'queue-updated', project });
      if (placement.status === 'pending_approval') {
        broadcastDeployEvent({ type: 'queue:approval', project, id: promptId, promptNumber: promptNumber || null });
      }
    }
    return { ok: true, verdict: result.verdict, reviewText, placement };
  }

  function applyUnavailable(error, isTimeout = false) {
    const typed = error && typeof error === 'object' ? error : {};
    const errMsg = sanitizeProxyErrorText(typed.message || error)
      || 'The review service could not complete this request.';
    const retryable = typed.retryable === true || isTimeout;
    const innerText = lowPromptEscalated
      ? `${lowPromptEscalationNote}\n\nReview unavailable: ${errMsg}`
      : `Review unavailable: ${errMsg}`;
    const baseText = isTimeout
      ? 'Review service temporarily unavailable. Your prompt is safe. Retry the review.'
      : innerText;
    const finalText = shippedWorkWarning ? `${shippedWorkWarning}\n${baseText}` : baseText;
    const applied = applySuccess({
      verdict: 'REVIEW_UNAVAILABLE',
      fullText: typed.reasonCode ? typed.message : finalText,
      skipReason: errMsg,
      reasonCode: typed.reasonCode || (isTimeout ? 'REVIEW_PROXY_TIMEOUT' : 'REVIEW_OUTCOME_UNKNOWN'),
      httpStatus: typed.httpStatus ?? null,
      provider: typed.provider || null,
      model: typed.model || null,
      callType: typed.callType || null,
      contentType: typed.contentType || null,
      correlationIds: typed.correlationIds || null,
      executionPhase: typed.executionPhase || (isTimeout ? 'dispatched_outcome_unknown' : null),
      retryable,
      idempotencyConflict: typed.idempotencyConflict === true,
      providerCode: typed.providerCode || null,
      providerMessage: typed.providerMessage || null,
      recoveryAction: retryable ? 'retry' : 'reconcile',
      reviewState: 'blocked',
      includedReviewSpent: retryable ? null : true,
    });
    return { ...applied, ok: false, error: errMsg };
  }

  // ── DeepSeek primary + review fallback path (#4071) ──────────────────────
  if (callReviewFallback && isDeepReview) {
    const overallDeadline = Date.now() + effectiveOverallMs;

    // Phase 1: Race DS call against reviewDeepseekTimeoutMs window
    let dsTimeoutId = null;
    let dsResult = null;
    let dsStalled = false;
    const dsAbortController = typeof AbortController !== 'undefined' ? new AbortController() : null;

    const dsPromise = callGeminiReview(promptContent, reviewCfg, {
      timeoutMs: reviewDeepseekTimeoutMs,
      signal: dsAbortController?.signal || null,
      project,
      sessionId: reviewSessionId,
      isDeepReview,
    });
    // Suppress unhandled rejection if the race abandons a stalled DS request
    dsPromise.catch(() => {});

    try {
      dsResult = await Promise.race([
        dsPromise,
        new Promise((_, reject) => {
          dsTimeoutId = setTimeout(
            () => reject(Object.assign(new Error('ds stalled'), { dsStall: true })),
            reviewDeepseekTimeoutMs,
          );
        }),
      ]);
    } catch (_err) {
      dsStalled = true;
      dsAbortController?.abort();
      log(`[review] Primary review stalled after ${reviewDeepseekTimeoutMs}ms for prompt ${promptId} — trying review fallback`);
    } finally {
      clearTimeout(dsTimeoutId);
    }

    const dsUnavailable = !dsStalled && dsResult && dsResult.verdict === 'REVIEW_UNAVAILABLE';

    if (dsStalled || dsUnavailable) {
      if (dsUnavailable) {
        log(`[review] Primary review unavailable for prompt ${promptId} — trying review fallback`);
      }

      // Phase 2: Retry once with the review fallback and remaining time budget
      const remainingMs = Math.max(0, overallDeadline - Date.now());

      if (remainingMs > 1000) {
        let fallbackTimeoutId = null;
        let fallbackResult = null;
        let fallbackFailed = false;

        const fallbackPromise = callReviewFallback(promptContent, reviewSessionId, { project });
        fallbackPromise.catch(() => {});

        try {
          fallbackResult = await Promise.race([
            fallbackPromise,
            new Promise((_, reject) => {
              fallbackTimeoutId = setTimeout(() => reject(new Error('review fallback timeout')), remainingMs);
            }),
          ]);
        } catch (err) {
          fallbackFailed = true;
          log(`[review] Review fallback failed for prompt ${promptId}: ${err.message}`);
        } finally {
          clearTimeout(fallbackTimeoutId);
        }

        if (!fallbackFailed && fallbackResult && fallbackResult.verdict !== 'REVIEW_UNAVAILABLE') {
          log(`[review] Review fallback succeeded for prompt ${promptId} — verdict: ${fallbackResult.verdict}`);
          return applySuccess({
            ...fallbackResult,
            reviewAttribution: fallbackResult.reviewAttribution
              || formatReviewFallbackAttribution(fallbackResult.model),
          });
        }
        log(`[review] Review fallback also unavailable for prompt ${promptId} — marking for manual approval`);
      } else {
        log(`[review] No time remaining for review fallback for prompt ${promptId} — marking for manual approval`);
      }

      // Both primary and fallback reviews failed → manual approval
      return applyUnavailable('verify manually before approving.');
    }

    // DS succeeded
    return applySuccess(dsResult);
  }

  // ── Original single-model path (non-DS or no fallback configured) ────────
  let timeoutId = null;
  try {
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('review timeout')), effectiveOverallMs);
    });
    const reviewResult = await Promise.race([
      callGeminiReview(promptContent, reviewCfg, {
        project,
        sessionId: reviewSessionId,
        ...(retryInvocationId ? { retryInvocationId } : {}),
        isDeepReview,
        // Non-deep reviews must inherit the full overall budget: omitting
        // timeoutMs here fell through to callGeminiReview's 30_000ms default,
        // which aborted every slow-model (gpt-5.6-luna high) review at 30s
        // regardless of the configured reviewTimeouts.
        timeoutMs: isDeepReview ? reviewDeepseekTimeoutMs : effectiveOverallMs,
      }),
      timeoutPromise,
    ]);

    const result = reviewResult || promptReviewUnavailable(null, 'verify manually before approving.');
    return applySuccess(result);
  } catch (err) {
    const timedOut = err?.message === 'review timeout';
    log(`[review] Review failed for prompt ${promptId}: reasonCode=${err?.reasonCode || (timedOut ? 'REVIEW_PROXY_TIMEOUT' : 'REVIEW_OUTCOME_UNKNOWN')} retryable=${err?.retryable === true || timedOut} — marking unavailable`);
    return applyUnavailable(err, timedOut);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export function scheduleQueuedPromptReview(options) {
  setImmediate(() => {
    void performQueuedPromptReview(options);
  });
}
