// Text for the "prompt failed and Orbit could not fall back" toast.
//
// The old toast always read "<tier> quota exhausted. No fallback configured for
// this tier." That was wrong twice for a Claude-only install whose Low tier had
// been healed onto OpenAI gpt-6-luna: the failure was an auth failure (there is
// no OpenAI account), and the fix is not a fallback but choosing a model the
// operator is signed in to. So the message says what actually failed and names
// the exact setting to change.
import { tierSettingPath } from './config.js';

const REASON_TEXT = Object.freeze({
  quota: 'quota exhausted',
  auth: 'not signed in to this provider',
  unknown: 'the run failed',
});

export function describeNoTierFallback({
  promptNumber = null,
  tierName = null,
  tier = null,
  failureReason = 'unknown',
  signedInProviders = null,
} = {}) {
  const promptLabel = promptNumber ? `Prompt #${promptNumber}` : 'Prompt';
  const tierLabel = tierName || 'its tier';
  const reason = REASON_TEXT[failureReason] || REASON_TEXT.unknown;
  const providers = signedInProviders && signedInProviders.size
    ? [...signedInProviders].join(', ')
    : null;
  const where = tier ? tierSettingPath(tier) : 'Settings → Model Tiers & Agents';
  const fix = providers
    ? `Choose a model from a provider you are signed in to (${providers}), or set a fallback model, in ${where}.`
    : `Choose a model from a provider you are signed in to, or set a fallback model, in ${where}.`;
  return `${promptLabel} failed on ${tierLabel}: ${reason}, and this tier has no fallback model on another provider. ${fix}`;
}
