import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { normalizeCompletionReport, parseCompletionReportText } from './completion-report-ingestion.js';

export const UNVERIFIED_RESULT_FILE_MESSAGE = 'The saved agent report could not be verified for this run';

const MAX_RESULT_FILE_BYTES = 4 * 1024 * 1024;
const FUTURE_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
const START_TIMESTAMP_TOLERANCE_MS = 5 * 60 * 1000;
const NO_COMMIT_OUTCOMES = new Set(['none', 'deploy', 'db_change', 'file_write']);

function pathKey(value) {
  return resolve(String(value || '')).replace(/\\/g, '/').toLowerCase();
}

function promptKey(value) {
  return String(value ?? '').replace(/^#/, '').trim().toLowerCase();
}

function parseDbTime(value) {
  if (value == null || value === '') return NaN;
  const raw = String(value).trim();
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;
  return Date.parse(`${raw.replace(' ', 'T')}Z`);
}

function parseMetadata(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row?.metadata || '{}') || {}; } catch { return {}; }
}

function identityValues(...values) {
  return [...new Set(values.flat().map(value => String(value || '').trim()).filter(Boolean))];
}

function hashMatches(left, right) {
  const a = String(left || '').trim().toLowerCase();
  const b = String(right || '').trim().toLowerCase();
  return !!a && !!b && (a === b || a.startsWith(b) || b.startsWith(a));
}

function reject(code, detail = null) {
  return { ok: false, code, message: UNVERIFIED_RESULT_FILE_MESSAGE, detail };
}

export function normalizeRecoveredReportStatus(value) {
  const raw = String(value || '').replace(/^[✅⚠️❌\s]+/u, '').trim();
  const lower = raw.toLowerCase();
  if (!raw || /\[/.test(raw) || (/ship|complete/.test(lower) && /partial/.test(lower) && /fail/.test(lower))) return null;
  if (/^fail(?:ed|ure)?\b/.test(lower)) return { reportedStatus: 'Failed', verdict: 'failed' };
  if (/^partial\b/.test(lower)) return { reportedStatus: 'Partial', verdict: 'partial' };
  if (/^(?:shipped|completed|complete|done|success)\b/.test(lower)) return { reportedStatus: raw, verdict: 'shipped' };
  return null;
}

export async function loadValidatedCompletionResultFile({
  row,
  projectRoot,
  resultFilePath = null,
  runIdentity = null,
  now = () => new Date(),
} = {}) {
  const queueRowId = Number(row?.id);
  if (!Number.isInteger(queueRowId) || queueRowId <= 0 || !row?.project || !projectRoot) {
    return reject('missing-row-attribution');
  }
  const runsDir = resolve(projectRoot, '.orbit', 'runs');
  const expectedPath = join(runsDir, `${queueRowId}.result.json`);
  const candidatePath = resultFilePath == null ? expectedPath : String(resultFilePath);
  if (!isAbsolute(candidatePath) || pathKey(candidatePath) !== pathKey(expectedPath)) {
    return reject('result-path-mismatch');
  }
  const relativePath = relative(runsDir, candidatePath);
  if (!relativePath || relativePath.startsWith('..') || isAbsolute(relativePath) || dirname(relativePath) !== '.') {
    return reject('result-path-outside-run-directory');
  }

  let before;
  let raw;
  let actualPath;
  try {
    [before, raw, actualPath] = await Promise.all([
      stat(candidatePath),
      readFile(candidatePath, 'utf8'),
      realpath(candidatePath),
    ]);
  } catch {
    return reject('result-file-unreadable');
  }
  let realRunsDir;
  try { realRunsDir = await realpath(runsDir); } catch { return reject('run-directory-unreadable'); }
  if (pathKey(dirname(actualPath)) !== pathKey(realRunsDir) || pathKey(actualPath) !== pathKey(join(realRunsDir, `${queueRowId}.result.json`))) {
    return reject('result-symlink-outside-run-directory');
  }
  if (!before.isFile() || before.size <= 1 || before.size > MAX_RESULT_FILE_BYTES || raw.length === 0 || !raw.trimEnd().endsWith('}')) {
    return reject('result-file-incomplete');
  }
  let after;
  try { after = await stat(candidatePath); } catch { return reject('result-file-changed-during-read'); }
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) return reject('result-file-changed-during-read');

  let result;
  try { result = JSON.parse(raw); } catch { return reject('result-file-malformed'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) return reject('result-file-malformed');
  if (String(result.queueRowId ?? result.queue_row_id ?? '').trim() !== String(queueRowId)) return reject('queue-row-mismatch');
  const expectedProject = String(row.project).trim().toLowerCase();
  const resultProject = String(result.project ?? result.projectSlug ?? '').trim().toLowerCase();
  if (resultProject && resultProject !== expectedProject) return reject('project-mismatch');

  const expectedPrompt = promptKey(row.authoritative_prompt_number || row.prompt_number);
  const resultPrompt = promptKey(result.promptNumber ?? result.prompt_number);
  if (!expectedPrompt || !resultPrompt || expectedPrompt !== resultPrompt) return reject('prompt-mismatch');

  const metadata = parseMetadata(row);
  const expectedRunIds = identityValues(
    runIdentity?.runId,
    runIdentity?.launchAttemptId,
    row.launch_attempt_id,
    metadata.runId,
    metadata.launchAttemptId,
  );
  const resultRunIds = identityValues(result.runId, result.run_id, result.launchAttemptId, result.launch_attempt_id);
  const expectedSessionIds = identityValues(runIdentity?.sessionId, metadata.sessionId, metadata.session_id);
  const resultSessionIds = identityValues(result.sessionId, result.session_id);
  if (expectedRunIds.length && resultRunIds.length && !expectedRunIds.some(value => resultRunIds.includes(value))) {
    return reject('run-id-mismatch');
  }
  if (expectedSessionIds.length && resultSessionIds.length && !expectedSessionIds.some(value => resultSessionIds.includes(value))) {
    return reject('session-id-mismatch');
  }

  const timestampMs = parseDbTime(result.timestamp);
  const nowValue = typeof now === 'function' ? now() : now;
  const nowMs = nowValue instanceof Date ? nowValue.getTime() : new Date(nowValue).getTime();
  const startedMs = parseDbTime(row.started_at);
  if (!Number.isFinite(timestampMs) || !Number.isFinite(nowMs)
    || timestampMs > nowMs + FUTURE_TIMESTAMP_TOLERANCE_MS
    || (Number.isFinite(startedMs) && timestampMs < startedMs - START_TIMESTAMP_TOLERANCE_MS)) {
    return reject('implausible-timestamp');
  }

  let report = null;
  if (typeof result.completionReport === 'string' || typeof result.completion_report === 'string') {
    report = parseCompletionReportText(result.completionReport ?? result.completion_report);
  }
  if (!report && result.agentSummary && typeof result.agentSummary === 'object') {
    report = normalizeCompletionReport(result.agentSummary);
  }
  if (!report) report = normalizeCompletionReport(result.report);
  const normalizedStatus = normalizeRecoveredReportStatus(report?.status);
  if (!report || !normalizedStatus) return reject('missing-terminal-report');

  const evidenceCommits = identityValues(
    row.commit_verified_hash,
    row.reported_commit_hash,
    row.run_commit_hash,
    row.integrated_commit_hash,
    (Array.isArray(result.commits) ? result.commits : []).map(commit => commit?.hash),
  );
  if (report.commit && !evidenceCommits.some(hash => hashMatches(hash, report.commit))) {
    return reject('reported-commit-unattributable');
  }

  const reportHash = createHash('sha256').update(JSON.stringify({
    status: report.status,
    summary: report.summary,
    commit: report.commit,
    filesChanged: report.filesChanged,
    tests: report.tests,
    notes: report.notes,
  })).digest('hex');
  const reportIdentity = Object.freeze({
    queueRowId,
    project: row.project,
    promptIdentifier: expectedPrompt,
    runId: resultRunIds[0] || expectedRunIds[0] || null,
    sessionId: resultSessionIds[0] || expectedSessionIds[0] || null,
    reportHash,
    reportTimestamp: new Date(timestampMs).toISOString(),
  });
  return {
    ok: true,
    result,
    report: { ...report, status: normalizedStatus.reportedStatus },
    normalizedStatus,
    reportHash,
    reportIdentity,
    evidenceCommits,
  };
}

export function resolveValidatedResultFileOutcome({ validated, row, gitEvidence = null } = {}) {
  if (!validated?.ok || !validated.normalizedStatus) {
    return { verdict: 'evidence_incomplete', terminalState: 'EVIDENCE_INCOMPLETE', reportedStatus: null };
  }
  const { verdict, reportedStatus } = validated.normalizedStatus;
  if (verdict === 'partial') return { verdict: 'partial', terminalState: 'PARTIAL', reportedStatus };
  if (verdict === 'failed') return { verdict: 'failed', terminalState: 'FAILED', reportedStatus };

  const expectedOutcome = String(row?.expected_outcome || 'commit').trim().toLowerCase();
  const requiresGitEvidence = !NO_COMMIT_OUTCOMES.has(expectedOutcome) && validated.result?.expectsCommit !== false;
  if (requiresGitEvidence && gitEvidence?.supportsCompletion !== true) {
    return {
      verdict: 'evidence_conflict',
      terminalState: 'EVIDENCE_CONFLICT',
      reportedStatus,
      claimedVerdict: 'shipped',
      conflictReason: gitEvidence?.reason || 'required-git-evidence-missing',
    };
  }
  return {
    verdict: 'shipped',
    terminalState: 'SHIPPED',
    reportedStatus,
    verifiedCommit: gitEvidence?.verifiedCommit || null,
  };
}
