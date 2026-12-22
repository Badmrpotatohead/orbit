// ============================================================
// Orbit — Apollo action gate store (#7648)
// ============================================================
// The staged half of the one Apollo action gate: hold an approved-or-not tool
// call, hand it back exactly once, and produce the typed refusal on Deny.
//
// It is a thin wrapper over the `pendingApprovals` map the server already uses,
// injected rather than owned, so the gate keeps the one store and the once-only
// property lives in a unit that can be tested without booting the server.
//
// Once-only is `take()`: the record is deleted BEFORE it is returned, in one
// synchronous step, so a second Approve on the same approvalId finds nothing.
// Nothing else in the route may read the record without taking it.

import { apolloGateDenialEnvelope } from './action-gate.js';

export const APOLLO_GATE_APPROVAL_PREFIX = 'apollo:';
export const APOLLO_GATE_TTL_MS = 5 * 60 * 1000;

export function isApolloGateApprovalId(approvalId) {
  return String(approvalId || '').startsWith(APOLLO_GATE_APPROVAL_PREFIX);
}

export function apolloGateRecordToolName(record) {
  return record?.meta?.tool
    || record?.confirmationCard?.tool
    || record?.confirmationCard?.params?.tool
    || record?.params?.name
    || record?.binding
    || 'the action';
}

/**
 * @param {{
 *   store: Map<string, object>,
 *   ttlMs?: number,
 *   newApprovalId: () => string,
 *   now?: () => number,
 *   schedule?: (fn: Function, ms: number) => any,
 *   onExpire?: (approvalId: string, record: object) => void
 * }} options
 */
export function createApolloGateStore({
  store,
  ttlMs = APOLLO_GATE_TTL_MS,
  newApprovalId,
  now = () => Date.now(),
  schedule = null,
  onExpire = null,
} = {}) {
  if (!store || typeof store.get !== 'function') {
    throw new Error('createApolloGateStore requires a Map-like store.');
  }
  if (typeof newApprovalId !== 'function') {
    throw new Error('createApolloGateStore requires newApprovalId().');
  }
  const scheduleExpiry = typeof schedule === 'function'
    ? schedule
    : (fn, ms) => {
      const timer = setTimeout(fn, ms);
      if (typeof timer.unref === 'function') timer.unref();
      return timer;
    };

  function stage({ binding, projectSlug = null, params = {}, confirmationCard = null, meta = null } = {}) {
    const approvalId = newApprovalId();
    const record = {
      binding,
      projectSlug,
      params,
      confirmationCard,
      meta: meta || null,
      createdAt: now(),
    };
    store.set(approvalId, record);
    scheduleExpiry(() => {
      if (!store.has(approvalId)) return;
      store.delete(approvalId);
      if (typeof onExpire === 'function') onExpire(approvalId, record);
    }, ttlMs);
    return approvalId;
  }

  // Atomic claim. Returns the record and removes it, so the SAME approval can
  // never run twice; a second Approve gets null.
  function take(approvalId) {
    const record = store.get(approvalId);
    if (!record) return null;
    store.delete(approvalId);
    return record;
  }

  function deny(approvalId) {
    const record = store.get(approvalId);
    const existed = store.delete(approvalId);
    return {
      existed,
      record: record || null,
      refusal: apolloGateDenialEnvelope(apolloGateRecordToolName(record)),
    };
  }

  return { stage, take, deny, size: () => store.size };
}
