import { isSandboxDataDir } from './config.js';

// Sandbox runs must not discover, probe, or otherwise start a provider CLI just
// because Orbit opened a surface or scheduled maintenance. Some CLIs ignore the
// conventional HOME overrides, so environment isolation is not a safe boundary.
export const SANDBOX_PROVIDER_CHECKS_PAUSED_REASON = 'Provider checks are paused while using sandbox data.';

/**
 * The only sandbox exception is an action deliberately built for one provider.
 * Callers must identify both the provider and a label which tells the operator
 * that the action will contact it. General Settings refreshes never qualify.
 */
export function providerCliCheckAdmission({
  provider,
  action = null,
  sandbox = isSandboxDataDir(),
} = {}) {
  if (!sandbox) return { allowed: true, reason: null };

  const providerId = String(provider || '').trim().toLowerCase();
  const actionProvider = String(action?.provider || '').trim().toLowerCase();
  const label = String(action?.label || '').trim();
  const explicitlyLabelsContact = new RegExp(`\\bwill\\s+contact\\s+${providerId.replace(/[.*+?^${}()|[\\]\\]/g, '\\$&')}\\b`, 'i').test(label);
  const explicitProviderAction = action?.kind === 'provider-specific-explicit'
    && !!providerId
    && actionProvider === providerId
    && explicitlyLabelsContact;

  return explicitProviderAction
    ? { allowed: true, reason: null }
    : { allowed: false, reason: SANDBOX_PROVIDER_CHECKS_PAUSED_REASON };
}

export function providerCliChecksPausedReason({ sandbox = isSandboxDataDir() } = {}) {
  return sandbox ? SANDBOX_PROVIDER_CHECKS_PAUSED_REASON : null;
}
