// run-finish-escalation.js — Orbit finishes a run the agent walked away from.
//
// Prompt #7610. Measured 2026-09-17: two Antigravity runs committed their work
// (f907377bd 11:25:55 for #7602/q12265, c4ca3c5a4 11:22:03 for #7600/q12263),
// printed a prose summary, and sat idle at the harness prompt. Neither wrote or
// delivered its report. Nothing in Orbit noticed; the operator typed the
// finishing steps by hand 20m09s and 23m26s later.
//
// This module is the decision only. It adds no timer, no sweep, and no process
// authority of its own:
//   - the wake-up is the EXISTING `sweepStalledRunningRows` interval;
//   - the idle evidence is the EXISTING owned-process-tree classification
//     (`run-progress-classifier.js`, snapshots taken by the sweep) plus the
//     EXISTING `_runningRowActivityMs` activity timestamp;
//   - the message goes through the EXISTING live-agent delivery path
//     (`live-agent-messages.js`, #7594);
//   - the finish steps are the run's OWN prompt contract
//     (`runReportContract`, src/run-report-runtime.js);
//   - the decision is an EXISTING Needs You row (§ needs-you.js), whose
//     "Finish from git" action runs the EXISTING git-evidence settlement.
// Nothing here ever terminates a process. The operator's own action does that.
//
// Guarantees carried by mechanism, not discipline:
//   - at most ONE automatic message per run: `metadata.idleFinishEscalation
//     .messageSentAt` is durable, and the delivery call also passes a stable
//     `clientMessageId`, which `live-agent-messages` already dedupes by.
//   - at most ONE Needs You decision per run: `decisionRaisedAt`.
//   - a delivered report cancels both, and a later observation cannot revive
//     them.

import { runReportContract } from './run-report-runtime.js';
import { reportDeliveryFromRow, readDeliveredRunReportForRow } from './run-report-delivery.js';
import { RUN_PROGRESS_STATES } from './run-progress-classifier.js';

export const RUN_FINISH_ESCALATION_STATE = Object.freeze({
  NONE: 'none',
  MESSAGE_SENT: 'message-sent',
  DECISION_REQUIRED: 'decision-required',
  CANCELLED: 'cancelled',
});

export const RUN_FINISH_ESCALATION_ACTION = Object.freeze({
  NONE: 'none',
  CANCEL: 'cancel',
  SEND_FINISH_MESSAGE: 'send-finish-message',
  RAISE_DECISION: 'raise-decision',
});

// Thresholds measured 2026-09-17 from the two rows in the incident this prompt
// describes (q12265/#7602, q12263/#7600). Rows measured: 2. Elapsed numbers:
// last agent commit -> the operator's own finishing push was 20m09s
// (11:25:55 -> 11:46:04) and 23m26s (11:22:03 -> 11:45:29). Both thresholds sit
// inside that window, so Orbit acts before a human would have had to, and both
// sit past `RUNNING_ROW_STALL_TIMEOUT_MS` (5 min, src/queue.js) — the existing
// trigger that is what makes the sweep classify a live row at all. Changing
// either number needs a new measurement beside it.
export const IDLE_FINISH_MESSAGE_AFTER_MS = 6 * 60 * 1000;
export const IDLE_FINISH_DECISION_AFTER_MS = 12 * 60 * 1000;

// The actor label every automatic finish message carries, so an operator reading
// the session transcript can tell it apart from their own message.
export const IDLE_FINISH_ACTOR = 'orbit-idle-finish';

function rowMetadata(row) {
  if (!row) return {};
  if (row.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row.metadata || '{}') || {}; } catch { return {}; }
}

export function idleFinishEscalationFromRow(row) {
  const record = rowMetadata(row).idleFinishEscalation;
  return record && typeof record === 'object' ? record : {};
}

/**
 * The run's own commit evidence, in the order it was established. Recorded
 * commit-time receipts win (they are the run's own post-commit records); the
 * row's verified/reported hashes are the fallback for a run whose recorder did
 * not fire. Never inferred from surrounding Git history.
 */
export function collectRunCommitEvidence(row, recordedCommits = []) {
  const seen = new Set();
  const commits = [];
  const push = (hash, source) => {
    const normalized = String(hash || '').trim().toLowerCase();
    if (!/^[a-f0-9]{7,64}$/.test(normalized) || seen.has(normalized)) return;
    seen.add(normalized);
    commits.push({ hash: normalized, source });
  };
  for (const commit of Array.isArray(recordedCommits) ? recordedCommits : []) {
    push(commit?.hash || commit?.commit_hash, 'recorded-run-commit');
  }
  push(row?.commit_verified_hash, 'commit-verified');
  push(row?.reported_commit_hash, 'reported');
  return commits;
}

export function buildFinishMessageText(identity) {
  if (!identity?.path) return null;
  // runReportContract renders the prompt's own FINAL DELIVERY section — the same
  // text this run was launched with, with this run's own draft and report paths.
  const section = runReportContract(identity).trim();
  return section || null;
}

export function idleFinishClientMessageId(queueRowId, runToken) {
  return `orbit-idle-finish:q${Number(queueRowId)}:${String(runToken || 'unknown')}`;
}

/**
 * Pure decision. Returns exactly one action and the reason for it.
 *
 * `idleMs` is elapsed-quiet time from the run's existing activity timestamp;
 * `classification` is the existing owned-process-tree classification. Both are
 * required to act: no activity in the owned tree AND a quiet period past the
 * threshold. Anything else — including an indeterminate classification — is
 * uncertainty, and uncertainty never acts.
 */
export function evaluateRunFinishEscalation({
  row = null,
  classification = null,
  idleMs = null,
  recordedCommits = [],
  now = Date.now(),
} = {}) {
  const metadata = rowMetadata(row);
  const state = idleFinishEscalationFromRow(row);
  const identity = reportDeliveryFromRow(row);
  // `deliveredRunReport` is what the existing intake writes on acceptance
  // (src/run-report-runtime.js); the published file is the runner's own terminal
  // commit point. Either one cancels the escalation.
  const reportDelivered = state.reportDelivered === true
    || !!metadata.deliveredRunReport
    || readDeliveredRunReportForRow(row).ok;
  const alreadyEscalated = !!(state.messageSentAt || state.decisionRaisedAt);

  // A cancelled escalation stays cancelled: the durable latch is checked before
  // anything else so a later sweep cannot re-open a decision the operator (or a
  // delivered report) already closed.
  if (state.resetAt || state.cancelledAt) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'escalation-cancelled', state: RUN_FINISH_ESCALATION_STATE.CANCELLED };
  }
  if (reportDelivered) {
    return {
      action: alreadyEscalated ? RUN_FINISH_ESCALATION_ACTION.CANCEL : RUN_FINISH_ESCALATION_ACTION.NONE,
      reason: alreadyEscalated ? 'report-delivered' : 'report-delivered-no-escalation',
      state: RUN_FINISH_ESCALATION_STATE.NONE,
      reportDelivered: true,
    };
  }
  // No report contract means this row never owed a delivered report (an
  // interactive session, an MCP-only run, a pre-contract row). Not our business.
  if (!identity?.path) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'no-report-contract', state: RUN_FINISH_ESCALATION_STATE.NONE };
  }
  const commits = collectRunCommitEvidence(row, recordedCommits);
  if (!commits.length) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'no-commit-evidence', state: RUN_FINISH_ESCALATION_STATE.NONE };
  }
  // Rule 4: an agent-reported Partial is never overwritten by Git evidence, and
  // a Partial run has already reported. Leave it to the operator.
  if (/^partial\b/i.test(String(row?.report_status || row?.reportStatus || '').trim())) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'partial-report-preserved', state: RUN_FINISH_ESCALATION_STATE.NONE };
  }
  if (String(classification?.state || '') !== RUN_PROGRESS_STATES.INDETERMINATE_IDLE) {
    return {
      action: RUN_FINISH_ESCALATION_ACTION.NONE,
      reason: `not-quiescent-idle:${classification?.state || 'unclassified'}`,
      state: state.messageSentAt ? RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT : RUN_FINISH_ESCALATION_STATE.NONE,
    };
  }
  if (!Number.isFinite(Number(idleMs)) || Number(idleMs) < IDLE_FINISH_MESSAGE_AFTER_MS) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'below-quiet-threshold', state: RUN_FINISH_ESCALATION_STATE.NONE };
  }
  const messageSentAtMs = Number(state.messageSentAt ? Date.parse(state.messageSentAt) : NaN);
  if (!Number.isFinite(messageSentAtMs)) {
    const text = buildFinishMessageText(identity);
    if (!text) {
      return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'finish-steps-unavailable', state: RUN_FINISH_ESCALATION_STATE.NONE };
    }
    return {
      action: RUN_FINISH_ESCALATION_ACTION.SEND_FINISH_MESSAGE,
      reason: 'committed-idle-unreported',
      state: RUN_FINISH_ESCALATION_STATE.NONE,
      identity,
      commits,
      text,
      clientMessageId: idleFinishClientMessageId(row?.id, identity.runToken),
    };
  }
  if (state.decisionRaisedAt) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'decision-already-raised', state: RUN_FINISH_ESCALATION_STATE.DECISION_REQUIRED };
  }
  // A finish message the harness never accepted is already the decision.
  // Waiting the measured 12 minutes only applies to a message the agent received.
  if (state.messageState === 'undelivered') {
    return {
      action: RUN_FINISH_ESCALATION_ACTION.RAISE_DECISION,
      reason: 'finish-message-undelivered',
      state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT,
      identity,
      commits,
    };
  }
  const sinceMessageMs = Number(now) - messageSentAtMs;
  if (Number(idleMs) < IDLE_FINISH_DECISION_AFTER_MS
    || sinceMessageMs < (IDLE_FINISH_DECISION_AFTER_MS - IDLE_FINISH_MESSAGE_AFTER_MS)) {
    return { action: RUN_FINISH_ESCALATION_ACTION.NONE, reason: 'awaiting-delivery', state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT };
  }
  return {
    action: RUN_FINISH_ESCALATION_ACTION.RAISE_DECISION,
    reason: 'finish-message-unanswered',
    state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT,
    identity,
    commits,
  };
}

/**
 * Apply the decision through the caller's existing mechanisms. Every effect is
 * injected, so this is the same code the fixture test drives and the same code
 * the sweep runs.
 */
export async function applyRunFinishEscalation({
  row,
  classification = null,
  idleMs = null,
  recordedCommits = [],
  now = Date.now(),
  enqueueMessage,
  mergeMetadata,
  setPromptNote = null,
  log = () => {},
} = {}) {
  let decision = evaluateRunFinishEscalation({ row, classification, idleMs, recordedCommits, now });
  const at = new Date(now).toISOString();
  const write = (patch) => {
    const next = { ...idleFinishEscalationFromRow(row), ...patch };
    try { mergeMetadata(row.id, { idleFinishEscalation: next }); }
    catch (error) { log(`[run-finish-escalation] q${row?.id}: metadata write failed (${error?.message || error})`); }
    // Production mergeMetadata persists only. A second decision in this same
    // call has to spread the patch just written, or it would drop messageState.
    if (row) {
      if (!row.metadata || typeof row.metadata !== 'object') row.metadata = {};
      row.metadata.idleFinishEscalation = next;
    }
  };

  if (decision.action === RUN_FINISH_ESCALATION_ACTION.CANCEL) {
    write({ state: RUN_FINISH_ESCALATION_STATE.CANCELLED, reportDelivered: true, cancelledAt: at, cancelReason: decision.reason });
    log(`[run-finish-escalation] q${row?.id}: cancelled — ${decision.reason}`);
    return { status: 'cancelled', state: RUN_FINISH_ESCALATION_STATE.CANCELLED, reason: decision.reason };
  }

  if (decision.action === RUN_FINISH_ESCALATION_ACTION.SEND_FINISH_MESSAGE) {
    if (typeof enqueueMessage !== 'function') {
      log(`[run-finish-escalation] q${row?.id}: no live-agent delivery path is available; refusing to record a message that was never sent`);
      return { status: 'unavailable', state: RUN_FINISH_ESCALATION_STATE.NONE, reason: 'delivery-unavailable' };
    }
    let result;
    try {
      result = await enqueueMessage({
        queueRowId: Number(row.id),
        text: decision.text,
        actor: IDLE_FINISH_ACTOR,
        clientMessageId: decision.clientMessageId,
      });
    } catch (error) {
      // A refused delivery must NOT latch `messageSentAt`: that would spend the
      // one automatic message on a send that never happened.
      log(`[run-finish-escalation] q${row?.id}: finish message refused (${error?.message || error})`);
      return { status: 'refused', state: RUN_FINISH_ESCALATION_STATE.NONE, reason: 'delivery-refused', error: error?.message || String(error) };
    }
    const sentCommits = decision.commits;
    const sentIdentity = decision.identity;
    write({
      state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT,
      messageSentAt: at,
      messageId: result?.id || null,
      messageState: result?.state || null,
      quietMs: Number(idleMs) || null,
      commits: sentCommits,
    });
    log(`[run-finish-escalation] q${row?.id}: automatic finish message sent (state=${result?.state || 'unknown'}) after ${Math.round((Number(idleMs) || 0) / 1000)}s quiet with ${sentCommits.length} commit(s) and no report`);
    if (result?.state !== 'undelivered') {
      return { status: 'message-sent', state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT, reason: decision.reason, messageId: result?.id || null, commits: sentCommits };
    }
    decision = {
      action: RUN_FINISH_ESCALATION_ACTION.RAISE_DECISION,
      reason: 'finish-message-undelivered',
      state: RUN_FINISH_ESCALATION_STATE.MESSAGE_SENT,
      identity: sentIdentity,
      commits: sentCommits,
    };
  }

  if (decision.action === RUN_FINISH_ESCALATION_ACTION.RAISE_DECISION) {
    write({
      state: RUN_FINISH_ESCALATION_STATE.DECISION_REQUIRED,
      decisionRaisedAt: at,
      decisionReason: decision.reason,
      quietMs: Number(idleMs) || null,
      commits: decision.commits,
    });
    if (typeof setPromptNote === 'function') {
      try {
        setPromptNote(row.id, `Committed work is idle with no delivered report (${decision.commits.length} commit${decision.commits.length === 1 ? '' : 's'}). Decide: finish from git, retry, or supersede.`);
      } catch { /* a note is an annotation; never fail the decision over it */ }
    }
    log(`[run-finish-escalation] q${row?.id}: Needs You decision raised — ${decision.reason} (${decision.commits.map(c => c.hash.slice(0, 8)).join(', ')})`);
    return { status: 'decision-raised', state: RUN_FINISH_ESCALATION_STATE.DECISION_REQUIRED, reason: decision.reason, commits: decision.commits };
  }

  return { status: 'none', state: decision.state, reason: decision.reason, commits: decision.commits || [] };
}
