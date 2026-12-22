import { isAuditPromptRequiringArtifact } from './queue-finalization.js';

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isAuditOutputPath(pathValue) {
  return /(^|[\\/])context[\\/]audits[\\/][^\\/]+\.md$/i.test(String(pathValue || ''));
}

export function isAuditBypassQueueRow(row) {
  if (!row) return false;
  const content = String(row.content || '');
  if (String(row.expected_outcome || '').trim() === 'none') return true;
  if (isAuditPromptRequiringArtifact(content)) return true;

  const outcomePaths = parseJsonArray(row.outcome_paths);
  if (String(row.expected_outcome || '').trim() === 'file_write' && outcomePaths.some(isAuditOutputPath)) {
    return /\baudit\b|\bdiagnostic\b|\bread-only\b/i.test(content);
  }
  return false;
}

export function isWriteCapableQueueRow(row) {
  if (!row) return false;
  return String(row.expected_outcome || 'commit').trim().toLowerCase() !== 'none';
}
