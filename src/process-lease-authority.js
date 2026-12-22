// src/process-lease-authority.js
// Process Lease Authority — Prompt #6475
//
// Hard cost-containment leases for billable runners.
// - Every queue row gets one durable cumulative verified-runtime budget
// - Heartbeat renewal proves active supervision but CANNOT extend that budget
// - Only a registered verified-runner interval consumes the budget
// - Retries get REMAINING runtime, not a fresh full lease

import { randomUUID } from 'node:crypto';

export const LEASE_DEFAULTS = Object.freeze({
  DEFAULT_MAX_DURATION_MS: 4 * 60 * 60 * 1000,  // 4 hours
  HEARTBEAT_INTERVAL_MS: 60 * 1000,              // 1 minute
  MIN_REMAINING_FOR_RETRY_MS: 5 * 60 * 1000,     // 5 minutes minimum for retry
  GRACE_PERIOD_MS: 30 * 1000,                     // 30 seconds grace after deadline
});

export const PROVIDER_LIMITS = Object.freeze({
  anthropic: { maxOutputTokens: true, maxTotalTokens: false, costCeiling: false, executionTimeout: false, cancellationId: true },
  openai: { maxOutputTokens: true, maxTotalTokens: true, costCeiling: false, executionTimeout: false, cancellationId: true },
  google: { maxOutputTokens: true, maxTotalTokens: true, costCeiling: false, executionTimeout: false, cancellationId: false },
  deepseek: { maxOutputTokens: true, maxTotalTokens: false, costCeiling: false, executionTimeout: false, cancellationId: false },
  // Runners that rely entirely on exact process containment:
  codex: { maxOutputTokens: false, maxTotalTokens: false, costCeiling: false, executionTimeout: false, cancellationId: false, note: 'Relies on exact process containment only' },
  antigravity: { maxOutputTokens: false, maxTotalTokens: false, costCeiling: false, executionTimeout: false, cancellationId: false, note: 'Relies on exact process containment only' },
});

const LEGACY_COMPLEXITY_LEASE_MINUTES = 5;
const LEGACY_COMPLEXITY_LEASE_MAX_MINUTES = 480;

export function resolveProcessLeaseMaxDurationMs(settings = {}, complexity = 'medium') {
  const normalizedComplexity = String(complexity || 'medium').trim().toLowerCase() || 'medium';
  const complexityKey = `sessionMaxMinutes${normalizedComplexity.charAt(0).toUpperCase()}${normalizedComplexity.slice(1)}`;
  const complexityMinutes = Number(settings?.[complexityKey]);
  if (Number.isFinite(complexityMinutes) && complexityMinutes > 0) {
    return Math.min(
      LEGACY_COMPLEXITY_LEASE_MAX_MINUTES,
      Math.max(LEGACY_COMPLEXITY_LEASE_MINUTES, complexityMinutes),
    ) * 60_000;
  }

  const flatMinutes = Number(settings?.sessionMaxRuntimeMinutes);
  return Number.isFinite(flatMinutes) && flatMinutes > 0 ? flatMinutes * 60_000 : undefined;
}

function nonNegativeInteger(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? Math.floor(numeric) : null;
}

/**
 * Project the durable cumulative budget at one instant. This function is pure
 * so launch, release, reconciliation, timeout enforcement, and tests all use
 * exactly the same accounting rules.
 */
export function calculateVerifiedRuntimeBudget({
  configuredBudgetMs,
  cumulativeConsumedMs = 0,
  activeIntervalStartedAt = null,
  now = Date.now(),
} = {}) {
  const configured = nonNegativeInteger(configuredBudgetMs);
  if (configured == null || configured <= 0) {
    return { ok: false, reason: 'valid-configured-runtime-budget-required' };
  }

  const nowMs = typeof now === 'number' ? now : Date.parse(now);
  if (!Number.isFinite(nowMs)) return { ok: false, reason: 'valid-runtime-budget-clock-required' };
  const previouslyConsumed = Math.min(configured, nonNegativeInteger(cumulativeConsumedMs) ?? 0);
  const activeStartedMs = Date.parse(activeIntervalStartedAt || '');
  const activeIntervalMs = Number.isFinite(activeStartedMs)
    ? Math.max(0, Math.floor(nowMs - activeStartedMs))
    : 0;
  const cumulativeConsumedRuntimeMs = Math.min(configured, previouslyConsumed + activeIntervalMs);
  const remainingRuntimeMs = Math.max(0, configured - cumulativeConsumedRuntimeMs);

  return {
    ok: true,
    configuredBudgetMs: configured,
    previouslyConsumedRuntimeMs: previouslyConsumed,
    cumulativeConsumedRuntimeMs,
    activeIntervalStartedAt: Number.isFinite(activeStartedMs) ? new Date(activeStartedMs).toISOString() : null,
    activeIntervalMs,
    remainingRuntimeMs,
    exhausted: remainingRuntimeMs === 0,
    activeDeadline: Number.isFinite(activeStartedMs)
      ? new Date(activeStartedMs + (configured - previouslyConsumed)).toISOString()
      : null,
  };
}

export function createProcessLease({ queueRowId, maxDurationMs, startedAt, serverInstanceId }) {
  const effectiveMaxDuration = maxDurationMs || LEASE_DEFAULTS.DEFAULT_MAX_DURATION_MS;
  const start = startedAt || new Date().toISOString();
  const absoluteDeadline = new Date(Date.parse(start) + effectiveMaxDuration).toISOString();

  return {
    queueRowId,
    leaseId: randomUUID(),
    startedAt: start,
    absoluteDeadline,
    maxDurationMs: effectiveMaxDuration,
    lastHeartbeatAt: null,
    heartbeatCount: 0,
    serverInstanceId,
    expired: false,
  };
}

export function renewHeartbeat(lease) {
  lease.lastHeartbeatAt = new Date().toISOString();
  lease.heartbeatCount += 1;
  return lease;
}

export function checkLeaseExpired(lease, { now } = {}) {
  const currentTime = now ? Date.parse(now) : Date.now();
  const deadlineTime = Date.parse(lease.absoluteDeadline) + LEASE_DEFAULTS.GRACE_PERIOD_MS;
  const remainingMs = deadlineTime - currentTime;

  if (remainingMs <= 0) {
    lease.expired = true;
    return { expired: true, remainingMs: 0, reason: 'deadline_exceeded' };
  }

  return { expired: false, remainingMs, reason: null };
}

export function remainingLeaseForRetry(lease, { now } = {}) {
  const currentTime = now ? Date.parse(now) : Date.now();
  const deadlineTime = Date.parse(lease.absoluteDeadline);
  const remainingMs = deadlineTime - currentTime;

  if (remainingMs < LEASE_DEFAULTS.MIN_REMAINING_FOR_RETRY_MS) {
    return { canRetry: false, remainingMs: Math.max(0, remainingMs), newDeadline: lease.absoluteDeadline };
  }

  return { canRetry: true, remainingMs, newDeadline: lease.absoluteDeadline };
}
