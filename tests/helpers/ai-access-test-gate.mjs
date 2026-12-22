// #8581 — test-only AI access gate for suites that exercise model routing BELOW
// the access gate (dispatcher ladders, proxy payloads, usage rows). It answers
// every call with the 'sivants' route so those suites keep testing what they
// were written for. The real gate's decisions are covered by
// tests/ai-access-gate-8581.test.mjs, which never uses this helper.
import { configureAiAccessGate } from '../../src/ai-access-gate.js';

export const ALLOW_SIVANTS_ROUTE_GATE = Object.freeze({
  decide: async (request = {}) => ({ allowed: true, route: 'sivants', callType: request.callType || null }),
  authorize: async (request = {}) => ({ allowed: true, route: 'sivants', callType: request.callType || null }),
  authorizeSivantsProxy: async (request = {}) => ({ allowed: true, route: 'sivants', callType: request.callType || null }),
  authorizeOwnKey: async (request = {}) => ({ allowed: true, route: 'own_key', callType: request.callType || null }),
  onProviderFailure: async () => {},
  status: async () => ({ ownKeyProvider: null, plan: 'subscribed', trialEndsAt: null, trialDaysLeft: null, active: true, route: 'sivants' }),
});

export function allowSivantsAiAccess() {
  configureAiAccessGate(ALLOW_SIVANTS_ROUTE_GATE);
}

// Installed on import, so a suite that imports this before (or after) Orbit's
// server keeps the permissive gate: the server only installs its own gate when
// none is configured, and calling allowSivantsAiAccess() again re-installs it.
allowSivantsAiAccess();
