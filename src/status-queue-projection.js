import { dependencyBaselineBlockerFromRow, dependencyBaselineWaitUserMessage } from './dependency-baseline-wait.js';
import { holdingReasonForRow } from './quarantined-row-recovery.js';

const WORKING = new Set(['claimed', 'launching', 'provisioning', 'running', 'executing', 'finalizing']);
const WAITING = new Set([
  'pending', 'queued', 'pending_approval', 'pending_review', 'pending_confirmation',
  'waiting', 'retrying', 'suspended', 'launch_failed', 'awaiting_input',
  'needs_input', 'finalizing_blocked',
]);

function objectValue(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try { return JSON.parse(String(value)) || {}; } catch { return {}; }
}

function promptDescription(row) {
  const first = String(row?.content || '').split(/\r?\n/, 1)[0].trim();
  const titled = first.match(/Prompt\s+#?[^—-]+\s+[—-]\s+(.+)$/i)?.[1]?.trim();
  return titled || first || 'Queued work';
}

function waitingReason(row) {
  // #7835a — a finalizing_blocked row is held by the reason written when it
  // entered that status. Its older launch_stage_reason (q11608: a launch
  // deadline from 7 minutes earlier) is history and must not be shown instead.
  const holding = holdingReasonForRow(row);
  if (holding !== undefined) return holding;
  const metadata = objectValue(row?.metadata);
  const blocker = dependencyBaselineBlockerFromRow(row);
  return metadata.prelaunchDeferral?.waitingReason
    || (blocker ? dependencyBaselineWaitUserMessage(blocker) : null)
    || row?.launch_stage_reason
    || row?.error
    || null;
}

function priority(row) {
  const state = String(row?.status || '').toLowerCase();
  if (WORKING.has(state)) return 0;
  if (state === 'waiting' || state === 'finalizing_blocked') return 1;
  return 2;
}

function promptProjection(row) {
  const state = String(row?.status || '').toLowerCase();
  return {
    rowId: Number(row.id) || null,
    number: row.prompt_number == null ? null : String(row.prompt_number),
    description: promptDescription(row),
    status: state,
    waitingReason: WORKING.has(state) ? null : waitingReason(row),
  };
}

export function overlayQueuePublicationStatus(status, queue = []) {
  const rows = queue
    .filter(row => row?.project === status?.slug && (WORKING.has(String(row.status || '').toLowerCase()) || WAITING.has(String(row.status || '').toLowerCase())))
    .sort((a, b) => priority(a) - priority(b) || Number(a.id || 0) - Number(b.id || 0));
  const active = rows[0] || null;
  const waiting_prompts = rows
    .filter(row => !WORKING.has(String(row.status || '').toLowerCase()))
    .map(promptProjection);
  if (!active) return { ...status, waiting_prompts };
  const state = String(active.status || '').toLowerCase();
  return {
    ...status,
    code_status: WORKING.has(state) ? 'working' : 'waiting',
    current_prompt: promptProjection(active),
    waiting_prompts,
  };
}
