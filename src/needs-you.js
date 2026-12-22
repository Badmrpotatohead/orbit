// #6118 — one canonical, cross-project inventory of decisions that only a
// person can make. Keep this module presentation-free so the badge and view
// always count the exact same deduplicated entries.

import { completionReportIntegrity } from './completion-report-integrity.js';
import { resolvePromptCommitDisplay } from './prompt-commit-display.js';
import { effectiveQueueLifecycleStatus } from './queue-projection-normalizer.js';
import { createHash } from 'node:crypto';
import { formatBoundedPathPreview } from './bounded-status-path-list.js';
import { resolvePromptOutcomeRow } from './prompt-outcome-row.js';

const HUMAN_ROW_STATUS_PRIORITY = Object.freeze({
  finalizing_blocked: 0,
  verification_unreported: 1,
  verification_failed: 1,
  partial: 1,
  blocked_usage: 2,
  needs_input: 2,
  awaiting_input: 2,
  launch_preparation_action: 2,
  failed_dependency_decision: 2,
  pending_approval: 3,
  waiting: 4,
  integrated_publication_failed: 5,
  reported_partial: 4,
  push_pending: 4,
  cleanup_pending: 4,
  terminal_commit_not_canonical: 3,
  fleet_conflict_review: 6,
  idle_finish_decision: 2,
  // #7653 — automation has stopped on this row; rank it with the other
  // error-class decisions rather than behind the informational ones.
  retry_skipped_by_jev: 1,
});

const SELF_HEALING_INCIDENTS = new Set([
  'waiting-on-terminal-dependency',
  'terminal-row-owns-pool-slot',
  'blocked-integration-transaction',
  'reachable-partial-on-default-branch',
  'abandoned-non-advancing-no-work',
]);

const DIRECT_OPERATOR_INCIDENTS = new Set([
  'completion-log-residue',
  'auto-push-divergence',
  'default-branch-ahead',
  'canonical-checkout-behind',
  'canonical-worktree-dirty',
  'stale-git-index-lock',
  'finalizing-blocked',
  'missing-reachable-remote',
  'prompt-number-disagreement',
  'settlement-reconciliation-unreconcilable',
  // #7619. Raised ONLY when a stale worktree holds work Orbit could not park
  // under refs/salvage/. Ordinary retention — a tree kept because it is young,
  // owned, or successfully salvaged — never reaches Needs You (#7472).
  'worktree-reap-unsalvageable-work',
  // #7848. Work a park removed from the working folder. Nothing restores it on
  // its own; it stays until the operator restores or explicitly discards it.
  'parked-work-waiting',
]);

export const NEEDS_YOU_CLASSIFICATIONS = Object.freeze({
  NEEDS_USER_DECISION: 'needs_user_decision',
  RECOVERING_AUTOMATICALLY: 'recovering_automatically',
  INFORMATIONAL: 'informational',
  RESOLVED_STALE: 'resolved_stale',
  DUPLICATE_DOWNSTREAM: 'duplicate_downstream',
});

const NON_RESOLVING_ACTIONS = new Set(['ask-apollo', 'cancel', 'dismiss-alarm', 'dismiss-item']);

const QUEUE_CONDITION_BY_KIND = Object.freeze({
  finalizing_blocked: 'finalizing-blocked',
  blocked_usage: 'provider-usage-blocked',
  needs_input: 'agent-needs-input',
  awaiting_input: 'agent-awaiting-input',
  pending_approval: 'pending-approval',
  waiting: 'dependency-pending-approval',
  completion_report_warning: 'completion-report-integrity',
  idle_finish_decision: 'idle-finish-decision',
});

// Orbit's own pipeline canaries (canary-a, canary-b, ...) exercise failure
// paths on purpose. Config carries no flag for them, so this slug convention is
// the single definition. Measured 2026-09-13: 9 of 40 open Needs You items.
const ORBIT_CANARY_PROJECT_RE = /^canary-[a-z0-9]+$/i;

export function isOrbitCanaryProject(project) {
  return ORBIT_CANARY_PROJECT_RE.test(String(project || '').trim());
}

// Uncommitted work nobody has touched for a week is a standing fact, not an
// urgent decision. Individually it produced permanent cards (22–27 days old on
// 2026-09-13); past this age the projects fold into one summary item.
export const STALE_UNCOMMITTED_WORK_MS = 7 * 24 * 60 * 60 * 1000;

function resolvingActions(candidate) {
  return (Array.isArray(candidate?.actions) ? candidate.actions : [])
    .filter(action => action && !action.disabled && !NON_RESOLVING_ACTIONS.has(String(action.type || '')));
}

function jsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// #6661 perf — buildNeedsYouInventory and its row-level helpers (rowTitle,
// verificationState, queueCausalState) each independently JSON.parse the same
// row.metadata / row.terminal_reason string once per call. A single queue row
// can flow through several of those helpers while an entry is built, so the
// same string got parsed repeatedly on every request. Memoize per-row so each
// raw field is parsed at most once no matter how many helpers touch the row.
const ROW_JSON_CACHE = new WeakMap();

function rowJsonCacheFor(row) {
  let cache = ROW_JSON_CACHE.get(row);
  if (!cache) {
    cache = {};
    ROW_JSON_CACHE.set(row, cache);
  }
  return cache;
}

function rowMetadataOf(row) {
  if (!row || typeof row !== 'object') return jsonObject(row?.metadata);
  const cache = rowJsonCacheFor(row);
  if (!('metadata' in cache)) cache.metadata = jsonObject(row.metadata);
  return cache.metadata;
}

function rowTerminalReasonOf(row) {
  if (!row || typeof row !== 'object') return jsonObject(row?.terminal_reason || row?.terminalReason);
  const cache = rowJsonCacheFor(row);
  if (!('terminalReason' in cache)) cache.terminalReason = jsonObject(row.terminal_reason || row.terminalReason);
  return cache.terminalReason;
}

// completionReportIntegrity() is a comparatively expensive computed view: it
// re-parses row.terminal_reason itself and spreads the whole row through
// resolvePromptCommitDisplay(). The per-row loop below called it once to
// check `.flagged` and queueEntry() called it again to embed the result —
// two full computations of the same pure function per row. Memoize it
// alongside the metadata/terminal_reason cache so it always runs once.
function reportIntegrityOf(row) {
  if (!row || typeof row !== 'object') return completionReportIntegrity(row);
  const cache = rowJsonCacheFor(row);
  if (!('reportIntegrity' in cache)) cache.reportIntegrity = completionReportIntegrity(row);
  return cache.reportIntegrity;
}

function timestampMs(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : null;
}

function promptLabel(row) {
  const number = String(row?.authoritative_prompt_number || row?.prompt_number || '').trim();
  return number ? `Prompt #${number}` : `Queue row q${Number(row?.id)}`;
}

function rowTitle(row) {
  const metadata = rowMetadataOf(row);
  const source = String(metadata.title || metadata.displayContent || row?.content || '').trim();
  return source.split(/\r?\n/).map(line => line.trim()).find(Boolean)?.slice(0, 180) || promptLabel(row);
}

// Queue evidence can originate in a terminal transcript. Keep the compact
// Pipeline surface readable even when that transcript included terminal control
// codes; this is presentation-only and never changes the retained evidence.
function attentionReasonText(value, fallback) {
  const plain = String(value || '')
    .replace(/\x1B\[[0-?]*[ -\/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (plain || fallback).slice(0, 320);
}

function terminalReasonHeadline(row) {
  const reason = rowTerminalReasonOf(row);
  return attentionReasonText(reason?.headline || reason?.reason || row?.terminal_reason, '');
}

function lifecycleTransitionAt(row) {
  return row?.lifecycle_state_last_transition_at
    || row?.lifecycleStateLastTransitionAt
    || row?.last_transition_at
    || row?.lastTransitionAt
    || null;
}

function verificationState(row) {
  const reason = rowTerminalReasonOf(row);
  return String(
    reason?.evidence?.verificationState
    || reason?.verificationState
    || row?.verification_state
    || row?.verificationState
    || '',
  ).trim().toLowerCase();
}

// Orbit's own report contract already grades an unanswered VERIFICATION block
// against Git. When the verdict is git-supported it records
// evidence.verificationAdvisory === true, whose recorded reason is literally
// "unanswered verification does not block a git-supported verdict". The stall
// alarm ignored that grade and admitted every such row as a blocking operator
// decision, so one advisory condition supplied 83% of Needs You (91 of 110
// rows, 76 of them Shipped with a commit) and never self-cleared, because a
// finished row's report never changes. Advisory omissions stay visible in
// System activity; only a non-advisory omission is a real operator decision.
function verificationAdvisoryOnly(row) {
  return rowTerminalReasonOf(row)?.evidence?.verificationAdvisory === true;
}

function dependencyTokens(row) {
  let raw = String(row?.depends_on || row?.dependsOn || '').trim();
  if (!raw) {
    raw = String(row?.content || '').split(/\r?\n/).slice(0, 10)
      .find(line => /^\s*depends_on\s*:/i.test(line))
      ?.replace(/^\s*depends_on\s*:\s*/i, '') || '';
  }
  return raw.split(',').map(token => token.trim()).map(token => {
    const match = token.match(/^(?:([a-z][a-z0-9-]*)\s*#\s*)?#?([0-9]+(?:[a-z]+|~[0-9]+)?)/i);
    return match ? { project: match[1]?.toLowerCase() || String(row?.project || '').toLowerCase(), number: match[2].toLowerCase() } : null;
  }).filter(Boolean);
}

function dependencyTokenKey(dependency) {
  return `${String(dependency?.project || '').toLowerCase()}#${String(dependency?.number || '').toLowerCase()}`;
}

// The inventory has three consumers for a row's dependency declaration: the
// terminal-parent decision, pending-approval lookup, and downstream-impact
// graph. Parse each declaration exactly once per rebuild and retain a reverse
// index only for waiting rows, which are the sole rows that can be blocked by
// a terminal parent.
function buildNeedsYouDependencyIndex(rows) {
  const byPrompt = new Map();
  const dependencyTokensByRow = new WeakMap();
  const waitingRowsByDependency = new Map();
  for (const row of rows) {
    const number = String(row.authoritative_prompt_number || row.prompt_number || '').trim().toLowerCase();
    if (row.project && number) byPrompt.set(`${String(row.project).toLowerCase()}#${number}`, row);

    const dependencies = dependencyTokens(row);
    if (row && typeof row === 'object') dependencyTokensByRow.set(row, dependencies);
    if (String(row.status || '').toLowerCase() !== 'waiting') continue;

    // A malformed declaration may repeat the same token. The former filter()
    // path returned the waiting row once, so preserve that exact behavior.
    const indexedTokens = new Set();
    for (const dependency of dependencies) {
      const key = dependencyTokenKey(dependency);
      if (indexedTokens.has(key)) continue;
      indexedTokens.add(key);
      const waitingRows = waitingRowsByDependency.get(key);
      if (waitingRows) waitingRows.push(row);
      else waitingRowsByDependency.set(key, [row]);
    }
  }
  return { byPrompt, dependencyTokensByRow, waitingRowsByDependency };
}

export function queueCausalState(row, rows = []) {
  const status = effectiveQueueLifecycleStatus(row);
  const metadata = rowMetadataOf(row);
  const retry = jsonObject(metadata.launchRetry);
  const ownLabel = promptLabel(row).replace(/^Prompt\s+/i, '');
  if (status === 'retrying' && (retry.state === 'scheduled' || row?.next_recheck_at)) {
    const attempt = Math.max(1, Number(retry.attempt || metadata.launchDeferral?.count || 1));
    const cap = Math.max(attempt, Number(retry.maxAttempts || 3));
    return `Couldn’t start; retrying automatically (${attempt} of ${cap})`;
  }
  if (status === 'pending' || status === 'queued' || status === 'launching') return 'Ready; starting';
  if (status !== 'waiting') return null;
  const refs = dependencyTokens(row);
  if (!refs.length) return null;
  const parent = refs.map(ref => (Array.isArray(rows) ? rows : []).find(candidate => (
    String(candidate?.project || '').toLowerCase() === ref.project
      && String(candidate?.authoritative_prompt_number || candidate?.prompt_number || '').toLowerCase() === ref.number
  ))).find(Boolean);
  const dependencyLabel = `#${refs[0].number}`;
  if (parent && ['pending_approval', 'needs_input', 'awaiting_input', 'finalizing_blocked', 'launch_failed'].includes(String(parent.status || '').toLowerCase())) {
    return `${dependencyLabel} needs your decision; ${ownLabel} is waiting behind it`;
  }
  return `Waiting for ${dependencyLabel}`;
}

function queueEntry(row, kind, reason, actions, extra = {}) {
  const reportIntegrity = reportIntegrityOf(row);
  return {
    key: `queue:${row.project}:${Number(row.id)}`,
    policyKey: `queue:${kind}`,
    kind,
    project: row.project || null,
    queueRowId: Number(row.id),
    promptNumber: row.authoritative_prompt_number || row.prompt_number || null,
    title: rowTitle(row),
    reason,
    actions,
    commitDisplay: resolvePromptCommitDisplay(row),
    createdAt: row.created_at || row.updated_at || null,
    verificationAdvisory: verificationAdvisoryOnly(row),
    conditionId: QUEUE_CONDITION_BY_KIND[kind] || `queue-${String(kind || 'unknown').replaceAll('_', '-')}`,
    ...(reportIntegrity.flagged ? { reportIntegrity } : {}),
    ...extra,
  };
}

function finalizingBlockedDetail(row, reason) {
  const evidence = jsonObject(reason?.evidence);
  if (String(reason?.reason || '') === 'migration_release_gate') {
    const migrations = Array.isArray(evidence.migrations) ? evidence.migrations.map(String).filter(Boolean) : [];
    const releaseState = String(evidence.releaseState || 'blocked');
    const failedStep = evidence.failedStep ? String(evidence.failedStep) : null;
    const failureCode = evidence.failureCode ? String(evidence.failureCode) : null;
    const failureDetail = failedStep
      ? ` Failed step: ${failedStep}${failureCode ? ` (${failureCode})` : ''}.`
      : '';
    return {
      reason: `${promptLabel(row)} in ${String(row?.project || 'this project')} is held before integration: ${String(reason?.headline || 'The migration release gate needs attention.')}${failureDetail} Safe next action: ${String(evidence.safeNextAction || 'Review the recorded release step and retry the same gate.')}`,
      conditionId: 'migration-release-gate',
      releaseState,
      migrations,
      targetId: evidence.targetId || null,
      failedStep,
      failureCode,
      runCommit: String(row?.run_commit_hash || row?.commit_verified_hash || evidence.runCommit || '').trim() || null,
      runBranch: String(evidence.runBranch || '').trim() || null,
    };
  }
  const paths = Array.isArray(evidence.conflictingPaths)
    ? evidence.conflictingPaths.map(String).filter(Boolean)
    : [];
  const runCommit = String(row?.run_commit_hash || row?.commit_verified_hash || evidence.runCommit || '').trim();
  const prompt = promptLabel(row);
  const project = String(row?.project || 'this project').trim() || 'this project';
  const headline = String(reason?.headline || 'Integration has conflicts that require your decision.').trim();
  const pathDetail = paths.length ? formatBoundedPathPreview(paths) : 'conflicting paths were not recorded';
  const commitDetail = runCommit || 'preserved run commit was not recorded';
  return {
    reason: `${prompt} in ${project} is blocked: ${headline} Conflicting paths: ${pathDetail}. Preserved run commit: ${commitDetail}.`,
    conflictingPaths: paths,
    runCommit: runCommit || null,
    runBranch: String(evidence.runBranch || '').trim() || null,
  };
}

function alarmAction(incident, metadata) {
  const condition = String(incident.condition_id || incident.conditionId || '');
  if (condition === 'completion-log-residue') return { type: 'keep-completion-residue' };
  if (condition === 'terminal-row-owns-pool-slot') return { type: 'release-slot', slotId: metadata.slotId, queueRowId: metadata.queueRowId };
  if (condition === 'blocked-integration-transaction') return { type: 'retire-transaction', transactionId: metadata.transactionId, queueRowId: metadata.queueRowId };
  if (condition === 'reachable-partial-on-default-branch') return { type: 'reverify', queueRowId: metadata.queueRowId };
  if (condition === 'abandoned-non-advancing-no-work') return { type: 'reset-stranded', queueRowId: metadata.queueRowId };
  if (condition === 'default-branch-ahead') return { type: 'push-branch', branch: metadata.branch, upstream: metadata.upstream };
  if (condition === 'canonical-checkout-behind') {
    const action = { type: 'sync-checkout', branch: metadata.branch, upstream: metadata.upstream };
    if (metadata.preservationReason === 'dirty-behind') {
      action.label = 'Save changes and catch up';
      action.parkDirtyBehind = true;
    }
    return action;
  }
  if (condition === 'stale-git-index-lock' && metadata.clearable === true) return { type: 'clear-stale-lock', lockPath: metadata.lockPath };
  // auto-push-divergence had no mapping, so it rendered as a banner that told
  // the operator to push and gave them nothing to push with. When the recorded
  // state is a plain fast-forward — commits ahead, nothing behind, no
  // conflicting or blocking-dirty paths — that is the same situation as
  // default-branch-ahead and takes the same one-click push. A genuinely
  // divergent or conflicted state deliberately gets no button: it needs a
  // human decision, not a push.
  if (condition === 'auto-push-divergence') {
    const ahead = Number(metadata.ahead);
    const behind = Number(metadata.behind);
    const conflicting = Array.isArray(metadata.conflictingPaths) ? metadata.conflictingPaths.filter(Boolean) : [];
    const blockingDirty = Array.isArray(metadata.blockingDirtyPaths) ? metadata.blockingDirtyPaths.filter(Boolean) : [];
    if (Number.isFinite(ahead) && ahead > 0 && behind === 0 && conflicting.length === 0 && blockingDirty.length === 0) {
      return { type: 'push-branch', branch: metadata.branch, upstream: metadata.upstream };
    }
  }
  if (condition === 'canonical-worktree-dirty') return { type: 'park-overlay', branch: metadata.branch };
  if (condition === 'parked-work-waiting') return { type: 'restore-parked-work', ref: metadata.ref };
  if (condition === 'queue-idle-with-capacity') return { type: 'kick-queue', queueRowId: metadata.queueRowId };
  if (condition === 'waiting-on-terminal-dependency' && Number.isInteger(Number(metadata.queueRowId)) && Number(metadata.queueRowId) > 0) {
    return {
      type: 'resolve-dependency',
      queueRowId: Number(metadata.queueRowId),
      dependencyQueueRowId: Number.isInteger(Number(metadata.dependencyQueueRowId)) && Number(metadata.dependencyQueueRowId) > 0 ? Number(metadata.dependencyQueueRowId) : null,
      dependency: metadata.dependency || null,
      target: 'dependency',
    };
  }
  if (['verification-unreported', 'evidence-incomplete'].includes(condition) && Number.isInteger(Number(metadata.queueRowId)) && Number(metadata.queueRowId) > 0) {
    return { type: 'reverify', queueRowId: Number(metadata.queueRowId) };
  }
  // The desktop Apollo chat is gone (#8579), so the dashboard hides this action;
  // it stays in the vocabulary for other readers. It must never enqueue a prompt —
  // that would bill the operator for janitorial repairs — so it carries no
  // prompt/confirmation payload.
  return { type: 'ask-apollo', conditionId: condition };
}

// NEEDS YOU ADMISSION POLICY — SINGLE SOURCE OF TRUTH: a candidate is counted
// only when it is ACTIONABLE by the operator (and not by Orbit), BLOCKING work
// or safety, and NOT SELF-RESOLVING through an expected sweep/healer/reconciler.
// Unknown producer and condition types fail closed into Reference, never into
// Needs You. Do not reproduce these decisions in producers, API routes, or UI.
export function evaluateNeedsYouAdmission(candidate, { lastSelfHealSweepAt = null, now = Date.now() } = {}) {
  const policyKey = String(candidate?.policyKey || '');
  const admitted = reason => {
    if (resolvingActions(candidate).length === 0) {
      return {
        admitted: false,
        classification: NEEDS_YOU_CLASSIFICATIONS.INFORMATIONAL,
        actionable: false,
        blocking: true,
        notSelfResolving: true,
        reason: 'No resolving primary action is available on this item; it belongs in System activity until a safe action exists.',
      };
    }
    return {
      admitted: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.NEEDS_USER_DECISION,
      actionable: true,
      blocking: true,
      notSelfResolving: true,
      reason,
    };
  };
  const reference = (reason, criteria = {}) => ({
    admitted: false,
    classification: criteria.classification || NEEDS_YOU_CLASSIFICATIONS.INFORMATIONAL,
    actionable: criteria.actionable ?? false,
    blocking: criteria.blocking ?? false,
    notSelfResolving: criteria.notSelfResolving ?? false,
    surface: criteria.surface || 'system-activity',
    reason,
  });

  if (isOrbitCanaryProject(candidate?.project)) {
    return reference('Canary test project: its conditions are exercised on purpose and never need an operator decision.');
  }

  if ([
    'queue:finalizing_blocked',
    'queue:blocked_usage',
    'queue:needs_input',
    'queue:awaiting_input',
    'queue:pending_approval',
    'queue:failed_dependency_decision',
    'queue:cleanup_pending',
    'queue:terminal_commit_not_canonical',
    // #7610 — committed, quiet, and unreported after Orbit already sent the
    // prompt's own finish steps. Orbit will not end a live session on its own
    // and the row keeps occupying its slot, so only the operator can decide
    // between Finish from git, retry, and supersede.
    'queue:idle_finish_decision',
    // #7653 — Orbit deliberately stopped retrying this row. No automation will
    // move it again, so the choice between retrying anyway and cancelling is
    // the operator's alone.
    'queue:retry_skipped_by_jev',
  ].includes(policyKey)) {
    return admitted('The queue row requires a human decision before work can safely advance.');
  }
  if (['queue:reported_partial', 'queue:push_pending', 'queue:verification_unreported'].includes(policyKey)) {
    return reference('This is a per-prompt outcome and remains actionable on its Pipeline card.', {
      actionable: true,
      blocking: true,
      notSelfResolving: true,
      surface: 'pipeline',
    });
  }
  if (policyKey === 'queue:launch_preparation_action') {
    const attempt = Number(candidate?.metadata?.retryAttempt || 0);
    const cap = Number(candidate?.metadata?.retryCap || 0);
    if (cap > 0 && attempt >= cap) {
      return admitted('Orbit exhausted the recorded bounded launch-recovery budget; the row now requires an operator decision.');
    }
    return reference('Orbit still owns bounded launch preparation recovery; no user decision is required yet.', {
      blocking: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
    });
  }
  // #7156-followup — the reference-curation drift nudge. Nothing about a
  // pending reference delta blocks work, so it must never read as a decision
  // Orbit is stuck on (that would inflate the Needs You badge over a
  // no-rush suggestion) — it stays a visible, non-primary reference item
  // suggesting a look at the Reference tab when convenient.
  if (policyKey === 'reference-curation-drift') {
    return reference('The reference delta only grows until someone reconciles it; nothing here blocks other work.', {
      actionable: true,
      blocking: false,
      notSelfResolving: true,
    });
  }
  // Session branches are deliberately visibility-only while the integration
  // workflow is being designed: one project-level row, no destructive or
  // state-changing action. With no action there is no decision, so they are
  // System activity, not a Needs You count (#7472 — measured 2026-09-13: 12 of
  // 40 open Needs You items were these read-only rows, burying the 2 real
  // decisions).
  if (policyKey === 'stale-uncommitted-work') {
    return {
      admitted: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.NEEDS_USER_DECISION,
      actionable: true,
      blocking: false,
      notSelfResolving: true,
      reason: 'Only the operator can decide whether to commit, stash, or discard long-standing uncommitted work.',
    };
  }
  if (policyKey === 'session-branch-backlog') {
    return reference('This is an operator visibility item only; Orbit does not merge, delete, or otherwise change session branches from this surface.');
  }
  if (policyKey === 'queue:recovering_automatically') {
    return reference('Orbit has scheduled a bounded same-row launch retry; no user decision is required.', {
      blocking: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
    });
  }
  if (policyKey === 'queue:integrated_publication_failed') {
    const masterState = candidate?.metadata?.partialMasterState || {};
    const substance = masterState.publicationEvidence || {};
    if (masterState.state === 'integrated') {
      return reference('The run commit or a patch-equivalent is already on the configured canonical branch; the stranded publication row is stale.');
    }
    if (substance.addedFilesExist || substance.distinctiveAdditionsExist || masterState.promptRelanded) {
      return reference('Canonical branch substance or a later re-land proves this stranded publication was superseded.');
    }
    if (substance.distinctiveRemovedTargetsAbsent) {
      return reference('The patch targets distinctive code that no longer exists on the canonical branch; it is an aged patch, not pending work.');
    }
    if (masterState.availability !== 'loaded') {
      // #7570 — an unavailable probe is reported as unavailable, with its own
      // reason. Only a warming (or missing) state is "refreshing": that one is
      // still expected to answer, whereas an unavailable probe has already told
      // us why it cannot and when it will try again.
      if (masterState.availability === 'unavailable') {
        return reference(`Canonical publication evidence is unavailable: ${masterState.reason || 'reason not recorded'}`, {
          blocking: true,
          classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
        });
      }
      return reference('Orbit is refreshing cached canonical publication evidence off the request path.', {
        blocking: true,
        classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
      });
    }
    const createdAt = timestampMs(candidate?.createdAt);
    if (createdAt != null && Number(now) - createdAt > 7 * 24 * 60 * 60 * 1000) {
      return reference('This unblocking publication record is older than the per-item decision window and belongs in the swept-in-bulk recovery bucket.', {
        blocking: true,
        classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
      });
    }
    return admitted('The run integrated a commit that automatic publication could not confirm on the remote. Only the operator can decide to retry, supersede, or accept it.');
  }
  if (policyKey === 'queue:completion_report_warning') {
    return admitted('The completion report contains a concrete integrity failure that only the operator can resolve.');
  }
  if (policyKey === 'queue:verification_failed') {
    const failedChecks = Array.isArray(candidate?.reportIntegrity?.verificationContract?.failed)
      ? candidate.reportIntegrity.verificationContract.failed
      : [];
    const integrationSettlementOnly = failedChecks.length > 0 && failedChecks.every(check =>
      /\bcommit\b[\s\S]*\bancestor\b[\s\S]*\b(?:origin\/master|origin\/main|canonical branch)\b/i.test(String(check?.item || '')));
    if (integrationSettlementOnly) {
      return reference('Verification only reported that the run commit was not yet integrated; Orbit owns integration settlement and reconciliation.', { blocking: true });
    }
    const masterState = candidate?.metadata?.partialMasterState || {};
    if (masterState.state === 'integrated') {
      return reference('The run commit or a patch-equivalent is already on the configured canonical branch; this verification failure is stale.');
    }
    if (masterState.state !== 'unintegrated') {
      return reference('Orbit is refreshing cached landedness evidence off the request path before asking for a decision.', {
        blocking: true,
        classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
      });
    }
    return admitted('Verification found a non-settlement failure that requires the operator to retry or supersede the work.');
  }
  if (policyKey === 'queue:partial') {
    const masterState = String(candidate?.metadata?.partialMasterState?.state || 'checking');
    if (masterState === 'integrated') {
      return reference('The work is verifiably on the canonical branch; only the stale Partial label remains.', { notSelfResolving: false });
    }
    if (masterState === 'unintegrated') {
      return admitted('Canonical Git history has no implementation commit for this Partial row, so the operator must decide whether to retry or supersede it.');
    }
    return reference('Orbit is still projecting canonical Git history and owns this bounded reconciliation check.', { blocking: true });
  }
  if (policyKey === 'queue:fleet_conflict_review') {
    return admitted('Fleet recorded a destructive symbol collision. The work remains shipped or in progress, but only the operator can review the two prompts and accept or supersede the overlap.');
  }
  if (policyKey === 'queue:watchdog_termination_refused') {
    return {
      admitted: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.INFORMATIONAL,
      actionable: false,
      blocking: true,
      notSelfResolving: true,
      reason: 'A watchdog-dead runner refused termination. The durable evidence is preserved, but only the operator can confirm the process no longer occupies capacity.',
    };
  }
  if (policyKey === 'queue:waiting') {
    return reference('The actionable decision is counted on the root dependency; this downstream row is grouped beneath it.', {
      blocking: true,
      notSelfResolving: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.DUPLICATE_DOWNSTREAM,
    });
  }
  if (policyKey.startsWith('resolved:')) {
    return reference('The condition cleared without user action and remains only as bounded diagnostic history.', {
      classification: NEEDS_YOU_CLASSIFICATIONS.RESOLVED_STALE,
    });
  }
  if (policyKey === 'salvage-ref') {
    return admitted('A restart just moved unpushed operator work off the canonical branch; recovery or explicit dismissal requires an operator decision.');
  }
  if (policyKey === 'salvage-evidence-ref') {
    return reference('This salvage ref is preserved evidence, not a newly reported startup displacement.', { actionable: true, notSelfResolving: true });
  }
  if (policyKey === 'canonical-worktree-drift') {
    return reference('Canonical drift is preserved inspection evidence; isolated work continues unless a separate integration condition blocks.', { actionable: true, notSelfResolving: true });
  }
  if (policyKey === 'workspace-lifecycle') {
    return reference('Workspace lifecycle state is supporting Git evidence and never blocks publication or queue progress.', { actionable: true, notSelfResolving: true });
  }
  if (policyKey === 'workspace-sync-degradation') {
    return admitted('Orbit started from a stale checkout after synchronization failed; an operator must retry the exact sync before trusting the running version.');
  }
  if (policyKey === 'verdict-integrity-unresolved') {
    return reference('An unresolved terminal-history verdict is diagnostic evidence and does not block current work.', { actionable: true, notSelfResolving: true });
  }
  if (policyKey === 'nightly-release-check') {
    return admitted('The release suite has measured failures or could not run; an operator must review it before the next release.');
  }
  if (policyKey === 'agent-review') {
    return admitted('An agent review found problems or failed; only the user decides whether to accept the work or send it back.');
  }
  if (policyKey === 'failed-ship-audit') {
    // Terminal rows are outside every healer's authority (#5992 allowlist), so
    // a proven-integrated failed row can only be corrected by the operator via
    // the sanctioned Resolve Shipped path. Nothing self-resolves it.
    return admitted('Git proves this failed row\'s work is on the canonical branch; only the operator may correct the verdict through Resolve Shipped.');
  }
  if (['provisioning-quarantine', 'persistent-service-worktree', 'security-warning', 'node-thread-paused', 'queue-watchdog-invariant'].includes(policyKey)) {
    return admitted('Automation has stopped at a proven operator-only safety boundary.');
  }
  if (['slot-ownership-invariant', 'dependency-pool-zero-live-owners'].includes(policyKey)) {
    const reconciledAt = timestampMs(candidate?.metadata?.lastObservedAt);
    const sweptAt = reconciledAt ?? timestampMs(lastSelfHealSweepAt);
    const alarmedAt = timestampMs(candidate?.createdAt);
    if (sweptAt != null && alarmedAt != null && sweptAt > alarmedAt) {
      return admitted('A scheduled ownership reconciler ran after this condition and demonstrably exhausted its recovery opportunity.');
    }
    return reference('The bounded ownership reconciler has not yet had a proven post-condition recovery opportunity.', {
      blocking: true,
      classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
    });
  }
  if (policyKey.startsWith('incident:')) {
    const conditionId = policyKey.slice('incident:'.length);
    if (conditionId === 'verification-unreported') {
      return reference('This is a per-prompt verification outcome and remains actionable on its Pipeline card.', {
        actionable: true,
        blocking: true,
        notSelfResolving: true,
        surface: 'pipeline',
      });
    }
    if (conditionId === 'queue-idle-with-capacity') {
      return reference('The scheduled queue runner is expected to poll and advance this condition.', { blocking: true });
    }
    if (conditionId === 'evidence-incomplete') {
      return reference('The queue row remains visible while its bounded evidence rechecks run.', { blocking: true });
    }
    if (conditionId === 'canonical-worktree-dirty') {
      // #7472 — past a week, uncommitted work folds into one summary decision.
      const alarmedAt = timestampMs(candidate?.createdAt);
      if (alarmedAt != null && Number(now) - alarmedAt > STALE_UNCOMMITTED_WORK_MS) {
        return reference('Uncommitted work older than a week is summarized once in Needs You rather than as its own decision.');
      }
      return admitted('The canonical checkout is dirty and requires operator-visible drift review.');
    }
    if (conditionId === 'default-branch-ahead') {
      return admitted('The canonical branch differs from its upstream and requires operator-visible drift review.');
    }
    if (conditionId === 'canonical-checkout-behind') {
      // #7472 — a checkout that cannot fast-forward only because Orbit's own
      // pending COMPLETION_LOG.md append is uncommitted is Orbit's condition,
      // not the operator's uncommitted work; it clears once that entry commits.
      const blockingPaths = [
        ...(Array.isArray(candidate?.metadata?.trackedDirtyPaths) ? candidate.metadata.trackedDirtyPaths : []),
        ...(Array.isArray(candidate?.metadata?.dirtyPaths) ? candidate.metadata.dirtyPaths : []),
      ];
      if (blockingPaths.length > 0 && blockingPaths.every(path => /^(?:\.[\\/])?COMPLETION_LOG\.md$/i.test(String(path || '').trim()))) {
        return reference('Only Orbit\'s own pending completion-log entry blocks this fast-forward; it clears when that entry is committed.', {
          blocking: true,
          classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
        });
      }
      return admitted('The registered checkout is behind its upstream and has a bounded one-click synchronization action.');
    }
    if (conditionId === 'stale-git-index-lock') {
      return admitted('A Git index lock has no live owner and can be cleared only after a second ownership check.');
    }
    if (conditionId === 'auto-push-divergence') {
      const behind = Number(candidate?.metadata?.behind);
      const pushAttempted = candidate?.metadata?.pushAttempted === true
        || candidate?.metadata?.attempted === true
        || candidate?.metadata?.pushResult?.attempted === true;
      const failure = String(candidate?.metadata?.pushFailureClass || candidate?.metadata?.category
        || candidate?.metadata?.pushError || candidate?.reason || '');
      if (Number.isFinite(behind) && behind > 0) {
        return admitted('The canonical branch is genuinely behind its upstream and requires an operator divergence decision.');
      }
      if (pushAttempted && /auth|permission|credential|denied|forbidden|unauthorized/i.test(failure)) {
        return admitted('Orbit attempted the push and an authentication or permission boundary requires the operator.');
      }
      if (Number.isFinite(behind) && behind === 0) {
        return reference('The branch is a clean fast-forward publication or is already synchronized; Orbit owns it.', {
          blocking: true,
          classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
        });
      }
      return reference('Fresh ahead/behind evidence is not available yet; Orbit owns the bounded re-measurement.', {
        blocking: true,
        classification: NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
      });
    }
    if (SELF_HEALING_INCIDENTS.has(conditionId)) {
      const sweptAt = timestampMs(lastSelfHealSweepAt);
      const alarmedAt = timestampMs(candidate?.createdAt);
      if (sweptAt != null && alarmedAt != null && sweptAt >= alarmedAt) {
        return admitted('A scheduled healer ran after this alarm and demonstrably did not clear it.');
      }
      return reference('A scheduled healer has not yet had a proven opportunity to clear this alarm.', { blocking: true });
    }
    if (DIRECT_OPERATOR_INCIDENTS.has(conditionId)) {
      return admitted('Automatic recovery already stopped at a condition requiring operator judgment.');
    }
    return reference(`Condition '${conditionId || 'unknown'}' has no reviewed Needs You admission classification.`, { notSelfResolving: true });
  }
  return reference(`Producer policy '${policyKey || 'missing'}' has no reviewed Needs You admission classification.`, { notSelfResolving: true });
}

function sortEntries(entries) {
  return [...entries].sort((left, right) => {
    if (left.newestFirst === true && right.newestFirst === true) {
      const newest = String(right.createdAt || '').localeCompare(String(left.createdAt || ''));
      if (newest) return newest;
    }
    const project = String(left.project || '').localeCompare(String(right.project || ''));
    if (project) return project;
    return String(left.createdAt || '').localeCompare(String(right.createdAt || '')) || left.key.localeCompare(right.key);
  });
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
}

function classifiedConditionId(candidate) {
  const explicit = String(candidate?.conditionId || '').trim();
  if (explicit) return explicit;
  const policyKey = String(candidate?.policyKey || '').trim();
  if (policyKey) return policyKey.replace(/^incident:|^queue:/, '').replaceAll('_', '-');
  return 'needs-you-classification-rejected';
}

// A dismissal identifies the condition, not the transient inventory row.  In
// particular, do not use generated timestamps or an incident database id here:
// both change across scans and would make an already-seen condition reappear.
export function needsYouConditionSignature(candidate) {
  const metadata = candidate?.metadata || {};
  if (candidate?.kind === 'provisioning_quarantine') {
    return stableValue({ error: candidate.reason, failureThreshold: Math.floor(Number(metadata.consecutiveFailures || 0) / 3) });
  }
  if (candidate?.kind === 'queue_watchdog_invariant') {
    return stableValue({ conditionId: candidate.conditionId, project: candidate.project });
  }
  return stableValue({
    conditionId: candidate?.conditionId || null,
    queueRowId: candidate?.queueRowId || null,
    title: candidate?.title || null,
    reason: candidate?.reason || null,
  });
}

export function needsYouDismissalIdentity(candidate) {
  const project = String(candidate?.project || 'orbit').trim().toLowerCase();
  const policyKey = String(candidate?.policyKey || candidate?.admissionPolicyKey || candidate?.kind || 'unknown');
  const conditionSignature = JSON.stringify(needsYouConditionSignature(candidate));
  const digest = createHash('sha256').update(JSON.stringify({ project, policyKey, conditionSignature })).digest('hex');
  return { dismissalKey: `needs-you:${digest}`, project, policyKey, conditionSignature };
}

// #6661 perf — the candidate-row loop below is the dominant synchronous cost
// in the /api/needs-you/summary path. buildNeedsYouInventoryGen is a
// generator so a caller can drain it in one tight pass (the historical sync
// behavior, used by every existing caller) or drain it in chunks with an
// event-loop yield between them (used only by the server route, which can
// afford to be async). The generator body is otherwise identical to the
// original synchronous function — chunking changes nothing about the
// entries produced, only when the event loop gets a turn.
function* buildNeedsYouInventoryGen({
  rows = [],
  incidents = [],
  resolvedIncidents = [],
  salvageRefsByProject = {},
  sessionBranchesByProject = {},
  canonicalWorktreeDrifts = [],
  workspaceLifecycles = [],
  provisioningQuarantines = [],
  persistentServiceWorktreeAlerts = [],
  slotOwnershipEscalations = [],
  verdictIntegrityFindings = [],
  failedShipAuditFindings = [],
  agentReviewItems = [],
  operatorWarnings = [],
  dismissals = [],
  lastSelfHealSweepAt = null,
  partialMasterStatesByQueueRowId = new Map(),
  verificationAdvisoryByQueueRowId = {},
  now = Date.now(),
} = {}) {
  const allRows = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const { byPrompt, dependencyTokensByRow, waitingRowsByDependency } = buildNeedsYouDependencyIndex(allRows);
  const dependenciesFor = row => dependencyTokensByRow.get(row) || dependencyTokens(row);

  const entries = new Map();
  // Stall incidents carry only { queueRowId, status } in metadata_json, so the
  // advisory grade that lives on the prompt row has to be joined back here
  // before admission can honour it. Alarmed rows are settled and therefore
  // usually absent from the candidate window, so the snapshot supplies their
  // grade separately; fall back to the in-window row when it is present.
  const rowsById = new Map(allRows.map(row => [Number(row.id), row]));
  const advisoryForQueueRow = (queueRowId) => {
    if (!Number.isInteger(queueRowId)) return false;
    const supplied = verificationAdvisoryByQueueRowId instanceof Map
      ? verificationAdvisoryByQueueRowId.get(queueRowId)
      : verificationAdvisoryByQueueRowId?.[queueRowId];
    if (supplied === true) return true;
    const row = rowsById.get(queueRowId);
    return row ? verificationAdvisoryOnly(row) : false;
  };
  const canonicalStateFor = row => (partialMasterStatesByQueueRowId instanceof Map
    ? partialMasterStatesByQueueRowId.get(Number(row.id))
    : partialMasterStatesByQueueRowId?.[Number(row.id)]) || { state: 'checking', availability: 'warming' };
  const putRow = (entry) => {
    const prior = entries.get(entry.key);
    const rank = HUMAN_ROW_STATUS_PRIORITY[entry.kind] ?? 99;
    const priorRank = HUMAN_ROW_STATUS_PRIORITY[prior?.kind] ?? 99;
    if (!prior || rank < priorRank) entries.set(entry.key, entry);
  };

  // A terminal parent is one operator decision, regardless of how many rows
  // wait behind it. Keep the decision on the parent so downstream rows remain
  // supporting impact rather than multiplying the Needs You count.
  const terminalDependencyStatuses = new Set(['failed', 'superseded', 'cancelled']);
  for (const declaredParent of allRows) {
    const declaredStatus = String(declaredParent?.status || '').toLowerCase();
    if (!terminalDependencyStatuses.has(declaredStatus)) continue;
    const parentNumber = String(declaredParent.authoritative_prompt_number || declaredParent.prompt_number || '').trim().toLowerCase();
    const parentProject = String(declaredParent.project || '').trim().toLowerCase();
    if (!parentNumber || !parentProject) continue;
    const dependents = waitingRowsByDependency.get(`${parentProject}#${parentNumber}`) || [];
    if (!dependents.length) continue;
    // A retried or superseded parent hands the dependency to its successor
    // (replaced_by_queue_id). The dispatch gate already follows that lineage
    // (dependency-satisfaction.js -> resolvePromptOutcomeRow), so the decision
    // follows it too: none while the successor is still in flight or has
    // shipped, and on the successor itself when it ends terminal. Without this,
    // "Retry parent" left the superseded original as a permanent terminal
    // parent and the item never cleared.
    let parent = declaredParent;
    if (Number(declaredParent.replaced_by_queue_id ?? declaredParent.replacedByQueueId) > 0) {
      const outcome = resolvePromptOutcomeRow({ row: declaredParent, rows: rowsById });
      // A successor missing from this snapshot is not terminal: the snapshot
      // loads every terminal row of a parent's lineage.
      if (outcome.error || outcome.successorQueueRowId != null || !outcome.row) continue;
      parent = outcome.row;
      if (!terminalDependencyStatuses.has(String(parent.status || '').toLowerCase())) continue;
    }
    const parentStatus = String(parent.status || '').toLowerCase();
    const dependentQueueRowIds = dependents.map(row => Number(row.id)).filter(Number.isInteger);
    const dependentTargets = dependents.map(row => ({ project: row.project, queueRowId: Number(row.id) }));
    const blockedLabels = dependents.map(promptLabel);
    putRow(queueEntry(parent, 'failed_dependency_decision',
      `${blockedLabels.join(', ')} ${dependents.length === 1 ? 'is' : 'are'} blocked because ${promptLabel(parent)} ended ${parentStatus}. Choose one decision for this dependency chain: retry the parent, release the dependency, or cancel the dependents.`, [
        { type: 'retry-parent', project: parent.project, queueRowId: Number(parent.id), primary: true },
        { type: 'release-dependency', project: parent.project, dependentQueueRowIds, dependentTargets },
        { type: 'cancel-dependents', project: parent.project, dependentQueueRowIds, dependentTargets },
      ], {
        conditionId: 'failed-dependency-decision',
        metadata: {
          parentStatus,
          dependentQueueRowIds,
          dependentTargets,
          blockedPrompts: blockedLabels,
          ...(parent !== declaredParent ? { declaredParentQueueRowId: Number(declaredParent.id) } : {}),
        },
      }));
  }

  for (let rowIndex = 0; rowIndex < allRows.length; rowIndex += 1) {
    if (rowIndex > 0 && rowIndex % 200 === 0) yield;
    const row = allRows[rowIndex];
    const reportIntegrity = reportIntegrityOf(row);
    const verificationContract = reportIntegrity.verificationContract;
    if (verificationContract?.state === 'verification_unreported') {
      if (verificationContract.reviewRequired === true) {
        const unanswered = Array.isArray(verificationContract.missing) ? verificationContract.missing.length : 0;
        const omitted = verificationContract.reportContentMissing === true || verificationContract.unreportedKind === 'omitted';
        putRow(queueEntry(row, 'verification_unreported', omitted
          ? `Mandatory VERIFICATION was omitted entirely; ${unanswered} item${unanswered === 1 ? '' : 's'} went unanswered. Accept this Git-supported result as-is, retry the work, or link the prompt that supersedes it.`
          : `Verification was present but incomplete; ${unanswered} item${unanswered === 1 ? '' : 's'} went unanswered. Accept this Git-supported result as-is, retry the work, or link the prompt that supersedes it.`, [
          { type: 'accept-verification', queueRowId: Number(row.id), primary: true },
          { type: 'retry', queueRowId: Number(row.id) },
          { type: 'supersede', queueRowId: Number(row.id) },
        ], {
          conditionId: 'verification-unreported',
          newestFirst: true,
          severity: omitted ? 'error' : 'warning',
          metadata: { unansweredCount: unanswered, unreportedKind: omitted ? 'omitted' : 'incomplete' },
        }));
      }
    } else if (reportIntegrity.flagged) {
      putRow(queueEntry(row, 'completion_report_warning', reportIntegrity.headline, [
        { type: 'reverify', queueRowId: Number(row.id) },
      ]));
    }
    const status = effectiveQueueLifecycleStatus(row);
    const rowMetadata = rowMetadataOf(row);
    // #7610 — a live run that committed its work, went quiet, and delivered no
    // report even after Orbit sent its own finish steps. This is a real decision
    // (#7472): the Git evidence exists, but only the operator may end a running
    // session, so the row offers Finish from git next to retry and supersede.
    // Orbit itself never kills the agent.
    const idleFinish = jsonObject(rowMetadata.idleFinishEscalation);
    if (status === 'running' && String(idleFinish.state || '') === 'decision-required') {
      const commitHashes = (Array.isArray(idleFinish.commits) ? idleFinish.commits : [])
        .map(commit => String(commit?.hash || '').trim().toLowerCase())
        .filter(hash => /^[a-f0-9]{7,64}$/.test(hash));
      const quietMs = Number(idleFinish.quietMs);
      const quietText = Number.isFinite(quietMs) ? ` for ${Math.round(quietMs / 60000)} minutes` : '';
      putRow(queueEntry(row, 'idle_finish_decision',
        `${promptLabel(row)} committed ${commitHashes.length === 1 ? '1 commit' : `${commitHashes.length} commits`} and has been quiet${quietText} with no delivered report. Orbit sent the prompt's own finish steps once and no report came back. Finish the row from its Git evidence, retry the work, or supersede it.`, [
        { type: 'finish-from-git', queueRowId: Number(row.id), primary: true },
        { type: 'retry', queueRowId: Number(row.id) },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'idle-finish-decision',
        severity: 'warning',
        metadata: {
          commits: commitHashes,
          quietMs: Number.isFinite(quietMs) ? quietMs : null,
          messageSentAt: idleFinish.messageSentAt || null,
          decisionRaisedAt: idleFinish.decisionRaisedAt || null,
        },
      }));
    }
    const watchdogTerminationRefusal = jsonObject(rowMetadata.watchdogTerminationRefusal);
    if (watchdogTerminationRefusal.actionRequired === true) {
      const pid = Number(watchdogTerminationRefusal.pid) || null;
      const primaryReason = String(watchdogTerminationRefusal.primaryReason || 'termination refused').trim();
      putRow(queueEntry(row, 'watchdog_termination_refused',
        `The liveness watchdog proved this run quiet but termination was refused${pid ? ` for PID ${pid}` : ''} (${primaryReason}). Review the preserved broker evidence and confirm the runner is no longer consuming a slot.`, [
          { type: 'ask-apollo', conditionId: 'watchdog-termination-refused', primary: true },
        ], {
          conditionId: 'watchdog-termination-refused',
          severity: 'error',
          metadata: watchdogTerminationRefusal,
        }));
    }
    const fleetObservation = jsonObject(rowMetadata.memtraceFleet);
    if (String(fleetObservation.conflictClass || '').toUpperCase() === 'C') {
      const peers = Array.isArray(fleetObservation.conflictingAgents)
        ? fleetObservation.conflictingAgents.map(String).filter(Boolean)
        : [];
      putRow(queueEntry(row, 'fleet_conflict_review',
        `${promptLabel(row)} recorded a Fleet Class C collision${peers.length ? ` with ${peers.join(', ')}` : ' with another prompt'} on the same symbols. Orbit did not block, revert, or un-ship either prompt; review the overlap before or after merge.`, [
          { type: 'reverify', queueRowId: Number(row.id), primary: true },
          { type: 'ask-apollo', conditionId: 'fleet-class-c-collision' },
        ], {
          conditionId: 'fleet-class-c-collision',
          metadata: {
            conflictClass: 'C',
            conflictingAgents: peers,
            episodeId: fleetObservation.episodeId || null,
            touched: Array.isArray(fleetObservation.actuallyTouched) ? fleetObservation.actuallyTouched : [],
          },
        }));
    }
    const launchPreparation = jsonObject(rowMetadata.launchPreparation);
    const launchOperatorMessage = jsonObject(launchPreparation.operatorMessage);
    const launchRetry = jsonObject(rowMetadata.launchRetry);
    const provisioning = jsonObject(rowMetadata.worktreeIsolationApprovalLoop);
    const attempts = Array.isArray(provisioning.attempts) ? provisioning.attempts : [];
    // #7653 — Orbit's unattended relaunch cycle asked Jev whether another
    // launch could plausibly succeed and was told no, with enough confidence to
    // act on. The row is NOT settled: it keeps its status and its operator
    // actions, and this card is the only thing that changed. It is placed
    // before the launch-preparation branches because "Orbit stopped retrying
    // and why" is the more specific fact about the same row.
    // Scoped to the two states the unattended relaunch cycle actually operates
    // on, so a stale note on a row that has since moved elsewhere can never
    // pre-empt that row's own branch below.
    const jevRetryGate = ['launch_failed', 'launching'].includes(status)
      ? jsonObject(rowMetadata.jevRetryGate)
      : {};
    if (jevRetryGate.skipped === true) {
      const cause = String(jevRetryGate.cause || 'unknown');
      putRow(queueEntry(row, 'retry_skipped_by_jev',
        `Orbit stopped retrying this prompt automatically. ${String(jevRetryGate.reason || 'Jev judged the failure not worth another launch.')} Retry it anyway, or cancel it.`, [
          { type: 'retry', queueRowId: Number(row.id), primary: true },
          { type: 'ask-apollo', conditionId: 'retry-skipped-by-jev' },
          { type: 'cancel', queueRowId: Number(row.id) },
        ], {
          conditionId: 'retry-skipped-by-jev',
          severity: 'error',
          metadata: {
            actionRequired: true,
            cause,
            retryable: typeof jevRetryGate.retryable === 'number' ? jevRetryGate.retryable : null,
            confidence: typeof jevRetryGate.confidence === 'number' ? jevRetryGate.confidence : null,
            sameFailureAsLastAttempt: typeof jevRetryGate.sameFailureAsLastAttempt === 'number'
              ? jevRetryGate.sameFailureAsLastAttempt
              : null,
            decidedAt: jevRetryGate.decidedAt || null,
            stage: launchRetry.failureStage || row.launch_stage || null,
            reason: launchRetry.failureReason || row.launch_stage_reason || row.error || null,
          },
        }));
      continue;
    }
    if (status === 'launch_failed' && ['project_has_no_commits', 'project_branch_missing', 'project_first_commit_ready', 'git_executable_absent', 'git_execution_failed', 'git_identity_missing'].includes(rowTerminalReasonOf(row)?.reason)) {
      const terminal = rowTerminalReasonOf(row);
      const actions = terminal.reason === 'project_has_no_commits'
        ? [{ type: 'create-first-commit', queueRowId: Number(row.id), primary: true }]
        : terminal.reason === 'project_first_commit_ready'
          ? [{ type: 'retry', queueRowId: Number(row.id), primary: true }] : [];
      putRow(queueEntry(row, 'launch_preparation_action', terminal.headline, actions, {
        conditionId: terminal.reason, metadata: { actionRequired: true },
      }));
      continue;
    }
    if (status === 'launch_failed'
      && (launchRetry.state === 'paused_launch_failed'
        || String(row.launch_state || row.launchState || '').toLowerCase() === 'paused_launch_failed')) {
      const attempt = Math.max(1, Number(launchRetry.attempt || row.hard_provisioning_failure_streak || 1));
      const cap = Math.max(attempt, Number(launchRetry.maxAttempts || attempt));
      putRow(queueEntry(row, 'launch_preparation_action',
        `Launch paused after ${attempt} automatic attempt${attempt === 1 ? '' : 's'}. No agent process is running, and this exact queue row is safe to retry.`, [
          { type: 'retry', queueRowId: Number(row.id), primary: true },
          { type: 'ask-apollo', conditionId: 'launch-retry-exhausted' },
          { type: 'cancel', queueRowId: Number(row.id) },
        ], {
          conditionId: 'launch-retry-exhausted',
          metadata: {
            actionRequired: true,
            retryAttempt: attempt,
            retryCap: cap,
            stage: launchRetry.failureStage || row.launch_stage || null,
            reason: launchRetry.failureReason || row.launch_stage_reason || row.error || null,
          },
        }));
      continue;
    }
    if ((['pending', 'queued', 'retrying'].includes(status) && launchOperatorMessage.actionRequired === true)
      || (status === 'launch_failed' && launchRetry.failureClass === 'pre_registration_failure')) {
      const evidenceSummary = String(launchOperatorMessage.evidenceSummary || '').trim();
      const whatHappened = String(launchOperatorMessage.whatHappened || 'Launch preparation stopped and requires operator action.').trim();
      putRow(queueEntry(row, 'launch_preparation_action',
        [whatHappened, evidenceSummary].filter(Boolean).join(' '), [
          { type: 'retry', queueRowId: Number(row.id), primary: true },
          { type: 'ask-apollo', conditionId: 'launch-preparation-action-required' },
          { type: 'cancel', queueRowId: Number(row.id) },
        ], {
          conditionId: 'launch-preparation-action-required',
          metadata: {
            actionRequired: true,
            stage: launchPreparation.stage || null,
            reason: launchPreparation.reason || row.error || null,
            action: launchOperatorMessage.action || null,
            retryAttempt: Number(launchRetry.attempt || 0),
            retryCap: Number(launchRetry.maxAttempts || 0),
          },
        }));
      continue;
    }
    if (['pending', 'queued', 'retrying'].includes(status)
      && (launchRetry.state === 'scheduled' || row.next_recheck_at)) {
      const attempt = Math.max(1, Number(launchRetry.attempt || rowMetadata.launchDeferral?.count || 1));
      const cap = Math.max(attempt, Number(launchRetry.maxAttempts || 3));
      putRow(queueEntry(row, 'recovering_automatically',
        `Couldn’t start; retrying automatically (${attempt} of ${cap}).`, [], {
          conditionId: 'launch-retry-scheduled',
          metadata: {
            retryAttempt: attempt,
            retryCap: cap,
            nextRecheckAt: row.next_recheck_at || launchRetry.nextRecheckAt || null,
            stage: launchRetry.failureStage || launchPreparation.stage || null,
          },
        }));
      continue;
    }
    if (status === 'finalizing_blocked') {
      const reason = rowTerminalReasonOf(row);
      const detail = finalizingBlockedDetail(row, reason);
      const migrationRelease = String(reason?.reason || '') === 'migration_release_gate';
      const waitingApproval = detail.releaseState === 'waiting_for_approval';
      putRow(queueEntry(row, status, detail.reason, migrationRelease ? [
        waitingApproval
          ? { type: 'approve-migration-release', queueRowId: Number(row.id), primary: true }
          : { type: 'retry-integration', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ] : [
        { type: 'retry-integration', queueRowId: Number(row.id) },
        { type: 'supersede', queueRowId: Number(row.id) },
        { type: 'open-preserved-branch', queueRowId: Number(row.id) },
      ], detail));
      continue;
    }
    // The agent's explicit Partial report is independently actionable. A later
    // status projection can say completed, but it must not erase the report
    // until canonical containment proves the attributed work landed.
    if (/^partial\b/i.test(String(row.report_status || row.reportStatus || '').trim())) {
      const detail = attentionReasonText(
        row.push_error || terminalReasonHeadline(row),
        'Partial result requires review',
      );
      putRow(queueEntry(row, 'reported_partial', detail, [
        { type: 'retry', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'reported-partial',
        metadata: { partialMasterState: canonicalStateFor(row) },
      }));
      continue;
    }
    // Publication failures are not limited to one legacy state spelling.
    // Any recorded non-pushed publication state, or a concrete push error,
    // stays visible until source state clears it.
    const pushState = String(row.integration_push_state || row.integrationPushState || '').trim().toLowerCase();
    if ((pushState !== 'integrated-awaiting-push' && pushState && pushState !== 'pushed')
      || String(row.push_error || row.pushError || '').trim()) {
      const detail = attentionReasonText(
        row.push_error || terminalReasonHeadline(row),
        pushState && pushState !== 'pushed' ? 'Push is still pending' : 'Push failed',
      );
      putRow(queueEntry(row, 'push_pending', detail, [
        { type: 'retry-integration', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'push-pending',
        metadata: { pushState: pushState || null, pushError: detail, partialMasterState: canonicalStateFor(row) },
      }));
      continue;
    }
    // The established integrated-awaiting-push branch below owns its richer
    // recovery copy while publication is genuinely unsettled. If its state was
    // left behind after a recorded confirmation, however, it is still a
    // non-pushed source state and must remain in the pinned index until the
    // source projection itself clears to `pushed`.
    if (pushState === 'integrated-awaiting-push' && row.push_confirmed_at) {
      putRow(queueEntry(row, 'push_pending', attentionReasonText(
        row.push_error || terminalReasonHeadline(row), 'Push is still pending',
      ), [
        { type: 'retry-integration', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'push-pending',
        metadata: { pushState, partialMasterState: canonicalStateFor(row) },
      }));
      continue;
    }
    const lifecycleState = String(row.lifecycle_state || row.lifecycleState || row.status || '').trim().toLowerCase();
    const cleanupTransitionAt = lifecycleTransitionAt(row);
    const cleanupAge = timestampMs(cleanupTransitionAt);
    if (lifecycleState === 'cleanup-pending' && cleanupAge != null && (Date.now() - cleanupAge) > 15 * 60 * 1000) {
      const cleanupFolder = row.worktree_path || row.worktreePath || 'the run folder';
      const cleanupError = row.cleanup_error || row.cleanupError || terminalReasonHeadline(row) || 'cleanup remains pending';
      putRow(queueEntry(row, 'cleanup_pending', attentionReasonText(
        `Cleanup is still pending for ${cleanupFolder}: ${cleanupError}`,
        `Cleanup is still pending for ${cleanupFolder}`,
      ), [
        { type: 'retry-integration', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'cleanup-pending-stale',
        createdAt: cleanupTransitionAt,
        metadata: {
          lifecycleStateLastTransitionAt: cleanupTransitionAt,
          folder: row.worktree_path || row.worktreePath || null,
          error: row.cleanup_error || row.cleanupError || null,
        },
      }));
      continue;
    }
    // The containment cache already applies the repository's canonical-ref,
    // ancestor, and patch-equivalence rules off the request path. A terminal
    // shipped claim with an attributed commit that remains uncontained is the
    // silent-stranded case: surface it even though its verdict text is clean.
    const terminalClaim = ['completed', 'done', 'shipped'].includes(status)
      || /^shipped$/i.test(String(row.report_status || row.reportStatus || '').trim());
    const attributedCommit = String(row.integrated_commit_hash || row.commit_verified_hash || row.reported_commit_hash || row.run_commit_hash || '').trim();
    const canonicalState = canonicalStateFor(row);
    if (terminalClaim && pushState !== 'integrated-awaiting-push' && attributedCommit
      && canonicalState?.state === 'unintegrated' && canonicalState?.availability === 'loaded') {
      putRow(queueEntry(row, 'terminal_commit_not_canonical', attentionReasonText(
        row.push_error || terminalReasonHeadline(row), 'Commit is not on the canonical branch',
      ), [
        { type: 'retry-integration', queueRowId: Number(row.id), primary: true },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'terminal-commit-not-canonical',
        metadata: { attributedCommit, partialMasterState: canonicalState },
      }));
      continue;
    }
    // A stale Partial label is subordinate to canonical Git truth, including
    // when its original report recorded a verification failure. Classify the
    // row here before the generic verification-failed branch so integrated
    // work cannot be re-admitted through an older report field.
    if (status === 'partial') {
      const partialMasterState = canonicalStateFor(row);
      putRow(queueEntry(row, status,
        partialMasterState?.state === 'integrated'
          ? `${promptLabel(row)} is still labelled Partial, but its implementation commit is on the canonical branch.`
          : partialMasterState?.state === 'unintegrated'
            ? `${promptLabel(row)} is Partial and no implementation commit is present on the canonical branch.`
            : partialMasterState?.availability === 'unavailable'
              // #7570 — stated as unavailable, with the reason. "Orbit checks
              // canonical Git history" would be false while the evidence probe
              // is in backoff, and a Partial row must not be reported as
              // anything closer to settled than the evidence supports.
              ? `${promptLabel(row)} is Partial and canonical Git history could not be checked: ${partialMasterState.reason || 'reason not recorded'}`
              : `${promptLabel(row)} is Partial while Orbit checks canonical Git history.`, [
          { type: 'reverify', queueRowId: Number(row.id) },
          { type: 'retry', queueRowId: Number(row.id) },
          { type: 'supersede', queueRowId: Number(row.id) },
        ], {
          conditionId: 'partial-canonical-history',
          metadata: { partialMasterState: partialMasterState || { state: 'checking' } },
        }));
      continue;
    }
    if (verificationState(row) === 'verification_failed' || status === 'verification_failed') {
      putRow(queueEntry(row, 'verification_failed', 'Verification failed; accept the Git-supported result as-is, retry the work, or link the prompt that supersedes it.', [
        { type: 'accept-verification', queueRowId: Number(row.id), primary: true },
        { type: 'retry', queueRowId: Number(row.id) },
        { type: 'supersede', queueRowId: Number(row.id) },
      ], {
        conditionId: 'verification-failed-canonical-history',
        metadata: { partialMasterState: canonicalStateFor(row) },
      }));
      continue;
    }
    if (status === 'blocked_usage') {
      const usage = rowMetadataOf(row).usageBlock || {};
      const provider = String(usage.providerLabel || usage.provider || 'The provider').trim();
      const reset = usage.resetText ? ` Reset reported: ${usage.resetText}.` : '';
      const fallback = usage.activeModel && usage.selectedModel && usage.activeModel !== usage.selectedModel
        ? ` The harness switched from ${usage.selectedModel} to ${usage.activeModel}${usage.fallbackEffort ? ` (${usage.fallbackEffort})` : ''}.`
        : '';
      const session = usage.sessionAvailable === false
        ? ' The preserved live CLI is no longer attachable; resuming in place is unavailable.'
        : ' Its execution lane is released while the live CLI and worktree are retained.';
      putRow(queueEntry(row, status,
        `${provider} refused more work because the account usage limit was reached.${reset}${fallback}${session} Orbit will not retry automatically.`, [
          { type: 'resume-usage', queueRowId: Number(row.id), primary: true, disabled: usage.sessionAvailable === false },
          { type: 'cancel', queueRowId: Number(row.id) },
        ]));
      continue;
    }
    if (status === 'needs_input' || status === 'awaiting_input') {
      const question = String(row.needs_input_question || row.needsInputQuestion || row.error || '').trim();
      const grokTrust = rowMetadata.grokTrust;
      if (grokTrust && ['setup-required', 'awaiting-native-input'].includes(grokTrust.state)) {
        if (grokTrust.validationFailed || /not an exact worktree|path traversal|module escapes/.test(grokTrust.reason || '')) {
          putRow(queueEntry(row, status, question || grokTrust.reason, [
            { type: 'inspect', queueRowId: Number(row.id), primary: true, label: 'Review workspace validation' },
            { type: 'cancel', queueRowId: Number(row.id) },
          ], { title: 'Grok workspace validation failed', question: question || null, conditionId: 'grok-workspace-validation' }));
          continue;
        }
        putRow(queueEntry(row, status,
          `Grok needs folder trust for ${grokTrust.path || row.project}. ${question} Trust and continue records trust on the host, then answers the exact native PTY or queues a controlled retry.`, [
            { type: 'trust-grok-folder', queueRowId: Number(row.id), primary: true, label: 'Trust and continue' },
            { type: 'cancel', queueRowId: Number(row.id) },
          ], { title: 'Grok needs folder trust', question: question || null, conditionId: 'grok-folder-trust' }));
        continue;
      }
      if (status === 'awaiting_input' && question.startsWith('Waiting for you:')) {
        // #8547: a tool-permission dialog. Allow / Deny answer that exact ask; there is
        // no free-text box because typing into the dialog would not answer it.
        putRow(queueEntry(row, status, question, [
          { type: 'permission-allow', queueRowId: Number(row.id), primary: true },
          { type: 'permission-deny', queueRowId: Number(row.id) },
          { type: 'cancel', queueRowId: Number(row.id) },
        ], { title: 'Waiting for you', question, conditionId: 'permission-ask' }));
        continue;
      }
      putRow(queueEntry(row, status, question ? `The agent asked: ${question}` :'The agent stopped and needs your input before it can continue.', [
        { type: 'answer-input', queueRowId: Number(row.id), resume: status === 'needs_input', primary: true },
        { type: 'reset', queueRowId: Number(row.id) },
        { type: 'cancel', queueRowId: Number(row.id) },
      ], { question: question || null }));
      continue;
    }
    if (status === 'pending_approval') {
      const approvalChange = rowMetadata.approvalChangeDecision
        || (rowMetadata.needsYou?.kind === 'approval-subject-changed' ? rowMetadata.needsYou : null);
      if (approvalChange) {
        const message = String(approvalChange.message || 'The approved prompt changed and needs your approval before it can run.').trim();
        putRow(queueEntry(row, status, message, [
          { type: 'approve', queueRowId: Number(row.id), primary: true },
          { type: 'cancel', queueRowId: Number(row.id) },
        ], {
          conditionId: 'approval-subject-changed',
          metadata: {
            actionRequired: true,
            changedFields: Array.isArray(approvalChange.changedFields) ? approvalChange.changedFields : [],
          },
        }));
        continue;
      }
      if (provisioning.escalated === true && attempts.length >= 2) {
        const latest = attempts.at(-1) || {};
        putRow(queueEntry(row, status,
          `Automatic retries stopped after ${Number(provisioning.count || attempts.length)} consecutive provisioning attempts failed at ${latest.stage || provisioning.stage || 'run-provision'} for the same reason. Inspect the recorded attempts, then approve this row when it should retry.`, [
            { type: 'approve', queueRowId: Number(row.id) },
            { type: 'cancel', queueRowId: Number(row.id) },
            { type: 'ask-apollo', conditionId: 'stable-provisioning-failure' },
          ], {
            conditionId: 'stable-provisioning-failure',
            metadata: {
              actionRequired: true,
              stage: latest.stage || provisioning.stage || 'run-provision',
              reason: latest.reason || provisioning.reason || row.error || 'worktree provisioning failed',
              consecutiveFailures: Number(provisioning.count || attempts.length),
              attemptHistory: attempts,
            },
          }));
      } else {
        const evidenceSummary = String(launchOperatorMessage.evidenceSummary || '').trim();
        const actionRequired = launchOperatorMessage.actionRequired === true;
        putRow(queueEntry(row, status,
          actionRequired
            ? [String(launchOperatorMessage.whatHappened || 'Launch preparation requires operator action.').trim(), evidenceSummary].filter(Boolean).join(' ')
            : 'This prompt will not run until you approve or cancel it.', [
            { type: 'approve', queueRowId: Number(row.id) },
            { type: 'cancel', queueRowId: Number(row.id) },
          ], actionRequired ? {
            conditionId: 'launch-preparation-action-required',
            metadata: {
              actionRequired: true,
              stage: launchPreparation.stage || null,
              reason: launchPreparation.reason || row.error || null,
              action: launchOperatorMessage.action || null,
            },
          } : {}));
      }
      continue;
    }
    // #6477 — a run that integrated and then failed to publish is never
    // silent again. Rows the recovery pass could not heal (or that never
    // recorded an integrated commit) surface here for an operator decision.
    if (row.integration_push_state === 'integrated-awaiting-push' && !row.push_confirmed_at) {
      const integratedCommit = String(row.integrated_commit_hash || '').trim();
      const reason = attentionReasonText(row.push_error || row.pushError, integratedCommit
        ? `${promptLabel(row)} integrated, but its commit has not been confirmed on the remote and automatic publication attempts have not settled it.`
        : `${promptLabel(row)} integrated, but no commit was ever recorded, so there is nothing to publish.`);
      putRow(queueEntry(row, 'integrated_publication_failed', reason, [
        { type: 'retry-integration', queueRowId: Number(row.id) },
        { type: 'supersede', queueRowId: Number(row.id) },
        { type: 'ask-apollo', conditionId: 'integrated-publication-failed' },
      ], {
        conditionId: 'integrated-publication-failed',
        metadata: {
          integratedCommit: integratedCommit || null,
          pushError: row.push_error ? String(row.push_error).slice(0, 1000) : null,
          pushResult: row.push_result || null,
          partialMasterState: canonicalStateFor(row),
        },
      }));
      continue;
    }
    if (status !== 'waiting') continue;
    const blockedOnApproval = dependenciesFor(row).map(ref => byPrompt.get(`${ref.project}#${ref.number}`))
      .filter(dependency => String(dependency?.status || '').toLowerCase() === 'pending_approval');
    if (!blockedOnApproval.length) continue;
    const parent = blockedOnApproval[0];
    putRow(queueEntry(row, 'waiting', `${promptLabel(row)} is waiting on ${promptLabel(parent)}, which needs your approval.`, [
      { type: 'approve', project: parent.project, queueRowId: Number(parent.id), target: 'dependency' },
    ], { dependencyQueueRowId: Number(parent.id) }));
  }

  for (const incident of Array.isArray(incidents) ? incidents : []) {
    if (!incident?.alarmed_at || incident?.cleared_at || incident?.suppressed_at) continue;
    const metadata = jsonObject(incident.metadata_json || incident.metadata);
    const queueRowId = Number(metadata.queueRowId);
    const project = incident.project || null;
    if (Number.isInteger(queueRowId) && entries.has(`queue:${project}:${queueRowId}`)) continue;
    const conditionId = String(incident.condition_id || incident.conditionId || 'autonomy-stall');
    const instanceKey = String(incident.instance_key || incident.instanceKey || incident.id || 'unknown');
    // Apollo stays available on every alarm, not just the ones with no
    // deterministic repair: a push-branch or park-overlay button answers "what
    // do I click", but the operator may still need to ask why the condition
    // recurred. When alarmAction() already fell back to ask-apollo, this is the
    // only entry — don't offer the same action twice.
    const operatorAction = alarmAction(incident, metadata);
    entries.set(`alarm:${conditionId}:${instanceKey}`, {
      key: `alarm:${conditionId}:${instanceKey}`,
      policyKey: `incident:${conditionId}`,
      kind: 'autonomy_alarm',
      verificationAdvisory: advisoryForQueueRow(queueRowId),
      project,
      queueRowId: Number.isInteger(queueRowId) ? queueRowId : null,
      title: String(incident.entity || 'Autonomy alarm'),
      reason: String(incident.diagnosis || 'Automation found a stall but could not safely resolve it.'),
      actions: [
        ...(operatorAction.type === 'ask-apollo' ? [] : [operatorAction]),
        ...(conditionId === 'parked-work-waiting' ? [{ type: 'discard-parked-work', ref: metadata.ref }] : []),
        ...(conditionId === 'completion-log-residue' ? [{ type: 'discard-completion-residue' }] : []),
        { type: 'ask-apollo', conditionId },
      ],
      createdAt: incident.alarmed_at,
      conditionId,
      incidentId: Number(incident.id) || null,
      metadata,
    });
  }

  for (const incident of Array.isArray(resolvedIncidents) ? resolvedIncidents.slice(0, 100) : []) {
    if (!incident?.cleared_at || incident?.suppressed_at) continue;
    const conditionId = String(incident.condition_id || incident.conditionId || 'autonomy-stall');
    const instanceKey = String(incident.instance_key || incident.instanceKey || incident.id || 'unknown');
    entries.set(`resolved-alarm:${conditionId}:${instanceKey}`, {
      key: `resolved-alarm:${conditionId}:${instanceKey}`,
      policyKey: `resolved:${conditionId}`,
      kind: 'recovered_incident',
      project: incident.project || null,
      queueRowId: null,
      promptNumber: null,
      title: String(incident.entity || 'Recovered incident'),
      reason: `Resolved automatically: ${String(incident.diagnosis || 'Orbit cleared this condition without user action.')}`,
      actions: [],
      createdAt: incident.cleared_at,
      conditionId,
      incidentId: Number(incident.id) || null,
      metadata: jsonObject(incident.metadata_json || incident.metadata),
    });
  }

  for (const [project, refs] of Object.entries(salvageRefsByProject || {})) {
    for (const ref of Array.isArray(refs) ? refs : []) {
      const exactRef = String(ref?.ref || '').trim();
      if (!exactRef) continue;
      const key = `salvage:${project}:${exactRef}`;
      const startupDisplacement = /^refs\/salvage\/(?:startup-reset-|launcher-)/.test(exactRef);
      const commitCount = Math.max(0, Number(ref.commitCount || 0));
      entries.set(key, {
        key,
        policyKey: startupDisplacement ? 'salvage-ref' : 'salvage-evidence-ref',
        kind: 'salvage_ref',
        project,
        queueRowId: null,
        promptNumber: null,
        title: startupDisplacement ? `Restart moved work to ${exactRef}` : exactRef,
        reason: startupDisplacement
          ? `A restart moved ${commitCount || 'one or more'} unpushed commit${commitCount === 1 ? '' : 's'} off the canonical branch to ${exactRef}. Recover, land, or explicitly dismiss this item.`
          : ref.metadataDeferred
          ? `Parked work is preserved at ${exactRef}. Detailed file and reachability checks run only when you act on it.`
          : ref.staleBase
          ? `Parked work touches ${Number(ref.fileCount || ref.paths?.length || 0)} file(s) and has a stale base; inspect it before deciding.`
          : `Parked work touches ${Number(ref.fileCount || ref.paths?.length || 0)} file(s) and is waiting for you to land or discard it.`,
        // #7848 — parked work that has not been restored or discarded is owned
        // by its "Parked work waiting" item; deleting or merging the ref here
        // would bypass that record.
        actions: ref.parkedWork && ref.parkedWork.retirable === false ? [
          { type: 'land-salvage', ref: exactRef, disabled: true, disabledReason: ref.parkedWork.reason },
          { type: 'discard-salvage', ref: exactRef, disabled: true, disabledReason: ref.parkedWork.reason },
        ] : [
          { type: 'land-salvage', ref: exactRef, disabled: Boolean(ref.staleBase || ref.reachable) },
          { type: 'discard-salvage', ref: exactRef },
        ],
        createdAt: ref.createdAt || null,
        conditionId: startupDisplacement ? 'startup-salvage-recovery' : 'salvage-evidence',
        metadata: ref,
      });
    }
  }

  // One project-level row prevents a historical session backlog from inflating
  // Needs You. The expanded UI owns the individual branch/ref presentation.
  for (const [project, inspection] of Object.entries(sessionBranchesByProject || {})) {
    const branches = Array.isArray(inspection?.branches) ? inspection.branches : [];
    if (!branches.length) continue;
    const stranded = branches.filter(branch => !branch.safeToDelete);
    const oldest = (stranded[0] || branches[0])?.lastCommitDate || null;
    const safeCount = branches.length - stranded.length;
    const strandedLabel = `${stranded.length} stranded session branch${stranded.length === 1 ? '' : 'es'}`;
    const oldestDate = oldest ? new Date(oldest) : null;
    const oldestLabel = oldestDate && Number.isFinite(oldestDate.getTime())
      ? oldestDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
      : null;
    entries.set(`session-branch-backlog:${project}`, {
      key: `session-branch-backlog:${project}`,
      policyKey: 'session-branch-backlog',
      kind: 'session_branch_backlog',
      project,
      queueRowId: null,
      promptNumber: null,
      title: `${project}: ${strandedLabel}${oldestLabel ? `, oldest ${oldestLabel}` : ''}${safeCount ? `, ${safeCount} safe to delete` : ''}`,
      reason: `${branches.length} inactive session branch/ref${branches.length === 1 ? '' : 's'} are preserved for review. This surface is read-only: nothing is merged, deleted, pushed, or counted toward a verdict.`,
      actions: [],
      createdAt: oldest,
      conditionId: 'session-branch-backlog',
      metadata: {
        canonicalBranch: inspection?.canonicalBranch || null,
        branches,
        strandedCount: stranded.length,
        safeToDeleteCount: safeCount,
      },
    });
  }

  for (const drift of Array.isArray(canonicalWorktreeDrifts) ? canonicalWorktreeDrifts : []) {
    const files = Number(drift?.files || 0);
    if (!Number.isInteger(files) || files <= 0) continue;
    const project = drift.project || null;
    const projectRoot = String(drift.projectRoot || '').trim();
    const key = `canonical-worktree-drift:${project || projectRoot}`;
    entries.set(key, {
      key,
      policyKey: 'canonical-worktree-drift',
      kind: 'canonical_worktree_drift',
      project,
      queueRowId: null,
      promptNumber: null,
      title: `Canonical worktree differs from HEAD (${files} file${files === 1 ? '' : 's'})`,
      reason: 'Orbit preserved these paths because their working content does not match the committed tree. Review the drift before reconciling it.',
      actions: [{ type: 'ask-apollo', conditionId: 'canonical-worktree-drift' }],
      createdAt: null,
      conditionId: 'canonical-worktree-drift',
      metadata: {
        files,
        head: drift.head || null,
        paths: Array.isArray(drift.paths) ? [...drift.paths] : [],
        projectRoot: projectRoot || null,
      },
    });
  }

  for (const snapshot of Array.isArray(workspaceLifecycles) ? workspaceLifecycles : []) {
    const project = snapshot?.project || null;
    const projectRoot = snapshot?.registeredPath || null;
    if (!project && !projectRoot) continue;
    const hasUniqueCommits = snapshot.relationship === 'ahead' || snapshot.relationship === 'diverged'
      || (Array.isArray(snapshot.uniqueWorkspaceCommits) && snapshot.uniqueWorkspaceCommits.length > 0);
    const hasDirt = Array.isArray(snapshot.dirtyPaths) && snapshot.dirtyPaths.length > 0;
    const hasLocalWork = hasUniqueCommits || hasDirt;
    const key = `workspace-lifecycle:${project || projectRoot}`;
    entries.set(key, {
      key,
      policyKey: 'workspace-lifecycle',
      kind: 'workspace_lifecycle',
      project,
      queueRowId: null,
      promptNumber: null,
      title: hasUniqueCommits
        ? "Local edits haven't been published"
        : hasDirt ? 'Your local edits were left untouched' : 'Project workspace',
      reason: hasUniqueCommits
        ? "This workspace has commits that aren't on the project's main branch."
        : hasDirt
          ? "Orbit updated the project's main branch without changing this workspace."
          : "This folder is for local edits. Orbit publishes finished runs to the project's main branch separately.",
      actions: hasLocalWork ? [{ type: 'ask-apollo', conditionId: 'workspace-lifecycle-review' }] : [],
      createdAt: snapshot.lastReconciledAt || null,
      conditionId: 'workspace-lifecycle',
      metadata: snapshot,
    });
  }

  for (const quarantine of Array.isArray(provisioningQuarantines) ? provisioningQuarantines : []) {
    const project = quarantine?.project || null;
    const detail = String(quarantine?.detail || '').trim();
    if (!project || !detail) continue;
    const key = `provisioning-quarantine:${project}`;
    entries.set(key, {
      key,
      policyKey: 'provisioning-quarantine',
      kind: 'provisioning_quarantine',
      project,
      queueRowId: quarantine.queueRowId || null,
      promptNumber: null,
      title: 'Dependency-pool provisioning is quarantined',
      reason: detail,
      actions: [{ type: 'ask-apollo', conditionId: 'provisioning-quarantine-escalated' }],
      createdAt: quarantine.escalatedAt || quarantine.firstOccurrenceAt || null,
      conditionId: 'provisioning-quarantine-escalated',
      metadata: {
        consecutiveFailures: Number(quarantine.consecutiveFailures || 0),
        firstOccurrenceAt: quarantine.firstOccurrenceAt || null,
        lastOccurrenceAt: quarantine.lastOccurrenceAt || null,
        escalatedAt: quarantine.escalatedAt || null,
        escalationDetail: quarantine.escalationDetail || null,
      },
    });
  }

  for (const alert of Array.isArray(persistentServiceWorktreeAlerts) ? persistentServiceWorktreeAlerts : []) {
    const project = alert?.project || null;
    const detail = String(alert?.detail || '').trim();
    const service = String(alert?.service || alert?.metadata?.service || 'unknown');
    const cwd = String(alert?.cwd || alert?.metadata?.cwd || '');
    const worktreePath = String(alert?.worktreePath || alert?.metadata?.worktreePath || '');
    if (!project || !detail || !cwd || !worktreePath) continue;
    const queueRowId = Number.isInteger(Number(alert.queueRowId)) ? Number(alert.queueRowId) : null;
    const key = `persistent-service-worktree:${project}:${queueRowId || 'unknown'}:${service}:${cwd}`;
    entries.set(key, {
      key,
      policyKey: 'persistent-service-worktree',
      kind: 'persistent_service_worktree',
      project,
      queueRowId,
      promptNumber: null,
      title: `Persistent service "${service}" is rooted in a run worktree`,
      reason: detail,
      actions: [{ type: 'ask-apollo', conditionId: 'persistent-service-rooted-in-worktree' }],
      createdAt: alert.createdAt || null,
      conditionId: 'persistent-service-rooted-in-worktree',
      metadata: {
        ...(alert.metadata || {}),
        manager: alert.manager || alert.metadata?.manager || null,
        service,
        cwd,
        execPath: alert.execPath || alert.metadata?.execPath || null,
        worktreePath,
      },
    });
  }

  for (const escalation of Array.isArray(slotOwnershipEscalations) ? slotOwnershipEscalations : []) {
    const project = escalation?.project || null;
    const detail = String(escalation?.detail || '').trim();
    if (!project || !detail) continue;
    const queueRowId = Number.isInteger(Number(escalation.queueRowId)) ? Number(escalation.queueRowId) : null;
    const slotId = Number.isInteger(Number(escalation.slotId)) ? Number(escalation.slotId) : null;
    const key = `slot-ownership:${project}:${slotId ?? 'missing'}:${queueRowId ?? 'ownerless'}:${escalation.divergenceClass}`;
    const hardPoolFailure = escalation.divergenceClass === 'full-pool-zero-live-owners';
    entries.set(key, {
      key,
      policyKey: hardPoolFailure ? 'dependency-pool-zero-live-owners' : 'slot-ownership-invariant',
      kind: 'slot_ownership_invariant',
      project,
      queueRowId,
      promptNumber: null,
      title: hardPoolFailure
        ? `Dependency-pool slot ${slotId ?? 'missing'} is held with no live owner`
        : `Dependency-pool slot ${slotId ?? 'missing'} needs ownership repair`,
      reason: `${detail} Owner: ${escalation.namedOwner}. Action: ${escalation.action}`,
      actions: [
        ...(hardPoolFailure && slotId != null && queueRowId != null
          ? [{ type: 'release-slot', slotId, queueRowId }]
          : []),
        { type: 'ask-apollo', conditionId: hardPoolFailure ? 'dependency-pool-zero-live-owners' : 'slot-ownership-invariant' },
      ],
      createdAt: escalation.createdAt || null,
      conditionId: 'slot-ownership-invariant',
      metadata: {
        slotId,
        divergenceClass: escalation.divergenceClass,
        namedOwner: escalation.namedOwner,
        action: escalation.action,
        retryAfter: escalation.retryAfter,
        lastObservedAt: escalation.lastObservedAt || null,
      },
    });
  }

  for (const finding of Array.isArray(verdictIntegrityFindings) ? verdictIntegrityFindings : []) {
    const project = finding?.project || null;
    const promptNumber = finding?.promptNumber || null;
    const queueRowId = finding?.queueRowId || null;
    const reason = String(finding?.reason || '').trim();
    if (!project || !reason) continue;
    const key = `verdict-integrity:${finding.kind || 'unresolved'}:${project}:${queueRowId || promptNumber || 'unknown'}`;
    entries.set(key, {
      key,
      policyKey: 'verdict-integrity-unresolved',
      kind: 'verdict_integrity_unresolved',
      project,
      queueRowId,
      promptNumber,
      title: 'Verdict integrity needs review',
      reason,
      actions: [{ type: 'ask-apollo', conditionId: 'verdict-integrity-unresolved' }],
      createdAt: null,
      conditionId: 'verdict-integrity-unresolved',
      metadata: { ...finding },
    });
  }

  // #8479 — an agent review that found problems or failed waits for the user
  // on its Work card. Green adds nothing. The item lasts until the card is
  // accepted or sent back (source state, never a dismissal).
  for (const review of Array.isArray(agentReviewItems) ? agentReviewItems : []) {
    const project = review?.project || null;
    const queueRowId = Number(review?.queue_row_id ?? review?.queueRowId);
    if (!project || !Number.isSafeInteger(queueRowId) || !['findings', 'failed'].includes(review?.status)) continue;
    const promptNumber = review.prompt_number ?? review.promptNumber ?? null;
    const label = promptNumber ? `#${promptNumber}` : `q${queueRowId}`;
    const key = `agent-review:${project}:${queueRowId}`;
    const findings = String(review.findings || '').trim();
    entries.set(key, {
      key,
      policyKey: 'agent-review',
      kind: 'agent_review',
      project,
      queueRowId,
      promptNumber,
      title: review.status === 'findings' ? `Review found problems in ${label}` : `Review failed for ${label}`,
      reason: review.status === 'findings'
        ? `The agent review of ${label} found problems${findings ? `: ${findings.split('\n').find(line => line.trim())?.trim().slice(0, 240) || ''}` : '.'}`
        : String(review.reason || 'The agent review could not finish.'),
      userDecision: review.status === 'findings'
        ? 'Open the card to read the findings, then accept the work or send it back with them.'
        : 'Open the card to see why the review failed, then accept the work or send it back.',
      actions: [{ type: 'open-work-card', project, cardKey: review.cardKey || review.card_key || null, queueRowId }],
      createdAt: review.finished_at || review.updated_at || review.created_at || null,
      conditionId: 'agent-review',
      metadata: { reviewId: review.id ?? null, status: review.status, cardKey: review.cardKey || review.card_key || null },
    });
  }

  for (const finding of Array.isArray(failedShipAuditFindings) ? failedShipAuditFindings : []) {
    const project = finding?.project || null;
    const queueRowId = finding?.queueRowId || null;
    const reason = String(finding?.reason || '').trim();
    if (!project || !queueRowId || !reason) continue;
    const key = `failed-ship-audit:${project}:${queueRowId}`;
    entries.set(key, {
      key,
      policyKey: 'failed-ship-audit',
      kind: 'failed_ship_audit_integrated',
      project,
      queueRowId,
      promptNumber: finding?.promptNumber || null,
      title: 'Failed row has integrated work',
      reason,
      actions: [{ type: 'ask-apollo', conditionId: 'failed-ship-audit' }],
      createdAt: finding?.flaggedAt || null,
      conditionId: 'failed-ship-audit',
      metadata: { ...finding },
    });
  }

  for (const warning of Array.isArray(operatorWarnings) ? operatorWarnings : []) {
    if (!warning?.key) continue;
    const warningActions = Array.isArray(warning.actions) ? warning.actions : [];
    entries.set(warning.key, {
      ...warning,
      policyKey: warning.policyKey || 'security-warning',
      conditionId: warning.conditionId || String(warning.policyKey || 'security-warning').replaceAll('_', '-'),
      actions: warning.policyKey === 'workspace-sync-degradation'
        ? [
            { type: 'retry-workspace-sync', project: warning.project || 'orbit', primary: true },
            ...warningActions.filter(action => action?.type !== 'retry-workspace-sync'),
          ]
        : warningActions,
    });
  }

  // Attach downstream impact to the root decision. A dependent row remains in
  // System activity, but never becomes another primary decision.
  const rowById = new Map(allRows.map(row => [Number(row.id), row]));
  const directDependents = new Map();
  for (const row of allRows) {
    for (const dependency of dependenciesFor(row)) {
      const parent = byPrompt.get(`${dependency.project}#${dependency.number}`);
      if (!parent) continue;
      const key = Number(parent.id);
      if (!directDependents.has(key)) directDependents.set(key, new Set());
      directDependents.get(key).add(Number(row.id));
    }
  }
  const downstreamIds = rootId => {
    const found = new Set();
    const pending = [...(directDependents.get(Number(rootId)) || [])];
    while (pending.length) {
      const id = pending.shift();
      if (found.has(id)) continue;
      found.add(id);
      pending.push(...(directDependents.get(id) || []));
    }
    return [...found].filter(id => {
      const status = String(rowById.get(id)?.status || '').toLowerCase();
      return !['completed', 'cancelled', 'failed', 'superseded'].includes(status);
    });
  };
  for (const candidate of entries.values()) {
    if (!candidate.queueRowId) continue;
    const blocked = downstreamIds(candidate.queueRowId);
    if (!blocked.length) continue;
    candidate.metadata = {
      ...(candidate.metadata || {}),
      blockedDependentCount: blocked.length,
      blockedQueueRowIds: blocked.slice(0, 50),
    };
    candidate.blockedSummary = `Blocks ${blocked.length} queued task${blocked.length === 1 ? '' : 's'}`;
  }

  // #7472 — fold week-old uncommitted-work alarms into one summary decision.
  // Their individual alarms stay visible under System activity.
  const staleDirty = [...entries.values()].filter(candidate => candidate.kind === 'autonomy_alarm'
    && candidate.conditionId === 'canonical-worktree-dirty'
    && !isOrbitCanaryProject(candidate.project)
    && timestampMs(candidate.createdAt) != null
    && Number(now) - timestampMs(candidate.createdAt) > STALE_UNCOMMITTED_WORK_MS);
  if (staleDirty.length > 0) {
    const projects = [...new Set(staleDirty.map(candidate => String(candidate.project || 'unknown')))].sort();
    const oldest = staleDirty.map(candidate => candidate.createdAt).sort()[0];
    entries.set('stale-uncommitted-work', {
      key: 'stale-uncommitted-work',
      policyKey: 'stale-uncommitted-work',
      kind: 'autonomy_alarm',
      project: null,
      queueRowId: null,
      promptNumber: null,
      title: `${projects.length} project${projects.length === 1 ? ' has' : 's have'} uncommitted work older than a week`,
      reason: `These checkouts have edits nobody has committed for over a week: ${projects.join(', ')}. Nothing is lost, but Orbit cannot auto-advance them. Commit, stash, or discard when convenient; each project's detail is under System activity.`,
      actions: [{ type: 'ask-apollo', conditionId: 'stale-uncommitted-work' }],
      createdAt: oldest,
      conditionId: 'stale-uncommitted-work',
      metadata: { projects, incidentIds: staleDirty.map(candidate => candidate.incidentId).filter(Boolean) },
    });
  }

  const needsYou = [];
  const reference = [];
  const dismissed = [];
  const admittedDecisions = new Map();
  // Legacy dismissal records are history only. They must never suppress a
  // currently unresolved decision; source-state reconciliation owns removal.
  void dismissals;
  for (const rawCandidate of entries.values()) {
    const explicitConditionId = String(rawCandidate.conditionId || '').trim();
    const inferredConditionId = classifiedConditionId(rawCandidate);
    const candidate = explicitConditionId ? { ...rawCandidate, conditionId: explicitConditionId } : {
      ...rawCandidate,
      conditionId: inferredConditionId,
      metadata: {
        ...(rawCandidate.metadata || {}),
        classificationDiagnostic: `conditionId inferred from producer policy '${rawCandidate.policyKey || 'missing'}'`,
      },
    };
    const admission = evaluateNeedsYouAdmission(candidate, { lastSelfHealSweepAt, now });
    const identity = needsYouDismissalIdentity(candidate);
    const primaryAction = resolvingActions(candidate)[0] || null;
    const projected = {
      ...candidate,
      admission,
      admissionPolicyKey: identity.policyKey,
      whatHappened: candidate.whatHappened || candidate.reason,
      whatOrbitIsDoing: admission.classification === NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY
        ? 'Orbit scheduled a bounded same-row retry.'
        : admission.admitted ? 'Orbit paused safely at this decision.' : 'Orbit retained this in System activity.',
      workSafe: 'Orbit has not cloned or double-launched this queue row.',
      userDecision: admission.admitted ? (candidate.userDecision || 'Choose the primary action to continue.') : null,
      primaryAction,
      technicalDetails: {
        conditionId: candidate.conditionId,
        metadata: candidate.metadata || {},
      },
    };
    delete projected.policyKey;
    const decisionKey = candidate.policyKey === 'queue:integrated_publication_failed'
      ? `queue:integrated-publication:${candidate.project || ''}`
      : candidate.queueRowId
      ? `queue:${candidate.project || ''}:${candidate.queueRowId}`
      : `${identity.policyKey}:${candidate.project || ''}:${candidate.conditionId || candidate.title || ''}`;
    if (admission.admitted && admittedDecisions.has(decisionKey)) {
      const root = admittedDecisions.get(decisionKey);
      root.groupedObservationCount = Number(root.groupedObservationCount || 1) + 1;
      projected.admission = {
        ...admission,
        admitted: false,
        classification: NEEDS_YOU_CLASSIFICATIONS.DUPLICATE_DOWNSTREAM,
        reason: `Grouped under ${root.title || root.key}; this observation does not create another decision.`,
      };
      reference.push({ ...projected, referenceReason: projected.admission.reason, actions: [] });
      continue;
    }
    if (admission.admitted) {
      // Unresolved decisions are reconciled from source state and cannot be
      // hidden with Dismiss. Dismissals remain only as historical compatibility
      // records for previously admitted versions of the condition.
      admittedDecisions.set(decisionKey, projected);
      needsYou.push(projected);
    }
    else reference.push({
      ...projected,
      referenceReason: admission.reason,
      actions: admission.surface === 'pipeline'
        || ['salvage_ref', 'canonical_worktree_drift', 'workspace_lifecycle'].includes(candidate.kind)
        ? projected.actions
        : [],
    });
  }
  const sortedNeedsYou = sortEntries(needsYou);
  const sortedReference = sortEntries(reference);
  const oldestActionableMs = sortedNeedsYou
    .map(item => timestampMs(item.createdAt))
    .filter(value => value != null)
    .sort((left, right) => left - right)[0] ?? null;
  const retryRows = allRows.filter(row => Number(rowMetadataOf(row).launchRetry?.attempt || 0) > 0);
  const retryOutcomeCounts = { scheduled: 0, paused: 0, launched: 0, other: 0 };
  for (const row of retryRows) {
    const status = effectiveQueueLifecycleStatus(row);
    const retryState = String(rowMetadataOf(row).launchRetry?.state || '').toLowerCase();
    if (retryState === 'scheduled' && ['pending', 'queued', 'retrying'].includes(status)) retryOutcomeCounts.scheduled += 1;
    else if (retryState === 'paused_launch_failed' || status === 'launch_failed') retryOutcomeCounts.paused += 1;
    else if (['launching', 'running', 'finalizing', 'completed'].includes(status)) retryOutcomeCounts.launched += 1;
    else retryOutcomeCounts.other += 1;
  }
  const metrics = {
    primaryActionableCount: sortedNeedsYou.length,
    suppressedTransientInformationalCount: sortedReference.filter(item => [
      NEEDS_YOU_CLASSIFICATIONS.RECOVERING_AUTOMATICALLY,
      NEEDS_YOU_CLASSIFICATIONS.INFORMATIONAL,
      NEEDS_YOU_CLASSIFICATIONS.RESOLVED_STALE,
    ].includes(item.admission?.classification)).length,
    duplicateDownstreamCollapses: sortedReference.filter(item => item.admission?.classification === NEEDS_YOU_CLASSIFICATIONS.DUPLICATE_DOWNSTREAM).length,
    oldestActionableAgeMs: oldestActionableMs == null ? null : Math.max(0, Date.now() - oldestActionableMs),
    selfResolvedWithoutUserAction: sortedReference.filter(item => item.admission?.classification === NEEDS_YOU_CLASSIFICATIONS.RESOLVED_STALE).length,
    preRegistrationRetryAttempts: allRows.reduce((sum, row) => sum + Number(rowMetadataOf(row).launchRetry?.attempt || 0), 0),
    preRegistrationRetryOutcomes: retryOutcomeCounts,
  };
  return { needsYou: sortedNeedsYou, reference: sortedReference, dismissed: sortEntries(dismissed), metrics };
}

// Historical, fully-synchronous entry point. Every existing caller
// (routes/agent.js, routes/queue.js, buildNeedsYouEntries below) keeps this
// exact signature and drains the generator in one pass, so behavior and
// output are unchanged.
export function buildNeedsYouInventory(options) {
  const gen = buildNeedsYouInventoryGen(options);
  let step = gen.next();
  while (!step.done) step = gen.next();
  return step.value;
}

// Async variant used only by the server route (src/server.js
// _serveNeedsYouInventory), which can afford to give the event loop a turn
// between row chunks. Produces byte-identical output to
// buildNeedsYouInventory for the same input.
export async function buildNeedsYouInventoryAsync(options) {
  const gen = buildNeedsYouInventoryGen(options);
  let step = gen.next();
  while (!step.done) {
    await new Promise(resolve => setImmediate(resolve));
    step = gen.next();
  }
  return step.value;
}

export function buildNeedsYouEntries(input) {
  return buildNeedsYouInventory(input).needsYou;
}

export function needsYouCount(input) {
  return buildNeedsYouEntries(input).length;
}
