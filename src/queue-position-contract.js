const ACTIVE_STATUS_LABELS = new Map([
  ['launching', 'Launching'],
  ['running', 'Running'],
  ['coordinating', 'Active — coordinating'],
  ['finalizing', 'Active — verifying completion'],
  ['finalizing_blocked', 'Active — completion needs attention'],
  ['awaiting_input', 'Waiting for your answer — open this prompt and reply'],
  ['needs_input', 'Waiting for your answer — open this prompt and reply'],
]);

const WAITING_STATUSES = new Set(['pending', 'queued', 'retrying']);
const ACTIVE_LAUNCH_STATE_LABELS = new Map([
  ['claimed', 'Launching'],
  ['accepted', 'Launching'],
  ['launching', 'Launching'],
  ['running', 'Running'],
  ['coordinating', 'Active — coordinating'],
]);

function normalized(value) {
  return String(value ?? '').trim().toLowerCase();
}

function metadataFor(item) {
  if (item?.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)) return item.metadata;
  if (typeof item?.metadata !== 'string') return {};
  try {
    const parsed = JSON.parse(item.metadata);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function gate(code, label, nextAction = null, state = 'blocked') {
  return Object.freeze({
    contract: 'eligible-waiting-v1',
    state,
    position: null,
    label,
    gate: Object.freeze({ code, label, nextAction }),
  });
}

function active(label, code = 'active') {
  return Object.freeze({
    contract: 'eligible-waiting-v1',
    state: 'active',
    position: null,
    label,
    gate: code === 'input' ? Object.freeze({
      code,
      label,
      nextAction: 'Open this prompt and reply to continue.',
    }) : null,
  });
}

function queueOrderMs(item) {
  const raw = item?.createdAt ?? item?.created_at ?? item?.queuedAt ?? item?.queued_at ?? item?.time;
  const ms = raw == null ? NaN : new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function queueRowId(item) {
  const value = Number(item?.queueRowId ?? item?.queue_row_id ?? item?.id ?? 0);
  return Number.isFinite(value) ? value : 0;
}

function waitingGate(item, nowMs) {
  const status = normalized(item?.status);
  const launchState = normalized(item?.launchState ?? item?.launch_state);
  const metadata = metadataFor(item);
  const preLaunchHold = metadata.preLaunchHold && typeof metadata.preLaunchHold === 'object'
    ? metadata.preLaunchHold
    : null;
  const prelaunchDeferral = metadata.prelaunchDeferral && typeof metadata.prelaunchDeferral === 'object'
    ? metadata.prelaunchDeferral
    : null;

  if (ACTIVE_LAUNCH_STATE_LABELS.has(launchState)) return active(ACTIVE_LAUNCH_STATE_LABELS.get(launchState));
  if (ACTIVE_STATUS_LABELS.has(status)) {
    const input = status === 'awaiting_input' || status === 'needs_input';
    return active(ACTIVE_STATUS_LABELS.get(status), input ? 'input' : 'active');
  }
  if (status === 'pending_confirmation') {
    return gate('confirmation', 'Confirmation needed — confirm the prompt intent to continue', 'Confirm the prompt intent.');
  }
  if (status === 'pending_review') {
    return gate('review', 'Review needed — review, reconcile, or skip before approval', 'Finish or skip the review.');
  }
  if (status === 'pending_approval' || status === 'staged' || status === 'staged-approved') {
    return gate('approval', 'Approval needed — review and approve this prompt', 'Approve the prompt.');
  }
  if (status === 'waiting') {
    const waitingCopy = String(item?.waitingMainCopy || prelaunchDeferral?.message || item?.error || '').trim();
    const dependencyLabel = waitingCopy || (item?.dependsOn
      ? `Waiting for ${String(item.dependsOn).replace(/^depends_on\s*:\s*/i, '')} to finish`
      : 'Waiting for a dependency or queue blocker to clear');
    return gate('dependency', dependencyLabel, 'Wait for the dependency to finish, or edit the dependency.');
  }
  if (status === 'paused' || status === 'suspended') {
    return gate('pause', 'Queue paused — resume this project to continue', 'Resume the project queue.');
  }
  if (preLaunchHold) {
    const reason = normalized(preLaunchHold.reason);
    if (reason === 'pre_pull_failed') {
      return gate('pause_recovery', 'Project check blocked — commit or ignore the files, then re-scan', 'Resolve the listed files and re-scan.');
    }
    if (reason === 'parallel_overlap' || reason === 'parallel_unknown_shared_tree') {
      return gate('parallel_hold', 'Waiting — another running prompt is editing the same files', 'Wait for the active prompt to finish.');
    }
    if (reason === 'hard_lock') {
      return gate('pause_recovery', 'Waiting for an Orbit lock to clear', 'Retry after the lock clears.');
    }
    return gate('prelaunch_hold', String(preLaunchHold.message || 'Waiting for the project launch check to finish'), 'Wait for Orbit to finish the launch check.');
  }
  if (prelaunchDeferral && normalized(prelaunchDeferral.state) === 'waiting') {
    return gate('dependency', String(prelaunchDeferral.message || 'Waiting for a dependency or overlapping prompt to finish'), 'Wait for the blocker to clear.');
  }

  const eligibility = item?.dispatchEligibility;
  if (eligibility === null) {
    return gate('eligibility_unknown', 'Checking launch eligibility — Orbit is verifying this prompt before launch', 'Wait for the eligibility check to finish.');
  }
  if (eligibility && eligibility.eligible === false) {
    const reason = normalized(eligibility.reason);
    if (reason.startsWith('approval_receipt_')) {
      return gate('approval', 'Approval needed — review and approve this prompt', 'Approve the prompt.');
    }
    return gate(reason || 'dispatch_gate', 'Waiting for Orbit to clear the launch gate', 'Review the prompt gate details.');
  }

  const nextRecheck = item?.nextRecheckAt ?? item?.next_recheck_at;
  const nextRecheckMs = nextRecheck == null ? NaN : new Date(nextRecheck).getTime();
  if (Number.isFinite(nextRecheckMs) && nextRecheckMs > nowMs) {
    return gate('retry_backoff', 'Retry scheduled — Orbit will try again automatically', 'Wait for the scheduled retry.');
  }
  if (!WAITING_STATUSES.has(status)) return null;
  return false;
}

/**
 * Attach the authoritative visible queue contract to a mixed pipeline list.
 * Only runnable waiting rows receive positions. Active and gated rows receive
 * labels but never consume a number. Positions are independent per project and
 * follow the queue's persisted created_at/id order.
 */
export function applyQueuePositionContract(items, { nowMs = Date.now() } = {}) {
  const projectQueues = new Map();
  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    const disposition = waitingGate(item, nowMs);
    if (disposition && disposition !== false) {
      item.queueDisplay = disposition;
      continue;
    }
    if (disposition === null) {
      item.queueDisplay = null;
      continue;
    }
    const project = String(item.project || '').trim();
    if (!project) {
      item.queueDisplay = null;
      continue;
    }
    if (!projectQueues.has(project)) projectQueues.set(project, []);
    projectQueues.get(project).push(item);
  }

  for (const peers of projectQueues.values()) {
    peers.sort((left, right) => (queueOrderMs(left) - queueOrderMs(right)) || (queueRowId(left) - queueRowId(right)));
    peers.forEach((item, index) => {
      const position = index + 1;
      item.queueDisplay = Object.freeze({
        contract: 'eligible-waiting-v1',
        state: 'waiting',
        position,
        label: `Queue position ${position}`,
        gate: null,
      });
    });
  }
  return items;
}
