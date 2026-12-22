import '../../../../src/completion-verdict-reader.cjs';
import pipelineActionPolicy from '../../../../src/modules/pipeline-action-policy.cjs';

// #7646 — status IS the request for another decision. A row can only sit at
// status pending_approval/pending_review while its receipt is still
// authoritative when something re-parked it after approval (stable
// provisioning failure, operator Reset): approveQueueRow always moves a
// fresh approval straight to 'pending'/'waiting' in the same transaction, so
// this combination never means "already covered, nothing to do". Every other
// status keeps the receipt-authority guard unchanged — a genuinely approved
// 'pending'/'waiting' row must never grow a second Approve control.
function statusAwaitingApprovalDecision(entry) {
  const status = String(entry?.status ?? entry?.state ?? '').trim().toLowerCase();
  return status === 'pending_approval' || status === 'pending_review';
}

// Reuses the exact string the server already formatted
// (formatApprovalProvenance in dispatch-approval-authority.js); only the
// framing changes, never the underlying provenance facts.
export function historicalApprovalProvenanceText(provenance) {
  const text = String(provenance || '').trim();
  if (!text) return '';
  const historical = text.startsWith('Approved by ')
    ? `Previously approved by ${text.slice('Approved by '.length)}`
    : text.startsWith('Auto-approved')
      ? `Previously auto-approved${text.slice('Auto-approved'.length)}`
      : `Previously approved — ${text}`;
  return `${historical} — needs approval to retry`;
}

export function currentApprovalDecision(entry) {
  const eligibility = entry?.dispatchEligibility || null;
  const authoritativeApproved = eligibility?.eligible === true;
  const receiptProblem = eligibility?.eligible === false
    && String(eligibility?.reason || '').startsWith('approval_receipt_');
  const lifecycleRequiresApproval = pipelineActionPolicy
    .evaluatePipelineAction('approve', entry).allowed === true;
  const needsApprovalToRetry = authoritativeApproved && statusAwaitingApprovalDecision(entry);
  const approvable = (!authoritativeApproved || needsApprovalToRetry) && lifecycleRequiresApproval;
  const showApprovalProvenance = authoritativeApproved && Boolean(entry?.approvalProvenance);

  return Object.freeze({
    approvable,
    authoritativeApproved,
    needsApprovalToRetry,
    receiptProblem,
    showApprovalWarning: approvable,
    showApprovalControls: approvable,
    showApprovalProvenance,
    approvalProvenanceText: showApprovalProvenance
      ? (needsApprovalToRetry
        ? historicalApprovalProvenanceText(entry?.approvalProvenance)
        : String(entry?.approvalProvenance || ''))
      : '',
  });
}

export function currentlyApprovable(entry) {
  return currentApprovalDecision(entry).approvable;
}
