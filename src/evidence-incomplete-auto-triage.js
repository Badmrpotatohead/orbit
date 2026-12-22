import { createHash } from 'node:crypto';
import { execFile } from './managed-child-process.js';
import { promises as fs } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_APOLLO_EVIDENCE_CHARS = 15_000;
const COMPLETION_LOG_PATHS = new Set(['completion_log.md', 'completion_log.archive.md']);

function normalizeRepoPath(projectRoot, value) {
  let candidate = String(value || '').trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  if (!candidate || candidate.toLowerCase() === 'none' || candidate === '(none)') return null;
  const root = resolve(projectRoot);
  const absolute = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate);
  const rel = relative(root, absolute).replace(/\\/g, '/');
  if (!rel || rel === '.' || rel.startsWith('../') || isAbsolute(rel)) return null;
  return rel;
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function parseMaybeJson(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

function commitHashesMatch(left, right) {
  const a = String(left || '').trim().toLowerCase();
  const b = String(right || '').trim().toLowerCase();
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

export function buildStoredRemotePublishEvidence(row, attributedCommit) {
  const confirmedAt = String(row?.push_confirmed_at || '').trim();
  const verifiedCommit = String(row?.commit_verified_hash || '').trim();
  if (!confirmedAt || row?.push_error || !commitHashesMatch(verifiedCommit, attributedCommit)) return null;
  return {
    state: 'SHIPPED',
    commit: attributedCommit,
    upstream: {
      ref: row?.push_ref || null,
      remote: row?.push_remote || null,
      fetchedAt: confirmedAt,
      fetchOk: true,
      containsCommit: true,
    },
  };
}

export function hasStoredShippedAgentReportForCommit(row, attributedCommit) {
  const status = String(row?.report_status || '').trim().toLowerCase();
  return !!row?.report_seen_at
    && ['shipped', 'completed'].includes(status)
    && commitHashesMatch(row?.reported_commit_hash, attributedCommit)
    && commitHashesMatch(row?.commit_verified_hash, attributedCommit);
}

export function buildCanonicalLocalShipEvidence(triage) {
  const commit = String(triage?.commit || '').trim();
  if (triage?.decision !== 'resolve_shipped'
      || triage?.treeMatches !== true
      || triage?.headReachable !== true
      || !/^[a-f0-9]{7,64}$/i.test(commit)) return null;
  return {
    terminalState: 'SHIPPED',
    commitEvidence: {
      hash: commit,
      attributed: true,
      reachable: true,
    },
  };
}

export function extractReportedFiles(result, row, projectRoot) {
  const raw = [];
  const report = String(result?.completionReport || result?.completion_report || '');
  const reportFiles = report.match(/^FILES:\s*(.+)$/im)?.[1] || '';
  raw.push(...reportFiles.split(','));
  for (const value of [
    result?.files,
    result?.changedFiles,
    result?.changed_files,
    result?.outcomePaths,
    result?.outcome_paths,
    parseMaybeJson(row?.outcome_paths, []),
  ]) {
    if (Array.isArray(value)) raw.push(...value);
    else if (typeof value === 'string') raw.push(...value.split(','));
  }
  return uniqueSorted(raw.map(value => normalizeRepoPath(projectRoot, value)));
}

function promptNumberFor(row, result) {
  return String(
    row?.authoritative_prompt_number
      || row?.prompt_number
      || result?.promptNumber
      || result?.prompt_number
      || '',
  ).replace(/^#/, '').trim().toLowerCase();
}

function messageMatchesPrompt(message, promptNumber) {
  if (!promptNumber) return false;
  const escaped = promptNumber.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:\\bPrompt\\s*)?#${escaped}(?![\\w~])`, 'i').test(String(message || ''));
}

function isCompletionLogOnly(path) {
  const normalized = String(path || '').replace(/\\/g, '/').toLowerCase();
  return COMPLETION_LOG_PATHS.has(normalized) || normalized.endsWith('/completion_log.md')
    || normalized.endsWith('/completion_log.archive.md');
}

async function defaultRunGit(projectRoot, args) {
  const env = { ...process.env };
  for (const name of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_PREFIX',
  ]) delete env[name];
  const result = await execFileAsync('git', args, {
    cwd: projectRoot,
    encoding: 'utf8',
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
    ...(process.platform === 'win32' && { windowsHide: true }),
    env,
  });
  return String(result.stdout || '');
}

async function tryGit(runGit, projectRoot, args) {
  try {
    const value = await runGit(projectRoot, args);
    return {
      ok: true,
      text: typeof value === 'string' ? value : String(value?.stdout || ''),
    };
  } catch {
    return { ok: false, text: '' };
  }
}

async function safeGit(runGit, projectRoot, args) {
  return (await tryGit(runGit, projectRoot, args)).text;
}

function parseLogRecords(text) {
  const fields = String(text || '').split('\0');
  const records = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const hash = fields[i].trim();
    const subject = fields[i + 1].trim();
    if (hash) records.push({ hash, subject });
  }
  return records;
}

function parseStatusFiles(text, projectRoot) {
  const files = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let path = line.length > 3 ? line.slice(3).trim() : line.trim();
    if (path.includes(' -> ')) path = path.split(' -> ').pop().trim();
    const normalized = normalizeRepoPath(projectRoot, path);
    if (normalized) files.push(normalized);
  }
  return uniqueSorted(files);
}

function resultSummary(result) {
  const report = String(result?.completionReport || result?.completion_report || '');
  return String(
    result?.agentSummary
      || result?.agent_summary
      || report.match(/^SUMMARY:\s*(.+)$/im)?.[1]
      || '',
  ).trim().slice(0, 2_000);
}

export async function runDeterministicEvidenceTriage({
  row,
  projectRoot,
  readFile = fs.readFile,
  runGit = defaultRunGit,
} = {}) {
  if (!row?.id || !projectRoot) throw new TypeError('Tier-1 triage requires a queue row and project root');
  const resultPath = join(projectRoot, '.orbit', 'runs', `${row.id}.result.json`);
  let result = null;
  try {
    result = JSON.parse(await readFile(resultPath, 'utf8'));
  } catch {
    return {
      tier: 1,
      decision: 'escalate_frontier',
      reason: 'result file unavailable or invalid',
      queueRowId: row.id,
      promptNumber: promptNumberFor(row, null),
      resultPath,
      reportedFiles: extractReportedFiles(null, row, projectRoot),
    };
  }

  const promptNumber = promptNumberFor(row, result);
  const reportedFiles = extractReportedFiles(result, row, projectRoot);
  const grepNeedle = `#${promptNumber}`;
  const logText = promptNumber
    ? await safeGit(runGit, projectRoot, ['log', '--all', '--max-count=100', '--format=%H%x00%s%x00', '--fixed-strings', `--grep=${grepNeedle}`])
    : '';
  const historyRecords = parseLogRecords(logText).filter(record => messageMatchesPrompt(record.subject, promptNumber));
  const resultCommits = Array.isArray(result?.commits) ? result.commits : [];
  const combined = new Map();
  for (const record of historyRecords) combined.set(record.hash.toLowerCase(), record);
  for (const commit of resultCommits) {
    const hash = String(commit?.hash || '').trim();
    const subject = String(commit?.message || commit?.subject || '').trim();
    if (hash && messageMatchesPrompt(subject, promptNumber)) {
      combined.set(hash.toLowerCase(), { hash, subject, recordedByRun: true });
    }
  }

  const inspected = [];
  for (const record of combined.values()) {
    const objectType = (await safeGit(runGit, projectRoot, ['cat-file', '-t', record.hash])).trim();
    if (objectType !== 'commit') continue;
    const filesText = await safeGit(runGit, projectRoot, [
      'diff-tree', '--root', '--no-commit-id', '--name-only', '-r', record.hash,
    ]);
    const files = uniqueSorted(filesText.split(/\r?\n/).map(path => normalizeRepoPath(projectRoot, path)));
    const matchedReportedFiles = reportedFiles.filter(path => files.includes(path));
    const treeCheckFiles = reportedFiles.length
      ? matchedReportedFiles
      : files.filter(path => !isCompletionLogOnly(path));
    const treeDiff = treeCheckFiles.length
      ? await tryGit(runGit, projectRoot, ['diff', '--name-only', record.hash, '--', ...treeCheckFiles])
      : { ok: false, text: '' };
    const treeMatches = treeCheckFiles.length > 0 && treeDiff.ok && treeDiff.text.trim() === '';
    const headReachable = (await tryGit(runGit, projectRoot, [
      'merge-base', '--is-ancestor', record.hash, 'HEAD',
    ])).ok;
    inspected.push({ ...record, files, matchedReportedFiles, treeCheckFiles, treeMatches, headReachable });
  }

  const runHashes = new Set(resultCommits.map(commit => String(commit?.hash || '').trim().toLowerCase()).filter(Boolean));
  const attributable = inspected.find(commit => {
    if (reportedFiles.length) {
      return commit.matchedReportedFiles.length === reportedFiles.length && commit.treeMatches;
    }
    return runHashes.has(commit.hash.toLowerCase())
      && commit.files.some(path => !isCompletionLogOnly(path))
      && commit.treeMatches;
  });
  if (attributable) {
    return {
      tier: 1,
      decision: 'resolve_shipped',
      reason: 'git-verified prompt commit matches the run files',
      queueRowId: row.id,
      promptNumber,
      resultPath,
      resultSummary: resultSummary(result),
      reportedFiles,
      commit: attributable.hash,
      commitSubject: attributable.subject,
      commitFiles: attributable.files,
      matchedReportedFiles: attributable.matchedReportedFiles,
      treeMatchedFiles: attributable.treeCheckFiles,
      treeMatches: attributable.treeMatches,
      headReachable: attributable.headReachable,
    };
  }

  const statusText = reportedFiles.length
    ? await safeGit(runGit, projectRoot, ['status', '--porcelain=v1', '--untracked-files=all', '--', ...reportedFiles])
    : '';
  const dirtySet = new Set(parseStatusFiles(statusText, projectRoot));
  const dirtyFiles = reportedFiles.filter(path => dirtySet.has(path));
  const diffText = dirtyFiles.length
    ? await safeGit(runGit, projectRoot, ['diff', '--binary', 'HEAD', '--', ...dirtyFiles])
    : '';
  const untrackedEvidence = dirtyFiles.filter(path => {
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^\\?\\?\\s+(?:\"?)${escaped}(?:\"?)$`, 'm').test(statusText.replace(/\\/g, '/'));
  });
  const workingDiffHash = dirtyFiles.length
    ? createHash('sha256').update(statusText).update('\n').update(diffText).digest('hex')
    : null;
  if (dirtyFiles.length) {
    return {
      tier: 1,
      decision: 'escalate_apollo',
      reason: 'reported work is present in the tree but uncommitted',
      queueRowId: row.id,
      promptNumber,
      resultPath,
      resultSummary: resultSummary(result),
      reportedFiles,
      dirtyFiles,
      untrackedFiles: untrackedEvidence,
      workingDiffHash,
      matchingCommitCandidates: inspected.map(commit => ({
        hash: commit.hash,
        subject: commit.subject,
        files: commit.files,
        matchedReportedFiles: commit.matchedReportedFiles,
        treeMatches: commit.treeMatches,
      })),
    };
  }

  const partiallyMatchingHistory = reportedFiles.length > 0
    && inspected.some(commit => commit.matchedReportedFiles.length > 0);
  if (partiallyMatchingHistory) {
    return {
      tier: 1,
      decision: 'escalate_frontier',
      reason: 'prompt-tagged history exists but does not match the run files',
      queueRowId: row.id,
      promptNumber,
      resultPath,
      resultSummary: resultSummary(result),
      reportedFiles,
      dirtyFiles: [],
      matchingCommitCandidates: inspected,
    };
  }

  return {
    tier: 1,
    decision: 'mark_failed',
    reason: 'work not found in tree or history',
    queueRowId: row.id,
    promptNumber,
    resultPath,
    resultSummary: resultSummary(result),
    reportedFiles,
    dirtyFiles: [],
    matchingCommitCandidates: [],
  };
}

function bounded(value, max = 4_000) {
  const text = String(value || '');
  return text.length > max ? `${text.slice(0, max)}\n[truncated]` : text;
}

export function buildApolloTriagePrompt(evidence = {}) {
  const payload = {
    queueRowId: evidence.queueRowId ?? null,
    promptNumber: evidence.promptNumber ?? null,
    task: bounded(evidence.task, 2_000),
    resultSummary: bounded(evidence.resultSummary, 2_000),
    reportedFiles: Array.isArray(evidence.reportedFiles) ? evidence.reportedFiles.slice(0, 100) : [],
    dirtyFiles: Array.isArray(evidence.dirtyFiles) ? evidence.dirtyFiles.slice(0, 100) : [],
    diffStat: bounded(evidence.diffStat, 4_000),
    commitContext: bounded(evidence.commitContext, 4_000),
  };
  const prompt = [
    'Orbit has already collected all filesystem and git evidence server-side.',
    'Do not run git or call tools. Answer only from the injected evidence.',
    '',
    JSON.stringify(payload, null, 2),
    '',
    "One bounded question: does this uncommitted diff plausibly belong to this prompt's task?",
    'Return JSON only: {"answer":"yes|no|unsure","reason":"one concise evidence-based reason"}',
  ].join('\n');
  return prompt.slice(0, MAX_APOLLO_EVIDENCE_CHARS);
}

export function parseApolloTriageResponse(value) {
  const raw = String(value || '').trim();
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const object = raw.match(/\{[\s\S]*\}/)?.[0];
    try { parsed = object ? JSON.parse(object) : null; } catch { parsed = null; }
  }
  const answer = ['yes', 'no', 'unsure'].includes(String(parsed?.answer || '').trim().toLowerCase())
    ? String(parsed.answer).trim().toLowerCase()
    : 'unsure';
  const reason = bounded(parsed?.reason || raw || 'Apollo returned no parseable reason.', 1_000).replace(/\s+/g, ' ').trim();
  return { answer, reason };
}

export function buildFrontierTriagePrompt({ project, queueRowId, promptNumber, evidence } = {}) {
  const evidenceText = bounded(JSON.stringify(evidence || {}, null, 2), 18_000);
  return [
    `[${String(project || 'Orbit').replace(/^./, char => char.toUpperCase())}] Prompt #NEXT — Deep review evidence-incomplete row q${queueRowId}`,
    'complexity: low',
    'audit: false',
    '',
    '## Context',
    `Orbit auto-triage could not deterministically resolve queue row q${queueRowId} for prompt #${promptNumber}. This escalation must remain behind the normal approval gate.`,
    '',
    '## Task',
    'Perform a full-agent investigation of this one row using the collected evidence below. Verify result.json, prompt-tagged git history, and the reported-file worktree state. Recommend resolve-shipped, fail honestly, or a specific human salvage path.',
    'Never create a salvage commit without an explicit human approval action. Do not mutate or stage unrelated worktree changes.',
    '',
    '## Collected evidence',
    '```json',
    evidenceText,
    '```',
    '',
    '## Verification',
    '- Cite the exact commit and matching files for any shipped recommendation.',
    '- If no work exists, say so plainly.',
    '- If work is uncommitted, name exact pathspecs and leave git untouched.',
  ].join('\n');
}
