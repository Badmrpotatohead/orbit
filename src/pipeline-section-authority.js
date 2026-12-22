// Server-authored pipeline placement. /queue/all and every live queue event
// payload carry the section this module computes, so the renderer never has to
// guess a lane from a raw status. It depends only on the shared item contract
// (no queue.js import), which lets the queue event producer use it without an
// import cycle (#7926d: a failed coordinator child reached the dashboard over a
// queue event with no section and took the board down).
import { classifyPipelineStatus, isTerminalPipelineStatus } from './pipeline-item-contract.js';

export const PIPELINE_SECTIONS = new Set([
  'approval', 'launchpad', 'waiting', 'running', 'verifying', 'needs-attention', 'history',
]);

function itemStatus(item) {
  return String(item?.status || 'unknown').trim().toLowerCase() || 'unknown';
}

function itemDeferral(item) {
  return item?.metadata?.prelaunchDeferral
    ?? item?.metadata?.prelaunch_deferral
    ?? item?.prelaunchDeferral
    ?? item?.prelaunch_deferral
    ?? null;
}

function itemDependencyTokens(item) {
  const raw = item?.dependsOn ?? item?.depends_on ?? '';
  const direct = String(raw).split(',').map(token => token.trim().replace(/^#/, '')).filter(Boolean);
  if (direct.length > 0) return direct;
  const deferral = itemDeferral(item);
  if (String(deferral?.reason || '').toLowerCase() !== 'depends_on') return [];
  return (Array.isArray(deferral?.waitingFor) ? deferral.waitingFor : [])
    .map(value => String(value).match(/(?:^|#|dependency\s+#?)([0-9]+[a-z]*)/i)?.[1] || '')
    .filter(Boolean);
}

function isDependencyWaitingItem(item) {
  const status = itemStatus(item);
  if (!['waiting', 'pending'].includes(status)) return false;
  const deferral = itemDeferral(item);
  if (String(deferral?.state || '').toLowerCase() === 'needs-attention') return false;
  const direct = String(item?.dependsOn ?? item?.depends_on ?? '')
    .split(',').map(token => token.trim().replace(/^#/, '')).filter(Boolean);
  if (status === 'pending' && direct.length === 0) return false;
  return direct.length > 0 || itemDependencyTokens(item).length > 0;
}

function hasAttentionHold(item) {
  const status = itemStatus(item);
  if (isTerminalPipelineStatus(status) || isDependencyWaitingItem(item)) return false;
  const metadata = item?.metadata && typeof item.metadata === 'object' ? item.metadata : {};
  const preLaunchHold = metadata.preLaunchHold || item?.preLaunchHold || null;
  const prelaunchDeferral = metadata.prelaunchDeferral || item?.prelaunchDeferral || null;
  const prePullStaleness = metadata.prePullStaleness || item?.prePullStaleness || null;
  const pause = item?.queuePauseReason || item?.queuePausedReason || metadata.queuePauseReason || null;
  return !!preLaunchHold || !!pause || !!(prePullStaleness && prePullStaleness.stale)
    || (status === 'waiting' && String(prelaunchDeferral?.reason || '').toLowerCase() !== 'depends_on');
}

/** The section for one queue-backed item, or null when none can be determined. */
export function resolvePipelineSection(item) {
  const status = itemStatus(item);
  const classification = classifyPipelineStatus({ rawStatus: status, verdict: item?.verdict, visibleStatus: status, row: item });
  const section = isDependencyWaitingItem(item)
    ? 'waiting'
    : hasAttentionHold(item)
      ? 'needs-attention'
      : classification.section;
  return PIPELINE_SECTIONS.has(section) ? section : null;
}

/**
 * Stamp `section` on every item. `unresolved: 'throw'` keeps /queue/all's
 * fail-loud contract; `unresolved: 'omit'` leaves the item unsectioned for the
 * renderer's Needs-attention fallback (live events must never throw from a
 * mutation path).
 */
export function assignPipelineSections(items = [], { unresolved = 'throw' } = {}) {
  for (const item of items) {
    const section = resolvePipelineSection(item);
    if (!section) {
      if (unresolved !== 'throw') continue;
      const identity = item?.queueRowId != null ? `queue row ${item.queueRowId}` : String(item?.id || 'unidentified item');
      const error = new Error(`queue/all could not determine a section for ${identity} (status: ${itemStatus(item)})`);
      error.code = 'QUEUE_ALL_SECTION_UNRESOLVED';
      throw error;
    }
    item.section = section;
    const deferral = item?.metadata?.prelaunchDeferral || item?.prelaunchDeferral || null;
    if (section === 'needs-attention' && String(deferral?.state || '').toLowerCase() === 'needs-attention') {
      item.needsAttentionReason = item.needsAttentionReason || deferral.waitingReason || null;
      item.needsAttentionKind = item.needsAttentionKind || 'dependency_baseline_diverged';
      item.needsAttentionConditionId = item.needsAttentionConditionId || 'dependency-baseline-diverged';
    }
  }
  return items;
}
