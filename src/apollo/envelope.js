// ============================================================
// Orbit — Apollo Binding Return Envelope (Phase 0)
// ============================================================

/**
 * @template T
 * @typedef {
 *   | { status: 'ok', data: T, summary: string }
 *   | { status: 'pending', operationId: string, summary: string }
 *   | { status: 'failed_recoverable', reason: string, suggestedAction?: string, summary: string }
 *   | { status: 'failed_terminal', reason: string, summary: string }
 * } ServiceResult
 */

function requireSummary(summary, fnName) {
  if (typeof summary !== 'string' || summary.trim() === '') {
    throw new TypeError(`[apollo/envelope] ${fnName}: summary must be a non-empty string`);
  }
}

/**
 * @template T
 * @param {T} data
 * @param {string} summary
 * @returns {{ status: 'ok', data: T, summary: string }}
 */
export function ok(data, summary) {
  requireSummary(summary, 'ok');
  return { status: 'ok', data, summary };
}

/**
 * @param {string} operationId
 * @param {string} summary
 * @returns {{ status: 'pending', operationId: string, summary: string }}
 */
export function pending(operationId, summary) {
  requireSummary(summary, 'pending');
  return { status: 'pending', operationId, summary };
}

/**
 * @param {string} reason
 * @param {string} summary
 * @param {string} [suggestedAction]
 * @returns {{ status: 'failed_recoverable', reason: string, suggestedAction?: string, summary: string }}
 */
export function failedRecoverable(reason, summary, suggestedAction) {
  requireSummary(summary, 'failedRecoverable');
  const result = { status: 'failed_recoverable', reason, summary };
  if (suggestedAction !== undefined) result.suggestedAction = suggestedAction;
  return result;
}

/**
 * @param {string} reason
 * @param {string} summary
 * @returns {{ status: 'failed_terminal', reason: string, summary: string }}
 */
export function failedTerminal(reason, summary) {
  requireSummary(summary, 'failedTerminal');
  return { status: 'failed_terminal', reason, summary };
}

/**
 * Returns true if value matches one of the four ServiceResult shapes.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isEnvelope(value) {
  if (value === null || typeof value !== 'object') return false;
  const { status, summary } = value;
  if (typeof summary !== 'string' || summary.trim() === '') return false;
  switch (status) {
    case 'ok':
      return 'data' in value;
    case 'pending':
      return typeof value.operationId === 'string';
    case 'failed_recoverable':
      return typeof value.reason === 'string';
    case 'failed_terminal':
      return typeof value.reason === 'string';
    default:
      return false;
  }
}
