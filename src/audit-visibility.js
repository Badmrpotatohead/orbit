// Audit Center visibility and unread semantics.
//
// The sidebar badge represents the default Open drawer only. Opt-in history
// (resolved and unrequested audits) remains listable, but never creates unread
// pressure or notification-store entries.

export const DEFAULT_AUDIT_VISIBILITY = Object.freeze({
  showResolved: false,
  showUnrequested: false,
});

export function isDefaultAuditTriageRow(row) {
  return String(row?.status || 'new') === 'new'
    && String(row?.origin || '') === 'commissioned'
    && String(row?.disposition || 'pending') === 'pending';
}

export function isDefaultAuditUnreadRow(row) {
  return isDefaultAuditTriageRow(row) && Number(row?.seen || 0) === 0;
}

export function auditStartsSeen(row) {
  return !isDefaultAuditTriageRow(row);
}
