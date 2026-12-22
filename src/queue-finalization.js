import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isCommitlessExpectedOutcome } from './exit-attribution.js';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { execFileSync } from './instrumented-child-process.js';
import { runGitInWorker } from './git-executor.js';
import { resolveDisplayedOutcome } from './displayed-outcome.js';
import {
  getById as getQueueRowById,
  getDb,
  normalizeLegacyVerdict,
  resolveVerdict,
  recordHeldCommitParking,
} from './queue.js';
import { getRecordedRunCommits } from './run-commit-record.js';
import { completionReportSummaryOrNotes, parseCompletionReport, readCompletionLog } from './completion-log.js';
import { promptLogsDir, repositorySnapshotsDir } from './paths.js';
import {
  buildRunEvidenceFromCommits,
  buildRunEvidenceFromRunBranch,
  buildRunEvidenceFromWorktree,
  compareRepositorySnapshot,
  readRepositorySnapshot,
  snapshotFailureEvidence,
  snapshotFailureOutcome,
} from './repository-snapshot.js';
import { needsRebuildReason, repositoryOverlapReason, TERMINAL_STATES } from './terminal-reason.js';
import { cleanupProtectedRunArtifacts, findProtectedRunForRow, isCommitQuarantined } from './protected-run.js';
import { parkHeldCommit } from './commit-held-retry.js';
import { combineBundleFreshness, detectStaleBuiltBundle, NEEDS_REBUILD_FLAG } from './bundle-freshness.js';
import { collectBundleIdentities } from './bundle-freshness-evidence.js';
import { redactVaultSecrets } from './vault-redaction.js';
import { sendMobilePushNotification } from './mobile-push-send.js';
import { resolveAuthoritativeNoChange } from './authoritative-no-change.js';
import {
  detectVisualVerificationNeeded,
  evaluateVisualEvidence,
  MISSING_VISUAL_EVIDENCE_FLAG,
} from './visual-verification.js';
import {
  evaluatePromptVerification,
  normalizePreContractVerificationTerminalReason,
  verificationReviewRequiredForState,
  VERIFICATION_CONTRACT_EFFECTIVE_AT,
  VERIFICATION_CONTRACT_VERSION,
} from './completion-report-integrity.js';
import { cleanSettledGitIndex } from './settled-index-cleanup.js';
import { readPromptVerificationEvidence } from './prompt-verification-runner.js';
import { findCanonicalPatchEquivalent } from './canonical-patch-equivalence.js';
import { dependencyLinkEnvironmentFailure } from './worktree-linked-dependencies.js';
import { dependencyBaselineBlockerFromRow } from './dependency-baseline-wait.js';
import { resolveSweepTargetRegistryFiles } from './sweep-reviewer.js';

export const FINALIZE_MODE = process.env.ORBIT_FINALIZE_MODE ?? 'result-file';
export const SESSION_FAILED_REASON = 'Session ended unexpectedly - needs re-run';
const RECORDED_COMMIT_HASH_RE = /^[a-f0-9]{7,64}$/i;

// A false reported hash is terminal evidence in its own right. Keep the
// construction here so stream and exit finalization present exactly the same
// operator-visible failure and neither route may select an unreported commit.
export function reportedCommitNotFoundOutcome({ reportedCommit, retryMs, attempts = 2 } = {}) {
  const hash = String(reportedCommit || '').trim().toLowerCase();
  const delay = Number(retryMs) || 0;
  const headline = `Failed — reported commit ${hash} does not exist in this repository after a ${delay}ms reflection retry.`;
  return {
    status: 'failed',
    finalState: TERMINAL_STATES.REPORTED_COMMIT_NOT_FOUND,
    headline,
    terminalReason: {
      state: TERMINAL_STATES.REPORTED_COMMIT_NOT_FOUND,
      headline,
      evidence: {
        source: 'reported_commit_adjudication',
        reportedCommit: hash || null,
        retryMs: delay,
        attempts,
        // No candidate was selected; a different real commit needs operator action.
        selectedCommit: null,
      },
    },
  };
}

export function protectedGuardIsRetired() {
  // The commit guard is permanently retired: worktree isolation owns collision
  // prevention, so guard evidence must never override a run's verdict. Rows
  // launched before retirement may still carry guard metadata — ignored too.
  return true;
}

const SESSION_FAILURE_SIGNATURES = [
  'token_revoked',
  'invalidated oauth token',
  'session has ended',
  'connection closed: initialize',
  'handshaking with MCP server failed',
  '401 Unauthorized',
];

export function detectGeminiLoopTermination(...chunks) {
  return chunks.some(chunk => /Loop detected,\s*stopping execution/i.test(String(chunk || '')));
}

export function isAuditPromptRequiringArtifact(promptContent) {
  // A prompt is an audit IF AND ONLY IF it explicitly directs its output to
  // context/audits/. Keyword sniffing ("audit"/"diagnostic" in the first line)
  // is retired: it extorted a defensive audit file out of every prompt that
  // merely mentioned the word, because a missing artifact failed the run.
  // Explicit means: a single line that DIRECTS writing into context/audits/
  // ("Write full output to:", "Write into", "write the audit to" …). A bare
  // reference to an audit file ("Based on the diagnostic in context/audits/…")
  // has no write verb on the line and never triggers the requirement.
  const text = String(promptContent || '');
  return /\bwrite\b[^\n]{0,120}\bcontext\/audits\//i.test(text);
}

export function extractAuditArtifactRefs(text) {
  const refs = new Set();
  const source = String(text || '');
  for (const match of source.matchAll(/context[\\/]+audits[\\/]+[A-Za-z0-9._-]+\.md/gi)) {
    refs.add(match[0].replace(/\\/g, '/'));
  }
  return [...refs];
}

function auditRefPath(projectPath, ref) {
  const rel = String(ref || '').replace(/^context\/audits\//i, '');
  return join(projectPath, 'context', 'audits', normalize(rel));
}

function auditRefExists(projectPath, ref) {
  return existsSync(auditRefPath(projectPath, ref));
}

function parsePlaceholderAuditRef(ref) {
  const normalized = String(ref || '').replace(/\\/g, '/');
  const match = normalized.match(/^(context\/audits\/)?audit-(XXXX|NNNN?|NEXT)(?=\.|-)(.*\.md)$/i);
  if (!match) return null;
  return {
    prefix: match[1] || '',
    token: match[2],
    suffix: match[3],
  };
}

function substitutePlaceholderAuditRef(ref, promptNumber) {
  const parsed = parsePlaceholderAuditRef(ref);
  const label = String(promptNumber || '').replace(/^#/, '').trim();
  if (!parsed || !label) return null;
  return `${parsed.prefix}audit-${label}${parsed.suffix}`;
}

function slugMatchPlaceholderAuditRef({ ref, projectPath }) {
  const parsed = parsePlaceholderAuditRef(ref);
  if (!parsed || !parsed.suffix.startsWith('-')) return null;

  const auditsDir = join(projectPath, 'context', 'audits');
  let entries = [];
  try {
    entries = readdirSync(auditsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const slug = parsed.suffix.slice(1);
  const escapedSlug = slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const slugRe = new RegExp(`^audit-.+-${escapedSlug}$`, 'i');
  const match = entries
    .filter(entry => entry.isFile())
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
    .find(name => slugRe.test(name));
  return match ? `context/audits/${match}` : null;
}

function resolvePlaceholderAuditRef({ ref, sessionRefs, projectPath, promptNumber }) {
  const substituted = substitutePlaceholderAuditRef(ref, promptNumber);
  if (substituted && auditRefExists(projectPath, substituted)) return substituted;

  const slugMatch = slugMatchPlaceholderAuditRef({ ref, projectPath });
  if (slugMatch && auditRefExists(projectPath, slugMatch)) return slugMatch;

  const label = String(promptNumber || '').replace(/^#/, '').trim().toLowerCase();
  const orderedSessionRefs = label
    ? [
        ...sessionRefs.filter(candidate => candidate.toLowerCase().includes(label)),
        ...sessionRefs.filter(candidate => !candidate.toLowerCase().includes(label)),
      ]
    : sessionRefs;
  return orderedSessionRefs.find(candidate => auditRefExists(projectPath, candidate)) || null;
}

export function verifyAuditArtifactForPrompt({ promptContent, sessionResult, projectPath, promptNumber }) {
  if (!isAuditPromptRequiringArtifact(promptContent)) {
    return { required: false, ok: true, refs: [], missing: [] };
  }

  const promptRefs = extractAuditArtifactRefs(promptContent);
  const sessionRefs = extractAuditArtifactRefs(sessionResult);
  let refs = promptRefs;
  const label = String(promptNumber || '').trim().toLowerCase();
  if (refs.length === 0 && label) {
    refs = sessionRefs.filter(ref => new RegExp(`audit-${label}(?:-|\\.)`, 'i').test(ref));
  } else if (refs.length === 0) {
    refs = sessionRefs;
  }
  if (refs.length === 0) {
    return { required: true, ok: false, refs, missing: ['context/audits/*.md'] };
  }

  const missing = [];
  const resolvedRefs = [];
  for (const ref of refs) {
    if (parsePlaceholderAuditRef(ref)) {
      const resolved = resolvePlaceholderAuditRef({ ref, sessionRefs, projectPath, promptNumber });
      if (resolved) {
        resolvedRefs.push(resolved);
      } else {
        resolvedRefs.push(ref);
        missing.push(ref);
      }
    } else {
      resolvedRefs.push(ref);
      if (!auditRefExists(projectPath, ref)) missing.push(ref);
    }
  }
  return { required: true, ok: missing.length === 0, refs: resolvedRefs, missing };
}

export function normalizeCompletionReportStatus(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const isTemplateStatus = /\[/.test(raw)
    || (/ship|complete/.test(lower) && /partial/.test(lower) && /fail/.test(lower));
  if (isTemplateStatus) return null;
  if (/fail/.test(lower)) return 'failed';
  if (/partial|needs.?input/.test(lower)) return 'partial';
  if (/✅/.test(raw) || /ship|complete|done|success|unchanged/.test(lower)) return 'completed';
  return null;
}

export function isTerminalSuccessReportStatus(value) {
  return normalizeCompletionReportStatus(value) === 'completed';
}

function reportFilesFromCompletionReport(parsedReport) {
  const raw = parsedReport?.report?.FILES;
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[\r\n,]+/)
    .map(normalizeRepoPath)
    .filter(Boolean)
    .filter(file => !/^(?:none|n\/a|null|pending)$/i.test(file));
}

function resultPromptMatches({ result = {}, prompt = {}, queueRowId = null, promptNumber = null } = {}) {
  const rowId = queueRowId ?? prompt?.queueRowId ?? prompt?.queue_row_id ?? prompt?.id ?? null;
  const resultRowId = result?.queueRowId ?? result?.queue_row_id ?? null;
  if (rowId != null && resultRowId != null && String(rowId).trim() !== String(resultRowId).trim()) return false;
  const rowPromptNumber = String(promptNumber ?? prompt?.number ?? prompt?.promptNumber ?? prompt?.prompt_number ?? '').replace(/^#/, '').trim().toLowerCase();
  const resultPromptNumber = String(result?.promptNumber ?? result?.prompt_number ?? '').replace(/^#/, '').trim().toLowerCase();
  if (rowPromptNumber && resultPromptNumber && rowPromptNumber !== resultPromptNumber) return false;
  return true;
}

export function evaluateResultFileTerminalReportEvidence({ result = {}, prompt = {}, projectPath = '', queueRowId = null, promptNumber = null } = {}) {
  const parsed = parseCompletionReport(result?.completionReport ?? result?.completion_report ?? '');
  const status = normalizeCompletionReportStatus(parsed?.report?.STATUS);
  const matches = resultPromptMatches({ result, prompt, queueRowId, promptNumber });
  if (!parsed?.found || parsed?.trusted === false || parsed?.templateLeak || parsed?.partial || !status || !matches) {
    return {
      ok: false,
      status,
      parsed,
      artifact: { ok: false, files: [], missing: [] },
      reportFiles: [],
      reason: !parsed?.found ? 'missing-report'
        : parsed?.trusted === false || parsed?.templateLeak ? 'template-report'
          : parsed?.partial ? 'partial-report'
            : !status ? 'non-terminal-status'
              : !matches ? 'row-mismatch'
                : 'unknown',
    };
  }

  const files = reportFilesFromCompletionReport(parsed);
  const promptContent = prompt?.content ?? prompt?.promptContent ?? prompt?.text ?? '';
  let artifact = { required: false, ok: false, refs: [], missing: [] };
  if (files.length > 0) {
    const missing = [];
    for (const file of files) {
      const abs = join(projectPath, file);
      if (!existsSync(abs)) missing.push(file);
    }
    artifact = { required: true, ok: missing.length === 0, refs: files, missing };
  } else if (promptContent) {
    artifact = verifyAuditArtifactForPrompt({
      promptContent,
      sessionResult: result?.completionReport ?? result?.agentSummary ?? result?.summary ?? '',
      projectPath,
      promptNumber,
    });
  }

  return {
    ok: status === 'completed' && artifact.ok,
    status,
    parsed,
    artifact,
    reportFiles: files,
    reason: status !== 'completed' ? 'non-success-status' : artifact.ok ? 'terminal-report-artifact' : 'artifact-missing',
  };
}

const TERMINAL_COMMIT_GRACE_MS = 30 * 60 * 1000;

function commitIsNotAfterTerminalTime(committedAt, endTimeIso) {
  const endTime = endTimeIso ? new Date(endTimeIso).getTime() : NaN;
  if (!Number.isFinite(endTime)) return true;
  const commitTime = committedAt ? new Date(committedAt).getTime() : NaN;
  if (!Number.isFinite(commitTime)) return true;
  return commitTime <= endTime + TERMINAL_COMMIT_GRACE_MS;
}

// "#017" and "#17" are the same prompt: agents sometimes zero-pad the number
// in commit tags (Book #17 shipped as "(#017)", 2026-07-07), which made tag
// ownership fail AND made the run-window anti-steal guard read the commit as
// a DIFFERENT prompt's — the run finalized failed despite a clean ship.
// Canonicalize the numeric part (strip leading zeros, keep any letter suffix)
// on BOTH sides of every tag comparison, and let the tag regexes absorb
// leading zeros in the message.
function canonicalPromptTagLabel(value) {
  const v = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  const m = v.match(/^0*(\d+)([a-z]*)$/);
  return m ? `${m[1]}${m[2]}` : v;
}

export function commitBelongsToPrompt({ hashBefore, hashAfter, committedAt, spawnTimeIso, endTimeIso = null, promptNumber, message }) {
  if (!hashAfter || hashAfter === hashBefore) return false;

  const commitTime = committedAt ? new Date(committedAt).getTime() : NaN;
  const spawnTime = spawnTimeIso ? new Date(spawnTimeIso).getTime() : NaN;
  if (!Number.isFinite(commitTime) || !Number.isFinite(spawnTime) || commitTime < spawnTime) {
    return false;
  }
  if (!commitIsNotAfterTerminalTime(committedAt, endTimeIso)) return false;

  const label = canonicalPromptTagLabel(promptNumber);
  if (!label) return true;

  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:#|Prompt\\s*#|prompt\\s*#)0*${escaped}(?![a-z\\d])`, 'i')
    .test(String(message || ''));
}

function isRevertSubject(message) {
  return String(message || '').split(/\r?\n/, 1)[0].startsWith('Revert ');
}

/**
 * Resolve which commit to attribute to a prompt, in strict priority order, with
 * NO raw-HEAD fallback. Pure — no git/fs; the caller gathers the inputs.
 *
 * Priority:
 *   1. confirmed   — a commit the caller already validated belongs to this run
 *   2. tag         — newest recentCommits entry whose message references this number
 *   3. run-window  — newest recentCommits entry committed at/after spawn time
 *                    (recovers wrong-number-tagged commits, e.g. work for #2870
 *                     committed with a "#2203" message)
 *   4. none        — record "none"; NEVER stamp an unrelated HEAD
 *
 * A commit already attributed to a DIFFERENT prompt (isClaimedByOther) is never
 * reused at any tier — this prevents one commit being stamped on several prompts.
 *
 * @param {object} a
 * @param {string|number} a.promptNumber
 * @param {{hash:string}|null} [a.confirmed]
 * @param {Array<{hash:string, committedAt?:string, message?:string}>} [a.recentCommits] newest-first
 * @param {string|null} [a.spawnTimeIso] this run's start timestamp (prompts.started_at)
 * @param {string|null} [a.endTimeIso] this run's terminal timestamp (prompts.completed_at or result-file timestamp)
 * @param {(hash:string)=>boolean} [a.isClaimedByOther]
 * @param {boolean} [a.authoritativeRunCommits] recentCommits came from this run's persisted result file
 * @param {(hash:string)=>boolean} [a.isCommitReachable] optional reachability filter for candidate selection
 * @returns {{hash:string|null, source:'confirmed'|'tag'|'observed'|'run-file'|'none'}}
 */
export function resolveAttributedCommit({
  promptNumber,
  launchAttemptId = null,
  confirmed = null,
  recentCommits = [],
  spawnTimeIso = null,
  endTimeIso = null,
  isClaimedByOther = () => false,
  directEvidenceHashes = [],
  authoritativeRunCommits = false,
  isCommitReachable = null,
  allowCompletionLogOnly = false,
} = {}) {
  const label = canonicalPromptTagLabel(promptNumber);
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Same number-boundary guard as _promptCommitMessageRegex / commitBelongsToPrompt:
  // (?![a-z\d]) stops "#248" matching inside "#2480". 0* absorbs zero-padded
  // tags ("#017" for prompt 17) — see canonicalPromptTagLabel.
  const tagRe = label ? new RegExp(`(?:^|\\W)(?:Prompt\\s*#|prompt\\s*#|#)0*${escaped}(?![a-z\\d])`, 'i') : null;
  const spawnTime = spawnTimeIso ? new Date(spawnTimeIso).getTime() : NaN;
  // #3411 / #4752 upper bound: when the prompt's terminal time is known (a
  // re-resolve / restore / recheck of an already-finished prompt), no candidate
  // commit may come after the row lifetime. This applies before tag and run-window
  // attribution so a full-log restore cannot grab a later same-number commit.
  // Omitted (NaN) at live finalize, where the commit is fresh and the lower bound
  // alone is correct.
  const endMs = endTimeIso ? new Date(endTimeIso).getTime() : NaN;

  const norm = (h) => String(h || '').trim();
  const usable = (h) => {
    const v = norm(h).toLowerCase();
    return !!v && v !== 'no commit detected' && v !== 'none' && v !== '(pending)' && v !== 'n/a' && v !== 'pending';
  };
  const claimed = (h) => { try { return isClaimedByOther(norm(h)) === true; } catch { return false; } };
  const reachable = (h) => {
    if (typeof isCommitReachable !== 'function') return true;
    try { return isCommitReachable(norm(h)) === true; } catch { return false; }
  };
  const direct = new Set((Array.isArray(directEvidenceHashes) ? directEvidenceHashes : [])
    .map(hash => norm(hash).toLowerCase()).filter(Boolean));
  const withinTerminalTime = (c) => commitIsNotAfterTerminalTime(c?.committedAt, endTimeIso);
  // #2922m: the prompt number a commit's message explicitly tags, IF it isn't this
  // prompt (null otherwise). An explicit tag is ground-truth ownership — the run-window
  // GUESS below must not grab a commit tagged for a different, real prompt.
  const _tagNum = (msg) => {
    const m = String(msg || '').match(/(?:^|\W)(?:Prompt\s*#|#)(\d+[a-z]*)(?![a-z\d])/i);
    return m ? canonicalPromptTagLabel(m[1]) : null;
  };

  // 1) A persisted owner always wins. A matching tag can never steal it.
  const candidates = Array.isArray(recentCommits) ? recentCommits : [];
  const expectedRun = String(launchAttemptId || '').toLowerCase();
  const matchesRun = commit => !!expectedRun && commit?.runIds?.length === 1 && commit.runIds[0] === expectedRun;
  const conflictsWithRun = commit => Boolean(commit?.runIds?.length) && !matchesRun(commit);
  const conflict = commit => ({
    hash: null, source: 'none', classification: 'conflict',
    reasonCode: 'ATTRIBUTION_CONFLICT', rejectedCommit: norm(commit.hash),
  });
  const confirmedHash = usable(confirmed?.hash) ? norm(confirmed.hash) : null;
  if (confirmedHash && claimed(confirmedHash)) {
    return { hash: null, source: 'none', classification: 'conflict', reasonCode: 'ATTRIBUTION_CONFLICT', rejectedCommit: confirmedHash };
  }

  // 2) Direct runner/session commit evidence is positive ownership unless the
  // commit explicitly names another authoritative prompt number.
  if (confirmedHash && withinTerminalTime(confirmed)
    && (!authoritativeRunCommits || reachable(confirmedHash))) {
    const rec = candidates.find(c => sameCommitHash(c?.hash, confirmedHash)) || confirmed;
    const tag = _tagNum(rec?.runIds?.length ? String(rec?.message || '').split(/\r?\n/)[0] : rec?.message);
    if (conflictsWithRun(rec) || (matchesRun(rec) && tag && label && tag !== label)) return conflict(rec);
    if (tag && label && tag !== label) {
      return { hash: null, source: 'none', classification: 'ambiguous', reasonCode: 'ATTRIBUTION_AMBIGUOUS', rejectedCommit: confirmedHash };
    }
    if (!isBookkeepingOnlyCommit(rec) || (allowCompletionLogOnly && isCompletionLogOnlyCommit(rec))) {
      return { hash: confirmedHash, source: 'confirmed', classification: 'owned', reasonCode: null };
    }
  }

  // 3) Range commits are candidates only. Matching authoritative tag PLUS
  // corroborating run evidence (changed paths or an explicitly observed hash)
  // is required. Generic log/chore commits are never task commits.
  let ambiguous = null;
  const taggedFirst = [...candidates.filter(matchesRun), ...candidates.filter(c => !matchesRun(c))];
  for (const c of taggedFirst) {
    if (!usable(c?.hash) || !withinTerminalTime(c)) continue;
    if (authoritativeRunCommits && !reachable(c.hash)) continue;
    const t = c?.committedAt ? new Date(c.committedAt).getTime() : NaN;
    if (Number.isFinite(spawnTime) && Number.isFinite(t) && t < spawnTime) continue;
    const subject = String(c?.message || '').split(/\r?\n/)[0];
    const tag = _tagNum(c.runIds?.length ? subject : c?.message);
    if (conflictsWithRun(c)) {
      if (tag === label || direct.has(norm(c.hash).toLowerCase())) return conflict(c);
      continue;
    }
    if (tag && label && tag !== label) {
      if (matchesRun(c)) return conflict(c);
      continue;
    }
    const hasRunEvidence = direct.has(norm(c.hash).toLowerCase()) || commitTouchedFiles(c).length > 0;
    if (claimed(c.hash)) {
      if (((matchesRun(c) || tag === label) && hasRunEvidence) || direct.has(norm(c.hash).toLowerCase())) {
        return { hash: null, source: 'none', classification: 'conflict', reasonCode: 'ATTRIBUTION_CONFLICT', rejectedCommit: norm(c.hash) };
      }
      continue;
    }
    if ((matchesRun(c) || tagRe?.test(String(c?.message || '')))
      && (hasRunEvidence || authoritativeRunCommits)
      && (!isBookkeepingOnlyCommit(c) || (allowCompletionLogOnly && isCompletionLogOnlyCommit(c)))) {
      return { hash: norm(c.hash), source: direct.has(norm(c.hash).toLowerCase()) ? 'observed' : 'tag', classification: 'owned', reasonCode: null };
    }
    if ((!isBookkeepingOnlyCommit(c) || (allowCompletionLogOnly && isCompletionLogOnlyCommit(c))) && (tag === label || hasRunEvidence)) ambiguous ||= norm(c.hash);
  }

  // The runner's result file is the durable boundary of the run. Once matching
  // tags have had priority, its newest reachable substantive commit is stronger
  // evidence than a missing completion report/marker. Keep the foreign-tag and
  // existing-owner guards so concurrent work cannot be silently stolen.
  if (authoritativeRunCommits) {
    for (const c of candidates) {
      if (!usable(c?.hash) || !withinTerminalTime(c) || !reachable(c.hash)) continue;
      const t = c?.committedAt ? new Date(c.committedAt).getTime() : NaN;
      if (Number.isFinite(spawnTime) && Number.isFinite(t) && t < spawnTime) continue;
      const tag = _tagNum(c?.message);
      if (tag && label && tag !== label) continue;
      if (conflictsWithRun(c) || claimed(c.hash) || isBookkeepingOnlyCommit(c)) continue;
      return { hash: norm(c.hash), source: 'run-file', classification: 'owned', reasonCode: null };
    }
  }

  return ambiguous
    ? { hash: null, source: 'none', classification: 'ambiguous', reasonCode: 'ATTRIBUTION_AMBIGUOUS', rejectedCommit: ambiguous }
    : { hash: null, source: 'none', classification: 'none', reasonCode: 'ATTRIBUTION_NONE' };
}

function commitTouchedFiles(commit) {
  const candidates = [
    commit?.files,
    commit?.touchedFiles,
    commit?.changedFiles,
    commit?.paths,
  ];
  for (const value of candidates) {
    if (Array.isArray(value)) return value.map(file => String(file || '').trim()).filter(Boolean);
  }
  return [];
}

function metadataObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// This is deliberately metadata-only. A title containing "audit" is not a
// declaration and must never relax the normal implementation-commit policy.
export function isDeclaredReadOnlyAudit(prompt = {}, result = {}, expectedOutcome = null) {
  const promptMetadata = metadataObject(prompt?.metadata);
  const resultMetadata = metadataObject(result?.metadata);
  const promptType = String(
    prompt?.promptType ?? prompt?.prompt_type ?? prompt?.type
      ?? promptMetadata.promptType ?? promptMetadata.prompt_type ?? promptMetadata.type
      ?? result?.promptType ?? result?.prompt_type ?? result?.type
      ?? resultMetadata.promptType ?? resultMetadata.prompt_type ?? resultMetadata.type
      ?? '',
  ).trim().toLowerCase();
  const outcome = String(expectedOutcome
    ?? result?.expectedOutcome ?? result?.expected_outcome
    ?? prompt?.expectedOutcome ?? prompt?.expected_outcome
    ?? '').trim().toLowerCase();
  return promptType === 'audit' || isCommitlessExpectedOutcome(outcome);
}

export function isCompletionLogOnlyCommit(commit) {
  const files = commitTouchedFiles(commit);
  return files.length > 0 && files.every(file => /^COMPLETION_LOG(?:\.[^.]+)?(?:\.archive)?\.md$/i.test(file.replace(/\\/g, '/')));
}

function normalizeRepoPath(file) {
  return String(file || '').trim().replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+/g, '/');
}

function isDiagnosticArtifactPath(file) {
  const path = normalizeRepoPath(file);
  if (!path) return false;
  if (/^COMPLETION_LOG(?:\.[^.]+)?(?:\.archive)?\.md$/i.test(path)) return true;
  if (/^(?:context\/audits|context\/run-notes|context\/handoffs|context\/backups|\.orbit\/runs)\//i.test(path)) return true;
  if (/^(?:context\/)?(?:audits?\/)?audit-[A-Za-z0-9._-]+\.md$/i.test(path)) return true;
  if (/^(?:context\/)?(?:completion|session|report)-[A-Za-z0-9._-]+\.md$/i.test(path)) return true;
  if (/^context\/[^/]+\/(?:audit|completion|session|report)-[A-Za-z0-9._-]+\.md$/i.test(path)) return true;
  return false;
}

export function parseOutcomePathList(value) {
  if (Array.isArray(value)) return value.map(normalizeRepoPath).filter(Boolean);
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed.map(normalizeRepoPath).filter(Boolean) : [];
  } catch {
    return text.split(/[\r\n,]+/).map(normalizeRepoPath).filter(Boolean);
  }
}

export function isArtifactOnlyCommit(commit) {
  const files = commitTouchedFiles(commit);
  return files.length > 0 && files.every(isDiagnosticArtifactPath);
}

// The read-only audit exception is narrower than the broader diagnostic-artifact
// category above: every changed path must be a report under context/audits/.
export function isAuditArtifactOnlyCommit(commit) {
  const files = commitTouchedFiles(commit).map(normalizeRepoPath);
  return files.length > 0 && files.every(file => /^context\/audits\//i.test(file));
}

export function artifactCommitMatchesExpectedOutcome(commit, expectedOutcome, outcomePaths = []) {
  if (String(expectedOutcome || '').trim().toLowerCase() !== 'file_write') return false;
  const files = commitTouchedFiles(commit).map(normalizeRepoPath);
  if (!files.length) return false;
  const declared = new Set(parseOutcomePathList(outcomePaths));
  if (!declared.size) return false;
  return files.every(file => declared.has(file));
}

// Attribution proves ownership; this existing filter separately proves that a
// commit satisfies the requested outcome, for recorded and inferred work alike.
export function filterImplementationCommits(commits, {
  declaredReadOnlyAudit = false,
  commitlessExpectedOutcome = false,
  explicitDbChangeExpected = false,
  expectedOutcome = 'commit',
  outcomePaths = [],
} = {}) {
  return commits.filter(commit => {
    // A read-only audit may commit its report or required completion-log entry.
    if (declaredReadOnlyAudit && (isAuditArtifactOnlyCommit(commit) || isCompletionLogOnlyCommit(commit))) return true;
    if (commitlessExpectedOutcome || explicitDbChangeExpected) return false;
    if (isBookkeepingOnlyCommit(commit)) return false;
    if (!isArtifactOnlyCommit(commit)) return true;
    return artifactCommitMatchesExpectedOutcome(commit, expectedOutcome, outcomePaths);
  });
}

export function evaluateFileWriteOutcomeEvidence({
  projectPath = '',
  launchTimeIso = null,
  outcomePaths = [],
  commits = [],
} = {}) {
  const declared = parseOutcomePathList(outcomePaths);
  const launchMs = launchTimeIso ? new Date(launchTimeIso).getTime() : NaN;
  const touchedByCommit = [];
  const missing = [];
  const touchedByMtime = [];
  const staleExisting = [];
  const relatedArtifacts = [];

  const declaredSet = new Set(declared);
  for (const commit of Array.isArray(commits) ? commits : []) {
    const files = commitTouchedFiles(commit).map(normalizeRepoPath);
    for (const file of files) {
      if (declaredSet.has(file) && !touchedByCommit.includes(file)) touchedByCommit.push(file);
      else if (declared.some(expected => file.endsWith(expected) || expected.endsWith(file))) {
        relatedArtifacts.push(file);
      }
    }
  }

  for (const file of declared) {
    if (touchedByCommit.includes(file)) continue;
    const abs = join(projectPath || '.', file);
    try {
      const st = statSync(abs);
      const mtimeMs = Number(st.mtimeMs);
      if (Number.isFinite(launchMs) && Number.isFinite(mtimeMs) && mtimeMs >= launchMs) {
        touchedByMtime.push(file);
      } else {
        staleExisting.push(file);
      }
    } catch {
      missing.push(file);
    }
  }

  const produced = declared.length > 0 && declared.every(file =>
    touchedByCommit.includes(file) || touchedByMtime.includes(file));
  return {
    ok: produced,
    expectedPaths: declared,
    touchedByCommit,
    touchedByMtime,
    staleExisting,
    missing,
    relatedArtifacts: [...new Set(relatedArtifacts)],
    reason: produced ? 'file-write-produced'
      : missing.length ? 'expected-path-missing'
        : staleExisting.length ? 'expected-path-not-touched-after-launch'
          : declared.length ? 'expected-path-not-produced'
            : 'no-expected-paths',
  };
}

export function isBookkeepingOnlyCommit(commit) {
  const message = String(commit?.message || '');
  return isCompletionLogOnlyCommit(commit)
    || /\[orbit-auto\]/i.test(message)
    || /completion[_ -]log/i.test(message)
    || /^\s*MCP:/i.test(message)
    || /rebuild completion log/i.test(message)
    || /de-?mojibake/i.test(message)
    || /^\s*(?:\[[^\]]+\]\s*)*chore(?:\([^)]*\))?:/i.test(message);
}

function sameCommitHash(a, b) {
  const left = String(a || '').trim().toLowerCase();
  const right = String(b || '').trim().toLowerCase();
  return !!left && !!right && (left === right || left.startsWith(right) || right.startsWith(left));
}

function commitShortHash(commitHash, fallback = null) {
  const value = String(fallback || commitHash || '').trim();
  return value ? value.slice(0, 8) : null;
}

// ── Single-authority terminal-state consistency (#4676) ──────────────────────
// A prompt's exposed status rides in THREE fields that must never disagree on any
// surface (dashboard card, /queue/all, History/completion detail):
//   status / displayStatus  — the plain-English headline bucket
//   finalState              — the machine terminal state
//   terminalReason.state    — the self-explaining diagnostic
// These sets classify a terminalReason.state as POSITIVE (a ship / done) or a
// FAILURE so one guard can detect and repair a contradiction — e.g. a status=failed
// row still carrying a stale SHIPPED reason (#4658/#4643/#4644/#4666), or a
// status=completed row carrying a WORK_NOT_COMMITTED reason. Read-time only; never
// mutates DB rows or completion-log entries.
export const POSITIVE_TERMINAL_STATES = new Set([
  'SHIPPED', 'COMPLETED_UNVERIFIED', 'DEPLOYED', 'AUDIT_NO_COMMIT', 'ALREADY_DONE',
]);
export const FAILURE_TERMINAL_STATES = new Set([
  'WORK_NOT_COMMITTED', 'FAILED', 'FAILED_RETRIED', 'STALLED_NO_COMMIT',
  'LAUNCH_NOT_ACCEPTED', 'LAUNCH_NO_FIRST_TURN', 'AUTH_FAILED', 'NEVER_RAN',
  'ATTRIBUTION_NONE', 'ATTRIBUTION_AMBIGUOUS', 'ATTRIBUTION_CONFLICT',
  'DESTRUCTIVE_GUARD_UNAVAILABLE',
  'ENVIRONMENT_FAILURE',
  'VERIFICATION_FAILED',
  'VERIFICATION_UNREPORTED',
]);
export const INTERMEDIATE_TERMINAL_STATES = new Set([
  'COMMITTED_LOCAL_UNPUSHED',
  // #4998 — committed, but the served bundle is stale. Neither a positive ship
  // nor a failure, so status-consistency guards must not flip it either way.
  'NEEDS_REBUILD',
]);
const API_EXECUTOR_ROUTE_RUNNERS = new Set(['deepseek', 'minimax', 'ollama', 'lmstudio', 'custom', 'api-executor']);

function parseRowMetadata(row = {}) {
  const raw = row?.metadata ?? row?.meta ?? null;
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isApiExecutorFinalizationRoute(row = {}, rawEvidence = {}) {
  const meta = parseRowMetadata(row);
  const values = [
    rawEvidence?.label,
    rawEvidence?.route,
    rawEvidence?.runner,
    rawEvidence?.resolvedRunner,
    rawEvidence?.resolvedProvider,
    row?.runner,
    row?.resolvedRunner,
    row?.resolved_runner,
    row?.resolvedProvider,
    row?.resolved_provider,
    meta?.runner,
    meta?.resolvedRunner,
    meta?.resolved_runner,
    meta?.resolvedProvider,
    meta?.resolved_provider,
  ].map(value => String(value || '').trim().toLowerCase()).filter(Boolean);
  if (values.includes('api-executor')) return true;
  const outputFormat = String(
    rawEvidence?.outputFormat
    || row?.outputFormat
    || row?.output_format
    || meta?.outputFormat
    || meta?.output_format
    || '',
  ).trim().toLowerCase();
  if (outputFormat === 'api-executor-raw') return true;
  return values.some(value => API_EXECUTOR_ROUTE_RUNNERS.has(value));
}

/**
 * Force a terminalReason to agree with the resolved display status. A 'completed'
 * headline must never carry a failure reason; a 'failed' headline must never carry
 * a positive (shipped/unverified) reason. Returns the ORIGINAL reason when already
 * consistent, or a synthesized matching reason otherwise. Pure — never mutates input.
 *
 * @param {string|null} displayStatus  the resolved headline bucket (completed/failed/…)
 * @param {object|null} terminalReason
 * @param {{commit?:string|null}} [opts]
 * @returns {object|null}
 */
export function reconcileTerminalReasonForDisplay(displayStatus, terminalReason, { commit = null } = {}) {
  const d = String(displayStatus || '').toLowerCase();
  const state = terminalReason?.state ? String(terminalReason.state).toUpperCase() : null;
  if (!state) return terminalReason || null;
  if (resolveAuthoritativeNoChange({ row: {}, terminalReason }).authoritative) return terminalReason;
  if (d === 'completed' && FAILURE_TERMINAL_STATES.has(state)) {
    const shortHash = commit ? String(commit).trim().slice(0, 8) : null;
    return shortHash
      ? { state: 'SHIPPED', headline: `Shipped · ${shortHash}`, evidence: { commit: String(commit).trim(), shortHash, source: 'status-reconcile' } }
      : { state: 'COMPLETED_UNVERIFIED', headline: 'Completed', evidence: { commit: null, source: 'status-reconcile' } };
  }
  if (d === 'failed' && POSITIVE_TERMINAL_STATES.has(state)) {
    return { state: 'WORK_NOT_COMMITTED', headline: 'No implementation commit found', evidence: { commit: null, source: 'status-reconcile' } };
  }
  return terminalReason;
}

/**
 * #4676 — final belt-and-suspenders guard applied to an ALREADY-assembled payload
 * item just before serialization. Reconciles finalState AND terminalReason against
 * the item's resolved display status so no surface can emit a contradictory triple
 * (e.g. status=completed + finalState=FAILED, or status=failed + terminalReason=SHIPPED)
 * even if an overlay/merge left them out of sync. Pure — returns the corrected pair.
 *
 * @param {{status?:string|null, finalState?:string|null, terminalReason?:object|null, commit?:string|null}} item
 * @returns {{finalState:string|null, terminalReason:object|null}}
 */
export function reconcileExposedStatusTriple({ status = null, finalState = null, terminalReason = null, commit = null } = {}) {
  const noChange = resolveAuthoritativeNoChange({ row: {}, terminalReason });
  if (noChange.authoritative) {
    return { finalState: noChange.finalState, terminalReason: noChange.terminalReason };
  }
  const d = String(status || '').toLowerCase();
  let outFinalState = finalState || null;
  const fs = outFinalState ? String(outFinalState).toUpperCase() : null;
  if (d === 'completed' && fs && FAILURE_TERMINAL_STATES.has(fs)) {
    outFinalState = commit ? 'SHIPPED' : 'COMPLETED_UNVERIFIED';
  } else if (d === 'failed' && fs && POSITIVE_TERMINAL_STATES.has(fs)) {
    outFinalState = 'FAILED';
  }
  return {
    finalState: outFinalState,
    terminalReason: reconcileTerminalReasonForDisplay(d, terminalReason, { commit }),
  };
}

export function normalizeExposedFinalization({
  status = null,
  terminalReason = null,
  commit = null,
  commitRecord = null,
  expectedOutcome = 'commit',
  hasImplementationCommit = false,
  source = 'unknown',
} = {}) {
  const originalTerminalReason = terminalReason && typeof terminalReason === 'object'
    ? terminalReason
    : null;
  const normalized = {
    status: String(status || '').toLowerCase() || null,
    finalState: null,
    terminalReason: originalTerminalReason,
    originalTerminalReason: null,
    repaired: false,
    repairSource: null,
  };

  if (originalTerminalReason?.state === 'COMMITTED_LOCAL_UNPUSHED'
    && originalTerminalReason?.evidence?.remoteConfirmed !== true) {
    normalized.status = 'partial';
    normalized.finalState = 'COMMITTED_LOCAL_UNPUSHED';
    normalized.terminalReason = originalTerminalReason;
    return normalized;
  }

  const noChange = resolveAuthoritativeNoChange({ row: {}, terminalReason: originalTerminalReason });
  if (noChange.authoritative) {
    normalized.status = 'completed';
    normalized.finalState = noChange.finalState;
    normalized.terminalReason = noChange.terminalReason;
    return normalized;
  }

  // Explicit verification failures remain blocking. Unanswered verification is
  // advisory (#6190), so verified implementation evidence may promote it below.
  if (originalTerminalReason?.state === 'VERIFICATION_FAILED') {
    normalized.status = 'partial';
    normalized.finalState = originalTerminalReason.state;
    normalized.terminalReason = originalTerminalReason;
    return normalized;
  }

  if (hasImplementationCommit) {
    const shortHash = commitShortHash(commit, commitRecord?.shortHash);
    const subject = String(commitRecord?.message || '').split(/\r?\n/)[0].trim();
    const staleNegative = originalTerminalReason?.state === 'FAILED'
      || originalTerminalReason?.state === 'WORK_NOT_COMMITTED';
    normalized.status = 'completed';
    normalized.finalState = 'SHIPPED';
    normalized.terminalReason = {
      ...(originalTerminalReason?.state === 'SHIPPED' ? originalTerminalReason : {}),
      state: 'SHIPPED',
      headline: shortHash ? `Shipped · ${shortHash}` : 'Shipped',
      evidence: {
        ...(originalTerminalReason?.state === 'SHIPPED' && originalTerminalReason?.evidence ? originalTerminalReason.evidence : {}),
        commit: String(commit || '').trim() || null,
        shortHash,
        subject: subject || null,
        source,
      },
    };
    if (staleNegative) {
      normalized.originalTerminalReason = originalTerminalReason;
      normalized.repaired = true;
      normalized.repairSource = 'implementation-commit';
    }
    return normalized;
  }

  const normalizedStatus = normalized.status;
  const expectsCommit = String(expectedOutcome || 'commit').toLowerCase() === 'commit';
  if (originalTerminalReason?.state === 'COMPLETED_UNVERIFIED') {
    if (expectsCommit && !hasImplementationCommit) {
      normalized.status = 'failed';
      normalized.finalState = 'WORK_NOT_COMMITTED';
      normalized.terminalReason = {
        ...originalTerminalReason,
        state: 'WORK_NOT_COMMITTED',
        headline: 'Completed report found, but the expected implementation commit was not verified.',
        evidence: {
          ...(originalTerminalReason.evidence || {}),
          commit: null,
          expectedOutcome: 'commit',
        },
      };
      return normalized;
    }
    normalized.status = normalizedStatus || 'completed';
    normalized.finalState = 'COMPLETED_UNVERIFIED';
    normalized.terminalReason = originalTerminalReason;
    return normalized;
  }
  if (normalizedStatus === 'completed' && expectsCommit) {
    normalized.status = 'failed';
    normalized.finalState = 'WORK_NOT_COMMITTED';
    normalized.terminalReason = originalTerminalReason?.state
      ? originalTerminalReason
      : {
          state: 'WORK_NOT_COMMITTED',
          headline: 'No implementation commit found',
          evidence: { commit: null, expectedOutcome: 'commit' },
        };
    return normalized;
  }
  if (normalizedStatus === 'completed') normalized.finalState = 'SHIPPED';
  else if (normalizedStatus === 'failed') normalized.finalState = 'FAILED';
  else if (normalizedStatus === 'cancelled') normalized.finalState = 'CANCELLED';
  else if (normalizedStatus === 'partial') normalized.finalState = 'PARTIAL';
  else normalized.finalState = normalizedStatus ? normalizedStatus.toUpperCase() : null;

  const state = originalTerminalReason?.state || null;
  if (normalizedStatus === 'completed' && (state === 'FAILED' || state === 'WORK_NOT_COMMITTED')) {
    normalized.originalTerminalReason = originalTerminalReason;
    normalized.repaired = true;
    normalized.repairSource = String(expectedOutcome || '').toLowerCase() === 'commit'
      ? 'status-terminal-reason-consistency'
      : 'non-commit-status-terminal-reason-consistency';
    normalized.terminalReason = null;
  }
  return normalized;
}

function finalizationDisplayStatus(finalState, status) {
  const state = String(finalState || '').toUpperCase();
  if (state === 'SHIPPED' || state === 'COMPLETED_UNVERIFIED' || state === 'ALREADY_DONE') return 'completed';
  if (state === 'COMMITTED_LOCAL_UNPUSHED' || state === 'NEEDS_REBUILD') return 'partial';
  if (state === 'WORK_NOT_COMMITTED' || state === 'FAILED' || state === 'STALLED_NO_COMMIT' || state === 'LAUNCH_NOT_ACCEPTED' || state === 'PTY_UNAVAILABLE'
    || state === 'ATTRIBUTION_NONE' || state === 'ATTRIBUTION_AMBIGUOUS' || state === 'ATTRIBUTION_CONFLICT') return 'failed';
  if (state === 'CANCELLED') return 'cancelled';
  if (state === 'PARTIAL') return 'partial';
  if (state === 'NEEDS_INPUT') return 'needs_input';
  return String(status || '').toLowerCase() || null;
}

function defaultUserFacingNote({ finalState, status, terminalReason, liveProcess = null, evidenceSource = null } = {}) {
  const state = String(finalState || '').toUpperCase();
  if ((state === 'SHIPPED' || state === 'COMPLETED_UNVERIFIED') && liveProcess?.alive) {
    return 'Completed — Codex reported the task finished. Wrapper process is still cleaning up.';
  }
  if (state === 'COMPLETED_UNVERIFIED') {
    return 'Completed unverified — process exited without a verifiable artifact.';
  }
  if (state === 'ALREADY_DONE') return 'Already done — no change';
  if (state === 'LAUNCH_NOT_ACCEPTED' || state === 'LAUNCH_NO_FIRST_TURN' || state === 'PTY_UNAVAILABLE') {
    return terminalReason?.headline || 'Orbit could not start the selected agent or detect its first turn. No work ran, and it is safe to retry.';
  }
  if (state === 'SHIPPED') return terminalReason?.headline || 'Completed.';
  if (state === 'NEEDS_INPUT' || status === 'needs_input' || status === 'awaiting_input') {
    return terminalReason?.headline || 'Waiting for user input.';
  }
  if (state === 'WORK_NOT_COMMITTED') return terminalReason?.headline || 'Completed report found, but no implementation commit was verified.';
  if (state === 'ATTRIBUTION_NONE' || state === 'ATTRIBUTION_AMBIGUOUS' || state === 'ATTRIBUTION_CONFLICT') {
    return terminalReason?.headline || 'Orbit could not attribute a task commit to this run.';
  }
  if (state === 'FAILED') return terminalReason?.headline || 'Failed.';
  if (evidenceSource) return terminalReason?.headline || `Resolved from ${evidenceSource}.`;
  return terminalReason?.headline || null;
}

export function preferSpecificTerminalNote({ capturedAgentResult = null, fallbackNote = null, terminalReason = null } = {}) {
  const captured = String(capturedAgentResult || '').trim();
  const generic = /^(?:superseded stale row|recovered stalled running row|no live agent process)/i;
  const specificFailure = /\b(?:dirty|stop(?:ped)?|error|fail(?:ed|ure)?|refus(?:ed|ing)|conflict|cancel(?:led)?|timeout|timed out|auth(?:entication)?)\b/i;
  if (captured && !generic.test(captured) && specificFailure.test(captured)) return captured;
  return String(fallbackNote || terminalReason?.headline || captured || '').trim() || null;
}

/** Pull a recorded worktree observation off whichever carrier has it. */
export function runWorktreeObservationFrom(...carriers) {
  for (const carrier of carriers) {
    if (!carrier) continue;
    let metadata = carrier;
    if (typeof carrier === 'string') {
      try { metadata = JSON.parse(carrier); } catch { continue; }
    }
    if (!metadata || typeof metadata !== 'object') continue;
    const direct = metadata.runWorktreeObservation
      ?? metadata.worktreeObservation
      ?? (typeof metadata.metadata === 'string'
        ? runWorktreeObservationFrom(metadata.metadata)
        : metadata.metadata?.runWorktreeObservation);
    if (direct && typeof direct === 'object') return direct;
  }
  return null;
}

/**
 * #6817 — say what was observed, not what it probably means.
 *
 * This sentence used to end "No work ran, and it is safe to retry." Orbit knows
 * one thing here: it did not detect an accepted first turn. Whether the agent
 * wrote anything is a fact about a filesystem this path had never read. For
 * q11218 it had written a great deal — 894 insertions across 14 files and six
 * new files — and the card said none of it existed. Slot reuse runs
 * `git clean -ffd`, so an untracked file the operator was told did not exist is
 * gone the moment the slot is reclaimed.
 *
 * `observation` is the result of observeRunWorktreeContents(). Absent it, the
 * message says the tree has not been checked rather than pretending it is empty.
 */
export function launchNotAcceptedUserMessage(runner, observation = null) {
  const normalized = String(runner || '').trim().toLowerCase();
  const agent = normalized === 'antigravity' || normalized === 'agy'
    ? 'the Google agent'
    : normalized === 'claude'
      ? 'Claude'
      : normalized === 'codex'
        ? 'Codex'
        : 'the selected agent';
  const observed = `Launch failed — Orbit started ${agent} but did not detect an accepted first turn.`;
  const dirtyPaths = Number(observation?.dirtyPaths);
  if (!observation || !Number.isFinite(dirtyPaths)) {
    return `${observed} Orbit has not inspected the run worktree, so it cannot say whether the agent wrote anything — check it before retrying.`;
  }
  if (dirtyPaths === 0) {
    return `${observed} The run worktree was checked and holds no uncommitted work, so it is safe to retry.`;
  }
  const untracked = Number(observation?.untracked);
  const untrackedNote = Number.isFinite(untracked) && untracked > 0
    ? ` ${untracked} untracked, which slot reuse deletes.`
    : '';
  const where = observation?.worktreePath ? ` at ${observation.worktreePath}` : '';
  return `${observed} The run worktree${where} holds ${dirtyPaths} uncommitted path${dirtyPaths === 1 ? '' : 's'}.${untrackedNote} Preserve or review it before retrying.`;
}

function launchPreparationFrom(...carriers) {
  for (const carrier of carriers) {
    if (!carrier) continue;
    let value = carrier;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch { continue; }
    }
    if (!value || typeof value !== 'object') continue;
    const metadata = typeof value.metadata === 'string'
      ? (() => { try { return JSON.parse(value.metadata); } catch { return {}; } })()
      : value.metadata || value;
    const preparation = metadata?.launchPreparation;
    if (preparation && typeof preparation === 'object') return preparation;
  }
  return null;
}

export function preRegistrationLaunchFailureUserMessage(runner, preparation = null, blocker = null) {
  const normalized = String(runner || '').trim().toLowerCase();
  const agent = normalized === 'antigravity' || normalized === 'agy'
    ? 'the Google agent'
    : normalized === 'claude'
      ? 'Claude'
      : normalized === 'codex'
        ? 'Codex'
        : 'the selected agent';
  const stage = String(preparation?.stage || blocker?.lifecycleStage || 'pre-registration');
  const reason = String(blocker?.reason || preparation?.reason || '').trim();
  return `Launch stopped before ${agent} was registered at ${stage}.${reason ? ` ${reason}` : ''}`;
}

function normalizedExpectedOutcome(value) {
  return String(value ?? '').trim().toLowerCase() || null;
}

function expectedOutcomeSourceFrom(...values) {
  for (const value of values) {
    if (!value) continue;
    if (typeof value === 'object') {
      const source = String(value.expectedOutcomeSource ?? value.expected_outcome_source ?? '').trim().toLowerCase();
      if (source) return source;
      continue;
    }
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        const source = String(parsed?.expectedOutcomeSource ?? parsed?.expected_outcome_source ?? '').trim().toLowerCase();
        if (source) return source;
      } catch { /* not metadata JSON */ }
    }
  }
  return null;
}

export function resolveStrictExpectedOutcome({
  rowExpectedOutcome = null,
  expectedOutcomeSource = null,
  resultExpectedOutcome = null,
  resultExpectsCommit = null,
  promptExpectsCommit = null,
} = {}) {
  const rowExpected = normalizedExpectedOutcome(rowExpectedOutcome);
  const resultExpected = normalizedExpectedOutcome(resultExpectedOutcome);
  const resultRequiresCommit = resultExpectsCommit === true || resultExpected === 'commit';
  const promptRequiresCommit = promptExpectsCommit === true;
  const stricterCommitExpectation = resultRequiresCommit || promptRequiresCommit;
  // The queue row is the contract approved at the gate. Older runners often
  // serialize expectsCommit:true by default, even for an inferred AUDIT: row;
  // that stale transport value must not turn a no-commit audit into a commit
  // requirement after approval.
  const explicitNonCommit = !!rowExpected && rowExpected !== 'commit'
    && (String(expectedOutcomeSource || '').trim().toLowerCase() === 'explicit' || rowExpected === 'none');
  const mismatch = stricterCommitExpectation && !!rowExpected && rowExpected !== 'commit' && !explicitNonCommit;
  const expectedOutcome = mismatch
    ? 'commit'
    : (resultExpected || rowExpected || (resultExpectsCommit === false || promptExpectsCommit === false ? 'none' : 'commit'));
  return {
    expectedOutcome,
    mismatch,
    reasonCode: mismatch ? 'expected-outcome-mismatch' : null,
    note: mismatch
      ? `Expected-outcome mismatch: queue row recorded "${rowExpected}", but result evidence requires an implementation commit; using "commit".`
      : null,
  };
}

function parsedRowTerminalReason(row) {
  const raw = row?.terminal_reason ?? row?.terminalReason ?? null;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return null;
}

export function planTerminalFailureClaim(row) {
  const status = String(row?.status || '').toLowerCase();
  const terminalReason = parsedRowTerminalReason(row);
  const recoverableSalvage = status === 'completed'
    && String(terminalReason?.state || '').toUpperCase() === 'COMPLETED_UNVERIFIED';
  const terminal = ['completed', 'partial', 'failed', 'needs_input', 'cancelled', 'superseded', 'stuck', 'timeout'].includes(status);
  return {
    action: (!terminal || recoverableSalvage) ? 'fail' : 'skip',
    recoverableSalvage,
    terminalReason,
  };
}

export function appendResultFileSalvageMetadata(row, salvage = {}) {
  let metadata = {};
  const rawMetadata = row?.metadata;
  if (rawMetadata && typeof rawMetadata === 'object') metadata = { ...rawMetadata };
  else if (typeof rawMetadata === 'string') {
    try { metadata = JSON.parse(rawMetadata) || {}; } catch { metadata = {}; }
  }
  const supplementary = {
    source: salvage.source || 'result-file-recovery',
    resultFile: salvage.resultFile || null,
    reportSeenAt: salvage.reportSeenAt || null,
    reportStatus: salvage.reportStatus || null,
    reportedCommit: salvage.reportedCommit || null,
    verifiedCommit: salvage.verifiedCommit || null,
  };
  const previous = Array.isArray(metadata.salvageResultFileEvidence)
    ? metadata.salvageResultFileEvidence
    : [];
  const signature = JSON.stringify(supplementary);
  if (!previous.some(item => JSON.stringify(item) === signature)) {
    metadata.salvageResultFileEvidence = [...previous, supplementary].slice(-5);
  }
  if (metadata.fieldNotes?.humanWritten !== true) {
    const detail = supplementary.resultFile ? ` (${supplementary.resultFile})` : '';
    const salvageNote = `Supplementary result-file evidence recovered after terminal failure${detail}.`;
    const existing = String(metadata.notes || '').trim();
    if (!existing.includes(salvageNote)) metadata.notes = existing ? `${existing}\n\n${salvageNote}` : salvageNote;
  }
  return metadata;
}

export function planResultFileRecovery(row, salvage = {}) {
  const status = String(row?.status || '').toLowerCase();
  if (status === 'running') return { action: 'complete', metadata: null };
  if (status === 'failed') {
    return { action: 'attach', metadata: appendResultFileSalvageMetadata(row, salvage) };
  }
  return { action: 'skip', metadata: null };
}

function persistenceForNormalized({ status, terminalReason, report = {}, commit = null } = {}) {
  return {
    status: status || null,
    terminal_reason: terminalReason ? JSON.stringify(terminalReason) : null,
    report_seen_at: report.reportSeenAt || report.seenAt || null,
    report_status: report.status || null,
    report_summary: report.summary || null,
    reported_commit_hash: commit || report.reportedCommit || null,
    commit_verified_hash: report.verifiedCommit || null,
  };
}

export function resolveQueueFinalizationEvidence({
  row = null,
  lineageRows = [],
  status = null,
  terminalReason = null,
  commit = null,
  commitRecord = null,
  expectedOutcome = null,
  hasImplementationCommit = false,
  evidenceSource = 'row',
  rawEvidence = {},
  liveProcess = null,
  report = {},
  note = null,
  retryable = null,
  source = 'resolver',
  hasVerifiedOwnedTaskCommit = null,
  ownership = null,
  lineageOwnership = [],
} = {}) {
  const rawStatus = String(status ?? row?.status ?? '').toLowerCase() || null;
  let parsedTerminalReason = terminalReason && typeof terminalReason === 'object'
    ? terminalReason
    : (() => {
        const raw = terminalReason ?? row?.terminal_reason ?? row?.terminalReason ?? null;
        if (raw && typeof raw === 'object') return raw;
        if (typeof raw === 'string') {
          try { return JSON.parse(raw); } catch { return null; }
        }
        return null;
      })();
  parsedTerminalReason = normalizePreContractVerificationTerminalReason(row || {}, parsedTerminalReason);
  // A missing destructive-command guard blocks high-tier work before an agent
  // runs. This is a real, retryable failure — never infer a completed outcome
  // merely because it has no run report.
  if (rawStatus === 'guard_dead' && !hasImplementationCommit) {
    const reason = parsedTerminalReason && typeof parsedTerminalReason === 'object'
      ? { ...parsedTerminalReason, evidence: { ...(parsedTerminalReason.evidence || {}) } }
      : { evidence: {} };
    reason.state = 'DESTRUCTIVE_GUARD_UNAVAILABLE';
    reason.headline = String(reason.headline || row?.error || 'Destructive-command safety guard is unavailable; launch was blocked.').trim();
    reason.retryable = true;
    reason.evidence = { ...reason.evidence, source: reason.evidence?.source || evidenceSource, guardUnavailable: true };
    return {
      finalState: 'FAILED', displayStatus: 'failed', status: 'guard_dead', terminalReason: reason,
      retryable: true, evidenceSource, rawEvidence,
      persistence: persistenceForNormalized({ status: 'guard_dead', terminalReason: reason, report, commit }),
      note: note || reason.headline, source,
    };
  }
  const verificationState = String(parsedTerminalReason?.state || '').toUpperCase();
  if (verificationState === 'VERIFICATION_FAILED' && resolveVerdict(row) !== 'shipped') {
    const verifiedCommit = report?.verifiedCommit
      ?? row?.commit_verified_hash
      ?? row?.commitVerifiedHash
      ?? commit
      ?? null;
    return {
      verdict: 'partial',
      finalState: verificationState,
      displayStatus: 'partial',
      status: 'partial',
      terminalReason: parsedTerminalReason,
      retryable: retryable ?? true,
      verifiedOwnedTaskCommit: verifiedCommit,
      evidenceSource,
      rawEvidence,
      persistence: persistenceForNormalized({ status: 'partial', terminalReason: parsedTerminalReason, report, commit: verifiedCommit }),
      note: note || parsedTerminalReason.headline,
      source,
    };
  }
  const resolutionRow = {
    ...(row || {}),
    status: status ?? row?.status ?? null,
    report_status: report?.status ?? row?.report_status ?? row?.reportStatus ?? null,
  };
  const displayedOutcome = resolveDisplayedOutcome({
    row: resolutionRow,
    lineageRows,
    terminalReason: parsedTerminalReason,
    reportStatus: report?.status ?? row?.report_status ?? row?.reportStatus ?? null,
    verifiedCommitHash: report?.verifiedCommit ?? row?.commit_verified_hash ?? row?.commitVerifiedHash ?? commit ?? null,
    hasVerifiedOwnedTaskCommit,
    ownership,
    lineageOwnership,
  });
  if (displayedOutcome.verdict) {
    const authoritativeCommit = displayedOutcome.verifiedOwnedTaskCommit || commit || null;
    const normalizedTerminalReason = displayedOutcome.authoritativeShipped && authoritativeCommit
      ? {
          ...displayedOutcome.terminalReason,
          evidence: {
            ...(displayedOutcome.terminalReason?.evidence || {}),
            commit: authoritativeCommit,
            shortHash: String(authoritativeCommit).slice(0, 8),
            subject: commitRecord?.subject ?? null,
            source,
          },
        }
      : displayedOutcome.terminalReason;
    return {
      verdict: displayedOutcome.verdict,
      finalState: displayedOutcome.state,
      displayStatus: displayedOutcome.displayStatus,
      status: displayedOutcome.status,
      terminalReason: normalizedTerminalReason,
      retryable: displayedOutcome.retryable,
      verifiedOwnedTaskCommit: authoritativeCommit,
      authoritativeQueueRowId: displayedOutcome.authoritativeQueueRowId,
      authoritativeModel: displayedOutcome.authoritativeModel,
      evidenceSource: displayedOutcome.authoritativeShipped ? 'verdict-resolver' : evidenceSource,
      rawEvidence,
      persistence: persistenceForNormalized({
        status: displayedOutcome.status,
        terminalReason: normalizedTerminalReason,
        report,
        commit: authoritativeCommit,
      }),
      note: note || displayedOutcome.headline,
      originalTerminalReason: displayedOutcome.sessionDiagnostics,
      repaired: !!displayedOutcome.sessionDiagnostics,
      repairSource: displayedOutcome.sessionDiagnostics ? 'verdict-resolver' : null,
      canonicalLifecycle: displayedOutcome.canonicalLifecycle || null,
      normalizedCompletion: displayedOutcome.normalizedCompletion || null,
      canonicalVerdict: displayedOutcome.canonicalVerdict || null,
      source,
    };
  }
  const rawExpected = expectedOutcome
    ?? row?.expectedOutcome
    ?? row?.expected_outcome
    ?? null;
  const expectedResolution = resolveStrictExpectedOutcome({
    rowExpectedOutcome: rawExpected,
    expectedOutcomeSource: expectedOutcomeSourceFrom(row, row?.metadata, rawEvidence?.result, rawEvidence?.result?.metadata),
    resultExpectedOutcome: rawEvidence?.result?.expectedOutcome ?? rawEvidence?.result?.expected_outcome ?? null,
    resultExpectsCommit: rawEvidence?.result?.expectsCommit ?? rawEvidence?.resultExpectsCommit ?? null,
    promptExpectsCommit: rawEvidence?.promptExpectsCommit ?? null,
  });
  const expected = rawExpected == null && isApiExecutorFinalizationRoute(row, rawEvidence)
    ? 'none'
    : (expectedResolution.expectedOutcome || 'commit');
  const launchState = row?.launch_state ?? row?.launchState ?? rawEvidence?.launchState ?? null;
  const launchNotAccepted = String(parsedTerminalReason?.state || row?.failureClass || rawEvidence?.failureClass || '').toUpperCase() === 'LAUNCH_NOT_ACCEPTED'
    || row?.launchAccepted === false
    || rawEvidence?.launchAccepted === false;
  const noFirstTurn = rawEvidence?.noFirstTurn === true
    || launchState === 'no_first_turn'
    || (rawStatus === 'launch_failed' && !row?.report_seen_at && !parsedTerminalReason?.state);
  // #4676 — the runner's authoritative launch-failure verdict (row status
  // launch_failed) is terminal-truth and must NEVER be upgraded to
  // completed/unverified by a stale terminal_reason. #4659 (q8321) was a
  // launch_failed row carrying a COMPLETED_UNVERIFIED reason; without this guard the
  // COMPLETED_UNVERIFIED branch below flipped its displayStatus to 'completed'. A
  // launch_failed row that produced no implementation commit stays a failure end to
  // end. Guarded by !hasImplementationCommit so a genuine ship (impossible here, but
  // safe) is never coerced to a launch failure.
  const launchFailedRow = rawStatus === 'launch_failed' && !hasImplementationCommit;

  if (launchNotAccepted || noFirstTurn || launchFailedRow) {
    // Preserve a specific PTY-unavailable reason; otherwise synthesize a clean
    // runner-aware launch failure so a stale Codex label is never shown for Claude
    // or Google-tier runs.
    const parsedFailureState = String(parsedTerminalReason?.state || '').toUpperCase();
    const isPtyUnavailable = parsedFailureState === 'PTY_UNAVAILABLE';
    const failureState = isPtyUnavailable ? 'PTY_UNAVAILABLE' : 'LAUNCH_NOT_ACCEPTED';
    const failureRunner = parsedTerminalReason?.evidence?.runner
      ?? row?.runner
      ?? rawEvidence?.runner
      ?? rawEvidence?.result?.runner
      ?? null;
    const launchPreparation = launchPreparationFrom(row, rawEvidence, rawEvidence?.result);
    const preRegistrationFailure = launchPreparation?.registered === false;
    const dependencyBlocker = dependencyBaselineBlockerFromRow(row)
      || dependencyBaselineBlockerFromRow(rawEvidence)
      || dependencyBaselineBlockerFromRow(rawEvidence?.result);
    // #6817 — recorded by the pool-return path immediately before the tree is
    // salvaged and cleaned. Absent it, the message says so rather than claiming
    // the worktree was empty.
    const worktreeObservation = runWorktreeObservationFrom(rawEvidence, row);
    const launchHeadline = preRegistrationFailure
      ? preRegistrationLaunchFailureUserMessage(failureRunner, launchPreparation, dependencyBlocker)
      : launchNotAcceptedUserMessage(failureRunner, worktreeObservation);
    // Reuse an existing recognized launch-failure reason; otherwise synthesize one
    // so a stray COMPLETED_UNVERIFIED / SHIPPED reason can't leak its evidence blob
    // through on a launch failure.
    const reason = (parsedTerminalReason && (parsedFailureState === 'LAUNCH_NOT_ACCEPTED' || isPtyUnavailable))
      ? { ...parsedTerminalReason, evidence: { ...(parsedTerminalReason.evidence || {}) } }
      : {
          state: 'LAUNCH_NOT_ACCEPTED',
          headline: launchHeadline,
          evidence: {
            source: evidenceSource,
            launchState: launchState || null,
            runner: failureRunner,
            ...(preRegistrationFailure ? {
              registered: false,
              lifecycleStage: launchPreparation?.stage || dependencyBlocker?.lifecycleStage || 'pre-registration',
              dependency: dependencyBlocker || null,
            } : {}),
          },
        };
    reason.state = failureState;
    reason.headline = isPtyUnavailable && reason.headline ? reason.headline : launchHeadline;
    if (preRegistrationFailure) {
      reason.evidence = {
        ...(reason.evidence || {}),
        registered: false,
        lifecycleStage: launchPreparation?.stage || dependencyBlocker?.lifecycleStage || 'pre-registration',
        dependency: dependencyBlocker || null,
      };
    }
    return {
      finalState: failureState,
      displayStatus: 'failed',
      status: 'launch_failed',
      terminalReason: reason,
      retryable: retryable ?? true,
      evidenceSource,
      rawEvidence,
      persistence: persistenceForNormalized({ status: 'launch_failed', terminalReason: reason, report, commit }),
      note: note || defaultUserFacingNote({ finalState: failureState, status: 'launch_failed', terminalReason: reason }),
      source,
    };
  }

  const normalized = normalizeExposedFinalization({
    status: rawStatus,
    terminalReason: parsedTerminalReason,
    commit,
    commitRecord,
    expectedOutcome: expected,
    hasImplementationCommit,
    source,
  });
  const displayStatus = finalizationDisplayStatus(normalized.finalState, normalized.status);
  // #4676 — SINGLE AUTHORITY: force terminalReason to agree with the resolved
  // displayStatus so no consumer (projection, /queue/all, completion detail) can
  // expose a status=failed row with a SHIPPED reason (or the inverse). This is the
  // last step every surface's status flows through.
  normalized.terminalReason = reconcileTerminalReasonForDisplay(displayStatus, normalized.terminalReason, { commit });
  const finalRetryable = displayStatus === 'completed'
    ? false
    : (retryable ?? ['failed', 'launch_failed', 'partial'].includes(displayStatus));
  let resolvedNote = preferSpecificTerminalNote({
    capturedAgentResult: rawEvidence?.capturedAgentResult || row?.error || null,
    fallbackNote: note || defaultUserFacingNote({
    finalState: normalized.finalState,
    status: normalized.status,
    terminalReason: normalized.terminalReason,
    liveProcess,
    evidenceSource,
    }),
    terminalReason: normalized.terminalReason,
  });
  if (expectedResolution.note && !String(resolvedNote || '').includes(expectedResolution.note)) {
    resolvedNote = resolvedNote ? `${resolvedNote} ${expectedResolution.note}` : expectedResolution.note;
  }
  return {
    finalState: normalized.finalState,
    displayStatus,
    status: normalized.status,
    terminalReason: normalized.terminalReason,
    retryable: finalRetryable,
    evidenceSource,
    rawEvidence,
    persistence: persistenceForNormalized({ status: normalized.status, terminalReason: normalized.terminalReason, report, commit }),
    note: resolvedNote,
    originalTerminalReason: normalized.originalTerminalReason,
    repaired: normalized.repaired,
    repairSource: normalized.repairSource,
    source,
  };
}

function commitReachableFromRef(projectPath, commitHash, ref = 'HEAD') {
  const normalized = String(commitHash || '').trim();
  const normalizedRef = String(ref || '').trim();
  if (!projectPath || !normalizedRef || !/^[a-f0-9]{7,64}$/i.test(normalized)) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', normalized, normalizedRef], {
      cwd: projectPath,
      timeout: 5000,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return true;
  } catch {
    return false;
  }
}

function commitReachableFromHead(projectPath, commitHash) {
  return commitReachableFromRef(projectPath, commitHash, 'HEAD');
}

// #4998 — a commit's ACTUAL changed files, straight from git. Result-file commits
// carry only {hash,message,committedAt} (buildResult strips files), so the
// built-bundle freshness check reads ground truth here rather than trusting the
// agent's self-reported FILES. Mirrors _filesArrayForCommitSync in server.js and
// the self-contained execFileSync pattern of commitReachableFromHead above.
function commitChangedFilesFromGit(projectPath, commitHash) {
  const normalized = String(commitHash || '').trim();
  if (!projectPath || !/^[a-f0-9]{7,64}$/i.test(normalized)) return [];
  try {
    const out = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', normalized], {
      cwd: projectPath,
      timeout: 5000,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return String(out || '').trim().split(/\r?\n/).map(file => file.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function commitHashesForLedger(result, attributedCommit) {
  const attributed = String(attributedCommit || '').trim();
  if (!/^[a-f0-9]{7,64}$/i.test(attributed)) return [];
  const hashes = (Array.isArray(result?.commits) ? result.commits : [])
    .map(commit => String(commit?.hash || '').trim())
    .filter(hash => /^[a-f0-9]{7,64}$/i.test(hash));
  hashes.push(attributed);
  return [...new Set(hashes.map(hash => hash.toLowerCase()))];
}

export async function collectCommittedFilesFromGit(projectPath, commitHashes, runGit = runGitInWorker) {
  const hashes = [...new Set((Array.isArray(commitHashes) ? commitHashes : [commitHashes])
    .map(hash => String(hash || '').trim())
    .filter(hash => /^[a-f0-9]{7,64}$/i.test(hash)))];
  if (!projectPath || hashes.length === 0) return { files: [], complete: true };

  const files = new Set();
  for (const hash of hashes) {
    try {
      const result = await runGit(projectPath, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-m', hash], {
        encoding: 'utf8',
        timeout: 5000,
        ...(process.platform === 'win32' && { windowsHide: true }),
      });
      if (result?.status !== 0) return { files: [...files].sort(), complete: false };
      for (const file of String(result?.stdout || '').split(/\r?\n/).map(normalizeRepoPath).filter(Boolean)) {
        files.add(file);
      }
    } catch {
      return { files: [...files].sort(), complete: false };
    }
  }
  return { files: [...files].sort(), complete: true };
}

export function computeClaimCommitDrift({ claimedFiles, committedFiles, expectsCommit, complete = true } = {}) {
  const claimed = [...new Set(parseOutcomePathList(claimedFiles))];
  if (!complete || claimed.length === 0) {
    return { reasons: [], claimNotCommitted: [], committedNotClaimed: [] };
  }

  const committed = [...new Set(parseOutcomePathList(committedFiles))];
  const committedSet = new Set(committed);
  const claimedSet = new Set(claimed);
  const claimNotCommitted = claimed.filter(file => !committedSet.has(file));
  const committedNotClaimed = committed.filter(file => !claimedSet.has(file));
  const reasons = [];
  if (expectsCommit && committed.length === 0) reasons.push('claimed-nothing-committed');
  if (claimNotCommitted.length > 0) reasons.push('claim-not-committed');
  if (committedNotClaimed.length > 0) reasons.push('committed-not-claimed');
  return { reasons, claimNotCommitted, committedNotClaimed };
}

export function resolveNonLogAttributedCommit({
  promptNumber,
  confirmed = null,
  recentCommits = [],
  spawnTimeIso = null,
  isClaimedByOther = () => false,
  isTagOwnerKnown = () => false,
} = {}) {
  const commits = Array.isArray(recentCommits) ? recentCommits : [];
  const logOnlyCommits = commits.filter(commit => isCompletionLogOnlyCommit(commit));
  const nonLogCommits = commits.filter(commit => !isCompletionLogOnlyCommit(commit));
  let usableConfirmed = confirmed;

  if (confirmed?.hash) {
    const confirmedRecord = commits.find(commit => sameCommitHash(commit?.hash, confirmed.hash)) || confirmed;
    if (isCompletionLogOnlyCommit(confirmedRecord)) usableConfirmed = null;
  }

  const resolved = resolveAttributedCommit({
    promptNumber,
    confirmed: usableConfirmed,
    recentCommits: nonLogCommits,
    spawnTimeIso,
    isClaimedByOther,
    isTagOwnerKnown,
  });

  return {
    ...resolved,
    logOnlyCommits,
  };
}

export function isUsableSummary(summary) {
  if (typeof summary !== 'string') return false;
  const text = summary.trim();
  if (text.length <= 10) return false;
  return !/(?:n\/a|none|pending)/i.test(text)
    && !/^(?:null|undefined|produced nothing|no summary|summary unavailable|template\/echoed summary)$/i.test(text);
}

export function completionNoteChangedFiles(value) {
  const files = parseOutcomePathList(value)
    .map(normalizeRepoPath)
    .filter(Boolean)
    .filter(file => !/^(?:none|n\/a|null|pending|\(none\)|\(no files in commit\))$/i.test(file));
  return [...new Set(files)];
}

function usableCommitHash(value) {
  const text = String(value || '').trim();
  if (!text || /^(?:none|no commit detected|pending|null|undefined)$/i.test(text)) return null;
  return /^[0-9a-f]{7,40}$/i.test(text) ? text : null;
}

function completionNoteFileSummary(files) {
  const normalized = completionNoteChangedFiles(files);
  if (!normalized.length) return null;
  const shown = normalized.slice(0, 4).join(', ');
  const more = normalized.length > 4 ? `, and ${normalized.length - 4} more file${normalized.length - 4 === 1 ? '' : 's'}` : '';
  return `${shown}${more}`;
}

function statusWordForCompletionNote({ status = null, finalState = null, terminalReason = null } = {}) {
  const state = String(finalState || terminalReason?.state || status || '').toLowerCase();
  if (state === 'already_done') return 'Already done — no change';
  if (/ship|complete/.test(state)) return 'Shipped';
  if (/partial|needs/.test(state)) return 'Partial';
  if (/cancel/.test(state)) return 'Cancelled';
  if (/fail|stalled|work_not_committed|launch_not_accepted/.test(state)) return 'Failed';
  return 'Completed';
}

export function buildDeterministicCompletionNote({
  status = null,
  finalState = null,
  commitHash = null,
  changedFiles = [],
  terminalReason = null,
  expectedOutcome = null,
  category = null,
} = {}) {
  const commit = usableCommitHash(commitHash);
  const filesSummary = completionNoteFileSummary(changedFiles);
  const headline = String(terminalReason?.headline || terminalReason?.reason || '').trim();
  const terminalState = String(finalState || terminalReason?.state || '').trim();
  const isArtifact = String(category || '').toLowerCase() === 'artifact'
    || String(expectedOutcome || '').toLowerCase() === 'file_write';

  if (!commit && !filesSummary && !headline && !terminalState) {
    return {
      completionNote: null,
      completionNoteSource: 'null',
      completionNoteStatus: 'no_evidence',
    };
  }

  let body = '';
  if (isArtifact && filesSummary) {
    body = commit
      ? `Artifact-only completion ${commit.slice(0, 8)}. Wrote ${filesSummary}.`
      : `Artifact-only completion. Wrote ${filesSummary}.`;
  } else if (commit) {
    body = filesSummary
      ? `Shipped ${commit.slice(0, 8)}. Updated ${filesSummary}.`
      : `Shipped ${commit.slice(0, 8)}.`;
  } else if (headline) {
    body = `${statusWordForCompletionNote({ status, finalState, terminalReason })}. ${headline.replace(/\.$/, '')}.`;
  } else {
    body = `${statusWordForCompletionNote({ status, finalState, terminalReason })}. ${terminalState}.`;
  }

  return {
    completionNote: redactVaultSecrets(`Deterministic note: ${body}`).replace(/\s+/g, ' ').trim(),
    completionNoteSource: 'deterministic_finalizer',
    completionNoteStatus: 'deterministic',
  };
}

async function readCompletionLogSummary({ projectPath, promptNumber } = {}) {
  if (!projectPath || promptNumber == null) return null;
  try {
    const target = String(promptNumber).trim().replace(/^#/, '');
    if (!target) return null;
    const logText = readCompletionLog(join(projectPath, 'COMPLETION_LOG.md')).content;
    for (const line of logText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('|')) continue;
      const columns = trimmed
        .split('|')
        .slice(1, -1)
        .map(column => column.trim());
      if (columns.length < 2 || columns[0].replace(/^#/, '') !== target) continue;
      const description = isUsableSummary(columns[1]) ? columns[1] : columns[2];
      return isUsableSummary(description) ? description.trim() : null;
    }
  } catch {
    return null;
  }
  return null;
}

function summaryFromCommitMessage(commit) {
  const firstLine = String(commit?.message || '').split(/\r?\n/)[0].trim();
  return firstLine || null;
}

function reportSummaryFromRow(result = {}, prompt = {}) {
  const candidates = [
    result?.reportSummary,
    result?.report_summary,
    prompt?.reportSummary,
    prompt?.report_summary,
    prompt?.row?.reportSummary,
    prompt?.row?.report_summary,
  ];
  return candidates.find(isUsableSummary) || null;
}

function promptLogCandidates({ promptLogPath, promptNumber, projectSlug, queueRowId, logsRoot = promptLogsDir } = {}) {
  const candidates = [];
  if (promptLogPath) candidates.push(String(promptLogPath));
  if (promptNumber != null && projectSlug && queueRowId != null) {
    candidates.push(join(
      logsRoot,
      'prompts',
      `${String(promptNumber).trim()}-${String(projectSlug).trim()}--q${String(queueRowId).trim()}.log`,
    ));
  }
  return [...new Set(candidates.map(candidate => candidate.trim()).filter(Boolean))];
}

export function detectSessionFailureSignatureFromPromptLog(options = {}) {
  const candidates = promptLogCandidates(options);
  if (!candidates.length) {
    return { checked: false, reachable: false, found: false, path: null };
  }

  let lastError = null;
  for (const candidate of candidates) {
    try {
      const text = readFileSync(candidate, 'utf8');
      const lower = text.toLowerCase();
      const matched = SESSION_FAILURE_SIGNATURES
        .find(signature => lower.includes(signature.toLowerCase()));
      return {
        checked: true,
        reachable: true,
        found: !!matched,
        path: candidate,
      };
    } catch (err) {
      lastError = err;
    }
  }

  return {
    checked: true,
    reachable: false,
    found: false,
    path: candidates[0] || null,
    error: lastError?.message || String(lastError || 'unknown error'),
  };
}

// Extract the isolated-run ownership record (run branch + pinned baseline) from
// row/result metadata. Present only for worktree-isolated runs; absent for
// shared-tree runs, so this is a no-op for them.
function isolatedRunOwnershipFrom(...metadataSources) {
  for (const source of metadataSources) {
    let metadata = source;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { metadata = null; }
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
    const ownership = metadata.worktreeRunOwnership || metadata.worktreeRunIsolation || null;
    const runBranch = String(ownership?.runBranch || '').trim();
    const baselineCommit = String(ownership?.baselineCommit || '').trim().toLowerCase();
    if (runBranch && /^[0-9a-f]{7,64}$/.test(baselineCommit)) return {
      queueRowId: Number(ownership?.queueRowId) || null,
      runToken: String(ownership?.runToken || '').trim() || null,
      launchAttemptId: String(ownership?.launchAttemptId || '').trim() || null,
      worktreePath: String(ownership?.worktreePath || '').trim() || null,
      runBranch,
      baselineCommit,
    };
  }
  return null;
}

function snapshotComparisonRoot(projectPath, ...metadataSources) {
  for (const source of metadataSources) {
    let metadata = source;
    if (typeof metadata === 'string') {
      try { metadata = JSON.parse(metadata); } catch { metadata = null; }
    }
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) continue;
    const candidate = String(
      metadata?.worktreeRunIsolation?.worktreePath
      ?? metadata?.worktreeRunOwnership?.worktreePath
      // #6025 — chain members execute in the persistent chain workspace; git
      // snapshots and commit attribution must diff against it, not the live root.
      ?? metadata?.chainExecution?.worktreePath
      ?? '',
    ).trim();
    if (candidate && isAbsolute(candidate) && existsSync(candidate)) return normalize(candidate);
  }
  return projectPath;
}

/**
 * Pure Phase-2 canonical finalization verdict. It does not write logs, mutate git,
 * update DB state, or mutate its inputs; Phase 3 will wrap this with side effects.
 *
 * @returns {Promise<{status:string, attributedCommit:string, summary:string|null, category:string, reasons:string[]}>}
 */
export async function computeFinalVerdict({ result = {}, prompt = {}, recordedRunCommits = [], attributionRecordExpected = false, isClaimedByOther = () => false, isTagOwnerKnown = () => false, isCommitReachable = null, findPatchEquivalent = null, listCommitFiles = null, collectBundleIdentitiesFn = null } = {}) {
  const promptNumber = prompt?.number ?? prompt?.promptNumber ?? prompt?.prompt_number ?? result?.promptNumber;
  const promptContent = prompt?.content ?? prompt?.promptContent ?? prompt?.text ?? '';
  const projectMeta = prompt?.projectMeta ?? prompt?.project_meta ?? result?.projectMeta ?? result?.project_meta ?? null;
  const projectPath = prompt?.projectPath ?? prompt?.project_path ?? prompt?.path ?? '';
  const spawnTimeIso = prompt?.startedAt ?? prompt?.started_at ?? result?.startedAt ?? result?.started_at ?? null;
  const queueRowId = result?.queueRowId ?? result?.queue_row_id ?? prompt?.queueRowId ?? prompt?.queue_row_id ?? prompt?.id ?? null;
  const projectSlug = result?.projectSlug ?? result?.project_slug ?? result?.project ?? prompt?.projectSlug ?? prompt?.project_slug ?? prompt?.project ?? prompt?.slug ?? null;
  const promptLogPath = result?.promptLogPath ?? result?.prompt_log_path ?? result?.logPath ?? result?.log_path
    ?? prompt?.promptLogPath ?? prompt?.prompt_log_path ?? prompt?.logPath ?? prompt?.log_path ?? null;
  const endTimeIso = prompt?.completedAt ?? prompt?.completed_at
    ?? result?.completedAt ?? result?.completed_at
    ?? result?.timestamp ?? result?.createdAt ?? result?.created_at
    ?? null;
  const reasons = [];
  const expectedOutcomeSource = expectedOutcomeSourceFrom(
    prompt,
    prompt?.metadata,
    result,
    result?.metadata,
  );
  const resultHasCommitCandidate = Array.isArray(result?.commits) && result.commits.length > 0;
  const recordedExpectedOutcome = normalizedExpectedOutcome(prompt?.expectedOutcome ?? prompt?.expected_outcome ?? null);
  const expectedResolution = resolveStrictExpectedOutcome({
    rowExpectedOutcome: recordedExpectedOutcome,
    expectedOutcomeSource,
    resultExpectedOutcome: result?.expectedOutcome ?? result?.expected_outcome ?? null,
    resultExpectsCommit: result?.expectsCommit ?? null,
    promptExpectsCommit: prompt?.expectsCommit ?? (expectedOutcomeSource !== 'explicit' && resultHasCommitCandidate ? true : null),
  });
  const expectedOutcome = expectedResolution.expectedOutcome;
  if (expectedResolution.reasonCode) reasons.push(expectedResolution.reasonCode);
  const parsedAgentReport = parseCompletionReport(result?.completionReport ?? result?.completion_report ?? '');
  const reportedTerminalVerdict = normalizeLegacyVerdict(String(
    result?.reportStatus
      ?? result?.report_status
      ?? prompt?.reportStatus
      ?? prompt?.report_status
      ?? parsedAgentReport?.report?.STATUS
      ?? '',
  ).replace(/^[\s\u2705\u274c\u26a0\ufe0f]+/u, '').trim());
  const inferredNonCommitReportSuccess = expectedOutcomeSource !== 'explicit'
    && !!recordedExpectedOutcome
    && recordedExpectedOutcome !== 'commit'
    && reportedTerminalVerdict === 'shipped';
  const outcomePaths = prompt?.outcomePaths
    ?? prompt?.outcome_paths
    ?? result?.outcomePaths
    ?? result?.outcome_paths
    ?? [];
  const isFileWriteExpected = expectedOutcome === 'file_write';
  const explicitDbChangeExpected = expectedOutcomeSource === 'explicit' && expectedOutcome === 'db_change';
  const declaredReadOnlyAudit = isDeclaredReadOnlyAudit(prompt, result, expectedOutcome);
  const commitlessExpectedOutcome = expectedOutcome === 'none' || expectedOutcome === 'deploy' || (result?.expectsCommit === false && !isFileWriteExpected);
  const confirmedCommitHash = result?.confirmedCommitHash ?? result?.confirmed_commit_hash ?? result?.confirmedCommit?.hash ?? null;

  const exactRecordedCommits = Array.isArray(recordedRunCommits)
    ? recordedRunCommits.filter(commit => RECORDED_COMMIT_HASH_RE.test(String(commit?.hash || '').trim()))
    : [];
  const attributionCandidates = exactRecordedCommits.length > 0
    ? exactRecordedCommits
    : (Array.isArray(result?.commits) ? result.commits : []);
  const newRowInferenceBug = attributionRecordExpected
    && exactRecordedCommits.length === 0
    && (attributionCandidates.length > 0 || RECORDED_COMMIT_HASH_RE.test(String(confirmedCommitHash || '').trim()));
  const attributionSource = exactRecordedCommits.length > 0
    ? 'recorded'
    : newRowInferenceBug ? 'inferred-new-row-bug' : attributionRecordExpected ? 'recorded' : 'inferred';
  const commitsOldestFirst = filterImplementationCommits(attributionCandidates, {
    declaredReadOnlyAudit, commitlessExpectedOutcome, explicitDbChangeExpected, expectedOutcome, outcomePaths,
  });
  if (attributionCandidates.length !== commitsOldestFirst.length) {
    const excludedArtifactOnly = attributionCandidates.some(commit =>
      !isBookkeepingOnlyCommit(commit)
      && isArtifactOnlyCommit(commit)
      && !artifactCommitMatchesExpectedOutcome(commit, expectedOutcome, outcomePaths));
    reasons.push(excludedArtifactOnly ? 'artifact-only-commit-excluded' : 'bookkeeping-commit-excluded');
  }

  const recentNewestFirst = [...commitsOldestFirst].reverse();
  const spawn = spawnTimeIso || (commitsOldestFirst.length ? commitsOldestFirst[0]?.committedAt : null);
  const headAfter = result?.headAfter ?? result?.head_after ?? null;
  const reachableCheck = typeof isCommitReachable === 'function'
    ? (hash) => {
        try {
          if (isCommitReachable(hash, 'HEAD') === true) return true;
          return !!headAfter && isCommitReachable(hash, headAfter) === true;
        } catch { return false; }
      }
    : (hash) => commitReachableFromHead(projectPath, hash)
      || (!!headAfter && commitReachableFromRef(projectPath, hash, headAfter));
  // Recorded identity is authoritative for attribution, never classification.
  // The last qualifying produced commit is primary; the outcome filter above
  // applies equally to recorded and inferred commits. No history scan or
  // prompt-tag heuristic participates in recorded attribution.
  const recordedPrimary = exactRecordedCommits.length > 0
    ? commitsOldestFirst[commitsOldestFirst.length - 1] || null
    : null;
  const attr = exactRecordedCommits.length > 0
    ? { hash: recordedPrimary ? String(recordedPrimary.hash).trim() : null, source: 'recorded', classification: 'owned', reasonCode: null }
    : resolveAttributedCommit({
        promptNumber,
        launchAttemptId: prompt.launchAttemptId ?? prompt.launch_attempt_id ?? result.launchAttemptId,
        confirmed: confirmedCommitHash ? { hash: confirmedCommitHash } : null,
        recentCommits: recentNewestFirst,
        spawnTimeIso: spawn,
        endTimeIso,
        isClaimedByOther,
        isTagOwnerKnown,
        directEvidenceHashes: Array.isArray(result?.directCommitHashes)
          ? result.directCommitHashes
          : Array.isArray(result?.observedCommitHashes) ? result.observedCommitHashes : [],
        authoritativeRunCommits: result?.runFileGitTruth === true,
        isCommitReachable: reachableCheck,
        allowCompletionLogOnly: declaredReadOnlyAudit,
      });
  let attributedCommitReachable = false;
  if (attr.hash) {
    try { attributedCommitReachable = reachableCheck(attr.hash) === true; }
    catch { attributedCommitReachable = false; }
  }
  // A publication/integration alarm can be stale: canonical integration may
  // cherry-pick the run patch, producing a new hash. Prove that case by patch
  // identity before allowing the reachability failure to demote the verdict.
  let integratedAs = null;
  if (attr.hash && !attributedCommitReachable) {
    try {
      integratedAs = typeof findPatchEquivalent === 'function'
        ? await findPatchEquivalent(attr.hash, 'HEAD')
        : await findCanonicalPatchEquivalent(projectPath, attr.hash, 'HEAD');
    } catch { integratedAs = null; }
  }
  if (!RECORDED_COMMIT_HASH_RE.test(String(integratedAs || '').trim())) integratedAs = null;
  const effectiveAttrHash = attributedCommitReachable || integratedAs ? attr.hash : null;
  let attributedCommit = effectiveAttrHash || 'none';
  const attributedCommitRecord = effectiveAttrHash
    ? (commitsOldestFirst.find(commit => String(commit?.hash || '').trim() === attr.hash)
      || recentNewestFirst.find(commit => String(commit?.hash || '').trim() === attr.hash)
      || { hash: attr.hash })
    : null;

  const needsInputValue = result?.needsInput;
  let hasNeedsInput = !!needsInputValue
    && (typeof needsInputValue !== 'object'
      ? true
      : (needsInputValue.pending === true || !!String(needsInputValue.question || '').trim()));
  const failedByExit = Number(result?.exitCode ?? 0) !== 0 || !!result?.signal;
  // A successful terminal report is authoritative when the non-commit outcome
  // was only inferred. Treat that narrow case as satisfying the objective so
  // the generic missing-commit status derivation cannot demote it to partial.
  const expectsCommit = !inferredNonCommitReportSuccess
    && prompt?.expectsCommit !== false
    && result?.expectsCommit !== false
    && expectedOutcome === 'commit';
  const hasAttributedCommit = !!effectiveAttrHash;
  const terminalReportEvidence = !expectsCommit
    ? evaluateResultFileTerminalReportEvidence({
        result,
        prompt,
        projectPath,
        queueRowId,
        promptNumber,
      })
    : { ok: false, status: null, artifact: { ok: false } };
  if (terminalReportEvidence.ok) hasNeedsInput = false;
  const fileWriteEvidence = isFileWriteExpected
    ? evaluateFileWriteOutcomeEvidence({
        projectPath,
        launchTimeIso: spawnTimeIso,
        outcomePaths,
        commits: Array.isArray(result?.commits) ? result.commits : [],
      })
    : { ok: false };
  const auditVerification = (!hasAttributedCommit && !expectsCommit)
    ? (terminalReportEvidence.ok
        ? terminalReportEvidence.artifact
        : verifyAuditArtifactForPrompt({
            promptContent,
            sessionResult: result?.completionReport ?? result?.agentSummary ?? result?.summary ?? '',
            projectPath,
            promptNumber,
          }))
    : { required: false, ok: false };

  let baseStatus = 'completed';
  let hasUsableSummaryForStatus = false;
  const recoveredWorkEvidence = result?.recoveredWork && typeof result.recoveredWork === 'object'
    && String(result.recoveredWork.stashRef || '').trim()
    ? result.recoveredWork
    : null;
  const monitorCompletionEvidenceWon = !!result?.killedByMonitor
    && reportedTerminalVerdict === 'shipped'
    && hasAttributedCommit;
  if (hasAttributedCommit && (!failedByExit || monitorCompletionEvidenceWon)) {
    baseStatus = 'completed';
    if (monitorCompletionEvidenceWon && failedByExit) reasons.push('monitor-termination-completion-evidence');
  } else if (inferredNonCommitReportSuccess) {
    hasUsableSummaryForStatus = true;
    reasons.push('inferred-outcome-success-report');
  } else if (recoveredWorkEvidence) {
    baseStatus = 'partial';
    reasons.push('recovered-work-not-committed');
  } else if (hasNeedsInput) {
    baseStatus = 'partial';
    reasons.push('needs-input');
  } else if (failedByExit && !(terminalReportEvidence.ok && !expectsCommit)) {
    baseStatus = 'failed';
    if (result?.signal) reasons.push(`signal-${result.signal}`);
    if (Number(result?.exitCode ?? 0) !== 0) reasons.push(`exit-code-${result.exitCode}`);
  } else if (isFileWriteExpected && fileWriteEvidence.ok) {
    hasUsableSummaryForStatus = true;
    reasons.push(fileWriteEvidence.touchedByCommit?.length ? 'file-write-commit-evidence' : 'file-write-mtime-evidence');
  } else if (explicitDbChangeExpected) {
    baseStatus = 'failed';
    reasons.push('db-change-artifact-missing');
  } else if (!hasAttributedCommit && !expectsCommit && auditVerification.ok) {
    hasUsableSummaryForStatus = true;
    if (terminalReportEvidence.ok && failedByExit) {
      if (result?.signal) reasons.push(`diagnostic-signal-${result.signal}`);
      if (Number(result?.exitCode ?? 0) !== 0) reasons.push(`diagnostic-exit-code-${result.exitCode}`);
      reasons.push('terminal-report-artifact-verified');
    } else if (auditVerification.required === false) {
      reasons.push('no-audit-required');
    } else {
      reasons.push('audit-artifact-verified');
    }
  } else if (!hasAttributedCommit && expectsCommit) {
    reasons.push('expected-commit-missing');
  } else if (isFileWriteExpected && !fileWriteEvidence.ok) {
    reasons.push(fileWriteEvidence.reason || 'file-write-missing');
  }

  const derivedStatus = deriveCompletionStatusDetails({
    status: baseStatus,
    hasResolvedCommit: hasAttributedCommit,
    hasUsableSummary: hasUsableSummaryForStatus,
    killedByMonitor: !!result?.killedByMonitor,
    expectsCommit,
    promptLogPath,
    promptNumber,
    projectSlug,
    queueRowId,
  });
  let status = failedByExit && hasAttributedCommit && !monitorCompletionEvidenceWon
    ? 'failed'
    : derivedStatus.status;
  // A verified commit proves ownership, not success. Preserve the agent's
  // explicit non-success terminal verdict instead of upgrading Partial/Failed
  // reports to completed merely because their commit was attributed.
  const launchOrSetupFailure = ['launch_failed', 'failed_setup'].includes(String(prompt?.status || '').trim().toLowerCase());
  if (reportedTerminalVerdict === 'failed') {
    status = 'failed';
    reasons.push('agent-reported-failed');
  } else if (reportedTerminalVerdict === 'partial' && !launchOrSetupFailure) {
    // A non-zero exit is process evidence, not permission to escalate the
    // agent's explicit Partial verdict to Failed. Launch/setup failures have no
    // trustworthy agent completion and remain reserved hard failures.
    status = 'partial';
    reasons.push('agent-reported-partial');
  } else if (status === 'failed' && !launchOrSetupFailure
      && (reportedTerminalVerdict || hasAttributedCommit)) {
    // Failed is reserved for a run with neither a completion report nor an
    // attributable commit (plus explicit launch/setup failures). Conflicting
    // process diagnostics stay visible, but a report or owned commit makes the
    // honest user-facing state Partial until the conflict is resolved.
    status = 'partial';
    reasons.push(reportedTerminalVerdict
      ? 'agent-report-with-process-failure'
      : 'attributed-commit-with-process-failure');
  }
  if (status === 'partial' && result?.killedByMonitor && hasAttributedCommit) {
    reasons.push('killed-by-monitor-with-commit');
  }
  if (derivedStatus.reasonCode) reasons.push(derivedStatus.reasonCode);
  if (hasAttributedCommit) reasons.push(`attributed-${attr.source}`);
  else if (attr.hash) reasons.push('attributed-unreachable');
  if (integratedAs) reasons.push('attributed-patch-equivalent-on-canonical');
  const publicationAlarm = result?.autoPushRecovery ?? result?.metadata?.autoPushRecovery
    ?? prompt?.autoPushRecovery ?? prompt?.metadata?.autoPushRecovery ?? null;
  if (status === 'partial' && publicationAlarm?.status === 'alarm') {
    const gate = String(publicationAlarm.gateName || publicationAlarm.category || 'publication recovery').trim();
    const errorLine = String(publicationAlarm.firstErrorLine || publicationAlarm.reason || publicationAlarm.summary || '').split(/\r?\n/).map(line => line.trim()).find(Boolean) || 'no diagnostic was recorded';
    reasons.push(`publication-gate:${gate}:${errorLine}`);
  }
  if (attributionSource === 'inferred-new-row-bug') reasons.push('new-row-attribution-record-missing');

  // Keep evaluating and recording every declared item. Verification is observed
  // evidence for the operator; neither failures nor unanswered items veto the
  // Git/publication-supported terminal verdict.
  const storedVerificationChecklist = (() => {
    const value = prompt?.terminalReason ?? prompt?.terminal_reason;
    let reason = value;
    if (typeof reason === 'string') {
      try { reason = JSON.parse(reason); } catch { reason = null; }
    }
    return Array.isArray(reason?.evidence?.verificationChecklist)
      ? reason.evidence.verificationChecklist
      : [];
  })();
  const promptVerification = evaluatePromptVerification({
    promptText: promptContent,
    report: parsedAgentReport?.report || result?.agentSummary || null,
    rawReport: result?.completionReport ?? result?.completion_report ?? '',
    executedOutcomes: [
      ...(Array.isArray(result?.executedVerification) ? result.executedVerification : []),
      ...storedVerificationChecklist,
    ],
  });
  if (promptVerification.state === 'verification_unreported') {
    console.warn(`[prompt-verification] verification outcomes unreported; parser saw: ${promptVerification.parseDiagnostic}`);
    reasons.push('prompt-verification-unreported');
  }
  if (promptVerification.state === 'verification_failed') reasons.push('prompt-verification-failed-advisory');

  const completionLogSummary = derivedStatus.reason
    ? null
    : await readCompletionLogSummary({ projectPath, promptNumber });
  const reportSummary = reportSummaryFromRow(result, prompt);
  const parsedCompletionReport = terminalReportEvidence?.parsed?.found
    ? terminalReportEvidence.parsed
    : parseCompletionReport(result?.completionReport ?? result?.completion_report ?? '');
  const terminalReportSummary = completionReportSummaryOrNotes(parsedCompletionReport);
  const summary = derivedStatus.reason
    || reportSummary
    || terminalReportSummary
    || (recoveredWorkEvidence
      ? `Work recovered, not committed · ${recoveredWorkEvidence.stashRef}`
      : null)
    || completionLogSummary
    || (isUsableSummary(result?.agentSummary)
      ? String(result.agentSummary).trim()
      : summaryFromCommitMessage(attributedCommitRecord));
  if (reportSummary) {
    reasons.push('summary-from-report-summary');
  } else if (terminalReportSummary) {
    reasons.push('summary-from-terminal-report');
  } else if (completionLogSummary) {
    reasons.push('summary-from-agent-completion-log');
  } else if (!isUsableSummary(result?.agentSummary) && summary && hasAttributedCommit) {
    reasons.push('summary-from-commit-message');
  }

  // #4719 — visual-evidence contract. Re-infer visualVerificationNeeded from the
  // ACTUAL changed files (+ prompt content) before this completion is projected
  // as fully verified. When UI-changing work lacks a valid screenshot/Sweep
  // artifact AND lacks a specific skip reason, raise `missing_visual_evidence`.
  // Backend-only completions are never burdened (file-based ground truth wins).
  let missingVisualEvidence = false;
  let visualEvidence = null;
  try {
    const changedFiles = [];
    for (const commit of commitsOldestFirst) {
      for (const file of commitTouchedFiles(commit)) changedFiles.push(file);
    }
    const reportFiles = reportFilesFromCompletionReport(terminalReportEvidence?.parsed
      || (typeof result?.completionReport === 'string' ? parseCompletionReport(result.completionReport) : null));
    for (const file of reportFiles) changedFiles.push(file);
    const visualNeeded = detectVisualVerificationNeeded({
      promptText: promptContent,
      files: changedFiles,
      projectMeta,
      phase: 'finalization',
    });
    if (visualNeeded.needed) {
      const reportText = [
        typeof result?.completionReport === 'string' ? result.completionReport : '',
        typeof result?.agentSummary === 'string' ? result.agentSummary : '',
      ].filter(Boolean).join('\n');
      visualEvidence = evaluateVisualEvidence({
        needed: true,
        report: reportText,
        projectPath,
        sweepRegistryFiles: resolveSweepTargetRegistryFiles(),
      });
      if (!visualEvidence.ok) {
        missingVisualEvidence = true;
        reasons.push(MISSING_VISUAL_EVIDENCE_FLAG);
      }
    }
  } catch { /* visual-evidence check is advisory — never block finalization */ }

  let category = status;
  if (status === 'completed' && isFileWriteExpected) category = 'artifact';
  else if (status === 'completed' && inferredNonCommitReportSuccess) category = 'shipped';
  else if (status === 'completed' && !expectsCommit) category = 'artifact';
  else if (status === 'completed' && hasAttributedCommit && expectedOutcome === 'file_write') category = 'artifact';
  else if (status === 'completed' && hasAttributedCommit) category = 'shipped';
  else if (hasNeedsInput) category = 'needs_input';
  else if (status === 'partial' && !hasAttributedCommit && expectsCommit) category = 'no_commit';
  else if (status === 'partial' && result?.killedByMonitor) category = 'killed_by_monitor';
  else if (status === 'failed' && derivedStatus.category === 'session_failed') category = 'session_failed';
  else if (status === 'failed') category = failedByExit ? 'process_failed' : 'failed';

  // #4998 / #7173 — built-bundle freshness. A ship that changed a project's
  // built-frontend SOURCE (e.g. orbit-mobile/src) without leaving behind a served
  // bundle built FROM that source (orbit-mobile/dist, which is git-tracked and is
  // what the tunnel and Vercel serve) publishes a lie: the change is in git and
  // the phone never gets it. Ground truth is the attributed commits' ACTUAL
  // changed files (git), not the agent's self-reported FILES — result-file commits
  // carry no files, and a "shipped without rebuild" agent is exactly the one whose
  // report cannot be trusted here.
  //
  // #7173 promotes this back to a ship gate and gives it real evidence. Gate #57
  // was demoted on 2026-08-04 on the reasoning that "the commit is real", which is
  // true and beside the point: SHIPPED is a claim about what users can run, and a
  // mobile source change nobody can run is not shipped. The demotion is what let
  // #7109 and #7121 read SHIPPED while index-B9ycGQnH.js stayed on the phone.
  // The verdict now reads the source identity recorded in the committed
  // build.json rather than the weaker "did this run also touch dist?" proxy, so a
  // dist built from source the run then kept editing is caught too. Identity is
  // resolved from the commit, so it survives worktree recycling; a git failure
  // degrades to the old changed-file heuristic and never blocks finalization.
  let bundleFreshness = null;
  if (status === 'completed' && category === 'shipped') {
    try {
      const listFiles = typeof listCommitFiles === 'function'
        ? listCommitFiles
        : (hash) => commitChangedFilesFromGit(projectPath, hash);
      const runChangedFiles = [];
      for (const commit of commitsOldestFirst) {
        const attached = commitTouchedFiles(commit);
        if (attached.length) {
          runChangedFiles.push(...attached);
        } else if (commit?.hash) {
          const fetched = listFiles(commit.hash);
          if (Array.isArray(fetched)) runChangedFiles.push(...fetched);
        }
      }
      let identities = null;
      const identityRevision = effectiveAttrHash
        || String(commitsOldestFirst[commitsOldestFirst.length - 1]?.hash || '').trim()
        || null;
      if (identityRevision && projectPath) {
        try {
          const collect = typeof collectBundleIdentitiesFn === 'function' ? collectBundleIdentitiesFn : collectBundleIdentities;
          identities = await collect({
            repoRoot: projectPath,
            revision: identityRevision,
            projectMeta,
          });
        } catch { identities = null; }
      }
      const detection = combineBundleFreshness({ changedFiles: runChangedFiles, projectMeta, identities });
      if (detection.stale) {
        bundleFreshness = { ...detection, revision: identityRevision };
        category = 'needs_rebuild';
        reasons.push(NEEDS_REBUILD_FLAG);
      }
    } catch { /* bundle-freshness check is advisory — never block finalization */ }
  }

  let repositoryOwnership = null;
  const initialSnapshotId = prompt?.initialSnapshotId ?? prompt?.initial_snapshot_id ?? result?.initialSnapshotId ?? result?.initial_snapshot_id ?? null;
  if (initialSnapshotId) {
    try {
      const snapshot = readRepositorySnapshot(initialSnapshotId, prompt?.repositorySnapshotsDir ?? repositorySnapshotsDir);
      const snapshotRoot = snapshotComparisonRoot(
        projectPath,
        prompt?.metadata,
        result?.metadata,
      );
      const commitEvidence = effectiveAttrHash && projectPath
        ? await buildRunEvidenceFromCommits(projectPath, [effectiveAttrHash])
        : {};
      // An isolated run commits on its own run branch, which is what the slot
      // working tree is checked out on at finalize time. Those commits are the
      // run's OWN work — attribute them so its committed paths are never read as
      // CONCURRENT_CHANGE_UNATTRIBUTED. This is the defense-in-depth for finalizer
      // entry points that classify overlap but never integrate (recon/recovery
      // sweeps): even when a non-'commit' expected_outcome stripped the attributed
      // commit above, the run branch is still ground truth for ownership (#5960).
      const isolatedOwnership = isolatedRunOwnershipFrom(prompt?.metadata, result?.metadata);
      const runBranchEvidence = isolatedOwnership?.runBranch
        ? await buildRunEvidenceFromRunBranch({
            repositoryRoot: snapshotRoot,
            baselineCommit: isolatedOwnership.baselineCommit,
            runBranch: isolatedOwnership.runBranch,
          })
        : {};
      const uncommittedRunEvidence = isolatedOwnership?.worktreePath
        ? await buildRunEvidenceFromWorktree({
            repositoryRoot: snapshotRoot,
            baselineCommit: isolatedOwnership.baselineCommit,
            snapshotBaseline: snapshot.head || snapshot.baselineHead || null,
          })
        : {};
      const directEvidence = result?.runWriteEvidence ?? result?.run_write_evidence ?? {};
      repositoryOwnership = await compareRepositorySnapshot({
        snapshot,
        repositoryRoot: snapshotRoot,
        runEvidence: { ...runBranchEvidence, ...uncommittedRunEvidence, ...commitEvidence, ...directEvidence },
      });
    } catch (error) {
      const outcome = snapshotFailureOutcome(error);
      repositoryOwnership = {
        outcome,
        blocked: true,
        classifications: [{ path: null, classification: 'SNAPSHOT_UNKNOWN' }],
        error: error?.message || String(error),
        errorEvidence: error?.snapshotEvidence || snapshotFailureEvidence(error, 'repository-ownership-capture'),
      };
    }
    if (repositoryOwnership?.outcome) reasons.push(repositoryOwnership.outcome);
    if (repositoryOwnership?.blocked) {
      // Gate #56 demoted for capture failures (Phase D, gate-test 2026-08-04):
      // when the snapshot COMPARISON ITSELF failed (SNAPSHOT_UNKNOWN), that is
      // evidence plumbing, not an ownership finding — it must not erase a
      // resolved commit or flip a shipped run to failed. A genuine blocked
      // comparison outcome keeps its authority (containment stays).
      const _snapshotCaptureFailed = (repositoryOwnership.classifications || []).length > 0
        && (repositoryOwnership.classifications || []).every(c => c?.classification === 'SNAPSHOT_UNKNOWN');
      const _hasRecordedRunCommitEvidence = exactRecordedCommits.length > 0;
      const _agentReportedTerminalWork = reportedTerminalVerdict === 'partial'
        || reportedTerminalVerdict === 'shipped';
      // 'partial' runs carry real attributed commits too (agent-reported
      // partials, attributed-commit-with-process-failure promotions, demoted
      // lock violations) — a capture failure must not erase those either
      // (fleet-review finding 2026-08-05). An isolated run can also finish,
      // publish, and have its worktree removed before this comparison runs.
      // In that ordering, the recorded run-commit ledger remains exact durable
      // ownership evidence even though the local canonical checkout has not
      // fetched the commit yet and the original snapshot root no longer exists.
      if (_snapshotCaptureFailed && (status === 'completed' || status === 'partial')
          && ((attributedCommit && attributedCommit !== 'none')
            || (_agentReportedTerminalWork && _hasRecordedRunCommitEvidence))) {
        reasons.push('SNAPSHOT_CAPTURE_FAILED_ADVISORY');
      } else {
        status = 'failed';
        category = 'overlap_blocked';
        attributedCommit = 'none';
      }
    }
  }

  return {
    status,
    attributedCommit,
    ...(exactRecordedCommits.length > 0 || attributionRecordExpected ? {
      attributionSource,
      primaryCommit: recordedPrimary ? String(recordedPrimary.hash).trim() : null,
      recordedCommits: exactRecordedCommits,
      secondaryCommits: exactRecordedCommits.filter(commit => commit !== recordedPrimary)
        .map(commit => String(commit.hash).trim()),
      ...(integratedAs ? { integratedAs } : {}),
    } : {}),
    summary,
    category,
    reasons,
    missingVisualEvidence,
    visualEvidence,
    ...(promptVerification.required ? { promptVerification } : {}),
    ...(repositoryOwnership ? { repositoryOwnership } : {}),
    ...(bundleFreshness ? { bundleFreshness } : {}),
  };
}

async function readResultFile(resultFilePath) {
  try {
    const result = JSON.parse(await readFile(resultFilePath, 'utf8'));
    const durableVerification = await readPromptVerificationEvidence(resultFilePath);
    // The sidecar is the source of truth when it and an in-memory/stored
    // checklist disagree: it is written directly from observed process results.
    return durableVerification.length ? { ...result, executedVerification: durableVerification } : result;
  } catch {
    return null;
  }
}

export function attachResultProcessEvidence(terminalReason, resultFile = {}) {
  if (!terminalReason || typeof terminalReason !== 'object') return terminalReason;
  const resultExitCode = Number.isFinite(Number(resultFile?.exitCode))
    ? Number(resultFile.exitCode)
    : null;
  const resultSignal = resultFile?.signal == null || resultFile.signal === ''
    ? null
    : String(resultFile.signal);
  if (resultExitCode == null && resultSignal == null) return terminalReason;
  return {
    ...terminalReason,
    evidence: {
      ...(terminalReason.evidence || {}),
      exitCode: terminalReason.evidence?.exitCode ?? resultExitCode,
      signal: terminalReason.evidence?.signal ?? resultSignal,
      processEvidenceSource: 'result-file',
    },
  };
}

function queueRowIdKey(value) {
  const text = String(value ?? '').trim().replace(/^q/i, '');
  return text || null;
}

function entryQueueRowId(entry) {
  return entry?.queueRowId ?? entry?.queue_row_id ?? entry?.queueRow ?? entry?.rowId ?? null;
}

function completionLogEntriesFromContext(ctx) {
  if (Array.isArray(ctx?.completionLogEntries)) return ctx.completionLogEntries;
  if (Array.isArray(ctx?.logEntries)) return ctx.logEntries;
  if (Array.isArray(ctx?.log)) return ctx.log;
  return [];
}

function logFinalizeRun(ctx, message) {
  if (typeof ctx?.log === 'function') {
    ctx.log(message);
  }
}

function promptNumberKey(row) {
  return String(row?.promptNumber ?? row?.prompt_number ?? row?.number ?? '')
    .replace(/^#/, '')
    .trim()
    .toLowerCase();
}

function duplicateEntriesForPrompt(duplicates, row) {
  const key = promptNumberKey(row);
  if (!key || !(duplicates instanceof Map)) return [];
  const group = duplicates.get(key);
  if (!group) return [];
  return [group.authoritativeEntry, ...(group.duplicateEntries || [])].filter(Boolean);
}

function hasCompletionLogEntryForQueueRow(queueRowId, entries, duplicates, row) {
  const target = queueRowIdKey(queueRowId);
  if (!target) return false;
  const directMatch = entries.some(entry => queueRowIdKey(entryQueueRowId(entry)) === target);
  if (directMatch) return true;
  return duplicateEntriesForPrompt(duplicates, row)
    .some(entry => queueRowIdKey(entryQueueRowId(entry)) === target);
}
export async function computeFinalizeRunVerdict(queueRowId, resultFilePath, ctx = {}) {
  const resultFile = await readResultFile(resultFilePath);
  if (!resultFile) {
    return { source: 'legacy', verdict: null };
  }
  let structuredReport = null;
  const rawStructuredReport = resultFile.completionReport ?? resultFile.completion_report ?? '';
  try { structuredReport = typeof rawStructuredReport === 'string' ? parseCompletionReport(rawStructuredReport) : rawStructuredReport; }
  catch { structuredReport = null; }
  const preliminaryNoChange = resolveAuthoritativeNoChange({
    row: ctx.row || {},
    result: resultFile,
    report: structuredReport,
  });

  let recordedRunCommits = Array.isArray(ctx.recordedRunCommits) ? ctx.recordedRunCommits : [];
  if (recordedRunCommits.length === 0) {
    try { recordedRunCommits = getRecordedRunCommits(getDb(), queueRowId); } catch { recordedRunCommits = []; }
  }
  const rowMetadata = (() => {
    const value = ctx.row?.metadata;
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value || '{}') || {}; } catch { return {}; }
  })();
  const attributionRecordExpected = rowMetadata.commitAttributionRecord?.expected === true;
  const fallbackCommits = Array.isArray(ctx.runWindowCommits) ? ctx.runWindowCommits : [];
  const resultCommits = Array.isArray(resultFile.commits) && resultFile.commits.length
    ? resultFile.commits
    : fallbackCommits;
  let verdict;
  try {
    verdict = await computeFinalVerdict({
    result: {
      exitCode: resultFile.exitCode,
      signal: resultFile.signal ?? null,
      killedByMonitor: resultFile.killedByMonitor ?? false,
      commits: resultCommits,
      headBefore: resultFile.headBefore ?? resultFile.head_before ?? null,
      headAfter: resultFile.headAfter ?? resultFile.head_after ?? null,
      runFileGitTruth: Array.isArray(resultFile.commits) && resultFile.commits.length > 0,
      confirmedCommitHash: ctx.confirmedCommitHash ?? ctx.commitHash ?? null,
      agentSummary: resultFile.agentSummary ?? null,
      completionReport: resultFile.completionReport ?? null,
      recoveredWork: resultFile.recoveredWork ?? resultFile.recovered_work ?? null,
      timestamp: resultFile.timestamp ?? null,
      reportSummary: ctx.row?.report_summary ?? null,
      needsInput: resultFile.needsInput ?? {},
      expectsCommit: resultFile.expectsCommit !== false,
      expectedOutcome: resultFile.expectedOutcome ?? resultFile.expected_outcome ?? ctx.row?.expected_outcome ?? null,
      outcomePaths: resultFile.outcomePaths ?? resultFile.outcome_paths ?? ctx.row?.outcome_paths ?? [],
      promptLogPath: resultFile.promptLogPath ?? resultFile.prompt_log_path ?? ctx.row?.logPath ?? ctx.row?.log_path ?? null,
      queueRowId,
      launchAttemptId: ctx.row?.launch_attempt_id,
      projectSlug: ctx.slug ?? ctx.row?.project ?? null,
      projectMeta: ctx.projectConfig ?? null,
      executedVerification: Array.isArray(resultFile.executedVerification) && resultFile.executedVerification.length
        ? resultFile.executedVerification
        : (ctx.executedVerification ?? []),
      autoPushRecovery: rowMetadata.autoPushRecovery ?? null,
    },
    prompt: {
      number: ctx.row?.promptNumber ?? ctx.row?.prompt_number,
      content: ctx.row?.content,
      projectPath: ctx.projectRoot,
      startedAt: ctx.row?.startedAt ?? ctx.row?.started_at ?? null,
      completedAt: ctx.row?.completedAt ?? ctx.row?.completed_at ?? null,
      expectsCommit: resultFile.expectsCommit !== false,
      expectedOutcome: resultFile.expectedOutcome ?? resultFile.expected_outcome ?? ctx.row?.expected_outcome ?? null,
      outcomePaths: resultFile.outcomePaths ?? resultFile.outcome_paths ?? ctx.row?.outcome_paths ?? [],
      queueRowId,
      projectSlug: ctx.slug ?? ctx.row?.project ?? null,
      projectMeta: ctx.projectConfig ?? null,
      reportSummary: ctx.row?.report_summary ?? null,
      promptLogPath: ctx.row?.logPath ?? ctx.row?.log_path ?? null,
      initialSnapshotId: ctx.row?.initialSnapshotId ?? ctx.row?.initial_snapshot_id ?? null,
      repositorySnapshotsDir: ctx.repositorySnapshotsDir ?? repositorySnapshotsDir,
      metadata: ctx.row?.metadata ?? null,
      terminalReason: ctx.row?.terminalReason ?? ctx.row?.terminal_reason ?? null,
    },
    recordedRunCommits,
    attributionRecordExpected,
    isClaimedByOther: (hash) => isCommitQuarantined(hash) || (ctx.isClaimedByOther ?? (() => false))(hash),
    isTagOwnerKnown: ctx.isTagOwnerKnown ?? (() => false),
    isCommitReachable: ctx.isCommitReachable,
    findPatchEquivalent: ctx.findPatchEquivalent,
    // #4998 — ctx.listCommitFiles (server: git diff-tree) supplies the attributed
    // commits' real changed files; omit and computeFinalVerdict falls back to its
    // own self-contained git call against projectPath.
    listCommitFiles: ctx.listCommitFiles,
    });
  } catch (error) {
    // A complete structural no-change result does not depend on a surviving
    // prompt transcript. Continue through the normal guard checks below so
    // protected-run violations can still veto ALREADY_DONE.
    if (!preliminaryNoChange.authoritative || error?.code !== 'ERR_PROMPT_LOG_UNAVAILABLE') throw error;
    verdict = {
      status: 'completed',
      category: 'already_done',
      attributedCommit: 'none',
      attributedCommitRecord: null,
      summary: preliminaryNoChange.decision?.report?.summary || preliminaryNoChange.headline,
      reasons: ['authoritative-no-change'],
      repositoryOwnership: null,
    };
  }
  const normalized = resolveQueueFinalizationEvidence({
    row: ctx.row || null,
    status: verdict.status,
    terminalReason: ctx.row?.terminalReason ?? ctx.row?.terminal_reason ?? null,
    commit: verdict.attributedCommit && verdict.attributedCommit !== 'none' ? verdict.attributedCommit : null,
    commitRecord: verdict.attributedCommitRecord || null,
    expectedOutcome: resultFile.expectedOutcome ?? resultFile.expected_outcome ?? ctx.row?.expected_outcome ?? null,
    hasImplementationCommit: !!(verdict.attributedCommit && verdict.attributedCommit !== 'none'
      && (verdict.category === 'shipped' || verdict.category === 'needs_rebuild')),
    evidenceSource: 'result-file',
    rawEvidence: {
      resultFilePath,
      result: resultFile,
      reasons: verdict.reasons || [],
      category: verdict.category || null,
      exitCode: resultFile.exitCode ?? null,
      signal: resultFile.signal ?? null,
    },
    report: {
      seenAt: resultFile.timestamp || null,
      status: verdict.status,
      summary: verdict.summary || null,
      reportedCommit: verdict.attributedCommit && verdict.attributedCommit !== 'none' ? verdict.attributedCommit : null,
    },
    hasVerifiedOwnedTaskCommit: !!(verdict.attributedCommit
      && verdict.attributedCommit !== 'none'
      && (verdict.category === 'shipped' || verdict.category === 'needs_rebuild')),
    source: 'finalize-run-verdict',
  });
  if (verdict.promptVerification?.required) {
    const checklist = verdict.promptVerification.items;
    const verificationFailed = verdict.promptVerification.state === 'verification_failed';
    const verificationUnreported = verdict.promptVerification.state === 'verification_unreported';
    normalized.terminalReason = {
      ...(normalized.terminalReason || {}),
      evidence: {
        ...(normalized.terminalReason?.evidence || {}),
        verificationChecklist: checklist,
        verificationComplete: verdict.promptVerification.complete,
        verificationState: verdict.promptVerification.state,
        verificationReviewRequired: verificationReviewRequiredForState(verdict.promptVerification.state),
        ...(verificationFailed || verificationUnreported ? {
          verificationAdvisory: true,
          verificationAdvisoryReason: verificationFailed
            ? 'failed verification is recorded evidence and does not block shipping'
            : 'unanswered verification does not block a git-supported verdict',
        } : {}),
        verificationContractVersion: VERIFICATION_CONTRACT_VERSION,
        verificationContractEffectiveAt: VERIFICATION_CONTRACT_EFFECTIVE_AT,
        verificationRunStartedAt: ctx.row?.startedAt ?? ctx.row?.started_at ?? null,
        ...(verificationUnreported ? { verificationParseDiagnostic: verdict.promptVerification.parseDiagnostic } : {}),
      },
    };
  }
  const ownershipClassifications = verdict.repositoryOwnership?.classifications || [];
  const ownershipOwnedPaths = verdict.repositoryOwnership?.ownedPaths
    || ownershipClassifications.filter(item => item.owned).map(item => item.path).filter(Boolean);
  const ownershipUnownedPaths = verdict.repositoryOwnership?.unownedPaths
    || ownershipClassifications.filter(item => !item.owned).map(item => item.path).filter(Boolean);
  const concurrentNeighbourPaths = ownershipClassifications
    .filter(item => item.classification === 'CONCURRENT_CHANGED'
      || (item.classification === 'UNTRACKED_NEW' && !item.owned))
    .map(item => item.path)
    .filter(Boolean);
  if (verdict.repositoryOwnership?.outcome && (verdict.repositoryOwnership.blocked
    || (verdict.repositoryOwnership.outcome === 'CONCURRENT_CHANGE_UNATTRIBUTED'
      && ownershipOwnedPaths.length === 0 && verdict.status !== 'completed'))) {
    const paths = ownershipUnownedPaths;
    const overlapReason = repositoryOverlapReason(verdict.repositoryOwnership.outcome, {
      paths,
      classifications: ownershipClassifications,
      failureEvidence: verdict.repositoryOwnership.errorEvidence,
    });
    overlapReason.evidence.ownedPaths = ownershipOwnedPaths;
    overlapReason.evidence.unownedPaths = ownershipUnownedPaths;
    overlapReason.evidence.concurrentNeighbourPaths = concurrentNeighbourPaths;
    normalized.terminalReason = overlapReason;
    normalized.finalState = overlapReason.state;
    normalized.displayStatus = verdict.status;
  } else if (verdict.category === 'needs_rebuild' && verdict.bundleFreshness?.stale) {
    // #4998 — a would-be ship whose built bundle is stale. Keep the (real) commit
    // as evidence but stamp NEEDS_REBUILD instead of SHIPPED so it surfaces
    // distinctly on the dashboard pill and the mobile pipeline queue tab (both
    // render terminalReason.headline). Never reaches SHIPPED silently.
    const rebuildReason = needsRebuildReason({
      bundles: verdict.bundleFreshness.bundles,
      commit: verdict.attributedCommit && verdict.attributedCommit !== 'none' ? verdict.attributedCommit : null,
    });
    normalized.terminalReason = rebuildReason;
    normalized.finalState = rebuildReason.state;
    normalized.displayStatus = 'partial';
  }

  {
    const noChange = resolveAuthoritativeNoChange({
      row: ctx.row || {},
      result: resultFile,
      report: structuredReport,
      terminalReason: normalized.terminalReason,
    });
    if (noChange.authoritative) {
      verdict.status = 'completed';
      verdict.category = 'already_done';
      verdict.attributedCommit = 'none';
      verdict.attributedCommitRecord = null;
      verdict.summary = noChange.decision?.report?.summary || noChange.headline;
      verdict.reasons = [...new Set([...(verdict.reasons || []), 'authoritative-no-change'])];
      normalized.finalState = noChange.finalState;
      normalized.displayStatus = noChange.displayStatus;
      normalized.terminalReason = noChange.terminalReason;
    }
  }

  const dependencyEnvironmentFailure = dependencyLinkEnvironmentFailure(rowMetadata, verdict.status);
  if (dependencyEnvironmentFailure) {
    verdict.category = dependencyEnvironmentFailure.category;
    verdict.failureClass = dependencyEnvironmentFailure.failureClass;
    verdict.reasons = [...new Set([...(verdict.reasons || []), dependencyEnvironmentFailure.reasonCode])];
    normalized.finalState = dependencyEnvironmentFailure.state;
    normalized.displayStatus = 'failed';
    normalized.terminalReason = {
      state: dependencyEnvironmentFailure.state,
      headline: dependencyEnvironmentFailure.headline,
      failureClass: dependencyEnvironmentFailure.failureClass,
      evidence: {
        ...(normalized.terminalReason?.evidence || {}),
        dependencyModeRequested: rowMetadata.dependencyModeRequested,
        dependencyModeEffective: rowMetadata.dependencyModeEffective || 'none',
        dependencyLinkStatus: dependencyEnvironmentFailure.dependencyLinkStatus,
        dependencyIdentity: rowMetadata.dependencyIdentity || null,
        nativeModuleLoadCheck: rowMetadata.nativeModuleLoadCheck || 'skipped',
        dependencyDriftAtExit: rowMetadata.dependencyDriftAtExit || 'unknown',
        failureAttribution: 'environment',
      },
    };
  }

  normalized.terminalReason = attachResultProcessEvidence(normalized.terminalReason, resultFile);
  normalized.terminalReason = {
    ...(normalized.terminalReason || {}),
    evidence: {
      ...(normalized.terminalReason?.evidence || {}),
      attribution: {
        source: verdict.attributionSource || 'inferred',
        primaryCommit: verdict.primaryCommit || (verdict.attributedCommit && verdict.attributedCommit !== 'none'
          ? verdict.attributedCommit
          : null),
        secondaryCommits: verdict.secondaryCommits || [],
        commits: (verdict.recordedCommits || []).map(commit => String(commit.hash || '').trim()).filter(Boolean),
        primaryPolicy: verdict.attributionSource === 'recorded' ? 'last-qualifying-produced-by-run' : 'legacy-heuristic',
        runToken: verdict.recordedCommits?.[0]?.runToken || null,
        launchAttemptId: verdict.recordedCommits?.[0]?.launchAttemptId || null,
        branch: verdict.recordedCommits?.[0]?.branch || null,
        baselineCommit: verdict.recordedCommits?.[0]?.baselineCommit || null,
        bug: verdict.attributionSource === 'inferred-new-row-bug'
          ? 'new row settled without its required commit-time attribution record'
          : null,
      },
    },
  };
  if (normalized.persistence) {
    normalized.persistence.terminal_reason = normalized.terminalReason
      ? JSON.stringify(normalized.terminalReason)
      : null;
  }

  return {
    source: 'result-file',
    status: verdict.status,
    finalState: normalized.finalState,
    displayStatus: normalized.displayStatus,
    terminalReason: normalized.terminalReason,
    normalized,
    commit: verdict.attributedCommit,
    summary: verdict.summary
      ?? verdict.agentSummary
      ?? (verdict.attributedCommitRecord?.message ?? null),
    reasons: verdict.reasons ?? [],
    verdict,
  };
}

export async function finalizeRun(queueRowId, resultFilePath, ctx = {}) {
  const computed = await computeFinalizeRunVerdict(queueRowId, resultFilePath, ctx);
  if (computed.source === 'legacy') {
    return { source: 'legacy' };
  }
  const processResultEvidence = await readResultFile(resultFilePath).catch(() => null);
  computed.terminalReason = attachResultProcessEvidence(computed.terminalReason, processResultEvidence || {});

  const claimedFiles = completionNoteChangedFiles(ctx.row?.outcome_paths ?? ctx.row?.outcomePaths ?? []);
  let ledgerResult = null;
  let ledgerCommittedFiles = [];
  let ledgerDrift = { reasons: [], claimNotCommitted: [], committedNotClaimed: [] };
  if (typeof ctx.ledgerWrite === 'function' || claimedFiles.length > 0) {
    ledgerResult = await readResultFile(resultFilePath).catch(() => null);
    const attributedCommit = (computed.commit && computed.commit !== 'none') ? computed.commit : null;
    const hashes = commitHashesForLedger(ledgerResult, attributedCommit);
    const collectFiles = typeof ctx.collectCommittedFiles === 'function'
      ? ctx.collectCommittedFiles
      : collectCommittedFilesFromGit;
    const collected = attributedCommit
      ? await collectFiles(ctx.projectRoot, hashes)
      : { files: [], complete: true };
    ledgerCommittedFiles = completionNoteChangedFiles(collected?.files ?? []);
    ledgerDrift = computeClaimCommitDrift({
      claimedFiles,
      committedFiles: ledgerCommittedFiles,
      expectsCommit: ledgerResult?.expectsCommit === true,
      complete: collected?.complete === true,
    });
    if (ledgerDrift.reasons.includes('claimed-nothing-committed')) {
      computed.reasons = [...new Set([...(computed.reasons || []), 'claimed-nothing-committed'])];
    }
  }

  const recordCompletionEvidence = ctx.recordCompletionEvidence || ctx.appendCompletionEntry;
  if (typeof recordCompletionEvidence !== 'function') {
    throw new Error('finalizeRun requires a canonical completion-evidence recorder');
  }
  // A result file contributes summary and commit facts. The ended-run
  // authority has already graded the durable report against publication, so
  // its terminal row supplies the completion entry's status and reason.
  const settledStatus = ctx.row?.verdict
    && ['completed', 'partial', 'failed'].includes(String(ctx.row?.status || '').toLowerCase())
    ? String(ctx.row.status).toLowerCase()
    : computed.status;
  let settledReason = computed.terminalReason || null;
  if (ctx.row?.verdict && ctx.row?.terminal_reason) {
    try {
      settledReason = typeof ctx.row.terminal_reason === 'string'
        ? JSON.parse(ctx.row.terminal_reason)
        : ctx.row.terminal_reason;
    } catch { /* keep the computed diagnostic reason */ }
  }
  if (ctx.row?.verdict) {
    const verified = String(ctx.row.commit_verified_hash || '').trim();
    if (/^[a-f0-9]{7,64}$/i.test(verified)) computed.commit = verified;
    computed.finalState = settledReason?.state || computed.finalState;
  }
  computed.status = settledStatus;
  computed.terminalReason = settledReason;
  const appended = await recordCompletionEvidence(
    ctx.slug,
    ctx.row.content,
    settledStatus,
    computed.summary,
    ctx.row.runner ?? 'claude',
    ctx.row.model ?? null,
    queueRowId,
    {
      promptNumber: ctx.row?.prompt_number ?? ctx.row?.promptNumber ?? null,
      commitHash: computed.commit,
      commitConfirmed: !!computed.commit && computed.commit !== 'none',
      remoteConfirmation: ctx.remoteConfirmation || null,
      remoteConfirmed: ctx.remoteConfirmation?.confirmed === true,
      completionLogClaimed: ctx.completionLogClaimed === true,
      reasons: computed.reasons,
      terminalReason: settledReason,
      finalState: computed.finalState || null,
      expectedOutcome: ctx.row?.expected_outcome ?? null,
      launchAttemptId: ctx.row?.launch_attempt_id ?? ctx.row?.launchAttemptId ?? null,
      category: ctx.row?.verdict || computed.verdict?.category || null,
      deferMarkdownProjection: ctx.deferMarkdownProjection === true,
    },
  );
  // OBSERVE-ONLY: prompt-run ledger (attribution Item 1, #XXXX)
  // Fires regardless of append success so append-failed anomalies are recorded.
  if (typeof ctx.ledgerWrite === 'function') {
    try {
      const _attrReason = (computed.reasons ?? []).find(r => r.startsWith('attributed-'));
      const _attrSource = _attrReason ? _attrReason.replace('attributed-', '') : null;
      const statusReasons = {
        reasons: [...new Set([...(computed.reasons ?? []), ...ledgerDrift.reasons])],
        finalization: computed.normalized ?? null,
      };
      if (ledgerDrift.reasons.length > 0) {
        statusReasons.drift = {
          'claimed-nothing-committed': ledgerDrift.reasons.includes('claimed-nothing-committed'),
          'claim-not-committed': ledgerDrift.claimNotCommitted,
          'committed-not-claimed': ledgerDrift.committedNotClaimed,
        };
      }
      ctx.ledgerWrite({
        queue_row_id:       queueRowId,
        project:            ctx.slug ?? null,
        prompt_number:      ctx.row?.prompt_number ?? null,
        run_session_id:     null,  // reserved — not in ctx shape yet
        spawn_head:         ledgerResult?.headBefore ?? null,
        completion_head:    ledgerResult?.headAfter ?? null,
        attributed_commit:  (computed.commit && computed.commit !== 'none') ? computed.commit : null,
        attribution_source: (_attrSource && _attrSource !== 'none') ? _attrSource : null,
        claimed_files:      JSON.stringify(claimedFiles),
        committed_files:    JSON.stringify(ledgerCommittedFiles),
        append_ok:          appended === false ? 0 : 1,
        final_status:       computed.normalized?.displayStatus ?? computed.status ?? null,
        status_reasons:     JSON.stringify(statusReasons),
        expects_commit:     ledgerResult?.expectsCommit ? 1 : 0,
        clean_at_spawn:     null,  // reserved for Item 3 (scoped commits)
      });
    } catch (err) {
      logFinalizeRun(ctx, `[ledger] warn: write failed for row=${queueRowId} — ${err?.message || err}`);
    }
  }
  if (appended === false) {
    logFinalizeRun(ctx, `[finalizeRun] append failed row=${queueRowId} status=${computed.status}`);
    return {
      source: 'result-file',
      status: computed.status,
      commit: computed.commit,
      summary: computed.summary,
      skipped: true,
      appendFailed: true,
    };
  }

  const appendOverride = appended && typeof appended === 'object' ? appended : null;
  const finalStatus = appendOverride?.status || computed.status;
  const finalState = appendOverride?.finalState || computed.finalState;
  const finalTerminalReason = appendOverride?.terminalReason || computed.terminalReason;

  if ((finalStatus === 'completed' || finalStatus === 'partial')
    && typeof ctx.saveAutoValidation === 'function') {
    const hasCommit = !!computed.commit && computed.commit !== 'none';
    const validated = hasCommit ? 1 : -1;
    const notes = hasCommit ? 'real code commit detected' : 'no commit found';
    ctx.saveAutoValidation(
      ctx.slug,
      queueRowId,
      ctx.row.prompt_number ?? ctx.row.promptNumber,
      validated,
      'auto',
      notes,
    );
  }

  try {
    const sendPush = typeof ctx.sendPush === 'function' ? ctx.sendPush : sendMobilePushNotification;
    await sendPush('prompt_completed', buildPromptCompletedPushPayload({
      project: ctx.slug,
      promptId: ctx.row?.prompt_number ?? ctx.row?.promptNumber ?? queueRowId,
      queueRowId,
      status: finalStatus,
    }));
  } catch (error) {
    logFinalizeRun(ctx, `[mobile-push] prompt_completed delivery failed for row=${queueRowId}: ${error?.code || 'SEND_FAILED'}`);
  }

  try {
    await ctx.resolveHeldCommits?.({
      completedQueueRowId: queueRowId,
      completedStatus: finalStatus,
    });
  } catch (error) {
    logFinalizeRun(ctx, `[commit-held] post-finalize resolution failed for row=${queueRowId}: ${error?.message || error}`);
  }

  // Settlement owns legacy shared-index hygiene. A configured workspace index
  // is operator-owned and the cleanup helper treats it as a read-only boundary.
  // This is deliberately the final effect before returning a settled result.
  const settleIndex = ctx.cleanSettledIndex || cleanSettledGitIndex;
  try {
    const indexResult = await settleIndex({
      projectRoot: ctx.projectRoot,
      projectConfig: ctx.projectConfig,
      log: ctx.log,
    });
    if (!indexResult?.ok) {
      logFinalizeRun(ctx, `[finalizeRun] SETTLED-INDEX VIOLATION row=${queueRowId} reason=${indexResult?.reason || 'unknown'} paths=${(indexResult?.paths || []).join(', ') || 'none'}`);
    }
  } catch (err) {
    logFinalizeRun(ctx, `[finalizeRun] SETTLED-INDEX VIOLATION row=${queueRowId} cleanup threw: ${err?.message || err}`);
  }

  return {
    source: 'result-file',
    status: finalStatus,
    finalState,
    terminalReason: finalTerminalReason,
    commit: computed.commit,
    summary: computed.summary,
    skipped: false,
    appendSatisfied: appended === true || appendOverride?.appendSatisfied === true || appendOverride?.alreadyPresent === true,
  };
}

export function buildPromptCompletedPushPayload({ project = null, promptId = null, queueRowId = null, status } = {}) {
  const normalizedStatus = String(status || '').trim().toLowerCase();
  const outcome = normalizedStatus === 'completed' || normalizedStatus === 'shipped'
    ? { title: 'Prompt shipped', verb: 'shipped successfully' }
    : normalizedStatus === 'partial'
      ? { title: 'Prompt needs review', verb: 'finished with a partial result' }
      : { title: 'Prompt failed', verb: 'failed' };
  const safeProject = project == null ? null : String(project).trim().slice(0, 128) || null;
  const safePromptId = promptId == null ? null : String(promptId).trim().replace(/^#/, '').slice(0, 64) || null;
  const promptLabel = safePromptId ? `Prompt #${safePromptId}` : 'A prompt';
  const projectLabel = safeProject ? ` in ${safeProject}` : '';
  const tagId = queueRowId ?? safePromptId ?? 'unknown';
  return {
    version: 1,
    category: 'prompt_completed',
    title: outcome.title,
    body: `${promptLabel}${projectLabel} ${outcome.verb}.`,
    url: '/mobile/#pipeline',
    tag: `orbit-prompt-completed-${String(tagId)}`.slice(0, 128),
    data: { project: safeProject, promptId: safePromptId },
  };
}

/**
 * Decide a completion entry's status from the resolved commit + whether the agent
 * produced a usable summary. Never marks a real ship as Partial; never marks a
 * no-commit audit as Failed.
 * @returns {'completed'|'partial'|'failed'|string} the (possibly adjusted) status
 */
export function deriveCompletionStatus({
  status,
  hasResolvedCommit,
  hasUsableSummary,
  killedByMonitor = false,
  expectsCommit = true,
  promptLogPath = null,
  promptNumber = null,
  projectSlug = null,
  queueRowId = null,
  logsRoot = promptLogsDir,
}) {
  return deriveCompletionStatusDetails({
    status,
    hasResolvedCommit,
    hasUsableSummary,
    killedByMonitor,
    expectsCommit,
    promptLogPath,
    promptNumber,
    projectSlug,
    queueRowId,
    logsRoot,
  }).status;
}

export function deriveCompletionStatusDetails({
  status,
  hasResolvedCommit,
  hasUsableSummary,
  killedByMonitor = false,
  expectsCommit = true,
  promptLogPath = null,
  promptNumber = null,
  projectSlug = null,
  queueRowId = null,
  logsRoot = promptLogsDir,
}) {
  if (status === 'completed') {
    if (hasResolvedCommit) return { status: 'completed' };      // shipped
    if (killedByMonitor) {
      return {
        status: 'failed',
        category: 'session_failed',
        reason: SESSION_FAILED_REASON,
        reasonCode: 'killed-by-monitor-no-commit',
      };
    }

    const promptLogInfo = { promptLogPath, promptNumber, projectSlug, queueRowId, logsRoot };
    const shouldCheckPromptLog = !!(promptLogPath || (promptNumber != null && projectSlug && queueRowId != null));
    if (shouldCheckPromptLog) {
      const signature = detectSessionFailureSignatureFromPromptLog(promptLogInfo);
      if (!signature.reachable) {
        // Gate #58 demoted (Phase D, gate-test 2026-08-04): a rotated/missing
        // prompt log must not abort finalization (that path stranded rows in
        // finalizing until the evidence timeout — inventory divergence 2/5).
        // Classify from the remaining evidence and flag the missing log.
        if (!expectsCommit && hasUsableSummary) {
          return { status: 'completed', reasonCode: 'prompt-log-unreachable' };
        }
        return {
          status: 'partial',
          category: 'session_unclassified',
          reason: 'Prompt log unavailable during finalization; session termination could not be classified.',
          reasonCode: 'prompt-log-unreachable',
        };
      }
      if (signature.found) {
        return {
          status: 'failed',
          category: 'session_failed',
          reason: SESSION_FAILED_REASON,
          reasonCode: 'session-failure-signature',
        };
      }
    }

    if (!expectsCommit && hasUsableSummary) return { status: 'completed' }; // e.g. audit - Completed, commit "none"
    return { status: 'partial' };                                // parked / no commit / no summary -> needs review
  }
  // A run the runner couldn't confirm (Partial) but whose OWN commit is found —
  // e.g. real work committed under a wrong number (#2870), recovered by run-window
  // attribution — is a real ship, not a Partial.
  if (status === 'partial') {
    return { status: hasResolvedCommit ? 'completed' : 'partial' };
  }
  // #2922k: a run a KILL MONITOR marked failed (inactivity / stuck / orphan / no-output)
  // that nonetheless produced its OWN commit DID ship work — it is not a failure.
  // Promote to 'partial' (shipped, but killed before clean confirmation → needs review)
  // so committed work never shows as FAILED (#2951 committed 9070a9fe yet was stamped
  // failed). An AGENT-declared failure (no killedByMonitor flag) is left as 'failed' —
  // the agent's own verdict is respected even if it happened to commit.
  if (status === 'failed' && killedByMonitor && hasResolvedCommit) return { status: 'partial' };
  return { status }; // failed / needs_input / cancelled untouched
}

export function applyRouteAwareCommitGuard({
  status,
  commitConfirmed = false,
  expectsCommit = true,
  label = null,
} = {}) {
  const apiExecutorRoute = String(label || '').trim().toLowerCase() === 'api-executor';
  if (status === 'completed' && !commitConfirmed && expectsCommit && !apiExecutorRoute) {
    return 'failed';
  }
  return status;
}

export function completionLogFailureMessage(err) {
  const reason = err?.message ? String(err.message) : String(err || 'unknown error');
  return `Completion-log bookkeeping concern (non-blocking): ${reason}`;
}
