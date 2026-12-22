// Repo-shared prompt-number sources. Unlike queue.db/config.json, these files
// travel with a cloned project and can safely raise (never lower) a node's local
// allocator floor.

import { spawnSync } from './instrumented-child-process.js';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { coerceStoredCounter, computePromptNumberFloor, isPromptNumberFloorOverrideActive, isPromptNumberSuppressed } from './prompt-number-core.js';
import { extractEntryMetadata, readCompletionLog } from './completion-log.js';
import {
  extractPromptEvidenceFromFile,
  extractPromptIndicesFromFile,
  extractPromptIndicesFromText,
} from './completion-log-index.js';
import { logDiscardedPromptNumberCorrection } from './prompt-number-correction-log.js';
import { reconcilePromptCollisionEntry } from './prompt-number-collision-ledger.js';
import {
  canonicalizePromptNumberLabel,
  isForeignPromptCommit,
  projectPromptNumberCorrectionState,
} from './prompt-number-correction-ledger.js';

const PROMPT_LABEL_RE = '(\\d+(?:[a-z]+)?(?:~\\d+)?)';
const gitNumberCache = new Map();
const authorityEvidenceCache = new Map();
const AUTHORITY_EVIDENCE_CACHE_LIMIT = 128;
const sharedEvidenceCache = new Map();
const SHARED_EVIDENCE_CACHE_LIMIT = 128;
let sharedEvidenceGitScanCount = 0;
let sharedEvidenceCacheHitCount = 0;

export class PromptNumberRepoBootstrapRefreshError extends Error {
  constructor(projectRoot, detail) {
    super(`Could not refresh remote refs before prompt-number bootstrap for '${projectRoot}': ${detail}`);
    this.name = 'PromptNumberRepoBootstrapRefreshError';
    this.code = 'PROMPT_NUMBER_BOOTSTRAP_REFRESH_FAILED';
    this.projectRoot = projectRoot;
  }
}

export class PromptNumberRepoEvidenceInspectionError extends Error {
  constructor(projectRoot, source, detail) {
    super(
      `The prompt-number authority could not inspect ${source} evidence for '${projectRoot}': ${detail}. `
      + 'Canonical issuance was refused; repair the authority checkout and retry.',
    );
    this.name = 'PromptNumberRepoEvidenceInspectionError';
    this.code = 'PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE';
    this.projectRoot = projectRoot;
    this.source = source;
  }
}

function completionArchivePath(logPath) {
  const replaced = String(logPath).replace(/COMPLETION_LOG\.md$/i, 'COMPLETION_LOG.archive.md');
  return replaced === logPath ? join(dirname(logPath), 'COMPLETION_LOG.archive.md') : replaced;
}

function isPhantomCompactChore(description) {
  return /^\s*chore:\s*(?:record\s+)?completion log for prompt\b/i.test(String(description || ''));
}

export function parseCompletionLogPromptNumbers(content) {
  return extractPromptIndicesFromText(content).numbers;
}

function isBookkeepingCommit(subject) {
  const text = String(subject || '');
  return /^\s*(?:\[[^\]]*\]\s*)*(?:chore|docs|build|ci|style)(?:\([^)]*\))?:/i.test(text)
    || /\[orbit-auto\]/i.test(text)
    || /completion[_ -]log/i.test(text)
    || /\brecord completions?\b/i.test(text)
    || /(?:[-–—:]|\u00e2\u20ac[\u0093-\u009d])\s*record\b[\s\S]*\bcompletion\b/i.test(text)
    || /^\s*MCP:/i.test(text)
    || /de-?mojibake/i.test(text);
}

function configuredDefaultBranch(projectConfig) {
  const branch = projectConfig?.settings?.worktree?.canonicalBranch
    || projectConfig?.worktree?.canonicalBranch
    || projectConfig?.canonicalBranch
    || projectConfig?.canonical_branch
    || projectConfig?.defaultBranch
    || projectConfig?.default_branch
    || '';
  const normalized = String(branch).trim();
  if (!normalized) return null;
  if (normalized.startsWith('refs/')) return normalized;
  return `refs/heads/${normalized}`;
}

function readOptionalText(path) {
  try { return String(readFileSync(path, 'utf8')).trim(); } catch { return ''; }
}

function gitDirectoryDescriptor(projectRoot) {
  if (!projectRoot) return null;
  const dotGit = join(projectRoot, '.git');
  const marker = readOptionalText(dotGit);
  const gitDir = /^gitdir:\s*(.+)$/i.test(marker)
    ? resolve(projectRoot, marker.replace(/^gitdir:\s*/i, '').trim())
    : dotGit;
  const commonMarker = readOptionalText(join(gitDir, 'commondir'));
  const commonDir = commonMarker ? resolve(gitDir, commonMarker) : gitDir;
  return { gitDir, commonDir };
}

function readPackedRef(commonDir, ref) {
  const packed = readOptionalText(join(commonDir, 'packed-refs'));
  if (!packed) return '';
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const separator = line.indexOf(' ');
    if (separator > 0 && line.slice(separator + 1).trim() === ref) return line.slice(0, separator).trim();
  }
  return '';
}

function readRefValue(descriptor, ref) {
  for (const root of [descriptor.gitDir, descriptor.commonDir]) {
    const value = readOptionalText(join(root, ...ref.split('/')));
    if (value) return value;
  }
  return readPackedRef(descriptor.commonDir, ref);
}

function defaultBranchHead(projectRoot, projectConfig) {
  const descriptor = gitDirectoryDescriptor(projectRoot);
  if (!descriptor) return { ref: null, head: null };
  const configuredRef = configuredDefaultBranch(projectConfig);
  const headMarker = readOptionalText(join(descriptor.gitDir, 'HEAD'));
  const currentRef = /^ref:\s*(.+)$/i.test(headMarker) ? headMarker.replace(/^ref:\s*/i, '').trim() : null;
  const ref = configuredRef || currentRef || 'HEAD';
  const head = ref === 'HEAD' ? headMarker : readRefValue(descriptor, ref);
  return { ref, head: String(head || '').trim().toLowerCase() || null };
}

function promptLabelFromSubject(subject) {
  const text = String(subject || '');
  const match = text.match(/\bprompt\s+#(\d+(?:[a-z]+)?)/i) || text.match(/#(\d+(?:[a-z]+)?)/i);
  return match ? String(match[1]).toLowerCase() : null;
}

function normalizeEvidenceCommit(value) {
  const match = String(value || '').trim().toLowerCase().match(/\b([0-9a-f]{7,64})\b/);
  return match?.[1] || null;
}

function commitsMatch(left, right) {
  const a = normalizeEvidenceCommit(left);
  const b = normalizeEvidenceCommit(right);
  return Boolean(a && b && (a === b || a.startsWith(b) || b.startsWith(a)));
}

const EVIDENCE_SUMMARY_STOP_WORDS = new Set([
  'a', 'an', 'and', 'for', 'in', 'of', 'on', 'or', 'the', 'to',
  'add', 'added', 'implement', 'implemented', 'orbit', 'prompt', 'vercel', 'skip',
]);

function evidenceSummaryTokens(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/^\s*\[[^\]]+\]\s*/, '')
    .replace(/^\s*(?:prompt\s*)?#\d+(?:[a-z]+)?\s*(?:[-–—:]|\u00e2\u20ac[\u0093-\u009d])?\s*/i, '')
    .replace(/^\s*[a-z]+\(#\d+(?:[a-z]+)?\):\s*/i, '')
    .replace(/\[[^\]]+\]/g, ' ')
    .match(/[a-z0-9]+/g)
    ?.filter((token) => !EVIDENCE_SUMMARY_STOP_WORDS.has(token)) || [];
}

function summariesDescribeSameEvidence(left, right) {
  const a = new Set(evidenceSummaryTokens(left));
  const b = new Set(evidenceSummaryTokens(right));
  if (a.size === 0 || b.size === 0) return false;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return shared / Math.min(a.size, b.size) >= 0.8;
}

export function parseGitPromptEvidence(history) {
  const observations = [];
  for (const line of String(history || '').split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf('\x1f');
    const commitHash = separator >= 0 ? normalizeEvidenceCommit(line.slice(0, separator)) : null;
    const subject = separator >= 0 ? line.slice(separator + 1).trim() : line.trim();
    if (!subject || isBookkeepingCommit(subject)) continue;
    const label = promptLabelFromSubject(subject);
    if (!label) continue;
    observations.push({ label, commit_hash: commitHash, queue_row_id: null, summary: subject, sources: ['git'] });
  }
  return observations;
}

function splitFullCompletionEntries(content) {
  const text = String(content || '');
  const headings = [...text.matchAll(/^#{1,4}\s*(?:PROMPT\s*)?#\d+(?:[a-z]+)?(?:~\d+)?\b/gim)];
  return headings.map((heading, index) => text.slice(heading.index, headings[index + 1]?.index ?? text.length));
}

export function parseCompletionLogPromptEvidence(content) {
  const observations = [];
  const text = String(content || '');
  const compactRow = new RegExp(`^\\|\\s*#${PROMPT_LABEL_RE}\\s*\\|([^|]*)\\|([^|]*)\\|([^|]*)\\|`, 'gim');
  let match;
  while ((match = compactRow.exec(text)) !== null) {
    const summary = String(match[3] || '').trim();
    if (isPhantomCompactChore(summary)) continue;
    observations.push({
      label: String(match[1]).toLowerCase(),
      commit_hash: normalizeEvidenceCommit(match[4]),
      queue_row_id: null,
      summary,
      sources: ['completion-log'],
    });
  }
  for (const entry of splitFullCompletionEntries(text)) {
    const metadata = extractEntryMetadata(entry);
    if (!metadata || isPhantomCompactChore(metadata.description)) continue;
    observations.push({
      label: String(metadata.number).toLowerCase(),
      commit_hash: normalizeEvidenceCommit(metadata.commit),
      queue_row_id: metadata.queueRowId == null ? null : Number(metadata.queueRowId),
      summary: metadata.description,
      sources: ['completion-log'],
    });
  }
  return observations;
}

function mergePromptEvidence(...groups) {
  const byLabel = new Map();
  for (const observation of groups.flat()) {
    if (!observation?.label) continue;
    const label = String(observation.label).toLowerCase();
    const peers = byLabel.get(label) || [];
    const existing = peers.find((candidate) => (
      commitsMatch(candidate.commit_hash, observation.commit_hash)
      || (candidate.queue_row_id != null && observation.queue_row_id != null
        && Number(candidate.queue_row_id) === Number(observation.queue_row_id))
      || ((!candidate.commit_hash || !observation.commit_hash)
        && candidate.queue_row_id == null && observation.queue_row_id == null
        && summariesDescribeSameEvidence(candidate.summary, observation.summary))
    ));
    if (existing) {
      existing.sources = [...new Set([...(existing.sources || []), ...(observation.sources || [])])].sort();
      if (!existing.commit_hash && observation.commit_hash) existing.commit_hash = observation.commit_hash;
      if (existing.queue_row_id == null && observation.queue_row_id != null) existing.queue_row_id = observation.queue_row_id;
      continue;
    }
    peers.push({ ...observation, label, sources: [...new Set(observation.sources || [])].sort() });
    byLabel.set(label, peers);
  }
  return [...byLabel.values()].flat();
}

function defaultReadSharedGitHistory(projectRoot, ref) {
  if (!projectRoot || !ref) return '';
  const result = spawnSync('git', ['-C', projectRoot, 'log', ref, '--no-merges', '--format=%H%x1f%s'], {
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: process.platform === 'win32',
    maxBuffer: 32 * 1024 * 1024,
  });
  return result.status === 0 ? String(result.stdout || '') : '';
}

function sharedEvidenceCacheKey(projectRoot, ref, logPath) {
  return `${String(projectRoot || '').toLowerCase()}\0${String(ref || '')}\0${String(logPath || '').toLowerCase()}`;
}

function setBoundedSharedEvidenceCache(key, value) {
  sharedEvidenceCache.delete(key);
  sharedEvidenceCache.set(key, value);
  while (sharedEvidenceCache.size > SHARED_EVIDENCE_CACHE_LIMIT) {
    sharedEvidenceCache.delete(sharedEvidenceCache.keys().next().value);
  }
}

export function readRepoSharedPromptEvidence(projectConfig, {
  readGitHistory = defaultReadSharedGitHistory,
  readLog = readCompletionLog,
} = {}) {
  if (!projectConfig || typeof projectConfig !== 'object') {
    return { labels: [], observations: [], collisions: [], default_branch_ref: null, head: null };
  }
  const projectRoot = typeof projectConfig.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  if (!projectRoot) return { labels: [], observations: [], collisions: [], default_branch_ref: null, head: null };
  const configuredLog = projectConfig.completion_log || 'COMPLETION_LOG.md';
  const logPath = isAbsolute(configuredLog) ? configuredLog : join(projectRoot, configuredLog);
  const branch = defaultBranchHead(projectRoot, projectConfig);
  const logDescriptor = readLog(logPath, { includeContent: false });
  const key = sharedEvidenceCacheKey(projectRoot, branch.ref, logPath);
  const cached = sharedEvidenceCache.get(key);
  if (cached && cached.head === branch.head && cached.log_signature === logDescriptor.signature) {
    sharedEvidenceCacheHitCount += 1;
    setBoundedSharedEvidenceCache(key, cached);
    return cached.result;
  }

  let gitObservations;
  if (cached && cached.head === branch.head) {
    gitObservations = cached.git_observations;
  } else {
    sharedEvidenceGitScanCount += 1;
    gitObservations = parseGitPromptEvidence(readGitHistory(projectRoot, branch.ref));
  }
  const logObservations = cached && cached.log_signature === logDescriptor.signature
    ? cached.log_observations
    : (readLog === readCompletionLog
      ? (logDescriptor.existingFiles || []).flatMap((file) => {
        try { return extractPromptEvidenceFromFile(file.path); } catch { return []; }
      })
      : parseCompletionLogPromptEvidence(readLog(logPath).content));
  // Correction-ledger filtering: renumber, drop voided/foreign labels, exclude
  // foreign-project commits by hash. Applies to registration/collision evidence
  // so a retired or foreign label can never surface as a live registration.
  const correctionState = projectPromptNumberCorrectionState(projectConfig);
  const filtered = mergePromptEvidence(gitObservations, logObservations)
    .filter((observation) => {
      const commitHash = normalizeEvidenceCommit(observation.commit_hash);
      if (commitHash && correctionState.foreignCommitHashes.has(commitHash)) return false;
      if (isForeignPromptCommit({
        hash: commitHash,
        subject: observation.summary,
        aliasSet: correctionState.aliases,
        ledger: correctionState.ledger,
      })) return false;
      const canonical = canonicalizePromptNumberLabel(observation.label, correctionState.ledger);
      if (!canonical.number || canonical.voided || canonical.foreign) return false;
      return true;
    })
    .map((observation) => {
      const canonical = canonicalizePromptNumberLabel(observation.label, correctionState.ledger);
      if (canonical.number === observation.label) return observation;
      return { ...observation, label: canonical.number };
    });
  const observations = filtered;
  const labels = [...new Set(observations.map((observation) => observation.label))].sort();
  const collisions = labels.map((label) => ({
    label,
    evidence: observations.filter((observation) => observation.label === label),
  })).filter((group) => group.evidence.length > 1);
  const result = {
    labels,
    observations,
    collisions,
    default_branch_ref: branch.ref,
    head: branch.head,
  };
  setBoundedSharedEvidenceCache(key, {
    head: branch.head,
    log_signature: logDescriptor.signature,
    git_observations: gitObservations,
    log_observations: logObservations,
    result,
  });
  return result;
}

/**
 * Worker-backed twin for server/request paths. The cache, correction ledger,
 * collision merge, and completion-log semantics deliberately match the legacy
 * synchronous reader; only the Git history provider is awaited off-loop.
 */
export async function readRepoSharedPromptEvidenceAsync(projectConfig, {
  readGitHistory,
  readLog = readCompletionLog,
} = {}) {
  if (!projectConfig || typeof projectConfig !== 'object') {
    return { labels: [], observations: [], collisions: [], default_branch_ref: null, head: null };
  }
  const projectRoot = typeof projectConfig.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  if (!projectRoot) return { labels: [], observations: [], collisions: [], default_branch_ref: null, head: null };
  const configuredLog = projectConfig.completion_log || 'COMPLETION_LOG.md';
  const logPath = isAbsolute(configuredLog) ? configuredLog : join(projectRoot, configuredLog);
  const branch = defaultBranchHead(projectRoot, projectConfig);
  const logDescriptor = readLog(logPath, { includeContent: false });
  const key = sharedEvidenceCacheKey(projectRoot, branch.ref, logPath);
  const cached = sharedEvidenceCache.get(key);
  if (cached && cached.head === branch.head && cached.log_signature === logDescriptor.signature) {
    sharedEvidenceCacheHitCount += 1;
    setBoundedSharedEvidenceCache(key, cached);
    return cached.result;
  }

  let gitObservations;
  if (cached && cached.head === branch.head) {
    gitObservations = cached.git_observations;
  } else {
    if (typeof readGitHistory !== 'function') {
      throw new TypeError('readRepoSharedPromptEvidenceAsync requires an asynchronous readGitHistory provider');
    }
    sharedEvidenceGitScanCount += 1;
    gitObservations = parseGitPromptEvidence(await readGitHistory(projectRoot, branch.ref));
  }
  const logObservations = cached && cached.log_signature === logDescriptor.signature
    ? cached.log_observations
    : (readLog === readCompletionLog
      ? (logDescriptor.existingFiles || []).flatMap((file) => {
        try { return extractPromptEvidenceFromFile(file.path); } catch { return []; }
      })
      : parseCompletionLogPromptEvidence(readLog(logPath).content));
  const correctionState = projectPromptNumberCorrectionState(projectConfig);
  const filtered = mergePromptEvidence(gitObservations, logObservations)
    .filter((observation) => {
      const commitHash = normalizeEvidenceCommit(observation.commit_hash);
      if (commitHash && correctionState.foreignCommitHashes.has(commitHash)) return false;
      if (isForeignPromptCommit({
        hash: commitHash,
        subject: observation.summary,
        aliasSet: correctionState.aliases,
        ledger: correctionState.ledger,
      })) return false;
      const canonical = canonicalizePromptNumberLabel(observation.label, correctionState.ledger);
      return Boolean(canonical.number && !canonical.voided && !canonical.foreign);
    })
    .map((observation) => {
      const canonical = canonicalizePromptNumberLabel(observation.label, correctionState.ledger);
      return canonical.number === observation.label ? observation : { ...observation, label: canonical.number };
    });
  const observations = filtered;
  const labels = [...new Set(observations.map((observation) => observation.label))].sort();
  const collisions = labels.map((label) => ({
    label,
    evidence: observations.filter((observation) => observation.label === label),
  })).filter((group) => group.evidence.length > 1);
  const result = {
    labels,
    observations,
    collisions,
    default_branch_ref: branch.ref,
    head: branch.head,
  };
  setBoundedSharedEvidenceCache(key, {
    head: branch.head,
    log_signature: logDescriptor.signature,
    git_observations: gitObservations,
    log_observations: logObservations,
    result,
  });
  return result;
}

export function sharedPromptEvidenceCacheDiagnostics() {
  return {
    size: sharedEvidenceCache.size,
    limit: SHARED_EVIDENCE_CACHE_LIMIT,
    git_scans: sharedEvidenceGitScanCount,
    cache_hits: sharedEvidenceCacheHitCount,
  };
}

export function resetSharedPromptEvidenceCacheForTests() {
  sharedEvidenceCache.clear();
  sharedEvidenceGitScanCount = 0;
  sharedEvidenceCacheHitCount = 0;
}

export function parseGitPromptNumbers(subjects) {
  const nums = [];
  for (const line of String(subjects || '').split(/\r?\n/)) {
    if (!line || isBookkeepingCommit(line)) continue;
    const re = /#(\d+(?:[a-z]+)?)/gi;
    let match;
    while ((match = re.exec(line)) !== null) nums.push(String(match[1]).toLowerCase());
  }
  return [...new Set(nums)];
}

/**
 * Parse git subjects (or `hash\x1fsubject` lines) into numbered observations.
 * Bookkeeping subjects are skipped. Subject-only lines carry a null hash and
 * can only be filtered by tag/label — never by foreign commit hash.
 */
function parseGitPromptNumberEvidence(subjects) {
  const observations = [];
  for (const line of String(subjects || '').split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf('\x1f');
    const commitHash = separator >= 0 ? normalizeEvidenceCommit(line.slice(0, separator)) : null;
    const subject = separator >= 0 ? line.slice(separator + 1).trim() : line.trim();
    if (!subject || isBookkeepingCommit(subject)) continue;
    const re = /#(\d+(?:[a-z]+)?)/gi;
    let match;
    while ((match = re.exec(subject)) !== null) {
      observations.push({ label: String(match[1]).toLowerCase(), commitHash, subject });
    }
  }
  return observations;
}

/**
 * Canonicalize one numbered evidence observation through the correction ledger:
 * renumber, drop voided/suppressed labels, and exclude foreign-project commits
 * (by recorded hash or by "[OTHERPROJECT PROMPT #NNN]" bracket tag). This is
 * the single floor-side correction path shared by the steady-state reader and
 * the authority inspection snapshot.
 */
function canonicalEvidenceLabels(observations, projectConfig, correctionState) {
  const state = correctionState || projectPromptNumberCorrectionState(projectConfig);
  const labels = new Set();
  for (const observation of observations) {
    const commitHash = normalizeEvidenceCommit(observation?.commitHash);
    if (commitHash && state.foreignCommitHashes.has(commitHash)) continue;
    if (isForeignPromptCommit({
      hash: commitHash,
      subject: observation?.subject,
      aliasSet: state.aliases,
      ledger: state.ledger,
    })) continue;
    const collision = reconcilePromptCollisionEntry({
      project: projectConfig?.slug,
      promptNumber: observation?.label,
      commit: observation?.commitHash,
      description: observation?.subject,
    });
    const canonical = canonicalizePromptNumberLabel(collision?.number || observation?.label, state.ledger);
    if (!canonical.number || canonical.voided || canonical.foreign) continue;
    if (isPromptNumberSuppressed(Number(canonical.number), state.suppressedRanges)) continue;
    labels.add(canonical.number);
  }
  return [...labels];
}

function defaultReadGitSubjects(projectRoot) {
  // This helper is used by synchronous queue/preview code. Git discovery is
  // deliberately performed only by inspectRepoSharedPromptNumberSources in
  // the git executor worker; a request handler may consume its warm result but
  // must never start a sync `git rev-parse` fallback on the server loop.
  return projectRoot ? (gitNumberCache.get(projectRoot)?.subjects || '') : '';
}

function authorityGitFailure(projectRoot, operation, result) {
  const detail = String(result?.stderr || result?.error?.message || `git ${operation} exited ${result?.status}`)
    .trim();
  return new PromptNumberRepoEvidenceInspectionError(projectRoot, 'git', detail);
}

function isSameGitRoot(reportedRoot, projectRoot) {
  const reported = String(reportedRoot || '').trim();
  if (!reported) return false;
  const normalizeCase = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const actual = resolve(reported);
  const expected = resolve(projectRoot);
  if (normalizeCase(actual) === normalizeCase(expected)) return true;
  try {
    return normalizeCase(realpathSync.native(actual)) === normalizeCase(realpathSync.native(expected));
  } catch {
    return false;
  }
}

function readAuthorityGitSubjects(projectRoot) {
  if (!projectRoot || !existsSync(join(projectRoot, '.git'))) return '';
  let topLevel;
  try { topLevel = defaultRunGit(projectRoot, ['rev-parse', '--show-toplevel']); } catch (error) {
    throw new PromptNumberRepoEvidenceInspectionError(projectRoot, 'git', error?.message || error);
  }
  if (topLevel.status !== 0) throw authorityGitFailure(projectRoot, 'rev-parse --show-toplevel', topLevel);
  if (!isSameGitRoot(topLevel.stdout, projectRoot)) {
    throw new PromptNumberRepoEvidenceInspectionError(
      projectRoot,
      'git',
      `repository root resolved to '${String(topLevel.stdout || '').trim() || 'unknown'}'`,
    );
  }
  const refs = defaultRunGit(projectRoot, ['rev-parse', '--all']);
  if (refs.status !== 0) throw authorityGitFailure(projectRoot, 'rev-parse --all', refs);
  if (!String(refs.stdout || '').trim()) return '';
  const headKey = String(refs.stdout).trim();
  const cached = gitNumberCache.get(projectRoot);
  if (cached?.head === headKey) return cached.subjects;
  const history = defaultRunGit(projectRoot, ['log', '--all', '--no-merges', '--format=%H%x1f%s']);
  if (history.status !== 0) throw authorityGitFailure(projectRoot, 'log --all', history);
  const subjects = String(history.stdout || '');
  gitNumberCache.set(projectRoot, { head: headKey, subjects });
  return subjects;
}

function authorityGitSignature(projectRoot) {
  if (!projectRoot || !existsSync(join(projectRoot, '.git'))) return 'not-a-git-repository';
  let result;
  try { result = defaultRunGit(projectRoot, ['rev-parse', '--show-toplevel', '--all']); } catch (error) {
    throw new PromptNumberRepoEvidenceInspectionError(projectRoot, 'git', error?.message || error);
  }
  if (result.status !== 0) throw authorityGitFailure(projectRoot, 'rev-parse --show-toplevel --all', result);
  const lines = String(result.stdout || '').trim().split(/\r?\n/);
  const topLevel = lines.shift() || '';
  if (!isSameGitRoot(topLevel, projectRoot)) {
    throw new PromptNumberRepoEvidenceInspectionError(
      projectRoot,
      'git',
      `repository root resolved to '${topLevel || 'unknown'}'`,
    );
  }
  return lines.join('\n') || 'empty-git-history';
}

/**
 * Authority-only, fail-closed snapshot used immediately before canonical issue.
 * It performs local filesystem/Git inspection only; callers refresh remotes, when
 * required for an empty ledger, before invoking this reader.
 */
export function inspectRepoSharedPromptNumberSources(projectConfig, {
  readCompletionSnapshot = readCompletionLog,
  readGitSubjects = readAuthorityGitSubjects,
  correctionState = null,
} = {}) {
  const projectRoot = typeof projectConfig?.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  if (!projectRoot) {
    throw new PromptNumberRepoEvidenceInspectionError(
      projectConfig?.slug || projectConfig?.name || 'unknown project',
      'project configuration',
      'the registered project path is missing',
    );
  }
  if (!existsSync(projectRoot)) {
    throw new PromptNumberRepoEvidenceInspectionError(
      projectRoot,
      'project checkout',
      'the registered project path does not exist',
    );
  }
  const configuredLog = projectConfig.completion_log || 'COMPLETION_LOG.md';
  const logPath = isAbsolute(configuredLog) ? configuredLog : join(projectRoot, configuredLog);
  let completionDescriptor;
  try { completionDescriptor = readCompletionSnapshot(logPath, { includeContent: false }); } catch (error) {
    throw new PromptNumberRepoEvidenceInspectionError(projectRoot, 'completion-log', error?.message || error);
  }
  const gitSignature = authorityGitSignature(projectRoot);
  const correction = correctionState || projectPromptNumberCorrectionState(projectConfig);
  const cacheKey = `${projectRoot.toLowerCase()}\0${logPath.toLowerCase()}\0${correction.signature}`;
  const cached = authorityEvidenceCache.get(cacheKey);
  if (cached
    && cached.gitSignature === gitSignature
    && cached.completionSignature === completionDescriptor.signature) return cached.result;
  let gitSubjects;
  try { gitSubjects = readGitSubjects(projectRoot); } catch (error) {
    if (error?.code === 'PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE') throw error;
    throw new PromptNumberRepoEvidenceInspectionError(projectRoot, 'git', error?.message || error);
  }
  let completionSnapshot;
  try { completionSnapshot = readCompletionSnapshot(logPath, { includeContent: false }); } catch (error) {
    throw new PromptNumberRepoEvidenceInspectionError(projectRoot, 'completion-log', error?.message || error);
  }
  const logNumsRaw = [];
  const existingFiles = completionSnapshot.existingFiles || [];
  if (existingFiles.length) {
    for (const file of existingFiles) {
      try {
        logNumsRaw.push(...extractPromptIndicesFromFile(file.path).numbers);
      } catch {
        throw new PromptNumberRepoEvidenceInspectionError(
          projectRoot,
          'completion-log',
          `could not read '${file.path}'`,
        );
      }
    }
  } else if (completionSnapshot.content) {
    logNumsRaw.push(...parseCompletionLogPromptNumbers(completionSnapshot.content));
    completionSnapshot.content = null;
  }
  if (completionSnapshot.signature !== completionDescriptor.signature
    || authorityGitSignature(projectRoot) !== gitSignature) {
    throw new PromptNumberRepoEvidenceInspectionError(
      projectRoot,
      'repository snapshot',
      'Git or completion evidence changed during inspection; retry issuance',
    );
  }
  // Canonicalize both sources through the correction ledger (renumber, void,
  // foreign-project hash/tag exclusion, suppression). The suppression test runs
  // here too so the fail-closed authority path never lets a retired label or a
  // foreign commit contaminate the pre-issuance snapshot.
  const logNums = canonicalEvidenceLabels(
    logNumsRaw.map(label => ({ label, commitHash: null, subject: null })),
    projectConfig,
    correction,
  );
  const gitNums = canonicalEvidenceLabels(parseGitPromptNumberEvidence(gitSubjects), projectConfig, correction);
  const result = {
    logNums: [...new Set(logNums)],
    gitNums: [...new Set(gitNums)],
  };
  authorityEvidenceCache.delete(cacheKey);
  authorityEvidenceCache.set(cacheKey, {
    gitSignature,
    completionSignature: completionDescriptor.signature,
    result,
  });
  while (authorityEvidenceCache.size > AUTHORITY_EVIDENCE_CACHE_LIMIT) {
    authorityEvidenceCache.delete(authorityEvidenceCache.keys().next().value);
  }
  return result;
}

function defaultRunGit(projectRoot, args) {
  return spawnSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' },
    timeout: 30_000,
    windowsHide: process.platform === 'win32',
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * Refresh remote-tracking refs before the one-time repo bootstrap. A plain
 * checkout with no Git metadata or no remotes can still bootstrap from its
 * completion log. Once a remote exists, however, a failed fetch is unsafe: the
 * caller must not turn stale refs into an authoritative low floor.
 */
export function refreshRepoRemoteRefsForPromptNumberBootstrap(projectConfig, {
  runGit = defaultRunGit,
} = {}) {
  const projectRoot = typeof projectConfig?.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  if (!projectRoot) {
    return { ok: true, refreshed: false, reason: 'project-path-unavailable', projectRoot: null };
  }
  let repository;
  try {
    repository = runGit(projectRoot, ['rev-parse', '--show-toplevel']);
  } catch (error) {
    return {
      ok: false,
      refreshed: false,
      reason: 'git-probe-failed',
      projectRoot,
      error: String(error?.message || error),
    };
  }
  if (repository?.status !== 0) {
    return { ok: true, refreshed: false, reason: 'not-a-git-repository', projectRoot };
  }
  if (!isSameGitRoot(repository.stdout, projectRoot)) {
    return { ok: true, refreshed: false, reason: 'not-a-git-root', projectRoot };
  }
  let remotes;
  try {
    remotes = runGit(projectRoot, ['remote']);
  } catch (error) {
    return {
      ok: false,
      refreshed: false,
      reason: 'git-remote-list-failed',
      projectRoot,
      error: String(error?.message || error),
    };
  }
  if (remotes?.status !== 0) {
    return {
      ok: false,
      refreshed: false,
      reason: 'git-remote-list-failed',
      projectRoot,
      error: String(remotes?.stderr || remotes?.error?.message || `git exited ${remotes?.status}`),
    };
  }
  if (!String(remotes.stdout || '').trim()) {
    return { ok: true, refreshed: false, reason: 'no-remotes', projectRoot };
  }
  let fetched;
  try {
    fetched = runGit(projectRoot, ['fetch', '--all']);
  } catch (error) {
    return {
      ok: false,
      refreshed: false,
      reason: 'git-fetch-failed',
      projectRoot,
      error: String(error?.message || error),
    };
  }
  if (fetched?.status !== 0) {
    return {
      ok: false,
      refreshed: false,
      reason: 'git-fetch-failed',
      projectRoot,
      error: String(fetched?.stderr || fetched?.error?.message || `git exited ${fetched?.status}`),
    };
  }
  return { ok: true, refreshed: true, reason: 'remote-refs-refreshed', projectRoot };
}

export function readRepoSharedPromptNumberSources(projectConfig, {
  readFile = readFileSync,
  readGitSubjects = defaultReadGitSubjects,
  correctionState = null,
} = {}) {
  if (!projectConfig || typeof projectConfig !== 'object') return { logNums: [], gitNums: [] };
  const correction = correctionState || projectPromptNumberCorrectionState(projectConfig);
  const projectRoot = typeof projectConfig.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  const configuredLog = projectConfig.completion_log || 'COMPLETION_LOG.md';
  const logPath = projectRoot
    ? (isAbsolute(configuredLog) ? configuredLog : join(projectRoot, configuredLog))
    : null;
  const logLabels = [];
  if (logPath) {
    if (readFile === readFileSync) {
      const metadata = readCompletionLog(logPath, { includeContent: false });
      for (const file of metadata.existingFiles) {
        try { logLabels.push(...extractPromptIndicesFromFile(file.path).numbers); } catch { /* optional/unreadable */ }
      }
    } else {
      // Explicit test seam: injected readers model the legacy two-file fixture.
      for (const candidate of [logPath, completionArchivePath(logPath)]) {
        try { logLabels.push(...parseCompletionLogPromptNumbers(readFile(candidate, 'utf8'))); } catch { /* optional/unreadable */ }
      }
    }
  }

  let gitSubjects = '';
  try { gitSubjects = String(readGitSubjects(projectRoot) || ''); } catch { /* git is an optional floor source */ }
  const logNums = canonicalEvidenceLabels(
    logLabels.map(label => ({ label, commitHash: null, subject: null })),
    projectConfig,
    correction,
  );
  const gitNums = canonicalEvidenceLabels(parseGitPromptNumberEvidence(gitSubjects), projectConfig, correction);
  return {
    logNums: [...new Set(logNums)],
    gitNums: [...new Set(gitNums)],
    correctionSignature: correction.signature,
  };
}

export function computeRepoSharedPromptNumberFloor(projectConfig, options = {}) {
  const correction = options.correctionState || projectPromptNumberCorrectionState(projectConfig);
  const { logNums, gitNums } = readRepoSharedPromptNumberSources(projectConfig, { ...options, correctionState: correction });
  const ranges = correction.suppressedRanges;
  return computePromptNumberFloor({
    logNums,
    gitNums,
    isSuppressed: n => isPromptNumberSuppressed(n, ranges),
  });
}

/**
 * One-time bridge from pre-live-check-in history into the assignment ledger.
 * This is deliberately separate from the ordinary floor reader so callers
 * cannot accidentally fetch Git during steady-state allocation.
 */
export function computeRepoSharedPromptNumberBootstrapFloor(projectConfig, {
  refreshRemoteRefs = refreshRepoRemoteRefsForPromptNumberBootstrap,
  onRefreshFailure = null,
  ...floorOptions
} = {}) {
  const refresh = refreshRemoteRefs(projectConfig);
  if (!refresh?.ok) {
    const detail = refresh?.error || refresh?.reason || 'unknown fetch failure';
    if (typeof onRefreshFailure === 'function') onRefreshFailure(refresh);
    throw new PromptNumberRepoBootstrapRefreshError(
      refresh?.projectRoot || projectConfig?.path || 'unknown project',
      detail,
    );
  }
  return {
    floor: computeRepoSharedPromptNumberFloor(projectConfig, floorOptions),
    refresh,
  };
}

// Import/registration seed: monotonic by construction. A missing or unreadable
// log cannot regress a node whose config already carries a higher counter.
export function seedProjectNextPromptNumber(projectConfig, options = {}) {
  const current = coerceStoredCounter(projectConfig?.nextPromptNumber) || 1;
  const floor = computeRepoSharedPromptNumberFloor(projectConfig, options);
  const floorValue = floor || 1;
  const reseatActive = isPromptNumberFloorOverrideActive(projectConfig);
  if (!reseatActive && floorValue < current) {
    logDiscardedPromptNumberCorrection({
      path: 'seedProjectNextPromptNumber',
      project: projectConfig?.slug || projectConfig?.name || projectConfig?.path || 'unknown',
      incoming: floorValue,
      kept: current,
    });
  }
  const nextPromptNumber = reseatActive ? current : Math.max(current, floorValue);
  if (projectConfig && typeof projectConfig === 'object') projectConfig.nextPromptNumber = nextPromptNumber;
  return nextPromptNumber;
}
