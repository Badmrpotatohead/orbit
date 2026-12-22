// The Apollo default model is GPT-5.6 Luna, and Luna is CARRIED, not sold to the user.
//
// A keyless user's Apollo chat died with:
//   No API key for "openai". Open Vault and add a secret named "openai".
// APOLLO_DEFAULT_MODEL is 'gpt-5.6-luna', its APOLLO_SUBSCRIPTION_MODELS row is
// provider:'openai', the dashboard posts provider:'openai' to /chat, and src/chat.js
// carried Sivants transport for exactly two providers - 'google' (JWT ->
// /flash/proxy) and managed 'deepseek'. 'openai' fell through to getProviderApiKey().
//
// A previous pass "fixed" this by repointing APOLLO_DEFAULT_MODEL at
// gemini-3.1-flash-lite. That treated the symptom. The product owner's position is
// that Luna is the right default - same price as 3.1, materially better - and it is
// Sivants' own covered model. The defect was that server.js's callOpenAiSivants (the
// covered /ai/llm-proxy transport, spend gate and usage settlement already inside it)
// had never been wired into the chat route at all.
//
// This file pins the end state: a keyless user on the default model can chat AND use
// Apollo's tools, spend gating intact, and a BYOK user is untouched.
//
// Source assertions strip `//` comments first. A naive substring search over these
// files matches the explanatory prose above and in the sources themselves, and has
// produced false results four times in this repo (see
// tests/qubic-build-terminal-capture.test.mjs).

import './helpers/ai-access-test-gate.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isSivantsCoveredOpenAiModel,
  resolveCoveredOpenAiRoute,
  resolveApolloActionsEnabled,
} from '../src/chat.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const serverCode = stripComments(readFileSync(join(HERE, '..', 'src', 'server.js'), 'utf8'));
const chatCode = stripComments(readFileSync(join(HERE, '..', 'src', 'chat.js'), 'utf8'));

// Slice one named function's body out of a source, so occurrence counts inside it
// cannot be satisfied by an identical call somewhere else in a 77k-line file.
function functionBody(code, signature) {
  const start = code.indexOf(signature);
  assert.notEqual(start, -1, `${signature} not found`);
  let depth = 0;
  // Start past the signature: a default parameter value like `options = {}` puts a
  // brace inside the signature itself, which would otherwise be read as the body.
  let i = code.indexOf('{', start + signature.length);
  assert.notEqual(i, -1, `no body for ${signature}`);
  const open = i;
  for (; i < code.length; i += 1) {
    if (code[i] === '{') depth += 1;
    else if (code[i] === '}') { depth -= 1; if (depth === 0) return code.slice(open, i + 1); }
  }
  throw new Error(`unbalanced body for ${signature}`);
}

const countOf = (haystack, needle) => haystack.split(needle).length - 1;

// ── 1. The default is Luna, and its row is the default row ──────────────────

test('APOLLO_DEFAULT_MODEL is GPT-6 Luna', () => {
  assert.match(
    serverCode,
    /const APOLLO_DEFAULT_MODEL = 'gpt-6-luna';/,
    'the product default is Luna - same price as gemini-3.1-flash-lite and materially better',
  );
});

test("Luna's subscription row is the default row, and it is the only default row", () => {
  assert.match(
    serverCode,
    /\{ id: APOLLO_DEFAULT_MODEL, displayName: 'GPT-6 Luna', provider: 'openai', isDefault: true \}/,
    'the Luna row must carry isDefault, not a google row standing in for it',
  );
  assert.equal(
    countOf(serverCode, 'isDefault: true'),
    1,
    'exactly one APOLLO_SUBSCRIPTION_MODELS row may be the default',
  );
  assert.match(
    serverCode,
    /\{ id: 'gemini-3\.1-flash-lite', displayName: 'Gemini 3\.1 Flash Lite', provider: 'google' \}/,
    'gemini stays a listed subscription choice, just not the default',
  );
});

test('the previous pass\'s second constant is gone, not left fighting the first', () => {
  assert.equal(
    countOf(serverCode, 'APOLLO_LUNA_MODEL_ID'),
    0,
    'APOLLO_LUNA_MODEL_ID was introduced to name Luna while the default named gemini; '
    + 'with the default restored, two constants for one model can only drift apart',
  );
});

// ── 2. A covered OpenAI turn routes to the proxy, and never needs a key ─────

test('Luna is a covered model; an arbitrary OpenAI model is not', () => {
  assert.equal(isSivantsCoveredOpenAiModel('gpt-5.6-luna'), true);
  assert.equal(isSivantsCoveredOpenAiModel(' gpt-5.6-luna '), true, 'whitespace must not decide coverage');
  assert.equal(isSivantsCoveredOpenAiModel('gpt-4o'), false, 'coverage is a fact about Sivants, not about OpenAI');
  assert.equal(isSivantsCoveredOpenAiModel(null), false);
});

test('an openai turn WITH a Sivants JWT is covered and asks for no key', () => {
  const route = resolveCoveredOpenAiRoute({
    apollo: true,
    provider: 'openai',
    model: 'gpt-5.6-luna',
    hasSivantsSession: true,
    hasByokKey: false,
  });
  assert.equal(route.applies, true);
  assert.equal(route.covered, true, 'a signed-in keyless user on the default model must be carried');
  assert.equal(route.needsKey, false, 'the covered path must never resolve a vault secret');
});

test('the JWT wins over a BYOK key, exactly as the google adapter does', () => {
  const route = resolveCoveredOpenAiRoute({
    apollo: true,
    provider: 'openai',
    model: 'gpt-5.6-luna',
    hasSivantsSession: true,
    hasByokKey: true,
  });
  assert.equal(route.covered, true, 'the google adapter checks the JWT before any vault key; openai matches it');
});

test('an openai turn with NO JWT and a BYOK key still uses the key', () => {
  const route = resolveCoveredOpenAiRoute({
    apollo: true,
    provider: 'openai',
    model: 'gpt-5.6-luna',
    hasSivantsSession: false,
    hasByokKey: true,
  });
  assert.equal(route.covered, false, 'no session means no covered transport');
  assert.equal(route.needsKey, false, 'the user has their own key; nothing is demanded of them');
  assert.equal(route.reason, 'byok');
});

test('a BYOK user on a non-covered OpenAI model is not touched at all', () => {
  for (const model of ['gpt-4o', 'o3', '', null]) {
    const route = resolveCoveredOpenAiRoute({
      apollo: true, provider: 'openai', model, hasSivantsSession: true, hasByokKey: true,
    });
    assert.equal(route.applies, false, `model ${JSON.stringify(model)} must keep its existing key resolution`);
  }
});

test('a non-Apollo /chat caller is never diverted onto Sivants credits', () => {
  const route = resolveCoveredOpenAiRoute({
    apollo: false, provider: 'openai', model: 'gpt-5.6-luna', hasSivantsSession: true, hasByokKey: true,
  });
  assert.equal(route.applies, false, 'a generic chat turn must not silently start spending credits');
});

test('the chat route consults the covered resolver before any openai key demand', () => {
  assert.match(
    chatCode,
    /resolveCoveredOpenAiRoute\(\{[\s\S]{0,400}?hasSivantsSession: !!_jwt/,
    'the route must decide coveredness from the JWT, not from the vault',
  );
  assert.match(
    chatCode,
    /openAiSivantsCovered = true;/,
    'the covered decision must be recorded for the transport and billing to read',
  );
});

// ── 3. The spend gate and usage accounting run exactly once ─────────────────

test('the spend gate lives in exactly one place on the covered path', () => {
  const body = functionBody(serverCode, 'async function callOpenAiSivants(model, requestBody, options = {})');
  assert.equal(
    countOf(body, 'assertSivantsSpendAllowed'),
    1,
    'the covered OpenAI transport must assert the spend gate exactly once per call',
  );
  assert.equal(
    countOf(body, 'gate?.settle('),
    1,
    'and settle it exactly once',
  );
  assert.equal(
    countOf(chatCode, 'assertSivantsSpendAllowed'),
    0,
    'src/chat.js must NOT re-assert the gate: the transport owns it, and a second '
    + 'assertion would double-charge a credits product',
  );
});

test('chat.js reaches the covered transport by injection, not by re-implementing it', () => {
  assert.match(
    chatCode,
    /export function mountChatRoutes\(app, \{[^)]*callOpenAiSivants = null/,
    'the transport is a dependency of the route, so there is one implementation',
  );
  assert.equal(
    countOf(chatCode, 'api.sivants.com/ai/llm-proxy'),
    0,
    'chat.js must not post to the llm-proxy itself - that would duplicate the gate',
  );
  assert.equal(
    countOf(chatCode, 'callOpenAiSivantsFn('),
    1,
    'exactly one call site for the covered transport',
  );
});

test('the covered path does NOT go through callSivants, which would double-record usage', () => {
  const once = functionBody(chatCode, 'async function callOpenAiSivantsOnce(');
  assert.equal(
    countOf(once, 'callSivants('),
    0,
    'callSivants also calls _recordApiUsage, and the /chat loop already records '
    + "apollo_chat usage for provider 'openai' - routing through it would write two rows",
  );
  assert.match(
    chatCode,
    /\['anthropic', 'openai', 'google'\]\.includes\(provider\)/,
    "the loop's single api_usage recorder must still cover 'openai'",
  );
});

test('a covered turn is billed to Sivants, not recorded as BYOK', () => {
  assert.match(
    chatCode,
    /const usesSivantsProxy = \(recordProvider === 'google' && !!sivantsJwt\)[\s\S]{0,160}?recordProvider === 'openai' && openAiSivantsCovered/,
    'billingSource must treat a covered openai turn the same as a covered google turn',
  );
});

// ── 4. Apollo's tool surface is live for a covered Luna turn ────────────────

test('apolloActionsEnabled is true for a covered Luna turn', () => {
  assert.equal(
    resolveApolloActionsEnabled({
      apollo: true, coveredSivantsTurn: true, provider: 'openai',
      deepseekChatEnabled: false, guidedQuestionRail: false,
    }),
    true,
    'this is the check that made "queue a prompt" do nothing: it must ask about '
    + 'coveredness, not about Google',
  );
});

test('coveredness, not Google, is the predicate - but BYOK Google keeps its actions', () => {
  assert.equal(
    resolveApolloActionsEnabled({ apollo: true, coveredSivantsTurn: false, provider: 'google' }),
    true,
    'BYOK Google has always had the action surface and must keep it',
  );
  assert.equal(
    resolveApolloActionsEnabled({ apollo: true, coveredSivantsTurn: true, provider: 'deepseek' }),
    true,
    'every covered transport carries the action surface',
  );
  assert.equal(
    resolveApolloActionsEnabled({ apollo: true, coveredSivantsTurn: false, provider: 'openai' }),
    false,
    'an uncovered BYOK openai turn is not an Apollo covered turn',
  );
});

test('the opt-outs that predate this change still opt out', () => {
  assert.equal(
    resolveApolloActionsEnabled({ apollo: false, coveredSivantsTurn: true, provider: 'openai' }),
    false,
    'non-Apollo turns have no action surface',
  );
  assert.equal(
    resolveApolloActionsEnabled({ apollo: true, coveredSivantsTurn: true, provider: 'openai', deepseekChatEnabled: true }),
    false,
    'the DeepSeek dispatch runs its own loop',
  );
  assert.equal(
    resolveApolloActionsEnabled({ apollo: true, coveredSivantsTurn: true, provider: 'openai', guidedQuestionRail: true }),
    false,
    'the guided question rail is deterministic and takes no actions',
  );
});

// ── 5. The covered turn is genuinely equipped, not merely allowed ───────────

test('the covered OpenAI turn is shaped and fed like the covered google turn', () => {
  assert.match(
    chatCode,
    /let wireProvider = openAiSivantsCovered \|\| anthropicSivantsCovered \? 'google' : provider;/,
    'the covered transport is fed a Gemini-shaped body, so shaping must follow the '
    + 'wire format while `provider` stays honestly openai for billing',
  );
  for (const site of [
    'toApiMessages(wireProvider, messages)',
    'formatToolsForProvider(wireProvider,',
    'appendToolMessages(wireProvider,',
    'appendToolFailureGuidance(wireProvider,',
  ]) {
    assert.ok(chatCode.includes(site), `${site} must use the wire format, not the requested provider`);
  }
});

test('tools reach the covered proxy instead of being silently dropped', () => {
  const payload = functionBody(serverCode, 'function buildOpenAiSivantsProxyPayload(model, requestBody, options = {})');
  assert.match(
    payload,
    /geminiToolsToOpenAiTools\(requestBody\.tools/,
    'a caller that supplies functionDeclarations must have them forwarded; dropping '
    + 'them reads downstream as "the model chose not to call a tool"',
  );
  assert.match(payload, /tools, tool_choice: toolChoice/, 'and offered to the model');
  const call = functionBody(serverCode, 'async function callOpenAiSivants(model, requestBody, options = {})');
  assert.match(
    call,
    /openAiToolCallsToGeminiParts\(/,
    'and the tool calls that come back must be mapped into the Gemini shape every '
    + 'existing caller already parses',
  );
});

test('a tool-carrying history is not flattened into text on the way out', () => {
  const payload = functionBody(serverCode, 'function buildOpenAiSivantsProxyPayload(model, requestBody, options = {})');
  assert.match(
    payload,
    /_hasGeminiToolParts\(requestBody\.contents\)/,
    'the plain map() below keeps only part.text, so a functionCall/functionResponse '
    + 'history must take the bridge instead or the agentic loop loses its own turns',
  );
});
