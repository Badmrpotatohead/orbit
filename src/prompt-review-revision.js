import { createHash } from 'node:crypto';
import { stripLeadingAuditAttributionComment } from './audit-attribution.js';

export function promptContentHash(content) {
  if (content == null) return null;
  return createHash('sha1').update(String(content)).digest('hex').slice(0, 12);
}

export function parseStoredReviewPayload(reviewText) {
  if (!reviewText || typeof reviewText !== 'string') return null;
  try {
    const parsed = JSON.parse(reviewText.trim());
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function stripReviewAuditAttribution(content) {
  return stripLeadingAuditAttributionComment(content);
}

function preservePromptMetadataHeaders(originalContent, revisedContent) {
  const originalLines = String(originalContent || '').split(/\r?\n/);
  let revisedLines = String(revisedContent || '').split(/\r?\n/);
  const patterns = [
    { regex: /^\s*complexity\s*:/i },
    { regex: /^\s*depends_on\s*:/i },
    { regex: /^\s*model\s*:/i },
    { regex: /^\s*auto_approved\s*:/i },
  ];
  const originalHeaders = [];
  for (let i = 0; i < Math.min(10, originalLines.length); i += 1) {
    const line = originalLines[i];
    const pattern = patterns.find(candidate => candidate.regex.test(line));
    if (pattern) originalHeaders.push({ line, originalIndex: i });
  }
  revisedLines = revisedLines.filter(line => !patterns.some(pattern => pattern.regex.test(line)));
  originalHeaders.sort((a, b) => a.originalIndex - b.originalIndex);
  for (const header of originalHeaders) {
    revisedLines.splice(Math.min(header.originalIndex, revisedLines.length), 0, header.line);
  }
  return revisedLines.join('\n');
}

export function normalizeReviewerRewrite(originalContent, rewrittenContent) {
  const originalAudit = stripReviewAuditAttribution(originalContent);
  const originalBase = originalAudit.leadingComment ? originalAudit.content : String(originalContent || '');
  const originalLines = originalBase.split(/\r?\n/);
  let revisedLines = String(rewrittenContent || '').trim().split(/\r?\n/);
  revisedLines[0] = originalLines[0] || revisedLines[0] || '';
  if (originalLines[1] && originalLines[1].trim().startsWith('<!--')) revisedLines[1] = originalLines[1];
  const revised = preservePromptMetadataHeaders(originalBase, revisedLines.join('\n'));
  return originalAudit.leadingComment ? `${originalAudit.leadingComment}\n${revised}` : revised;
}

export function reviewCarryForwardDecision({ originalContent, revisedContent, reviewText } = {}) {
  const payload = parseStoredReviewPayload(reviewText);
  const sourceHash = promptContentHash(originalContent);
  const revisedHash = promptContentHash(revisedContent);
  const expectedSourceHash = payload?.reviewedContentHash || null;
  const expectedProposalHash = payload?.proposedContentHash || null;
  if (!expectedSourceHash || !expectedProposalHash) {
    return { carryForward: false, reason: 'review-proposal-hash-missing' };
  }
  if (expectedSourceHash !== sourceHash) {
    return { carryForward: false, reason: 'review-source-changed' };
  }
  if (expectedProposalHash !== revisedHash) {
    return { carryForward: false, reason: 'reviewer-proposal-mismatch' };
  }
  return { carryForward: true, sourceHash, revisedHash, proposalHash: expectedProposalHash };
}
