// Guided onboarding must never resolve a BYOK provider or demand a user API key.
//
// The onboarding screen states, verbatim: "During alpha, everything's unlocked - no
// API keys or subscription needed." A first-run user is on Sivants credits with an
// empty vault. In ~/.orbit-sandbox conversation f2133702 two ordinary onboarding
// turns - a mind-change at the app-icon step, and a bare "yes" at the worlds offer -
// each came back as:
//
//   [Error: No API key for "openai". Open Vault and add a secret named "openai".]
//
// The call path, established from source and the live config:
//   1. APOLLO_DEFAULT_MODEL became 'gpt-5.6-luna' (commit 5eba82e6). Its
//      APOLLO_SUBSCRIPTION_MODELS row carries provider:'openai', requiresKey:false -
//      i.e. the picker advertises an OpenAI model as covered by the subscription.
//   2. getAvailableApolloModels() selects it (settings.apolloModel is unset for a new
//      user), the dashboard stores selectedModel.provider into
//      state.settings.apolloProvider, and apolloStreamChat posts
//      provider:'openai' to /chat.
//   3. src/chat.js has Sivants transport for exactly two providers - 'google' (JWT ->
//      api.sivants.com/flash/proxy) and Sivants-managed 'deepseek'. 'openai' falls to
//      getProviderApiKey(), which finds nothing, and to the catch-all refusal.
//   4. Most onboarding turns never reach that code because the server consumes them
//      and sets _apolloSkipReply. The two that failed were simply turns the rail did
//      not consume, so the model leg ran.
//
// The fix is deliberately absolute rather than "choose a better default provider":
// during guided onboarding the request's provider and model are not consulted at all.
// This file asserts that invariant directly - it is worth more than any single call
// site, because it is what stops the next provider-shaped default reintroducing this.
//
// Source assertions strip `//` comments first. A naive substring search over
// src/chat.js matches this file's own explanatory prose and has produced false
// results twice in this repo (see tests/qubic-build-terminal-capture.test.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  APOLLO_SIVANTS_TRANSPORT,
  APOLLO_ONBOARDING_TRANSPORT_MODEL,
  BYOK_PROVIDERS,
  ONBOARDING_NO_SESSION_MESSAGE,
  buildOnboardingTurnFailureCopy,
  isByokProvider,
  resolveGuidedOnboardingChatRoute,
} from '../src/apollo/onboarding-model-routing.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const chatSource = readFileSync(join(HERE, '..', 'src', 'chat.js'), 'utf8');
const chatCode = stripComments(chatSource);
const serverSource = readFileSync(join(HERE, '..', 'src', 'server.js'), 'utf8');

// Every provider the Apollo model picker can hand the client, plus the ones chat.js
// resolves from the vault. If ANY of these survives into an onboarding turn's route,
// a keyless user can be asked for a key.
const PROVIDERS_THE_CLIENT_CAN_SEND = [
  'openai', 'anthropic', 'google', 'deepseek', 'local', '', null, undefined, 'OpenAI', ' openai ',
];

// ── The invariant ──────────────────────────────────────────────────────────

test('no provider the client can send survives into a guided-onboarding turn', () => {
  for (const requestedProvider of PROVIDERS_THE_CLIENT_CAN_SEND) {
    const route = resolveGuidedOnboardingChatRoute({
      apollo: true,
      guidedOnboardingEngaged: true,
      requestedProvider,
      requestedModel: 'gpt-5.6-luna',
      hasSivantsSession: true,
    });
    assert.equal(route.keyless, true, `provider ${JSON.stringify(requestedProvider)} must route keyless`);
    assert.equal(route.ok, true);
    assert.equal(route.transport, APOLLO_SIVANTS_TRANSPORT);
    assert.equal(route.model, APOLLO_ONBOARDING_TRANSPORT_MODEL);
    assert.notEqual(route.model, 'gpt-5.6-luna', 'the requested model must not ride the covered transport');
  }
});

test('#6987: the default model is Luna AND covered, and onboarding STILL never trusts it', () => {
  // The upstream cause named in this file's header comment (APOLLO_DEFAULT_MODEL
  // naming an unrouted 'openai' row) was the keyless-onboarding half of a wider bug:
  // the SAME default also broke every keyless user OUTSIDE onboarding, since
  // non-onboarding turns resolve APOLLO_DEFAULT_MODEL directly with no guard at all.
  //
  // #6962 addressed that by repointing the default at gemini. #6987 reverted that:
  // the default is the product's choice (Luna - same price as gemini-3.1-flash-lite
  // and materially better, and Sivants' own covered model), and the real defect was
  // that chat.js had no covered transport for it. The transport is now wired
  // (tests/apollo-covered-luna-transport.test.mjs pins that end of it).
  //
  // The reason this test survives BOTH swings of the default is the point of it: the
  // guard in onboarding-model-routing.js must keep pinning its own transport/model
  // regardless of what the global default happens to be, because it defends against
  // ANY provider-shaped value reaching a guided-onboarding turn - a future default, a
  // stale client, a hand-edited setting - not against one particular constant. The
  // strongest version of that claim is exactly the one available now: the default is
  // back to the value that originally broke onboarding, and onboarding is still
  // unaffected by it. Proven below by feeding the route a request that already
  // matches the covered transport and model, and asserting the result is the pinned
  // one rather than a passthrough of what was asked.
  assert.match(
    serverSource,
    /const APOLLO_DEFAULT_MODEL = 'gpt-5\.6-luna';/,
    'APOLLO_DEFAULT_MODEL is expected to name Luna, the covered model the product wants as default',
  );
  assert.match(
    serverSource,
    /\{ id: APOLLO_DEFAULT_MODEL, displayName: 'GPT-5\.6 Luna', provider: 'openai', isDefault: true \}/,
    "the default subscription row is expected to be Luna's own row",
  );
  // Gemini stays listed as an explicit (non-default) subscription choice. The
  // previous pass also introduced a second constant, APOLLO_LUNA_MODEL_ID, to name
  // Luna while the default named gemini; with the default restored there is one
  // constant for one model again.
  assert.match(
    serverSource,
    /\{ id: 'gemini-3\.1-flash-lite', displayName: 'Gemini 3\.1 Flash Lite', provider: 'google' \}/,
    'gemini-3.1-flash-lite is expected to remain listed but no longer marked isDefault',
  );

  // The teeth: the default is once again 'openai'-shaped, and an onboarding turn
  // that arrives carrying it is still pinned away from it.
  const routeCarryingTheDefault = resolveGuidedOnboardingChatRoute({
    apollo: true,
    guidedOnboardingEngaged: true,
    requestedProvider: 'openai',
    requestedModel: 'gpt-5.6-luna',
    hasSivantsSession: true,
  });
  assert.equal(routeCarryingTheDefault.transport, APOLLO_SIVANTS_TRANSPORT,
    'a turn carrying the restored provider-shaped default must still be pinned to the onboarding transport');
  assert.equal(routeCarryingTheDefault.model, APOLLO_ONBOARDING_TRANSPORT_MODEL,
    'and to the onboarding model - /flash/proxy does not serve gpt-5.6-luna, so forwarding it verbatim would be a model/transport mismatch');
  assert.equal(routeCarryingTheDefault.overridden, true,
    'and the override must be recorded, so the log can say what was asked for');

  const route = resolveGuidedOnboardingChatRoute({
    apollo: true,
    guidedOnboardingEngaged: true,
    requestedProvider: APOLLO_SIVANTS_TRANSPORT,
    requestedModel: APOLLO_ONBOARDING_TRANSPORT_MODEL,
    hasSivantsSession: true,
  });
  assert.ok(!isByokProvider(route.model), 'the pinned model must not itself name a BYOK provider');
  assert.equal(route.transport, APOLLO_SIVANTS_TRANSPORT, 'onboarding still pins its own transport, not a passthrough of what was asked');
  assert.equal(route.model, APOLLO_ONBOARDING_TRANSPORT_MODEL, 'onboarding still pins its own model constant, not the global default');
});

test('#6987: the onboarding pin is not weakened just because the default is now covered', () => {
  // The tempting deletion, spelled out so it is refused explicitly: "openai is a
  // covered transport now, so onboarding can stop overriding it." That is the same
  // reasoning that produced the original incident - trusting the request's provider
  // because today's default happens to be routable. The pin must not consult the
  // request's provider at all, for ANY value, covered or not.
  const routingSource = readFileSync(join(HERE, '..', 'src', 'apollo', 'onboarding-model-routing.js'), 'utf8');
  const routingCode = stripComments(routingSource);
  assert.match(routingCode, /export const APOLLO_SIVANTS_TRANSPORT = 'openai';/,
    'the onboarding pin still names one transport');
  assert.match(routingCode, /export const APOLLO_ONBOARDING_TRANSPORT_MODEL = ORBIT_LUNA_MODEL;/,
    'onboarding pins covered Luna independently of the client selection');
  assert.equal(
    routingCode.includes('isSivantsCoveredOpenAiModel'),
    false,
    'the pin must not start making exceptions for models it believes are covered',
  );
  for (const requestedProvider of PROVIDERS_THE_CLIENT_CAN_SEND) {
    const r = resolveGuidedOnboardingChatRoute({
      apollo: true, guidedOnboardingEngaged: true,
      requestedProvider, requestedModel: 'gpt-5.6-luna', hasSivantsSession: true,
    });
    assert.equal(r.model, APOLLO_ONBOARDING_TRANSPORT_MODEL,
      `provider ${JSON.stringify(requestedProvider)} must not steer the onboarding model`);
  }
});

test('a keyless refusal never names a vault secret or an API key to buy', () => {
  const route = resolveGuidedOnboardingChatRoute({
    apollo: true,
    guidedOnboardingEngaged: true,
    requestedProvider: 'openai',
    hasSivantsSession: false,
  });
  assert.equal(route.keyless, true);
  assert.equal(route.ok, false);
  assert.equal(route.reason, 'no-sivants-session');

  const msg = route.message;
  assert.equal(msg, ONBOARDING_NO_SESSION_MESSAGE);
  assert.ok(!/Vault/i.test(msg), 'onboarding must never send a user to Vault - the flow just promised it is not needed');
  assert.ok(!/secret named/i.test(msg));
  for (const provider of BYOK_PROVIDERS) {
    assert.ok(
      !new RegExp(`\\b${provider}\\b`, 'i').test(msg),
      `the refusal must not name the provider "${provider}"`,
    );
  }
  // It must still be actionable, and it must be readable prose rather than an error dump.
  assert.match(msg, /Settings -> Account/);
  assert.match(msg, /never needs an API key/i);
  assert.ok(!/^\[?Error/.test(msg));
});

test('BYOK users outside onboarding are untouched', () => {
  for (const provider of ['openai', 'anthropic', 'deepseek']) {
    const notOnboarding = resolveGuidedOnboardingChatRoute({
      apollo: true,
      guidedOnboardingEngaged: false,
      requestedProvider: provider,
      requestedModel: 'gpt-5.6-luna',
      hasSivantsSession: true,
    });
    assert.equal(notOnboarding.keyless, false, 'a non-onboarding turn keeps its own provider resolution');
    assert.equal(notOnboarding.transport, null, 'nothing is pinned or rewritten outside onboarding');

    // A non-Apollo /chat turn (plain project chat) is likewise untouched, even during
    // onboarding - it is not the guided rail.
    const notApollo = resolveGuidedOnboardingChatRoute({
      apollo: false,
      guidedOnboardingEngaged: true,
      requestedProvider: provider,
      hasSivantsSession: true,
    });
    assert.equal(notApollo.keyless, false);
  }
});

// ── The wiring in src/chat.js ──────────────────────────────────────────────

test('chat.js pins the onboarding route BEFORE any vault lookup', () => {
  const pin = chatCode.indexOf('resolveGuidedOnboardingChatRoute({');
  const firstKeyLookup = chatCode.indexOf('getProviderApiKey(getSecret, provider, projectSlug)');
  assert.ok(pin !== -1, 'src/chat.js must consult the keyless onboarding route');
  assert.ok(firstKeyLookup !== -1, 'the BYOK lookup is expected to still exist for non-onboarding turns');
  assert.ok(
    pin < firstKeyLookup,
    'the onboarding pin must run before getProviderApiKey, or a keyless user still hits the vault',
  );
});

test('chat.js refuses an onboarding turn with copy, not a provider dump', () => {
  const refusalAt = chatCode.indexOf('if (!_onboardingRoute.ok) {');
  assert.ok(refusalAt !== -1, 'the refusal branch must exist');
  const refusal = chatCode.slice(refusalAt, refusalAt + 1400);
  assert.match(refusal, /message: _onboardingRoute\.message/, 'the refusal must send the routing module\'s copy');
  assert.match(refusal, /code: 'APOLLO_ONBOARDING_NO_SESSION'/);
  // It is also narrated into the onboarding stream, so it is not a silent drop.
  assert.match(refusal, /event: 'onboarding_turn_unserved'/);
  assert.match(chatCode, /provider = _onboardingRoute\.transport;/);
  assert.match(chatCode, /model = _onboardingRoute\.model;/);
});

test('the exact string the user saw is gone from the codebase', () => {
  // `No API key for "${provider}". Open Vault and add a secret named ${hint}.`
  assert.ok(
    !/No API key for "\$\{provider\}"\. Open Vault and add a secret named/.test(chatCode),
    'the raw provider-dump refusal must not survive anywhere on the /chat path',
  );
});

test('the remaining BYOK refusal is readable copy and is unreachable from onboarding', () => {
  assert.match(chatCode, /code: 'CHAT_PROVIDER_KEY_MISSING'/);
  assert.match(chatCode, /I couldn't send that: this chat is set to \$\{provider\}/);
  // It sits after the pin, so an onboarding turn has already returned or been rerouted.
  const pin = chatCode.indexOf('resolveGuidedOnboardingChatRoute({');
  assert.ok(pin < chatCode.indexOf("code: 'CHAT_PROVIDER_KEY_MISSING'"));
});

test('the Gemini boot-check reroute cannot re-open the hole under another provider name', () => {
  // Both reroute sites set provider='anthropic' / model='claude-haiku-4-5', which a
  // keyless user has no key for either.
  const guarded = chatCode.split('\n').filter((l) => l.includes('isGeminiDisabled') && l.includes('provider ==='));
  assert.ok(guarded.length >= 2, 'expected both Gemini reroute guards');
  for (const line of guarded) {
    assert.ok(
      /!_guidedOnboardingChatTurn|!_onboardingRoute\.keyless/.test(line),
      `Gemini reroute must exclude guided onboarding: ${line.trim()}`,
    );
  }
});

// ── The server-side onboarding model calls ─────────────────────────────────



// ── A general Orbit action taken DURING onboarding ─────────────────────────
//
// The user asked Apollo to queue a prompt mid-onboarding. That is not a guided step,
// so the rail does not consume the turn and it runs on the model leg - which carries
// orbit_queue_prompt in APOLLO_MODEL_FACING_TOOL_NAMES. The provider error was
// therefore reachable from a general action, not only from scripted steps, and the
// invariant has to hold for both.

test('a general Apollo action during onboarding routes keyless too', () => {
  // The routing decision deliberately has no notion of "which step" - being inside
  // guided onboarding is the whole condition, so an off-rail action cannot slip past
  // it by not matching a step.
  const route = resolveGuidedOnboardingChatRoute({
    apollo: true,
    guidedOnboardingEngaged: true,
    requestedProvider: 'openai',
    requestedModel: 'gpt-5.6-luna',
    hasSivantsSession: true,
  });
  assert.equal(route.keyless, true);
  assert.equal(route.transport, APOLLO_SIVANTS_TRANSPORT);
});

test('the chat.js gate keys on the whole guided flow, not just the question rail', () => {
  // apolloGuidedQuestionRail covers only Q1/Q2. Keying the pin on it would leave every
  // build/pieces/app-icon/foundation turn - and every general action taken during
  // them - on the provider path. This is the same mistake the spend-cap exemption
  // above it had to be widened out of.
  assert.match(
    chatCode,
    /const _guidedOnboardingChatTurn = _apollo === true && _guidedOnboardingEngaged;/,
  );
  const gate = chatCode.indexOf('const _guidedOnboardingChatTurn');
  assert.ok(gate !== -1);
  assert.ok(
    !/const _guidedOnboardingChatTurn = [^\n]*apolloGuidedQuestionRail/.test(chatCode),
    'the pin must not be scoped to the question rail',
  );
});

test('the question-rail model pin cannot leave an OpenAI provider on an onboarding turn', () => {
  // That block sets provider from the model id and has an explicit
  // `else if (/^gpt/i.test(_convoModel)) provider = 'openai';` branch, which a
  // settings.onboardingConvoModel value can reach. The keyless pin must run after it.
  const convoPin = chatCode.indexOf("provider = 'openai';");
  const keylessPin = chatCode.indexOf('resolveGuidedOnboardingChatRoute({');
  assert.ok(convoPin !== -1, 'the onboardingConvoModel provider inference is expected to still exist');
  assert.ok(convoPin < keylessPin, 'the keyless pin must be the last word on routing for onboarding turns');
});

// ── A failed onboarding turn must be readable, and must not be silent ──────

test('a failed onboarding turn reads as Apollo, not as an error dump', () => {
  const copy = buildOnboardingTurnFailureCopy({
    userRequest: 'queue a prompt to add a scoreboard to Qubic',
    correlationId: 'apollo-turn-abc123',
  });
  assert.ok(!/^\[?Error/.test(copy), 'never a raw [Error: ...] string');
  assert.ok(!/Vault/i.test(copy));
  assert.ok(!/API key/i.test(copy));
  for (const provider of BYOK_PROVIDERS) {
    assert.ok(!new RegExp(`\\b${provider}\\b`, 'i').test(copy), `must not name "${provider}"`);
  }
  // It must claim nothing that did not happen, and must hand the request back.
  assert.match(copy, /Nothing was queued/i);
  assert.match(copy, /onboarding step is exactly where it was/i);
  assert.match(copy, /> queue a prompt to add a scoreboard to Qubic/);
  assert.match(copy, /apollo-turn-abc123/);
});

test('the failure copy degrades cleanly with no request text', () => {
  const copy = buildOnboardingTurnFailureCopy({});
  assert.match(copy, /did not go through/i);
  assert.ok(!/^>/m.test(copy), 'no empty quote block when there is nothing to quote');
});

test('a failed onboarding turn is narrated into the onboarding stream, not just the SSE error', () => {
  // The silent-resume defect: the rail carried on afterwards with no acknowledgement
  // that anything had been asked. Broadcasting the failure as an apollo-onboarding-turn
  // puts it in the same stream the rail narrates into, so any later step message
  // follows an explicit acknowledgement.
  assert.match(
    chatCode,
    /if \(_guidedOnboardingChatTurn\) \{[\s\S]{0,900}buildOnboardingTurnFailureCopy\(\{/,
    'finish() must convert an onboarding turn failure into Apollo copy',
  );
  assert.match(chatCode, /event: 'onboarding_turn_unserved'/);
  assert.match(
    chatCode,
    /userRequest: _latestUserRequestText/,
    'the user\'s own words must be handed back rather than discarded',
  );
  assert.match(
    chatCode,
    /send\(\{ type: 'error', message: userFacingError \}\)/,
    'the SSE error must carry the readable copy, not the raw detail',
  );
  // The raw detail is still logged with a correlation id for an operator.
  assert.match(chatCode, /\[apollo:onboarding\] turn failed correlationId=/);
});
