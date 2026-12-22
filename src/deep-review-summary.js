// ============================================================================
// Orbit — retained Deep Review outcome, as a pipeline item field
// ----------------------------------------------------------------------------
// #7586. A retained Deep Review keeps one durable session row per review
// (src/retained-review.js drives it; src/prompt-review-store.js persists it),
// but a pipeline card never carried its outcome: an operator could not tell
// from the board whether a prompt had already been changed by a review they
// ran and approved, and the card kept offering "Deep Review — new review" as
// though nothing had happened.
//
// This module is the single derivation of that outcome:
//   * src/queue-all-builder.js attaches `deepReview` to every item built from a
//     queue row, so a full dashboard reload rebuilds the chip from stored state
//     alone — the field is payload, never renderer memory;
//   * src/modules/pipeline.js only turns the resulting `state` into words.
//
// `state` is a total function of the stored row: every session state and
// disposition the store can write maps to exactly one of the four chip states,
// and the precedence in deepReviewChipState() is the only place that mapping
// exists. Counts are never inferred from the chip state: `appliedCount` is the
// length of the integration's own integratedFindingIds, so a chip can never
// disagree with the integration receipt it describes.
// ============================================================================

/**
 * The outcomes a card may say about a retained review. The renderer maps
 * each one to a label; nothing else may appear on a card.
 */
export const DEEP_REVIEW_CHIP_STATES = Object.freeze(['reviewing', 'awaiting_decision', 'applied', 'previous', 'kept', 'cancelled', 'failed']);

// The retained review store's exact state vocabulary, grouped by what the chip
// can say about it. See createDeepReviewStore() in src/prompt-review-store.js.
const OPEN_REVIEW_STATES = Object.freeze(['starting', 'reviewing', 'integrating']);
const DECIDING_REVIEW_STATES = Object.freeze(['awaiting_user_decision']);
const APPLIED_REVIEW_STATES = Object.freeze(['awaiting_prompt_approval']);
const ENDED_REVIEW_STATES = Object.freeze(['closing', 'closed']);

function parsedObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value) return {};
  try {
    const decoded = JSON.parse(value);
    return decoded && typeof decoded === 'object' && !Array.isArray(decoded) ? decoded : {};
  } catch { return {}; }
}

function idList(value) {
  return Array.isArray(value) ? value.filter(id => typeof id === 'string' && id) : [];
}

function precomputedCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Finding counts for one stored session.
 *
 * The queue/all worker computes these in SQL (json_array_length) so the hot
 * read never materializes review_json or integration_json — an integration
 * payload carries the whole revised prompt. The JSON fallback below serves
 * callers that already hold the parsed store row (and is what the tests
 * compare the SQL numbers against).
 */
export function deepReviewFindingCounts(session) {
  const review = parsedObject(session?.review_json ?? session?.review);
  const integration = parsedObject(session?.integration_json ?? session?.integration);
  const hasIntegration = Object.keys(integration).length > 0;
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const findingsTotal = precomputedCount(session?.findings_total ?? session?.findingsTotal) ?? findings.length;
  const appliedCount = precomputedCount(session?.applied_count ?? session?.appliedCount)
    ?? idList(integration.integratedFindingIds).length;
  const unresolvedCount = precomputedCount(session?.unresolved_count ?? session?.unresolvedCount)
    ?? (hasIntegration ? idList(integration.unresolvedFindingIds).length : Math.max(0, findingsTotal - appliedCount));
  return { findingsTotal, appliedCount, unresolvedCount };
}

/**
 * The single retained review → chip state mapping.
 *
 * Precedence, in order:
 *   1. A stored integration with incorporated findings is applied to its
 *      revision. A later content revision moves that receipt into history.
 *   2. An ended session without integration says whether the prompt was kept,
 *      the review was cancelled, or the review failed.
 *   3. `awaiting_user_decision` is `awaiting_decision`.
 *   4. `format_error` is failed, with correction still available in the panel.
 *   5. Every other retained state (starting, reviewing, integrating) is
 *      `reviewing` — retained, unfinished, and never applied.
 */
export function deepReviewChipState(session) {
  if (!session || typeof session !== 'object') return null;
  const state = String(session.state || '');
  const disposition = String(session.disposition || '');
  const { appliedCount } = deepReviewFindingCounts(session);
  const integrated = session.integration_json || session.integration;
  const integration = parsedObject(session.integration_json ?? session.integration);
  const accepted = APPLIED_REVIEW_STATES.includes(state)
    || (ENDED_REVIEW_STATES.includes(state) && (disposition === 'approved' || integrated || session.integration_revision != null));
  if (accepted && (appliedCount > 0 || integration.promptRevision != null || session.integration_revision != null)) {
    const latestRevision = Number(session.latest_revision);
    const appliedRevisionValue = integration.promptRevision ?? session.integration_revision;
    const appliedRevision = Number(appliedRevisionValue);
    return appliedRevisionValue != null && Number.isSafeInteger(latestRevision) && Number.isSafeInteger(appliedRevision)
      && latestRevision > appliedRevision ? 'previous' : 'applied';
  }
  if (ENDED_REVIEW_STATES.includes(state)) {
    if (disposition === 'keep_findings' || disposition === 'dismissed') return 'kept';
    if (disposition === 'failed' || disposition === 'interrupted') return 'failed';
    return 'cancelled';
  }
  if (DECIDING_REVIEW_STATES.includes(state)) return 'awaiting_decision';
  if (APPLIED_REVIEW_STATES.includes(state)) return 'awaiting_decision';
  if (state === 'format_error') return 'failed';
  // starting | reviewing | integrating, and any state a later change adds to
  // the store: retained and not finished.
  return 'reviewing';
}

/**
 * The compact per-item field. `null` means "this prompt has no retained review",
 * which is the only case in which no chip is drawn.
 *
 * `updatedAt` is the stored session's own last-change stamp (maintained by the
 * schema triggers in src/prompt-review-store.js). It is null for a session that
 * predates that column rather than being guessed from an unrelated row.
 */
export function deepReviewItemSummary(session) {
  if (!session || typeof session !== 'object') return null;
  const counts = deepReviewFindingCounts(session);
  return {
    state: deepReviewChipState(session),
    findingsTotal: counts.findingsTotal,
    appliedCount: counts.appliedCount,
    unresolvedCount: counts.unresolvedCount,
    model: session.model ?? null,
    updatedAt: session.updated_at ?? session.updatedAt ?? null,
  };
}

/** Every state the retained review store can write, for exhaustiveness tests. */
export const DEEP_REVIEW_SESSION_STATES = Object.freeze([
  ...OPEN_REVIEW_STATES, ...DECIDING_REVIEW_STATES, ...APPLIED_REVIEW_STATES, ...ENDED_REVIEW_STATES,
]);

/** Every disposition createDeepReviewStore.close() accepts. */
export const DEEP_REVIEW_DISPOSITIONS = Object.freeze([
  'approved', 'dismissed', 'cancelled', 'interrupted', 'superseded', 'keep_findings', 'failed',
]);
