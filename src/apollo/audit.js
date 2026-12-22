// ============================================================
// Orbit — Apollo Action Audit Logger (Phase 0)
// ============================================================

import { log } from '../logger.js';
import { isEnvelope } from './envelope.js';

const REDACT_PATTERN = /secret|token|key|password|credential/i;

function redactParams(params) {
  const result = {};
  for (const [k, v] of Object.entries(params)) {
    result[k] = REDACT_PATTERN.test(k) ? '[REDACTED]' : v;
  }
  return result;
}

function buildEnvelopePayload(envelope) {
  switch (envelope.status) {
    case 'ok':
      // Never log data — it could be a full file read or status dump.
      return { status: envelope.status, summary: envelope.summary };
    case 'pending':
      return { status: envelope.status, operationId: envelope.operationId, summary: envelope.summary };
    case 'failed_recoverable': {
      const p = { status: envelope.status, reason: envelope.reason, summary: envelope.summary };
      if (envelope.suggestedAction !== undefined) p.suggestedAction = envelope.suggestedAction;
      return p;
    }
    case 'failed_terminal':
      return { status: envelope.status, reason: envelope.reason, summary: envelope.summary };
    default:
      return { status: envelope.status };
  }
}

/**
 * Log an Apollo binding invocation to the Orbit log.
 *
 * @param {{
 *   binding: string,
 *   projectSlug: string | null,
 *   parameters: object,
 *   envelope: import('./envelope.js').ServiceResult<unknown>,
 *   durationMs: number,
 *   conversationId: string,
 *   turnId: string
 * }} entry
 * @param {Function} [_logFn] - Injected logger (for tests). Defaults to the real log().
 */
export function logApolloAction(entry, _logFn = log) {
  const { binding, projectSlug, parameters, envelope, durationMs, conversationId, turnId } = entry;

  // Validate required fields.
  if (!binding || !envelope || !conversationId) {
    const payload = JSON.stringify({
      entry: { binding, conversationId, turnId },
      error: 'missing required field: binding, envelope, or conversationId',
    });
    _logFn(`[apollo-action-error] ${payload}`);
    return;
  }

  // Validate envelope shape before logging.
  if (!isEnvelope(envelope)) {
    const payload = JSON.stringify({ malformed: envelope, binding, conversationId, turnId });
    _logFn(`[apollo-action-error] ${payload}`);
    return;
  }

  const payload = JSON.stringify({
    binding,
    projectSlug: projectSlug ?? null,
    parameters: redactParams(parameters ?? {}),
    envelope: buildEnvelopePayload(envelope),
    durationMs,
    conversationId,
    turnId,
  });

  _logFn(`[apollo-action] ${payload}`);
}

/**
 * Log an action-gate decision (#7648) — the operator staging, approving or
 * denying one Apollo tool call.
 *
 * This is deliberately the SAME sink as logApolloAction: one `log()` line per
 * event, `[apollo-action-gate]` alongside `[apollo-action]`, so the gate's
 * record lives with the tool-call record Apollo already writes rather than in a
 * second audit store.
 *
 * `parameters` must already be redacted by
 * `redactApolloToolArguments` in action-gate.js. `redactParams` below is a
 * second, weaker pass so a caller that forgets still cannot log a key-named
 * secret.
 *
 * @param {{
 *   tool: string,
 *   decision: 'staged' | 'approved' | 'denied' | 'blocked' | 'expired',
 *   parameters: object,
 *   projectSlug?: string | null,
 *   tier?: string,
 *   category?: string,
 *   approvalId?: string | null,
 *   conversationId?: string | null,
 *   turnId?: string | null,
 *   outcome?: string | null,
 *   at?: string
 * }} entry
 * @param {Function} [_logFn]
 */
export function logApolloGateDecision(entry, _logFn = log) {
  const {
    tool,
    decision,
    parameters,
    projectSlug,
    tier,
    category,
    approvalId,
    conversationId,
    turnId,
    outcome,
    at,
  } = entry || {};

  if (!tool || !decision) {
    _logFn(`[apollo-action-error] ${JSON.stringify({ entry: { tool, decision }, error: 'missing required field: tool or decision' })}`);
    return;
  }

  const payload = JSON.stringify({
    tool,
    decision,
    tier: tier ?? null,
    category: category ?? null,
    projectSlug: projectSlug ?? null,
    approvalId: approvalId ?? null,
    parameters: redactParams(parameters ?? {}),
    outcome: outcome ?? null,
    conversationId: conversationId ?? null,
    turnId: turnId ?? null,
    at: at || new Date().toISOString(),
  });

  _logFn(`[apollo-action-gate] ${payload}`);
}
