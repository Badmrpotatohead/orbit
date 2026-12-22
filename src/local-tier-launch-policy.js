// Prompt #7615 — the launch-time gate that keeps a local run local.
//
// This is the same shape as src/pty-launch-policy.js: the launch body hands its
// continuation in as a callback, and a policy check either releases it or
// stops the launch and reports why. The point of the callback is that "no paid
// runner was spawned" is a property of the code rather than a claim in a
// message: on an unreachable endpoint the continuation is never invoked, so
// nothing downstream — tier re-resolution, fallback selection, the API
// executor, a CLI agent — can run.
//
// No timers, no retries, no background state. One request, at launch.

import {
  LOCAL_TIER_UNAVAILABLE_HOLD_REASON,
  LOCAL_TIER_MAX_CONCURRENT,
  isLocalTierComplexity,
  isLocalTierProvider,
  localTierFallbackRefusal,
  localTierUnreachableMessage,
  localTierUnreachableTerminalReason,
  probeLocalEndpoint,
  resolveLocalTierEndpoint,
  rowRequestsLocalTier,
} from './local-model-tier.js';

/**
 * Describe the local tier for a row, or null when the row is not a local run.
 * Reading the tag is the only way in: nothing in Orbit assigns `local` by
 * classification, and nothing may promote a row into it or out of it.
 *
 * `configured` means the operator pointed the tier at something — a host, a
 * custom base URL, or an explicit model. A tier that was never configured is
 * still a local tier, and its refusal names the toggle rather than a server.
 */
export function localTierForRow({ row = null, complexity = null, tierConfig = null, provider = null } = {}) {
  const requested = complexity || (row ? (row.complexity || null) : null);
  // The tier config says where a local run WOULD go; it never says that this row
  // is one. The launch gate passes config.modelTiers.local for every row, and that
  // default always has a local provider, so reading locality from it classified
  // every queued prompt as local and refused it (2026-09-18, q12296 #7628).
  const local = isLocalTierComplexity(requested)
    || (row ? rowRequestsLocalTier(row) : false)
    || isLocalTierProvider(provider);
  if (!local) return null;
  const endpoint = resolveLocalTierEndpoint({
    complexity: requested || 'local',
    tierConfig,
    provider: provider || tierConfig?.provider || null,
  });
  const configured = !!(String(tierConfig?.host || '').trim()
    || String(tierConfig?.customBaseUrl || '').trim());
  const hasModel = !!(String(tierConfig?.model || '').trim() || String(tierConfig?.custom || '').trim());
  return Object.freeze({
    tier: 'local',
    complexity: 'local',
    provider: endpoint.provider,
    // A local tier is usable only when it has BOTH an endpoint and a model.
    // Half-configured is the same as unconfigured for the operator: the refusal
    // names the toggle and the two fields instead of letting a later stage fail
    // the row.
    configured: configured && hasModel,
    hasEndpoint: configured,
    hasModel,
    endpoint,
    // A local tier's retry control is fixed at "no fallback" no matter what a
    // hand-edited config or a migrated row carries.
    fallbackRefusal: localTierFallbackRefusal({ complexity: 'local', provider: endpoint.provider }),
  });
}

/**
 * Run `spawn` only if the local tier is reachable.
 *
 * On an unreachable endpoint the row is parked through `onUnreachable` and the
 * launch stops. `spawn` is not called, not queued, and not retried against
 * another tier — a local failure never becomes a paid run.
 */
export async function launchWithLocalTierPolicy({
  localTier = null,
  probe = probeLocalEndpoint,
  spawn,
  onUnreachable = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof spawn !== 'function') throw new TypeError('launchWithLocalTierPolicy requires a spawn continuation.');
  if (!localTier) {
    return { stopped: false, spawned: true, value: await spawn() };
  }

  if (localTier.configured !== true) {
    const message = localTierUnreachableMessage({ address: null, configured: false });
    const terminalReason = localTierUnreachableTerminalReason({ address: null, configured: false, reason: 'no-local-tier-configured' });
    if (typeof onUnreachable === 'function') {
      await onUnreachable({ localTier, address: null, configured: false, message, terminalReason, probe: null });
    }
    return { stopped: true, spawned: false, localTier, address: null, configured: false, message, terminalReason };
  }

  const address = localTier.endpoint?.baseUrl || null;
  if (!address) {
    const message = localTierUnreachableMessage({ address: null, configured: true });
    const terminalReason = localTierUnreachableTerminalReason({ address: null, configured: true, reason: 'no-endpoint' });
    if (typeof onUnreachable === 'function') {
      await onUnreachable({ localTier, address: null, configured: true, message, terminalReason, probe: null });
    }
    return { stopped: true, spawned: false, localTier, address: null, configured: true, message, terminalReason };
  }

  const result = await probe({
    baseUrl: address,
    provider: localTier.provider,
    fetchImpl,
  });

  if (result?.reachable === true) {
    return { stopped: false, spawned: true, localTier, address, probe: result, value: await spawn() };
  }

  const reason = result?.error || 'unreachable';
  const message = localTierUnreachableMessage({ address, configured: true, reason });
  const terminalReason = localTierUnreachableTerminalReason({ address, configured: true, reason });
  if (typeof onUnreachable === 'function') {
    await onUnreachable({ localTier, address, configured: true, message, terminalReason, probe: result });
  }
  return { stopped: true, spawned: false, localTier, address, probe: result, message, terminalReason };
}

/**
 * Park a refused local row in the existing pre-launch-hold lifecycle: the row
 * keeps its approval and waits, instead of failing and consuming a retry
 * budget. Returns the refusal the caller must log.
 */
export function localTierRefusal({ address = null, configured = true, reason = 'unreachable' } = {}) {
  return Object.freeze({
    holdReason: LOCAL_TIER_UNAVAILABLE_HOLD_REASON,
    maxConcurrent: LOCAL_TIER_MAX_CONCURRENT,
    message: localTierUnreachableMessage({ address, configured, reason }),
    terminalReason: localTierUnreachableTerminalReason({ address, configured, reason }),
  });
}

/**
 * The entry point the launch body calls, before it inspects a credential and
 * before it claims the row.
 *
 * `onRefused` is handed the refusal so the caller can park the row through the
 * existing pre-launch-hold lifecycle. The returned `refused` flag is what stops
 * the launch: the caller returns before any runner resolution, and the policy's
 * `spawn` continuation — the launch itself — is never invoked.
 */
export async function evaluateLocalTierPreLaunch({
  row = null,
  complexity = null,
  tierConfig = null,
  provider = null,
  probe = probeLocalEndpoint,
  onRefused = null,
  onContinue = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const localTier = localTierForRow({ row, complexity, tierConfig, provider });
  let refusal = null;
  const result = await launchWithLocalTierPolicy({
    localTier,
    probe,
    fetchImpl,
    spawn: async () => {
      if (typeof onContinue === 'function') return onContinue({ localTier });
      return { continue: true };
    },
    onUnreachable: async (outcome) => {
      if (typeof onRefused === 'function') await onRefused(outcome);
      refusal = outcome;
    },
  });
  return {
    local: !!localTier,
    refused: result.stopped === true,
    spawned: result.spawned === true,
    localTier,
    refusal,
    probe: result.probe || null,
    value: result.value,
  };
}
