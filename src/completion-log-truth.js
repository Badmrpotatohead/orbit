import { canonicalVerdictResultFromRow } from './local-commit-verdict.js';
import { canonicalCompletionEvidenceFromRow } from './canonical-completion-resolver.js';
import { completionVerdictForRow } from './completion-verdict-authority.js';

export const UNVERIFIED_COMPLETION_LOG_STATUS = '❓ Unverified';

// Both completion-log writers identify the work by its run commit. The
// integration commit is a fallback when no task commit is available.
export function completionLogCommitFromVerdict(verdict) {
  return verdict?.evidence?.runCommit || verdict?.evidence?.integratedCommit || null;
}

function normalizedCanonicalEvidence(row, canonicalEvidence) {
  if (canonicalEvidence && typeof canonicalEvidence === 'object') return canonicalEvidence;
  return canonicalCompletionEvidenceFromRow(row || {}) || canonicalVerdictResultFromRow(row || {});
}

/**
 * Completion-log status is a projection of persisted canonical evidence. The
 * caller's status is retained only as narrative; it never authorizes Shipped.
 */
export function deriveCompletionLogWriteVerdict({
  queueRowId = null,
  row = null,
  canonicalEvidence = null,
  agentStatus = null,
} = {}) {
  const reportedStatus = String(agentStatus || '').trim() || null;
  if (!Number.isFinite(Number(queueRowId)) || Number(queueRowId) <= 0) {
    return {
      status: 'partial',
      statusLine: UNVERIFIED_COMPLETION_LOG_STATUS,
      finalState: 'COMPLETED_UNVERIFIED',
      reason: 'outside-orbit-unverified',
      reportedStatus,
      canonicalEvidence: null,
    };
  }

  const canonical = normalizedCanonicalEvidence(row, canonicalEvidence);
  const settled = completionVerdictForRow(row || {});
  const settledCommit = completionLogCommitFromVerdict(settled);
  const settledShipped = settled?.verdict === 'shipped'
    && settled?.evidence?.verifiedRemoteIntegration === true
    && Boolean(settledCommit);
  const terminalState = String(canonical?.terminalState || canonical?.finalState || '').trim().toUpperCase();
  const publishState = String(canonical?.publishState || '').trim().toUpperCase();
  const commit = canonical?.commitEvidence || {};
  const shipped = terminalState === 'SHIPPED'
    && publishState === 'PUSHED'
    && commit.attributed === true
    && commit.reachable === true
    && Boolean(String(commit.hash || '').trim());

  if (settled?.evidence?.verifiedRemoteIntegration === true
      && ['partial', 'failed'].includes(settled.verdict)) {
    return {
      status: settled.verdict,
      statusLine: settled.verdict === 'partial' ? '⚠️ Partial' : '❌ Failed',
      finalState: settled.verdict.toUpperCase(),
      reason: 'settled-row-agent-verdict',
      commitHash: settledCommit,
      reportedStatus,
      canonicalEvidence: canonical,
      settledVerdict: settled,
    };
  }

  if (settledShipped || shipped) {
    return {
      status: 'completed',
      statusLine: '✅ Shipped',
      finalState: 'SHIPPED',
      reason: settledShipped ? 'settled-row-published' : 'canonical-resolver-pushed',
      commitHash: settledShipped ? settledCommit : commit.hash,
      reportedStatus,
      canonicalEvidence: canonical,
      settledVerdict: settled,
    };
  }

  if (terminalState === 'FAILED') {
    return {
      status: 'failed',
      statusLine: '❌ Failed',
      finalState: 'FAILED',
      reason: 'canonical-resolver-failed',
      reportedStatus,
      canonicalEvidence: canonical,
    };
  }

  const committedLocally = publishState === 'COMMITTED_NOT_PUSHED';
  return {
    status: 'partial',
    statusLine: committedLocally ? '⚠️ Committed Locally' : '⚠️ Partial',
    finalState: committedLocally ? 'COMMITTED_LOCAL_UNPUSHED' : (terminalState || 'CANONICAL_VERDICT_UNAVAILABLE'),
    reason: committedLocally ? 'canonical-resolver-not-pushed' : 'canonical-resolver-not-shipped',
    reportedStatus,
    canonicalEvidence: canonical || null,
  };
}

/** Enforce canonical authority for preformatted blocks at the byte append gate. */
export function enforceCompletionLogWriteStatus(entry, authority = {}) {
  const text = String(entry || '');
  if (!/^\*\*Status:\*\*\s*.*(?:✅|shipped)/im.test(text)) return text;
  const embeddedQueueRowId = Number(text.match(/^\*\*Queue Row ID:\*\*\s*q?(\d+)\b/im)?.[1]) || null;
  const verdict = deriveCompletionLogWriteVerdict({
    queueRowId: authority.queueRowId || embeddedQueueRowId,
    row: authority.row || null,
    canonicalEvidence: authority.canonicalEvidence || null,
    agentStatus: text.match(/^\*\*Status:\*\*\s*([^\r\n]+)/im)?.[1] || null,
  });
  if (verdict.status === 'completed') return text;
  const reported = text.match(/^\*\*Status:\*\*\s*([^\r\n]+)/im)?.[1]?.trim() || 'Shipped';
  let next = text.replace(/^\*\*Status:\*\*\s*[^\r\n]+/im, `**Status:** ${verdict.statusLine}`);
  const disclosure = verdict.reason === 'outside-orbit-unverified'
    ? `Outside Orbit; canonical status unverified. Agent reported: ${reported}.`
    : `Canonical resolver did not verify Shipped (${verdict.reason}). Agent reported: ${reported}.`;
  if (/^\*\*Notes:\*\*/im.test(next)) {
    next = next.replace(/^(\*\*Notes:\*\*\s*)/im, `$1${disclosure} `);
  } else {
    next = `${next.trimEnd()}\n**Notes:** ${disclosure}\n`;
  }
  return next;
}
