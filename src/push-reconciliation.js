import { describeRemoteHealthFailure } from './git-publish-state.js';
import {
  assertCompletionLogBlockCoherent,
  isCuratedNotGreenCompletionBlock,
} from './completion-log-coherence.js';
import { completionReportDimensions, verdictFromCompletionLogStatus } from './completion-verdict-authority.js';

export const COMMITTED_LOCAL_UNPUSHED_STATE = 'COMMITTED_LOCAL_UNPUSHED';
export const COMMITTED_LOCAL_UNPUSHED_KIND = 'committed-local-unpushed';
export const REMOTE_VERIFICATION_PENDING_STATES = Object.freeze([
  'SHIPPED',
  COMMITTED_LOCAL_UNPUSHED_STATE,
  'REMOTE_STATUS_UNKNOWN',
  'INTEGRATED_NOT_PUSHED',
  'INTEGRATED_NOT_PUBLISHED',
  'COMMITTED_NOT_PUSHED',
  'COMMITTED_NO_UPSTREAM',
  'WORK_NOT_INTEGRATED',
]);
// Not-green verdicts that were DERIVED from integration/publication doubt
// rather than reported or curated. Authoritative remote proof of the same
// work resolves the doubt; it never resolves a failure the agent reported, a
// curated not-green log entry, or a recorded verification failure.
export const DERIVED_PUBLICATION_DOUBT_STATES = Object.freeze([
  COMMITTED_LOCAL_UNPUSHED_STATE,
  'REMOTE_STATUS_UNKNOWN',
  'INTEGRATED_NOT_PUSHED',
  'INTEGRATED_NOT_PUBLISHED',
  'COMMITTED_NOT_PUSHED',
  'COMMITTED_NO_UPSTREAM',
  'WORK_NOT_INTEGRATED',
]);
export const REMOTE_RETRY_ESCALATION_ATTEMPTS = 3;

const VALID_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr|glpat|xox[baprs]?|sk-[A-Za-z0-9])[A-Za-z0-9_=-]{12,}\b/g;
const PUSH_FAILURE_RE = /(?:code\s+)?auto-push failed|committed locally;\s*push failed|publish target unresolved|git push(?:\s+[^:\r\n]*)?\s+failed/i;

export function isValidCommitHash(value) {
  return VALID_COMMIT_RE.test(String(value || '').trim());
}

export function isPushFailureReconciliationCandidate(row) {
  const status = String(row?.status || '').trim().toLowerCase();
  if (!['failed', 'launch_failed'].includes(status)) return false;
  const commit = String(row?.commit_verified_hash || row?.reported_commit_hash || '').trim();
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return false;
  const diagnostics = [row?.error, row?.stderr, row?.push_error, row?.push_result]
    .filter(value => value != null)
    .map(value => typeof value === 'string' ? value : JSON.stringify(value))
    .join('\n');
  return PUSH_FAILURE_RE.test(diagnostics);
}

export function isPushFailureRemotePromotion({
  canonicalSource,
  canonicalVerdict,
  evidence,
  before,
  recordedSource,
} = {}) {
  return canonicalSource === 'git_commit'
    && canonicalVerdict === 'shipped'
    && evidence?.remoteReverification === true
    && evidence?.pushFailureReconciliation === true
    && ['failed', 'partial'].includes(String(before?.verdict || '').toLowerCase())
    && ['failed', 'launch_failed'].includes(String(before?.status || '').toLowerCase())
    && recordedSource !== 'manual'
    && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(String(evidence?.commit || ''));
}

export function redactGitRemoteText(value) {
  return String(value ?? '')
    .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1[redacted]@')
    .replace(/(https?:\/\/[^:\s/]+:)([^@\s/]+)@/gi, '$1[redacted]@')
    .replace(/(?:x-access-token|oauth2|token):[^@\s]+@/gi, '[redacted]@')
    .replace(TOKEN_RE, '[redacted]');
}

export function shortPushReason(value, fallback = 'remote containment was not confirmed') {
  const clean = redactGitRemoteText(value)
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .find(line => !/^hint:/i.test(line));
  return (clean || fallback).slice(0, 240);
}

export function splitRemoteRef(ref) {
  const text = String(ref || '').trim();
  const slash = text.indexOf('/');
  if (slash <= 0 || slash === text.length - 1) return { remote: null, branch: null, ref: text || null };
  return {
    remote: text.slice(0, slash),
    branch: text.slice(slash + 1),
    ref: text,
  };
}

export function buildCommittedLocalReason({
  commit = null,
  branch = null,
  upstream = null,
  remote = null,
  pushMode = null,
  pushStatus = null,
  pushStderr = null,
  checkedAt = null,
  reason = null,
} = {}) {
  const safeStderr = shortPushReason(pushStderr || reason, reason || 'push not confirmed');
  return {
    state: COMMITTED_LOCAL_UNPUSHED_STATE,
    headline: 'Committed locally — not confirmed on remote.',
    evidence: {
      commit: commit ? String(commit).trim() : null,
      branch: branch || null,
      upstream: upstream || null,
      remote: remote || null,
      pushMode: pushMode || null,
      pushStatus: pushStatus || null,
      pushStderr: safeStderr || null,
      checkedAt: checkedAt || new Date().toISOString(),
    },
  };
}

export function committedLocalPushLine(reason) {
  const ev = reason?.evidence || {};
  const target = ev.upstream || ev.remote || ev.branch || 'remote';
  const why = shortPushReason(ev.pushStderr || ev.pushStatus || 'push not confirmed');
  return `Committed locally; not confirmed on ${target}: ${why}`;
}

export function remoteConfirmedReason({ commit, remoteRef, subject = null, source = 'remote-containment' } = {}) {
  const shortHash = String(commit || '').trim().slice(0, 8);
  return {
    state: 'SHIPPED',
    headline: shortHash ? `Shipped · ${shortHash}` : 'Shipped',
    evidence: {
      commit: String(commit || '').trim() || null,
      shortHash: shortHash || null,
      subject: subject || null,
      source,
      remoteConfirmed: true,
      remoteRef: remoteRef || null,
    },
  };
}

function parseJsonObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

export function terminalReasonState(reason) {
  return String(parseJsonObject(reason)?.state || reason?.state || '').trim().toUpperCase() || null;
}

export function remoteVerificationCommit(row, terminalReason = null) {
  const reason = parseJsonObject(terminalReason) || {};
  const evidence = reason.evidence || {};
  const metadata = parseJsonObject(row?.metadata) || {};
  const canonical = parseJsonObject(metadata.canonicalCompletionEvidence) || {};
  const commit = evidence.commit
    || evidence?.runTruth?.provenance?.commit
    || evidence?.integrationCommit
    || canonical.commit
    || row?.integrated_commit_hash
    || row?.commit_verified_hash
    || row?.reported_commit_hash
    || null;
  return String(commit || '').trim().toLowerCase() || null;
}

/**
 * #7220 — did the SHARED publication observation already prove that this exact
 * commit is an ancestor of the authoritative remote ref? When it did, nothing
 * downstream has to buy the same answer again: the reconciler hands this proof
 * to the completion authority as precomputed evidence instead of scheduling a
 * per-row `canonical-verdict-git-evidence` worker job.
 */
export function authoritativeRemoteProofForCommit(confirmation, commit) {
  const publicationVerdict = confirmation?.publicationVerdict
    || confirmation?.publishState?.authoritativePublication
    || null;
  const authoritativeCommit = String(publicationVerdict?.candidateCommit || '').trim().toLowerCase();
  const target = String(commit || '').trim().toLowerCase();
  return publicationVerdict?.verdict === 'shipped'
    && publicationVerdict?.confirmed === true
    && publicationVerdict?.evidence?.ancestryResult?.authoritative?.outcome === 'ancestor'
    && isValidCommitHash(authoritativeCommit)
    && isValidCommitHash(target)
    && (target.startsWith(authoritativeCommit) || authoritativeCommit.startsWith(target));
}

export function publicationConfirmationForDestination(confirmations, commit, contract) {
  const candidate = String(commit || '').trim().toLowerCase();
  const confirmation = confirmations?.get(candidate);
  const proof = confirmation?.publicationVerdict;
  const target = proof?.evidence;
  if (contract?.publicationRequired !== true || confirmation?.confirmed !== true
      || proof?.candidateCommit !== candidate || !authoritativeRemoteProofForCommit(confirmation, candidate)
      || target.remote !== contract.remote || !target.remoteRef
      || (contract.branch && target.remoteRef !== `refs/heads/${contract.branch}`)) {
    return null;
  }
  return confirmation;
}

/**
 * #7849 — what one batch remote-containment observation says about a run's
 * publication at process exit. Remote canonical ancestry is the authority, so a
 * direct agent push is confirmed without any push receipt on the row. Only an
 * authoritative negative for every candidate means "not published"; an
 * unavailable or indeterminate observation is unknown (null), never negative.
 */
export function exitPublicationObservation(candidates = [], confirmations = new Map()) {
  const commits = Array.from(candidates || [], value => String(value || '').trim().toLowerCase()).filter(Boolean);
  const publishedCommit = commits.find(commit => {
    const confirmation = confirmations?.get?.(commit);
    return confirmation?.confirmed === true && authoritativeRemoteProofForCommit(confirmation, commit);
  }) || null;
  if (publishedCommit) return { publicationConfirmed: true, publishedCommit };
  const observedAbsent = commits.every(commit => (
    confirmations?.get?.(commit)?.publicationVerdict?.verdict === 'not_integrated'
  ));
  return { publicationConfirmed: observedAbsent ? false : null, publishedCommit: null };
}

/**
 * #7220 — a row whose DURABLE state already records publication of the commit
 * it names has nothing left for remote reverification to discover. Before this,
 * the candidate query selected on the terminal_reason STATE text alone, so a
 * row that had already been confirmed (or whose verdict the not-GREEN guard
 * deliberately preserves) came back on every single sweep and paid for the same
 * Git observations again. Retiring it here is what makes a successful
 * confirmation actually remove the row from the candidate set next cycle.
 */
export function publicationAlreadySettled(row, terminalReason = null) {
  const reason = parseJsonObject(terminalReason) || parseJsonObject(row?.terminal_reason) || {};
  const canonical = reason?.evidence?.canonicalVerdict || null;
  if (String(canonical?.publishState || '').trim().toUpperCase() !== 'PUSHED') return false;
  const recorded = String(canonical?.commitEvidence?.hash || '').trim().toLowerCase();
  if (!isValidCommitHash(recorded)) return false;
  const commit = remoteVerificationCommit(row, terminalReason || row?.terminal_reason || null);
  if (!commit) return false;
  return commit.startsWith(recorded) || recorded.startsWith(commit);
}

/**
 * #7220 — the verdict the AGENT reported for itself, when that report is
 * partial or failed. Publication proves delivery, never acceptance: a row whose
 * own verdict is derived publication doubt must settle on the agent's word
 * rather than on the existence of a published commit ("do not turn failed work
 * into success merely because a commit exists"). Uses the same report_status →
 * verdict mapping the completion-log authority uses, so "Partial",
 * "⚠️ Partial", "Committed Locally" and "Failed" all normalize the way they do
 * everywhere else. A green (or absent, or unmappable) report returns null and
 * the existing promotion-to-shipped behaviour is unchanged.
 */
const REPORTED_SETTLEMENT_VERDICTS = new Set(['partial', 'failed']);

// Exit handling also fills report_status. Without a delivered report, that
// inferred Failed value remains transport evidence even after the publication
// pass copies it into an agent-reported-* reason. It is not the agent's word.
export function isInferredExitGrade(row) {
  if (row?.report_seen_at || row?.reportSeenAt
      || ['agent_report', 'completion_log', 'manual'].includes(String(row?.verdict_source_canonical || '').toLowerCase())
      || String(row?.verdict_source || row?.verdictSource || '').toLowerCase() !== 'inferred'
      || String(row?.verdict || '').toLowerCase() !== 'failed') return false;
  const reason = parseJsonObject(row?.terminal_reason ?? row?.terminalReason);
  const source = String(reason?.evidence?.source || '');
  return source === 'process-exit-attribution' || source.startsWith('agent-reported-');
}

export function agentReportedSettlementVerdict(row) {
  const reported = isInferredExitGrade(row) ? '' : String(row?.report_status ?? row?.reportStatus ?? '').trim();
  const mapped = verdictFromCompletionLogStatus(reported);
  const status = mapped?.authoritative === true
    ? String(mapped.status || '').trim().toLowerCase()
    : null;
  if (status && REPORTED_SETTLEMENT_VERDICTS.has(status)) return status;
  const implementation = completionReportDimensions(row).implementationCompleteness;
  if (implementation === 'incomplete') return 'partial';
  if (implementation === 'complete') return 'shipped';
  return null;
}

export function isRemoteCheckFailure(confirmation) {
  return confirmation?.confirmed !== true
    && (confirmation?.publishState?.state === 'REMOTE_STATUS_UNKNOWN'
      || confirmation?.reason === 'REMOTE_STATUS_UNKNOWN');
}

export function nextRemoteRetryState({
  previous = null,
  failure = 'remote status unavailable',
  checkedAt = null,
  maxAttempts = REMOTE_RETRY_ESCALATION_ATTEMPTS,
} = {}) {
  const previousText = typeof previous === 'string' ? previous : '';
  const previousMatch = previousText.match(/(?:retry\s+|after\s+)(\d+)(?:\/\d+)?/i);
  const prior = parseJsonObject(previous) || (previousMatch
    ? { attempts: Number(previousMatch[1]) || 0, escalated: /needs attention/i.test(previousText) }
    : {});
  const attempts = Math.max(0, Number(prior.attempts) || 0) + 1;
  const threshold = Math.max(1, Number(maxAttempts) || REMOTE_RETRY_ESCALATION_ATTEMPTS);
  const escalated = attempts >= threshold;
  const escalatedNow = escalated && prior.escalated !== true;
  const diagnosis = shortPushReason(failure, 'remote status unavailable');
  return {
    attempts,
    maxAttempts: threshold,
    firstFailureAt: prior.firstFailureAt || checkedAt || null,
    lastFailureAt: checkedAt || null,
    lastFailure: diagnosis,
    escalated,
    escalatedAt: escalated ? (prior.escalatedAt || checkedAt || null) : null,
    escalatedNow,
    userMessage: escalated
      ? `Remote verification needs attention after ${attempts} consecutive attempts: ${diagnosis}. Later reconciliation rows continue independently.`
      : `Remote verification retry ${attempts}/${threshold}: ${diagnosis}`,
  };
}

function replaceOrInsertField(block, field, value) {
  const line = `**${field}:** ${value}`;
  const re = new RegExp(`^\\*\\*${field}:\\*\\*[^\\n]*`, 'im');
  if (re.test(block)) return block.replace(re, line);
  const notesRe = /^\*\*Notes:\*\*/im;
  if (notesRe.test(block)) return block.replace(notesRe, `${line}\n**Notes:**`);
  return `${block.trimEnd()}\n${line}\n`;
}

export function patchCompletionLogBlockForCommittedLocal(block, reason) {
  let next = replaceOrInsertField(String(block || ''), 'Status', '⚠️ Committed Locally');
  next = replaceOrInsertField(next, 'Push', committedLocalPushLine(reason));
  return next;
}

export function patchCompletionLogBlockForRemoteConfirmed(block, remoteRef, {
  allowCuratedNotGreenPromotion = false,
  promoteStatus = true,
} = {}) {
  const source = String(block || '');
  const mayPromoteStatus = promoteStatus
    && (allowCuratedNotGreenPromotion || !isCuratedNotGreenCompletionBlock(source));
  let next = mayPromoteStatus ? replaceOrInsertField(source, 'Status', '✅ Shipped') : source;
  next = replaceOrInsertField(next, 'Push', `Confirmed on ${remoteRef || 'remote'}`);
  assertCompletionLogBlockCoherent(next);
  return next;
}

export function patchCompletionLogEntry(content, promptLabel, patchBlock) {
  const label = String(promptLabel || '').trim().replace(/^#/, '').toLowerCase();
  if (!label || typeof patchBlock !== 'function') return { content, changed: false };
  const text = String(content || '');
  const headingRe = new RegExp(`^#{1,4}\\s*(?:PROMPT\\s*)?#${label}(?![a-z\\d])[^\\n]*(?:\\n|$)`, 'im');
  const match = headingRe.exec(text);
  if (!match) return { content: text, changed: false };
  const start = match.index;
  const afterHeading = start + match[0].length;
  const rest = text.slice(afterHeading);
  const nextHeading = rest.search(/^#{1,4}\s+(?:PROMPT\s*)?#?\w+/im);
  const end = nextHeading >= 0 ? afterHeading + nextHeading : text.length;
  const block = text.slice(start, end);
  const patched = patchBlock(block);
  if (patched === block) return { content: text, changed: false };
  return { content: text.slice(0, start) + patched + text.slice(end), changed: true };
}

export function patchCompactCompletionRow(content, promptLabel, statusCell, commit = null) {
  const label = String(promptLabel || '').trim().replace(/^#/, '').toLowerCase();
  if (!label) return { content, changed: false };
  const text = String(content || '');
  const rowRe = new RegExp(`^(\\|\\s*#?${label}\\s*\\|\\s*)([^|]*)(\\|[^|]*\\|\\s*)([^|]*)(\\|)`, 'im');
  if (!rowRe.test(text)) return { content: text, changed: false };
  const shortCommit = commit ? String(commit).trim().slice(0, 7) : null;
  const next = text.replace(rowRe, (_m, a, _status, b, oldCommit, c) => {
    const commitCell = shortCommit || String(oldCommit || '').trim();
    return `${a}${statusCell} ${b}${commitCell} ${c}`;
  });
  return { content: next, changed: next !== text };
}

async function runGitText(runGit, args, options = {}) {
  const res = await runGit(args, options);
  return {
    status: Number(res?.status ?? res?.code ?? -1),
    stdout: String(res?.stdout || ''),
    stderr: redactGitRemoteText(`${res?.stderr || ''}\n${res?.stdout || ''}`.trim()),
  };
}

export async function confirmRemoteContainment({
  commit,
  runGit,
  branch = null,
  upstream = null,
  remote = null,
  fetch = true,
} = {}) {
  const normalizedCommit = String(commit || '').trim();
  const checkedAt = new Date().toISOString();
  if (!isValidCommitHash(normalizedCommit)) {
    return { confirmed: false, reason: 'invalid commit hash', checkedAt };
  }
  if (typeof runGit !== 'function') {
    return { confirmed: false, reason: 'git runner unavailable', checkedAt };
  }

  const currentBranch = String(branch || '').trim() || null;
  if (!currentBranch || currentBranch === 'HEAD') {
    return { confirmed: false, branch: null, reason: 'configured canonical branch is required', pushMode: 'skipped-canonical-branch-unconfigured', checkedAt };
  }

  let originAvailable = true;
  const originResult = await runGitText(runGit, ['remote', 'get-url', 'origin'], { timeout: 5000 });
  if (originResult.status !== 0) originAvailable = false;

  const suppliedUpstream = upstream || null;
  const parsed = splitRemoteRef(suppliedUpstream);
  const expectedRemote = remote || parsed.remote || (originAvailable ? 'origin' : null);
  const expectedBranch = parsed.branch || currentBranch;
  const upstreamRef = suppliedUpstream || (expectedRemote ? `${expectedRemote}/${expectedBranch}` : null);
  if (!originAvailable && !expectedRemote) {
    return { confirmed: false, branch: currentBranch, upstream: upstreamRef, remote: null, reason: 'origin remote is missing', pushMode: 'skipped-no-origin', checkedAt };
  }
  if (!upstreamRef) {
    return { confirmed: false, branch: currentBranch, upstream: null, remote: expectedRemote, reason: 'no upstream branch configured', pushMode: 'skipped-no-upstream', checkedAt };
  }

  // Check containment against the CURRENT local remote-tracking refs. A successful `git
  // push` already advances the local upstream ref, so freshly-pushed work is provably
  // contained with NO network fetch. Only fetch when this local check comes up empty.
  async function checkContainment() {
    const ancestor = await runGitText(runGit, ['merge-base', '--is-ancestor', normalizedCommit, upstreamRef], { timeout: 5000 });
    if (ancestor.status === 0) {
      return { confirmed: true, commit: normalizedCommit, branch: currentBranch, upstream: upstreamRef, remote: expectedRemote, remoteRef: upstreamRef, checkedAt };
    }
    const contains = await runGitText(runGit, ['branch', '-r', '--contains', normalizedCommit], { timeout: 10000 });
    if (contains.status === 0) {
      const refs = contains.stdout
        .split(/\r?\n/)
        .map(line => line.replace(/^\*/, '').trim())
        .filter(Boolean);
      const expected = upstreamRef ? refs.find(ref => ref === upstreamRef) : null;
      const sameRemote = expected || (expectedRemote ? refs.find(ref => ref.startsWith(`${expectedRemote}/`)) : refs[0]);
      if (sameRemote) {
        return { confirmed: true, commit: normalizedCommit, branch: currentBranch, upstream: upstreamRef, remote: expectedRemote, remoteRef: sameRemote, checkedAt };
      }
    }
    return {
      confirmed: false,
      commit: normalizedCommit,
      branch: currentBranch,
      upstream: upstreamRef,
      remote: expectedRemote,
      reason: shortPushReason(ancestor.stderr || contains.stderr, `commit is not contained in ${upstreamRef}`),
      checkedAt,
    };
  }

  // First pass: no network. Already-pushed commits (the overwhelmingly common case, and the
  // source of the idle reconciliation fetch storm) confirm here for free.
  let result = await checkContainment();
  if (result.confirmed) return result;

  // Not found locally — the commit may have been pushed elsewhere/since our last fetch.
  // Fetch once, then re-check. (Callers pass fetch=false to force a purely-local check.)
  if (fetch) {
    const fetchArgs = expectedRemote && expectedBranch
      ? ['fetch', '--quiet', expectedRemote, expectedBranch]
      : ['fetch', '--all', '--prune', '--quiet'];
    await runGitText(runGit, fetchArgs, { timeout: 15000 });
    result = await checkContainment();
  }
  return result;
}
