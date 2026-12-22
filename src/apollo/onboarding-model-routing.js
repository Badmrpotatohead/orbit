// Guided onboarding always pins Luna on Sivants' covered OpenAI transport.
// The request's provider/model never select an onboarding route: stale clients,
// future picker defaults and BYOK choices all receive the same included access.
// chat.js uses the covered /ai/llm-proxy path added in #6987, with Gemini-shaped
// messages translated at the server boundary. An absent Sivants session fails
// with sign-in guidance before provider key resolution; no API key is required.
import { ORBIT_LUNA_MODEL } from '../config.js';

export const APOLLO_SIVANTS_TRANSPORT = 'openai';
export const APOLLO_ONBOARDING_TRANSPORT_MODEL = ORBIT_LUNA_MODEL;

// Providers whose key resolution in chat.js ends at the vault. 'google' is on this
// list too: without a Sivants JWT the google adapter is the direct Google API and
// wants a key like any other. Membership here means "must never be the resolved
// provider of an onboarding turn", not "unsupported".
export const BYOK_PROVIDERS = Object.freeze(['openai', 'anthropic', 'google', 'deepseek', 'local']);

export function isByokProvider(provider) {
  return BYOK_PROVIDERS.includes(String(provider || '').trim().toLowerCase());
}

// Honest failure copy. The one thing that can genuinely stop an onboarding turn on
// this path is an absent Sivants session - and the answer to that is signing in, not
// buying a provider key. Never name a vault secret here: the whole defect class is
// onboarding telling a user to do something the product told them they never need.
export const ONBOARDING_NO_SESSION_MESSAGE =
  'I could not reach Apollo for that reply - your Orbit session is not signed in to Sivants right now. '
  + 'Onboarding never needs an API key from you; it runs on your included Apollo access. '
  + 'Open Settings -> Account, sign in, and send that message again - your onboarding progress is saved.';

/**
 * Copy for a guided-onboarding turn whose model leg failed.
 *
 * Third defect in the same live incident: the user asked Apollo to queue a prompt -
 * a legitimate Orbit action, just not the step the rail was on. Off-rail requests are
 * serviced by the model leg (it carries the full Apollo tool surface), so that leg
 * failing means the request is simply gone. What the user saw was: an apparent
 * attempt, a raw `[Error: ...]`, and then the onboarding script carrying on as if
 * nothing had been asked. Not completed, not refused, not deferred - dropped.
 *
 * So a failed onboarding turn must do three things at once: read as Apollo speaking,
 * state plainly that the request did NOT happen (never imply a queue that does not
 * exist), and hand the words back so re-sending is one action. Same posture as
 * pieces_studio_unavailable and the hero-image fallback: claim nothing that was not
 * observed.
 */
export function buildOnboardingTurnFailureCopy({ userRequest = '', correlationId = null } = {}) {
  const request = String(userRequest || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  const lines = [
    'That one did not go through - the call I make to answer you failed, so nothing happened with what you just asked.',
    'Nothing was queued, nothing was created, and your onboarding step is exactly where it was.',
  ];
  if (request) {
    lines.push('', 'Here is what you asked, so you do not have to retype it:', `> ${request}`, '');
    lines.push('Send it again when you are ready and I will pick it straight back up.');
  } else {
    lines.push('', 'Send it again when you are ready and I will pick it straight back up.');
  }
  if (correlationId) lines.push('', `_Reference: ${correlationId}_`);
  return lines.join('\n');
}

/**
 * Decide how one /chat turn is routed.
 *
 * Returns `{ keyless: false }` for every non-onboarding turn, which leaves the
 * existing provider/vault resolution exactly as it was - BYOK users outside
 * onboarding are not affected by anything in this module.
 *
 * For an onboarding turn it returns `keyless: true` plus either:
 *   ok: true  -> use `transport` / `model`, and do not touch the vault at all; or
 *   ok: false -> refuse the turn with `message` (readable copy, no secret names).
 */
export function resolveGuidedOnboardingChatRoute({
  apollo = false,
  guidedOnboardingEngaged = false,
  requestedProvider = null,
  requestedModel = null,
  hasSivantsSession = false,
} = {}) {
  if (apollo !== true || guidedOnboardingEngaged !== true) {
    return { keyless: false, ok: true, transport: null, model: null, reason: 'not-guided-onboarding' };
  }
  const requested = String(requestedProvider || '').trim().toLowerCase() || null;
  if (!hasSivantsSession) {
    return {
      keyless: true,
      ok: false,
      transport: null,
      model: null,
      reason: 'no-sivants-session',
      requestedProvider: requested,
      message: ONBOARDING_NO_SESSION_MESSAGE,
    };
  }
  return {
    keyless: true,
    ok: true,
    transport: APOLLO_SIVANTS_TRANSPORT,
    model: APOLLO_ONBOARDING_TRANSPORT_MODEL,
    // Recorded so the log line can say what was asked for and what was overridden;
    // a request arriving with 'openai' is the signal that the picker default is
    // still provider-shaped upstream.
    requestedProvider: requested,
    requestedModel: String(requestedModel || '').trim() || null,
    overridden: requested !== null && requested !== APOLLO_SIVANTS_TRANSPORT,
    reason: 'guided-onboarding-covered',
  };
}
