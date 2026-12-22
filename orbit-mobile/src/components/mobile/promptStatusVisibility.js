import { PIPELINE_STATUS_CLASSIFICATIONS } from '../../../../src/pipeline-item-contract.js';

const SERVER_SECTION_BY_STATUS = Object.freeze(Object.fromEntries(
  Object.entries(PIPELINE_STATUS_CLASSIFICATIONS).map(([status, classification]) => [status, classification.section]),
));
const MOBILE_CATEGORY_BY_DESKTOP_SECTION = Object.freeze({
  approval: 'pending',
  launchpad: 'pending',
  waiting: 'pending',
  running: 'running',
  verifying: 'running',
  'needs-attention': 'other',
  history: 'completed',
});

// These values are legacy completion aliases accepted by the mobile API but
// are not emitted by the current queue-row status registry.
const LEGACY_COMPLETION_ALIASES = Object.freeze({
  merged: 'completed',
  shipped: 'completed',
  success: 'completed',
  succeeded: 'completed',
});

// Derive the mobile filter vocabulary from the desktop status contract so the
// two surfaces cannot silently disagree when a status is added or moved.
export const MOBILE_PROMPT_STATUS_CATEGORY_MAP = Object.freeze({
  ...Object.fromEntries(Object.entries(SERVER_SECTION_BY_STATUS).map(([status, section]) => [
    status,
    MOBILE_CATEGORY_BY_DESKTOP_SECTION[section] ?? 'other',
  ])),
  ...LEGACY_COMPLETION_ALIASES,
});

export function mobilePromptStatusCategory(value) {
  const status = String(value || '').trim().toLowerCase() || 'unknown';
  return MOBILE_PROMPT_STATUS_CATEGORY_MAP[status] || 'other';
}

export function mobilePromptStatusLabel(value) {
  const status = String(value || '').trim().toLowerCase() || 'unknown';
  return mobilePromptStatusCategory(status) === 'other'
    ? `Needs attention / Other · ${status}`
    : status;
}
