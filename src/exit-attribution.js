/**
 * Attribution is decided once, at process exit. There is no waiting window
 * and no intermediate lifecycle state. A run either has an attributable
 * commit or it records an explicit no-commit reason.
 */

// A prompt may legitimately declare that it produces no commit -- an audit, a
// read-only investigation. `expected_outcome: 'none'` IS that declaration, and
// it defaults to 'commit', so nothing lands here by accident.
//
// This vocabulary was already implemented TWICE elsewhere
// (queue-finalization.js isDeclaredReadOnlyAudit, terminal-reason.js
// _isDeclaredReadOnlyAudit) and consulted by NEITHER of the two places that
// decide the verdict at process exit. Both now import it from here so there is
// one definition of what a commitless contract is.
export const COMMITLESS_EXPECTED_OUTCOMES = Object.freeze(['none', 'read-only']);

export function isCommitlessExpectedOutcome(expectedOutcome) {
  return COMMITLESS_EXPECTED_OUTCOMES.includes(String(expectedOutcome || '').trim().toLowerCase());
}

function metadataObject(row) {
  const raw = row?.metadata ?? row?.meta ?? null;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch { return {}; }
  }
  return {};
}

export function expectedOutcomeSourceOf(row) {
  const metadata = metadataObject(row);
  return String(
    metadata?.expectedOutcomeSource ?? metadata?.expected_outcome_source ?? '',
  ).trim().toLowerCase() || null;
}

// The prompt DECLARED that it produces no commit, and a human wrote that
// declaration rather than the queue inferring it from the prompt text. An
// inferred 'none' must never excuse a prompt that was really expected to
// commit, so every gate below demands `explicit`.
export function isDeclaredCommitlessContract(row) {
  return isCommitlessExpectedOutcome(row?.expected_outcome ?? row?.expectedOutcome)
    && expectedOutcomeSourceOf(row) === 'explicit';
}

function terminalReasonObject(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// `noCommitRequired` is stamped only by attributeAtProcessExit, and only after
// it has read the contract. Requiring it means a bare commitless `shipped` from
// any other writer is still refused by the gates that consult this.
export function isCommitlessContractSettlement(row, terminalReason) {
  const reason = terminalReasonObject(terminalReason);
  const outcome = String(row?.expected_outcome ?? row?.expectedOutcome ?? '').trim().toLowerCase();
  if (outcome === 'deploy') {
    return reason?.evidence?.deploymentSatisfied === true
      && String(reason?.evidence?.deploymentId || '').trim().length > 0;
  }
  if (outcome === 'none' || outcome === 'read-only') {
    return reason?.evidence?.noCommitRequired === true;
  }
  if (!isDeclaredCommitlessContract(row)) return false;
  return reason?.evidence?.noCommitRequired === true;
}

/**
 * A commitless contract that RAN CLEANLY is satisfied, not merely un-failed.
 * Grading it 'partial' says the run fell short of something, when the only
 * thing it "lacked" was a commit its own contract never asked for.
 *
 * Every disqualifier here is a real signal, not an absence of one:
 *   - the run did not reach terminal success (non-zero exit, a signal);
 *   - a failure condition tripped and left a reason;
 *   - the agent durably reported Partial/Failed about its OWN work, which the
 *     contract shape must never overrule;
 *   - a commit exists after all, so the ordinary commit-bearing grade applies.
 */
export function isSatisfiedCommitlessContract({
  row = null,
  terminalSuccess = false,
  failureReason = null,
  durableReportStatus = null,
  hasCommit = false,
} = {}) {
  if (terminalSuccess !== true) return false;
  if (hasCommit === true) return false;
  if (String(failureReason || '').trim()) return false;
  if (!isDeclaredCommitlessContract(row)) return false;
  const reported = String(durableReportStatus || '').trim().toLowerCase();
  if (reported && reported !== 'completed') return false;
  return true;
}

function normalizeObservedVerdict(observedVerdict) {
  const verdict = String(observedVerdict || '').trim().toLowerCase();
  return ['shipped', 'partial', 'failed'].includes(verdict) ? verdict : 'shipped';
}

// STATUS_CONTROL_C_EXIT — how a SIGTERM'd ConPTY shell reports its exit on
// Windows: nonzero code, signal `none`.
export const WINDOWS_CONSOLE_CLOSE_EXIT = -1073741510;

/**
 * #6703 — recognize Orbit's own planned idle teardown of a parked PTY. The
 * reaper records intent immediately before signalling, so the very next exit
 * of that row's wrapper IS the teardown when it carries either a signal or
 * the Windows console-close code. A signal-gated check left the record
 * unconsumed on Windows (signal=none) and the exit fell through to
 * native-process-exit (proven live: q683, 2026-08-26 — Shipped report,
 * reaped 183s later, misclassified as a crash).
 */
export function isPlannedIdleTeardownExit({ recorded = false, signal = null, code = null } = {}) {
  if (recorded !== true) return false;
  if (signal) return true;
  return code === WINDOWS_CONSOLE_CLOSE_EXIT;
}

export function firstAttributableCommit(...values) {
  return values
    .map(value => String(value || '').trim().toLowerCase())
    .find(value => /^(?:[a-f0-9]{7,64})$/.test(value)) || null;
}

export function attributeAtProcessExit({
  attributedCommit = null,
  verifiedCommit = null,
  reportedCommit = null,
  expectedOutcome = 'commit',
  observedVerdict = 'shipped',
  // #6700 — the nonzero exit of an already-reported process no longer decides
  // the verdict, so it must not vanish either. Recorded as provenance beside the
  // commit that the verdict actually rests on.
  postReportExit = null,
} = {}) {
  const commit = firstAttributableCommit(attributedCommit, verifiedCommit, reportedCommit);
  if (commit) {
    const verdict = normalizeObservedVerdict(observedVerdict);
    return Object.freeze({
      waitingState: null,
      verdict,
      source: 'git_commit',
      terminalReason: Object.freeze({
        state: verdict === 'shipped' ? 'SHIPPED' : verdict.toUpperCase(),
        headline: `Attributed commit ${commit.slice(0, 12)} at process exit`,
        evidence: Object.freeze({
          source: 'process-exit-attribution',
          commit,
          attributedAt: 'process-exit',
          ...(postReportExit ? { postReportExit: Object.freeze({ ...postReportExit }) } : {}),
        }),
      }),
    });
  }
  const outcome = String(expectedOutcome || 'commit').trim().toLowerCase();
  // #39a: this function READ the contract, wrote it into the evidence string as
  // `no-attributable-commit-at-exit:none`, and then failed the row anyway -- the
  // suffix was proof that settlement knew the contract and ignored it. Three
  // audit prompts in the closing canary round were failed for honouring their
  // own declaration.
  //
  // Only an explicitly commitless contract is excused. 'commit' still fails, and
  // so do 'file_write', 'db_change' and 'deploy': those DO expect an artifact,
  // and this function cannot see whether it was produced, so it must not claim
  // success for them.
  if (isCommitlessExpectedOutcome(outcome)) {
    const verdict = normalizeObservedVerdict(observedVerdict);
    return Object.freeze({
      waitingState: null,
      verdict,
      // No commit exists to derive from, so the agent's own report is the
      // honest provenance -- the same source used elsewhere for a settled row
      // with no verified commit.
      source: 'agent_report',
      terminalReason: Object.freeze({
        state: verdict === 'shipped' ? 'SHIPPED' : verdict.toUpperCase(),
        headline: `No commit was required by this prompt's contract (expected_outcome: ${outcome})`,
        evidence: Object.freeze({
          source: 'process-exit-attribution',
          commit: null,
          noCommitRequired: true,
          expectedOutcome: outcome,
          observedVerdict: verdict,
          attributedAt: 'process-exit',
        }),
      }),
    });
  }
  return Object.freeze({
    waitingState: null,
    verdict: 'failed',
    source: 'classifier',
    terminalReason: Object.freeze({
      state: 'ATTRIBUTION_NONE',
      headline: 'The run ended with no attributable commit',
      evidence: Object.freeze({
        source: 'process-exit-attribution',
        noCommitReason: outcome === 'commit'
          ? 'no-attributable-commit-at-exit'
          : `no-attributable-commit-at-exit:${outcome || 'unspecified'}`,
        expectedOutcome: outcome || 'commit',
        attributedAt: 'process-exit',
      }),
    }),
  });
}

export const RETIRED_LIFECYCLE_STATUSES = Object.freeze([
  'finalizing',
  'finalizing_blocked',
  'evidence_incomplete',
]);

export function isRetiredLifecycleStatus(status) {
  return RETIRED_LIFECYCLE_STATUSES.includes(String(status || '').trim().toLowerCase());
}
