// #6117 — explicit proof that every recoverable persisted state has either a
// human action or a named sweep/worker that advances it without raw SQLite.
import { agentReportedSettlementVerdict } from './push-reconciliation.js';

export const OPERATOR_STATE_COVERAGE = Object.freeze({
  row: Object.freeze({
    pending_confirmation: 'Confirm standard/coordinator or cancel; pending-confirmation timeout sweep',
    pending_review: 'Review/approve/reject in Queue',
    pending_approval: 'Approve, edit, reprioritize, or cancel in Queue',
    pending: 'Runner dequeue; reprioritize, edit, dependency actions, or cancel',
    queued: 'Runner dequeue; reprioritize or cancel',
    retrying: 'Launch retry sweep; cancel',
    failed_retrying: 'Launch retry sweep; cancel',
    launching: 'Launch-lease recovery; Reset stranded after structural proof',
    running: 'Live owner/finalizer; Reset stranded after structural proof',
    awaiting_input: 'Reply/cancel; proven-dead awaiting-input sweep',
    stalled: 'Retry, Reset stranded, or mark superseded',
    waiting: 'Dependency release sweep; repoint/remove dependency or pre-approve',
    suspended: 'Resume/retry or cancel',
    coordinating: 'Coordinator lifecycle/recovery sweep; Reset stranded when structurally empty',
    finalizing: 'Settlement deadline/recovery spine; Reset stranded when structurally empty',
    finalizing_blocked: 'Retry integration, view conflict, or abandon with typed confirmation',
    integrated_not_published: 'Terminal integration verdict; durable publication worker retries the push',
    cancel_requested: 'Process-exit cancellation settlement and cleanup replay',
    cancelled_with_parent: 'Parent cancellation cleanup sweep',
    orphaned_after_parent_cancel: 'Coordinator cleanup/salvage disposition',
    orphaned_discarded: 'Coordinator cleanup sweep',
    cleanup_required: 'Coordinator cleanup/salvage disposition',
    staged: 'Edit/approve/cancel staged prompt',
    'staged-approved': 'Runner dequeue or cancel',
    paused: 'Resume or cancel',
    partial: 'Re-verify & settle, Retry, or mark superseded by a verified prompt',
    evidence_incomplete: 'Re-verify & settle, Retry, or mark superseded by a verified prompt',
    stuck: 'Retry, Reset stranded, or mark superseded',
    needs_input: 'Reply, retry, cancel, or mark superseded',
    failed_to_cancel: 'Force-cancel/cleanup retry',
    detachment_failed: 'Cleanup retry with preserved branch/worktree evidence',
    timeout: 'Retry or mark superseded',
  }),
  slot: Object.freeze({
    provisioning: 'Dependency-pool provision worker advances or records unavailable',
    preparing: 'Dependency-pool provision worker advances or records unavailable',
    native_verifying: 'Native verification worker advances or records unavailable',
    native_verified: 'Provision worker publishes available',
    available: 'Claimed by runner when work is eligible',
    owned: 'Owner return/settlement sweep or Release slot with typed confirmation',
    'cleanup-pending': 'Cleanup sweep or Release slot with typed confirmation',
    rebuilding: 'Scheduled pool rebuild advances to available/unavailable',
    unavailable: 'Explicit dependency-pool provision/rebuild action',
  }),
  transaction: Object.freeze({
    planned: 'Integration worker/recovery sweep or Retire transaction with typed confirmation',
    applying: 'Integration worker/recovery sweep or Retire transaction with typed confirmation',
    master_updated: 'Interrupted-integration recovery advances row projection',
    row_recorded: 'Interrupted-integration recovery advances branch cleanup',
    branch_cleaned: 'Publication retry/settlement janitor advances transaction',
    pushed: 'Settlement janitor marks complete',
    complete: 'Terminal transaction state',
    failed: 'Terminal transaction state; run branch remains preserved',
  }),
});

const available = state => Object.freeze({
  action: state === 'cleanup-pending'
    ? 'release-ownerless-slot'
    : (state === 'owned' ? 'release-owned-slot' : 'operator-provision-slot'),
  to: 'available',
  endpoint: state === 'cleanup-pending' || state === 'owned'
    ? '/api/projects/:slug/pool-slots/:slotId/release'
    : '/api/worktree-isolation/pool/provision',
  typedConfirmation: state === 'cleanup-pending' || state === 'owned',
  supportsOwnerless: state === 'cleanup-pending',
});

export const SLOT_STATE_EXIT_TRANSITIONS = Object.freeze(Object.fromEntries([
  'provisioning', 'preparing', 'native_verifying', 'native_verified', 'owned',
  'cleanup-pending', 'rebuilding', 'unavailable',
].map(state => [state, Object.freeze([available(state)])])));

export function auditSlotStateExits({ states = [], transitions = SLOT_STATE_EXIT_TRANSITIONS } = {}) {
  const entries = [];
  const gaps = [];
  for (const state of [...new Set(states.map(value => String(value).trim()).filter(Boolean))].sort()) {
    if (state === 'available') {
      entries.push({ state, terminal: true, path: [] });
      continue;
    }
    const edges = transitions[state] || [];
    const edge = edges.find(candidate => candidate?.action && candidate?.endpoint && candidate?.to === 'available'
      && (state !== 'cleanup-pending'
        || (candidate.supportsOwnerless === true && candidate.typedConfirmation === true)));
    const entry = { state, terminal: false, path: edge ? [edge] : null };
    entries.push(entry);
    if (!edge) gaps.push(entry);
  }
  const message = gaps.length
    ? `Pool slot states without a reachable operator exit to available: ${gaps.map(gap => gap.state).join(', ')}`
    : null;
  return { ok: gaps.length === 0, entries, gaps, message };
}

// A lifecycle exit is a graph edge, not documentation.  Terminal rows have a
// zero-length path; every non-terminal row must reach one through at least one
// non-destructive operator action.  `reset-stranded` is recorded so callers can
// still offer it where appropriate, but it is deliberately excluded by the
// gate: resetting already-integrated work to pending is not an exit.
export const TERMINAL_ROW_LIFECYCLE_STATES = Object.freeze([
  'completed', 'integrated_not_published', 'partial', 'failed',
  'evidence_incomplete', 'evidence_conflict', 'failed_setup', 'launch_failed',
  'guard_dead', 'cancelled', 'superseded', 'replaced', 'cleared_error',
  'timeout', 'failed_to_cancel', 'detachment_failed', 'orphaned',
  'canceled-by-parent', 'cancelled_with_parent', 'orphaned_discarded',
]);

const cancel = Object.freeze({ action: 'cancel', to: 'cancelled', destructive: false });
const supersede = Object.freeze({ action: 'resolve-superseded', to: 'superseded', destructive: false });
const cancelLive = Object.freeze({ action: 'request-cancel', to: 'cancel_requested', destructive: false });
const forceCancel = Object.freeze({ action: 'finish-cancel', to: 'cancelled', destructive: false });

export const ROW_LIFECYCLE_EXIT_TRANSITIONS = Object.freeze({
  pending_confirmation: [cancel], pending_review: [cancel], pending_approval: [cancel],
  pending: [cancel], queued: [cancel], retrying: [cancel], failed_retrying: [cancel],
  launching: [cancelLive], running: [cancelLive], awaiting_input: [cancelLive],
  needs_input: [cancelLive], cancel_requested: [forceCancel],
  stuck: [supersede], stalled: [supersede], waiting: [cancel], suspended: [cancel],
  coordinating: [cancelLive],
  finalizing: [{ action: 'resolve-reported', to: 'partial', destructive: false }],
  finalizing_blocked: [
    { action: 'retry-integration', to: 'partial', destructive: false },
    { action: 'resolve-reported', to: 'partial', destructive: false },
    { action: 'abandon-integration', to: 'partial', destructive: false },
    { action: 'reset-stranded', to: 'pending', destructive: true },
  ],
  orphaned_after_parent_cancel: [supersede], cleanup_required: [supersede],
  staged: [cancel], 'staged-approved': [cancel], paused: [cancel],
});

export function auditNonDestructiveLifecycleExits({
  states = [],
  transitions = ROW_LIFECYCLE_EXIT_TRANSITIONS,
  terminalStates = TERMINAL_ROW_LIFECYCLE_STATES,
} = {}) {
  const terminals = new Set(terminalStates.map(state => String(state).trim().toLowerCase()));
  const vocabulary = [...new Set(states.map(state => String(state).trim().toLowerCase()).filter(Boolean))].sort();
  const entries = [];
  const gaps = [];
  for (const state of vocabulary) {
    if (terminals.has(state)) {
      entries.push({ state, terminal: true, path: [] });
      continue;
    }
    const queue = [{ state, path: [] }];
    const visited = new Set([state]);
    let path = null;
    while (queue.length && path == null) {
      const current = queue.shift();
      for (const edge of transitions[current.state] || []) {
        if (!edge || edge.destructive === true || !edge.action || !edge.to) continue;
        const nextState = String(edge.to).trim().toLowerCase();
        const nextPath = [...current.path, { action: edge.action, from: current.state, to: nextState }];
        if (terminals.has(nextState)) {
          path = nextPath;
          break;
        }
        if (!visited.has(nextState)) {
          visited.add(nextState);
          queue.push({ state: nextState, path: nextPath });
        }
      }
    }
    const entry = { state, terminal: false, path };
    entries.push(entry);
    if (!path) gaps.push(entry);
  }
  const message = gaps.length
    ? `Lifecycle states without a non-destructive terminal exit: ${gaps.map(gap => gap.state).join(', ')}`
    : null;
  return { ok: gaps.length === 0, entries, gaps, message };
}

export function auditOperatorStateCoverage({ rowStates = [], slotStates = [], transactionStates = [] } = {}) {
  const groups = { row: rowStates, slot: slotStates, transaction: transactionStates };
  const entries = [];
  const gaps = [];
  for (const [entity, states] of Object.entries(groups)) {
    for (const state of [...new Set(states.map(value => String(value).trim()).filter(Boolean))].sort()) {
      const resolution = OPERATOR_STATE_COVERAGE[entity]?.[state] || null;
      const entry = { entity, state, resolution };
      entries.push(entry);
      if (!resolution) gaps.push(entry);
    }
  }
  return { ok: gaps.length === 0, entries, gaps };
}

const QUEUE_RECOVERY_ENDPOINTS = Object.freeze({
  integrate: '/api/queue/:id/integrate',
  'retry-integration': '/api/queue/:id/retry-integration',
  'reverify-settle': '/api/queue/:id/reverify-settle',
  'reset-stranded': '/api/queue/:id/reset-stranded',
  'resolve-shipped': '/api/queue/:id/resolve-shipped',
});

// Refusals may only move forward in this order.  This makes the recovery graph
// acyclic by construction: reverify may name retry-integration, but retry can
// never send the operator back to reverify (or to itself).
const QUEUE_RECOVERY_ORDER = Object.freeze([
  'reverify-settle', 'integrate', 'retry-integration', 'resolve-shipped',
]);

function hash(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(normalized) ? normalized : null;
}

export function applicableQueueRecoveryActions(row, {
  blockedIntegration = false,
  hasVerifiedOwnership = false,
  hasRunBranch = false,
  noWorkResetSafe = false,
} = {}) {
  const status = String(row?.status || '').trim().toLowerCase();
  const reportedCommit = hash(row?.reported_commit_hash);
  const verifiedCommit = hash(row?.commit_verified_hash);
  const runCommit = hash(row?.run_commit_hash);
  const actions = [];
  if (blockedIntegration || status === 'finalizing_blocked') actions.push('retry-integration');
  if (verifiedCommit && (status === 'evidence_incomplete' || status === 'partial')) actions.push('reverify-settle');
  if (verifiedCommit
      && reportedCommit === verifiedCommit
      && (runCommit === verifiedCommit || hasRunBranch)
      && (hasVerifiedOwnership || hasRunBranch)
      && !row?.integrated_commit_hash) {
    actions.push('integrate');
  }
  if (noWorkResetSafe && !verifiedCommit && !reportedCommit && !runCommit) actions.push('reset-stranded');
  // Manual resolution is the explicit escalation door for evidence that is
  // real but cannot satisfy an automatic Git predicate (for example a hash
  // disagreement). It never counts as automatic settlement.
  if (verifiedCommit && !actions.length) actions.push('resolve-shipped');
  return [...new Set(actions)];
}

export function queueRecoveryRefusal({ route, row, context = {}, reason }) {
  const routeRank = QUEUE_RECOVERY_ORDER.indexOf(route);
  const alternatives = applicableQueueRecoveryActions(row, context).filter(action => {
    if (action === route || action === 'reset-stranded') return false;
    const actionRank = QUEUE_RECOVERY_ORDER.indexOf(action);
    return routeRank < 0 || (actionRank >= 0 && actionRank > routeRank);
  });
  if (alternatives.length) {
    const nextAction = alternatives[0];
    return {
      error: `${reason} Use ${QUEUE_RECOVERY_ENDPOINTS[nextAction]} next.`,
      nextAction,
      nextEndpoint: QUEUE_RECOVERY_ENDPOINTS[nextAction],
      applicableActions: alternatives,
      operatorEscalation: false,
    };
  }
  return {
    error: `${reason} No recovery action currently applies; operator escalation is required.`,
    nextAction: null,
    nextEndpoint: null,
    applicableActions: [],
    operatorEscalation: true,
  };
}

export function integratedRecoverySettlement(row, outcome, integrationCommit = null, {
  publicationConfirmed = true,
} = {}) {
  const state = String(outcome?.state || '').trim().toLowerCase();
  if (!['integrated', 'already-done'].includes(state)) return null;
  const persistedVerdicts = [row?.report_status, row?.verdict, row?.status]
    .map(value => String(value || '').trim().toLowerCase());
  const reportVerdict = agentReportedSettlementVerdict(row) || (persistedVerdicts.includes('partial')
    ? 'partial'
    : persistedVerdicts.includes('failed')
      ? 'failed'
      : 'shipped');
  const verdict = reportVerdict === 'shipped' && publicationConfirmed !== true
    ? 'integrated_not_published'
    : reportVerdict;
  const commit = hash(integrationCommit || outcome?.result?.integrationCommit || outcome?.citedCommit);
  return {
    verdict,
    terminalReason: {
      state: verdict === 'shipped'
        ? 'SHIPPED'
        : verdict === 'failed'
          ? 'FAILED'
          : verdict === 'integrated_not_published'
            ? 'INTEGRATED_NOT_PUBLISHED'
            : 'COMMITTED_NEEDS_REPAIR',
      headline: verdict === 'partial'
        ? `Partial — integrated canonical work${commit ? ` · ${commit.slice(0, 8)}` : ''}`
        : verdict === 'failed'
          ? 'Failed — integration evidence preserved'
          : verdict === 'integrated_not_published'
            ? `Integrated, publication pending${commit ? ` · ${commit.slice(0, 8)}` : ''}`
          : `Integrated${commit ? ` · ${commit.slice(0, 8)}` : ''}`,
      evidence: {
        integratedCanonical: true,
        integrationState: state,
        integrationCommit: commit,
      },
    },
  };
}
