import {
  normalizePipelineItem,
  normalizePipelineItems,
  normalizePipelineTransition,
} from './pipeline-item-contract.js';
import { classifyRetryFailure } from './retry-identity.js';
import { assignPipelineSections } from './pipeline-section-authority.js';

function positiveQueueRowId(value) {
  if (value == null || value === '') return null;
  const normalized = Number(value);
  return Number.isSafeInteger(normalized) && normalized > 0 ? normalized : null;
}

export function durableQueueRowId(value, { includeId = false } = {}) {
  if (!value || typeof value !== 'object') return null;
  return positiveQueueRowId(
    value.queueRowId
      ?? value.queue_row_id
      ?? (includeId ? value.id : null),
  );
}

/**
 * Resolve the dual queue/launch state before it reaches any projection. A row
 * with no live owner cannot truthfully remain top-level `launching` after the
 * durable launch state has already paused at the retry cap.
 */
export function effectiveQueueLifecycleStatus(row) {
  const status = String(row?.status ?? row?.state ?? '').trim().toLowerCase();
  const launchState = String(row?.launch_state ?? row?.launchState ?? '').trim().toLowerCase();
  const rawOwnerPid = row?.owner_pid ?? row?.ownerPid ?? null;
  const ownerPid = Number(rawOwnerPid);
  const hasOwnerPid = Number.isSafeInteger(ownerPid) && ownerPid > 0;
  const liveProcess = row?.liveProcess ?? row?.live_process ?? null;
  const processAlive = liveProcess?.alive === true && Number(liveProcess?.pid) > 0;
  const liveSession = row?.liveSession === true
    || row?.live_session === true
    || row?.sessionAlive === true
    || row?.session_alive === true;
  if (status === 'launching'
      && launchState === 'paused_launch_failed'
      && !hasOwnerPid
      && !processAlive
      && !liveSession) {
    return 'launch_failed';
  }
  return status;
}

function reconcileQueueLifecycleStatus(row) {
  const status = effectiveQueueLifecycleStatus(row);
  return status && status !== String(row?.status ?? row?.state ?? '').trim().toLowerCase()
    ? { ...row, status }
    : row;
}

/**
 * Normalize one known SQLite-backed queue row at a producer boundary.
 * Unlike the shared client item contract, this adapter is allowed to interpret
 * `id` as the durable row id because callers have already established that the
 * value came from the prompts table.
 */
export function normalizeQueueProjectionRow(row) {
  const queueRowId = durableQueueRowId(row, { includeId: true });
  if (queueRowId == null) {
    const error = new TypeError('Queue projection row is missing a durable SQLite row id.');
    error.code = 'QUEUE_PROJECTION_IDENTITY_MISSING';
    throw error;
  }
  const reconciled = reconcileQueueLifecycleStatus(row);
  return normalizePipelineItem({
    ...reconciled,
    retryFailureClass: classifyRetryFailure(reconciled),
    queueRowId,
    renderKey: `queue:${queueRowId}`,
  });
}

/**
 * Normalize a mixed projection such as /queue/all. Queue-backed items must
 * already declare queueRowId; genuinely synthetic records retain their
 * immutable draft/outbound/session identity.
 */
export function normalizeQueueProjectionItems(items) {
  const prepared = (Array.isArray(items) ? items : []).map((item) => {
    const queueRowId = durableQueueRowId(item);
    return queueRowId == null
      ? item
      : { ...reconcileQueueLifecycleStatus(item), queueRowId, renderKey: `queue:${queueRowId}` };
  });
  return normalizePipelineItems(prepared);
}

/**
 * Canonical typed transition producer used both for live SSE publication and
 * replay. A durable row or numeric queue event id always wins over any stale
 * or synthetic render key supplied by the caller.
 */
export function normalizeQueueProjectionTransition(payload = {}, row = null) {
  const queueRowId = durableQueueRowId(row, { includeId: true })
    ?? durableQueueRowId(payload, { includeId: true });
  const combined = reconcileQueueLifecycleStatus({ ...(row || {}), ...(payload || {}) });
  const prepared = queueRowId == null
    ? combined
    : { ...combined, queueRowId, renderKey: `queue:${queueRowId}` };
  const transition = normalizePipelineTransition(prepared, reconcileQueueLifecycleStatus(row));
  // #7926d — a live event places the row exactly as /queue/all would. The
  // section is computed from the same merged row the transition describes; an
  // unresolvable one is omitted (never thrown from a mutation path) and the
  // renderer's Needs-attention fallback owns it.
  const [sectioned] = assignPipelineSections([{
    ...prepared,
    status: transition.status,
    ...(transition.verdict !== undefined ? { verdict: transition.verdict } : {}),
    section: undefined,
  }], { unresolved: 'omit' });
  return sectioned.section ? { ...transition, section: sectioned.section } : transition;
}
