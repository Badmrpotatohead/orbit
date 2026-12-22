const AUDIT_ID_TOKEN = '[A-Za-z0-9][A-Za-z0-9-]*';
const AUDIT_ID_RE = new RegExp(`^${AUDIT_ID_TOKEN}$`);

// New queue content is ASCII-only. Accept historical forms so existing queued
// prompts remain readable and can be edited without duplicating attribution.
export const AUDIT_ATTRIBUTION_COMMENT_RE = new RegExp(
  `^<!--\\s*(?:from Audit #${AUDIT_ID_TOKEN}|(?:\\u2190|\\u00e2\\u2020\\u00a9)\\s+from Audit #${AUDIT_ID_TOKEN})\\s*-->$`,
);

export function formatAuditAttributionComment(auditId) {
  const normalizedId = String(auditId).trim();
  if (!AUDIT_ID_RE.test(normalizedId)) {
    throw new TypeError('Audit attribution ids must be ASCII numeric ids or slugs.');
  }
  return `<!-- from Audit #${normalizedId} -->`;
}

export function stripLeadingAuditAttributionComment(content) {
  const text = String(content ?? '');
  if (!text) return { content: text, leadingComment: null };
  const newlineIndex = text.indexOf('\n');
  const firstLine = newlineIndex >= 0 ? text.slice(0, newlineIndex).replace(/\r$/, '') : text;
  if (!AUDIT_ATTRIBUTION_COMMENT_RE.test(firstLine.trim())) {
    return { content: text, leadingComment: null };
  }
  return {
    content: newlineIndex >= 0 ? text.slice(newlineIndex + 1) : '',
    leadingComment: firstLine,
  };
}

export function prependAuditAttribution(content, auditId) {
  const text = String(content ?? '');
  return stripLeadingAuditAttributionComment(text).leadingComment
    ? text
    : `${formatAuditAttributionComment(auditId)}\n${text}`;
}

// Enqueued prompts keep the three routing lines first. Attribution is body metadata.
export function addAuditAttributionAfterHeader(content, auditId) {
  const lines = String(content ?? '').split(/\r?\n/);
  if (!AUDIT_ATTRIBUTION_COMMENT_RE.test((lines[3] || '').trim())) {
    lines.splice(3, 0, formatAuditAttributionComment(auditId));
  }
  return lines.join('\n');
}
