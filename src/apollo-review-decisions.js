// Durable, review-only operator decisions.  This deliberately knows nothing
// about queue approval or dispatch: callers may persist a review decision, but
// must use the separate approval authority to run a prompt.

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

export function stableReviewSignature(value) {
  const text = String(value || '');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `apollo-${(hash >>> 0).toString(36)}`;
}

export function parseApolloReview(reviewText) {
  const text = String(reviewText || '').trim();
  if (!text) return { findings: [], patches: [], rewrittenPrompt: null, raw: '' };
  try {
    const payload = JSON.parse(text);
    const record = asRecord(payload);
    return {
      findings: Array.isArray(record.findings) ? record.findings : [],
      patches: Array.isArray(record.patches) ? record.patches : [],
      rewrittenPrompt: typeof record.rewrittenPrompt === 'string'
        ? record.rewrittenPrompt
        : typeof record.legacyRewrittenPrompt === 'string' ? record.legacyRewrittenPrompt : null,
      raw: text,
    };
  } catch {
    return { findings: text ? [text] : [], patches: [], rewrittenPrompt: null, raw: text };
  }
}

export function findingIdentity(finding, index) {
  const record = typeof finding === 'string' ? { message: finding } : asRecord(finding);
  const explicit = record.id || record.findingId || record.finding_id;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const material = [
    index,
    record.section || record.affectedSection || record.affected_section || '',
    record.message || record.finding || record.summary || record.description || '',
    record.recommendation || record.recommendedAction || record.recommended_action || '',
    JSON.stringify(record.patches || record.patch || record.proposedRevision || record.proposed_revision || ''),
  ].join('\u0000');
  return `finding-${stableReviewSignature(material)}`;
}

export function normalizedApolloFindings(reviewText) {
  const parsed = parseApolloReview(reviewText);
  return parsed.findings.map((finding, index) => ({ id: findingIdentity(finding, index), finding }));
}

export function normalizeReviewDecisionPayload({ reviewText, decisions, previousState, savedAt = new Date().toISOString() } = {}) {
  const reviewId = stableReviewSignature(reviewText);
  const known = new Set(normalizedApolloFindings(reviewText).map(({ id }) => id));
  const prior = asRecord(previousState);
  const priorHistory = Array.isArray(prior.history) ? prior.history : [];
  const priorDecisions = Array.isArray(prior.decisions) ? prior.decisions : [];
  const history = prior.reviewId && prior.reviewId !== reviewId
    ? [...priorHistory, { reviewId: prior.reviewId, decisions: priorDecisions, supersededAt: savedAt }].slice(-10)
    : priorHistory.slice(-10);
  const next = (Array.isArray(decisions) ? decisions : [])
    .filter((decision) => decision && known.has(String(decision.findingId || '')))
    .map((decision) => ({
      findingId: String(decision.findingId),
      state: decision.state === 'accepted' ? 'accepted' : decision.state === 'rejected' ? 'rejected' : 'unresolved',
      rejectionReason: typeof decision.rejectionReason === 'string' ? decision.rejectionReason.slice(0, 500) : null,
      provenance: decision.override === true ? 'operator_override' : 'operator_review',
      decidedAt: savedAt,
    }));
  return { version: 1, reviewId, decisions: next, history, savedAt };
}

// A mobile tap is a single durable decision, not a staged replacement for the
// entire review. Merge it with the current server record so quick consecutive
// taps cannot erase an already saved finding.
export function mergeReviewDecision({ reviewText, decision, previousState, savedAt } = {}) {
  const prior = asRecord(previousState);
  const priorDecisions = Array.isArray(prior.decisions) ? prior.decisions : [];
  const findingId = String(asRecord(decision).findingId || '');
  const merged = new Map();
  for (const item of priorDecisions) {
    const record = asRecord(item);
    const id = String(record.findingId || '');
    if (!id || id === findingId) continue;
    merged.set(id, {
      findingId: id,
      state: record.state,
      rejectionReason: record.rejectionReason,
      override: record.provenance === 'operator_override',
    });
  }
  if (findingId) merged.set(findingId, decision);
  return normalizeReviewDecisionPayload({
    reviewText,
    decisions: [...merged.values()],
    previousState,
    savedAt,
  });
}

export function selectedReviewPatches(reviewText, candidatePatches) {
  const parsed = parseApolloReview(reviewText);
  const available = [
    ...parsed.patches,
    ...parsed.findings.flatMap((finding) => {
      const record = asRecord(finding);
      const raw = record.patches || record.patch || record.proposedRevision || record.proposed_revision;
      return Array.isArray(raw) ? raw : raw ? [raw] : [];
    }),
  ];
  const allowed = new Set(available.map((patch) => JSON.stringify(patch)));
  return (Array.isArray(candidatePatches) ? candidatePatches : [])
    .filter((patch) => allowed.has(JSON.stringify(patch)));
}
