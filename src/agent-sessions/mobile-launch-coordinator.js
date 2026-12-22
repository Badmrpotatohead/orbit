// Orbit Agent Sessions — durable phone launch coordination.
//
// The paired phone must receive an identity it can follow before runner discovery,
// workspace admission, credential lookup, or child binding is allowed to outlive the
// browser request. The authoritative launch handler still owns every one of those gates;
// this coordinator only records and projects its eventual answer.

import { randomUUID } from 'node:crypto';

export const MOBILE_LAUNCH_STATES = Object.freeze({
  ACCEPTED: 'accepted',
  STARTING: 'starting',
  SUCCEEDED: 'succeeded',
  REFUSED: 'refused',
  FAILED: 'failed',
});

const TERMINAL_STATES = new Set([
  MOBILE_LAUNCH_STATES.SUCCEEDED,
  MOBILE_LAUNCH_STATES.REFUSED,
  MOBILE_LAUNCH_STATES.FAILED,
]);

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function fingerprint(body) {
  return JSON.stringify(stableValue(body || {}));
}

function publicOperation(record, now) {
  const elapsedMs = Math.max(0, Number(now()) - record.acceptedAtMs);
  return {
    ok: record.state === MOBILE_LAUNCH_STATES.ACCEPTED
      || record.state === MOBILE_LAUNCH_STATES.STARTING
      || record.state === MOBILE_LAUNCH_STATES.SUCCEEDED,
    accepted: true,
    operationId: record.operationId,
    launchRequestId: record.requestId,
    state: record.state,
    phase: record.phase,
    elapsedMs,
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.reason ? { reason: record.reason } : {}),
    ...(record.message ? { message: record.message, error: record.message } : {}),
  };
}

function failureMessage(body, statusCode) {
  const detail = String(body?.message || body?.error || '').trim();
  if (detail) return detail;
  return `Agent Session startup stopped before registration (HTTP ${statusCode || 500}). Retry from Apollo; the same launch request will not create a duplicate.`;
}

/**
 * Keep phone launch request lifetime separate from agent startup lifetime.
 *
 * No startup deadline exists here. The authoritative launcher decides success,
 * refusal, or failure, and the phone follows this operation until one is recorded.
 * Terminal records are bounded without a sweeper; in-flight records are never evicted.
 */
export function createMobileAgentSessionLaunchCoordinator({
  launch,
  createOperationId = randomUUID,
  now = Date.now,
  schedule = queueMicrotask,
  maxTerminalOperations = 256,
} = {}) {
  if (typeof launch !== 'function') throw new Error('mobile launch coordinator requires launch');

  const byOperationId = new Map();
  const byRequestId = new Map();
  const activeLegacyByFingerprint = new Map();

  function trimTerminalRecords() {
    const terminal = [...byOperationId.values()].filter((record) => TERMINAL_STATES.has(record.state));
    const excess = terminal.length - Math.max(1, Number(maxTerminalOperations) || 256);
    if (excess <= 0) return;
    terminal.sort((left, right) => left.acceptedAtMs - right.acceptedAtMs);
    for (const record of terminal.slice(0, excess)) {
      byOperationId.delete(record.operationId);
      if (byRequestId.get(record.requestId) === record) byRequestId.delete(record.requestId);
    }
  }

  async function run(record, body) {
    record.state = MOBILE_LAUNCH_STATES.STARTING;
    record.phase = 'authoritative-launch';
    try {
      const outcome = await launch(body);
      const statusCode = Number(outcome?.statusCode) || 500;
      const result = outcome?.body && typeof outcome.body === 'object' ? outcome.body : {};
      if (result.ok === true && result.sessionId) {
        record.state = MOBILE_LAUNCH_STATES.SUCCEEDED;
        record.phase = 'session-registered';
        record.sessionId = String(result.sessionId);
        record.message = 'Session started. Opening the terminal.';
      } else if (result.refused === true || (statusCode >= 400 && statusCode < 500)) {
        record.state = MOBILE_LAUNCH_STATES.REFUSED;
        record.phase = 'refused';
        record.reason = String(result.reason || result.error || 'launch-refused');
        record.message = String(result.message || result.error || 'The desktop declined this Agent Session.');
      } else {
        record.state = MOBILE_LAUNCH_STATES.FAILED;
        record.phase = 'startup-failed';
        record.reason = String(result.reason || 'startup-failed');
        record.message = failureMessage(result, statusCode);
      }
    } catch (error) {
      record.state = MOBILE_LAUNCH_STATES.FAILED;
      record.phase = 'startup-failed';
      record.reason = 'launch-threw';
      record.message = `Agent Session startup stopped before registration: ${String(error?.message || error)}. Retry from Apollo; the same launch request will not create a duplicate.`;
    } finally {
      record.settledAtMs = Number(now());
      if (record.legacyFingerprint && activeLegacyByFingerprint.get(record.legacyFingerprint) === record) {
        activeLegacyByFingerprint.delete(record.legacyFingerprint);
      }
      trimTerminalRecords();
    }
  }

  function start({ requestId, body } = {}) {
    const launchBody = body && typeof body === 'object' ? body : {};
    const bodyFingerprint = fingerprint(launchBody);
    const suppliedRequestId = String(requestId || '').trim();
    const existing = suppliedRequestId
      ? byRequestId.get(suppliedRequestId)
      : activeLegacyByFingerprint.get(bodyFingerprint);
    if (existing) {
      if (existing.fingerprint !== bodyFingerprint) {
        return {
          conflict: true,
          operation: {
            ok: false,
            accepted: false,
            operationId: existing.operationId,
            launchRequestId: existing.requestId,
            state: MOBILE_LAUNCH_STATES.REFUSED,
            phase: 'idempotency-conflict',
            reason: 'launch-request-changed',
            message: 'That launch request identity is already attached to different Agent Session settings. Change the settings and start a new request.',
          },
        };
      }
      return { created: false, operation: publicOperation(existing, now) };
    }

    const operationId = String(createOperationId());
    const effectiveRequestId = suppliedRequestId || `legacy:${operationId}`;
    const record = {
      operationId,
      requestId: effectiveRequestId,
      fingerprint: bodyFingerprint,
      legacyFingerprint: suppliedRequestId ? null : bodyFingerprint,
      state: MOBILE_LAUNCH_STATES.ACCEPTED,
      phase: 'accepted',
      acceptedAtMs: Number(now()),
      settledAtMs: null,
      sessionId: null,
      reason: null,
      message: 'Launch accepted. Orbit is checking the agent and preparing the Session.',
    };
    byOperationId.set(operationId, record);
    byRequestId.set(effectiveRequestId, record);
    if (record.legacyFingerprint) activeLegacyByFingerprint.set(record.legacyFingerprint, record);
    schedule(() => { void run(record, launchBody); });
    return { created: true, operation: publicOperation(record, now) };
  }

  function read(operationId) {
    const record = byOperationId.get(String(operationId || ''));
    return record ? publicOperation(record, now) : null;
  }

  return { start, read };
}
