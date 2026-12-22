// Deterministic parked-PTY two-signal helpers (#3550).

const TERMINAL_REPORT_STATUSES = new Set(['shipped', 'completed', 'unchanged', 'partial', 'failed', '✅ shipped']);
const COMMIT_HASH_RE = /^[a-f0-9]{7,64}$/i;

export function normalizeReportedCommit(value) {
  const raw = String(value || '').trim();
  if (!raw) return { kind: 'missing', value: null };
  if (/^(?:none|null|n\/a|no commit)$/i.test(raw)) return { kind: 'none', value: 'none' };
  const first = raw.split(/\s+/)[0].replace(/^commit[:=]/i, '').trim();
  if (COMMIT_HASH_RE.test(first)) return { kind: 'hash', value: first.toLowerCase() };
  return { kind: 'invalid', value: raw };
}

// A PTY status field arrives off a redrawing terminal, not a clean pipe. When an
// escape sequence straddles two chunks the ANSI regex cannot match it, the C0
// strip then removes the lone ESC, and the sequence's payload survives welded to
// the word: `Shipped[1C`, `Shipped[K`. Report echo adds the other shape —
// punctuation and quoting picked up from a neighbouring line: `<Shipped,`,
// `Shipped',`. Measured 2026-08-18 across ~370 rejections on live runs, every
// one of which carried a real terminal status the exact-match test threw away,
// hanging the session at its prompt.
//
// Strip the debris, then require what remains to be EXACTLY ONE terminal token.
// The single-token rule is load-bearing: the prompt's own template is echoed
// into the same stream, and a template offering `Shipped|Partial|Failed` must
// still be rejected or a run latches on its own instructions before it has done
// any work.
const ORPHANED_ANSI_PAYLOAD_RE = /\[[0-9;?]*[A-Za-z]/g;
const STATUS_EDGE_NOISE_RE = /^[^\p{L}✅]+|[^\p{L}]+$/gu;

export function normalizeTerminalStatusCandidate(status) {
  const raw = String(status || '');
  if (!raw.trim()) return '';
  const hasShippedCheck = /✅/.test(raw);
  const withoutAnsiPayload = raw.replace(ORPHANED_ANSI_PAYLOAD_RE, ' ');
  const trimmedEdges = withoutAnsiPayload.replace(STATUS_EDGE_NOISE_RE, '');
  const collapsed = trimmedEdges.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!collapsed) return '';
  if (hasShippedCheck && /^✅\s*shipped$/.test(collapsed)) return '✅ shipped';
  // Reject anything that is not a lone word of letters. A list, a sentence, or a
  // template placeholder all land here and none is a real reported status —
  // `Shipped|Failed` carries no whitespace, so testing for a separator is not
  // enough; require the token itself.
  if (!/^\p{L}+$/u.test(collapsed)) return '';
  return collapsed;
}

export function isTerminalReportStatus(status) {
  const value = String(status || '').trim().toLowerCase();
  if (TERMINAL_REPORT_STATUSES.has(value)) return true;
  if (/✅/.test(String(status || '')) && /shipped/i.test(String(status || ''))) return true;
  return TERMINAL_REPORT_STATUSES.has(normalizeTerminalStatusCandidate(status));
}

export function isCommitlessExpectedOutcome(expectedOutcome) {
  const value = String(expectedOutcome || '').trim().toLowerCase();
  return value === 'deploy' || value === 'none';
}

export function verifyReportedCommitWinner({
  reportedCommit,
  promptNumber,
  commits = [],
  shippedCommit = null,
  isCommitReachable = () => true,
} = {}) {
  const normalized = normalizeReportedCommit(reportedCommit);
  if (normalized.kind !== 'hash') return { ok: false, reason: normalized.kind, hash: null };
  const reported = normalized.value;
  const resolved = (commits || []).find(c => {
    const full = String(c?.hash || '').toLowerCase();
    const short = String(c?.shortHash || '').toLowerCase();
    return full === reported || full.startsWith(reported) || short === reported || reported.startsWith(short);
  });
  if (!resolved?.hash) return { ok: false, reason: 'unresolved', hash: null };
  const winningHash = String(shippedCommit || '').toLowerCase();
  const resolvedHash = String(resolved.hash || '').toLowerCase();
  if (!winningHash || !(winningHash === resolvedHash || winningHash.startsWith(reported) || resolvedHash.startsWith(winningHash))) {
    return { ok: false, reason: 'not-winning-commit', hash: resolved.hash };
  }
  try {
    if (isCommitReachable(resolved.hash, resolved) !== true) {
      return { ok: false, reason: 'unreachable', hash: resolved.hash };
    }
  } catch {
    return { ok: false, reason: 'unreachable', hash: resolved.hash };
  }
  return { ok: true, reason: 'verified', hash: resolved.hash, promptNumber: String(promptNumber || '').replace(/^#/, '').trim().toLowerCase() || null };
}

/**
 * @param {object}  options
 * @param {boolean} options.commitVerified   the REPORTED commit was verified.
 *   Meaningless without a report, and deliberately still so: three suites pin
 *   `{reportSeen:false, commitVerified:true} -> wait/missing-report` because
 *   that pair describes a report that named a commit, not git evidence.
 * @param {?string} options.gitEvidenceCommit  a prompt-owned commit VERIFIED
 *   FROM GIT independently of any report (Stage C2 authority inversion,
 *   q10754 Scenario L). This — and only this — lets a report-less run proceed:
 *   the commit is durable evidence, the report only ever enriched it.
 */
export function evaluateParkedPtyTwoSignalGate({
  expectedOutcome = 'commit',
  reportSeen = false,
  reportedCommit = null,
  commitVerified = false,
  quiesced = false,
  agentTrulyExited = false,
  hitHardCeiling = false,
  gitEvidenceCommit = null,
} = {}) {
  const commitlessExpected = isCommitlessExpectedOutcome(expectedOutcome);
  const normalized = normalizeReportedCommit(reportedCommit);
  if (!reportSeen) {
    if (COMMIT_HASH_RE.test(String(gitEvidenceCommit || '').trim())) {
      return { action: 'proceed-on-git-evidence', reason: 'verified-prompt-owned-commit-without-report' };
    }
    return { action: 'wait', reason: 'missing-report' };
  }
  if (normalized.kind === 'none') {
    if (commitlessExpected && (quiesced || agentTrulyExited || hitHardCeiling)) {
      return { action: 'commitless-finalize', reason: 'commitless-expected' };
    }
    return { action: 'wait', reason: commitlessExpected ? 'awaiting-quiescence' : 'commitless-not-allowed' };
  }
  if (normalized.kind !== 'hash') return { action: 'wait', reason: `reported-commit-${normalized.kind}` };
  if (commitVerified) return { action: 'ship', reason: 'both-signals' };
  return { action: 'wait', reason: 'awaiting-commit-verification' };
}
