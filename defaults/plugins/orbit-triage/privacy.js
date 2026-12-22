'use strict';

// These projections are the only outbound data paths. Never spread host rows.
function canPoll(token, connection = 'connected') {
  return typeof token === 'string' && !!token.trim() && connection === 'connected';
}

function allowedProjects(projects, allowed) {
  const slugs = new Set(allowed);
  return projects.filter(p => slugs.has(p.slug)).map(p => ({
    slug: p.slug, name: p.name || p.slug, publishMode: p.publishMode || 'commit-only',
  }));
}

function refusal(project, projects, allowed) {
  // Fixed messages deliberately do not echo a disallowed project's name.
  if (!allowed.includes(project)) return { reason: 'not_allowed', message: 'Project is not allowed on this install.' };
  if (!projects.some(p => p.slug === project)) return { reason: 'unknown_project', message: 'Project is not registered on this install.' };
  return null;
}

function redact(value, privateValues = []) {
  if (value == null) return null;
  let text = String(value);
  for (const secret of privateValues.filter(v => typeof v === 'string' && v.length > 0).sort((a, b) => b.length - a.length)) {
    text = text.split(secret).join('[redacted]');
  }
  return text
    .replace(/\bBearer\s+[^\s,;"'<>]+/gi, '[redacted]')
    .replace(/\b(?:tok_|sk-|ghp_|trgi_)[A-Za-z0-9_\-]+/g, '[redacted]')
    .replace(/\b[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/g, '[redacted]')
    .replace(/(["'`])(?:file:\/\/)?(?:[A-Za-z]:[\\/]|\\\\|\/)[^\r\n]*?\1/g, '[path]')
    .replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\r\n"'<>|]*/g, '[path]')
    .replace(/(?:file:\/\/)?\/(?:[^\s/"'<>]+\/)*[^\s"'<>),;]*/g, '[path]')
    .slice(0, 4000);
}

function pendingCount(rows) {
  return rows.filter(row => row && (['review', 'approval', 'confirmation'].includes(row.phase) ||
    ['pending_review', 'pending_approval', 'pending_confirmation', 'staged', 'staged-approved'].includes(row.status))).length;
}

function iso(value) {
  if (!value) return null;
  const raw = String(value).replace(' ', 'T');
  const date = new Date(/[zZ]$|[+-]\d\d:\d\d$/.test(raw) ? raw : raw + 'Z');
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function report(row, id, privateValues = []) {
  if (!row) return { found: false, orbitRowId: String(id) };
  const v2 = row.readbackVersion === 2;
  const result = { orbitRowId: String(row.id), promptNumber: row.promptNumber == null ? null : String(row.promptNumber),
    readbackVersion: v2 ? 2 : 1, status: row.status };
  for (const key of ['retryOfQueueId', 'replacedByQueueId', 'rootQueueRowId']) result[key] = v2 && row[key] != null ? String(row[key]) : null;
  if (v2 && row.headQueueId != null) result.headQueueId = String(row.headQueueId);
  for (const key of ['phase', 'verdict', 'deliveryStatus', 'implementationCompleteness', 'verificationStatus', 'commitHash', 'pushRef']) {
    result[key] = v2 ? row[key] ?? null : null;
  }
  for (const key of ['pushConfirmedAt', 'startedAt', 'completedAt']) result[key] = v2 ? iso(row[key]) : null;
  result.reportSummary = v2 ? redact(row.reportSummary, privateValues) : null;
  return result;
}

module.exports = { canPoll, allowedProjects, refusal, redact, pendingCount, iso, report };
