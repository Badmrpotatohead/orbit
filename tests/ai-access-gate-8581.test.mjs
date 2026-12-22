// #8581 — the AI access gate: own key, subscription, or a running trial.
// Every case below stubs global fetch and inspects the actual outbound
// requests: which host, which key, and that a refused call sends nothing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AI_ACCESS_ALLOWED_CALL_TYPES, AI_ACCESS_CACHE_TTL_MS, AI_ACCESS_MEETING_SURFACE, AI_ACCESS_REQUIRED,
  AI_CHECKS_OFF_MESSAGE, aiTrialDaysLeft, configureAiAccessGate, createAiAccessAccount, createAiAccessGate,
  decideAiAccess,
} from '../src/ai-access-gate.js';

mkdirSync('.orbit/tmp', { recursive: true });
const directory = mkdtempSync(join(process.cwd(), '.orbit/tmp/ai-access-8581-'));
process.env.ORBIT_CONFIG_DIR = directory;
process.env.SIVANTS_JWT = 'jwt-fixture-account';
writeFileSync(join(directory, 'config.json'), JSON.stringify({ projects: {}, settings: {} }));
const queue = await import('../src/queue.js');
await queue.initQueue();
const configModule = await import('../src/config.js');
const { __sivantsDispatcherTest } = await import('../src/server.js');
const { chatOnce } = await import('../src/chat.js');
const { callModel } = await import('../src/benchmark-egress.js');
const { performQueuedPromptReview } = await import('../src/prompt-review-flow.js');
const { createMeetingAssistant } = await import('../src/plugins/meeting-assistant.js');
const { completionListEntry } = await import('../src/completion-list-response.js');

const DAY = 86_400_000;
const NOW = Date.now();
const body = { contents: [{ role: 'user', parts: [{ text: 'Check this.' }] }], generationConfig: { maxOutputTokens: 64 } };
const dispatchDeps = { loadConfigFn: () => ({ settings: {} }), deepseekEnabledFn: () => false, logFn: () => {}, recordApiUsageFn: () => {} };
const MODEL_HOSTS = ['api.sivants.com', 'api.anthropic.com', 'api.openai.com', 'generativelanguage.googleapis.com', 'api.deepseek.com'];

const ACCOUNTS = {
  subscribed: { aiAccess: { plan: 'subscribed', trialEndsAt: null } },
  trialRunning: { aiAccess: { plan: 'trial', trialEndsAt: new Date(NOW + 5 * DAY).toISOString() } },
  trialEnded: { aiAccess: { plan: 'trial', trialEndsAt: new Date(NOW - DAY).toISOString() } },
  missingField: { email: 'person@example.invalid', tier: 'Free' },
  none: { aiAccess: { plan: 'none', trialEndsAt: null } },
};

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

// Model traffic goes through global fetch; the account read goes through its
// own injected fetch so the two are counted separately.
function installNetwork({ proxyStatus = 200 } = {}) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const href = String(url);
    const headers = Object.fromEntries(Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    let parsed = null;
    try { parsed = init.body ? JSON.parse(init.body) : null; } catch { parsed = null; }
    requests.push({ url: href, host: new URL(href).host, headers, body: parsed });
    if (href === 'https://api.sivants.com/ai/llm-proxy') {
      if (proxyStatus !== 200) return json({ error: 'payment_required' }, proxyStatus);
      return json({ text: 'ok', content: [{ type: 'text', text: 'ok' }], usage: { inputTokens: 3, outputTokens: 2 }, creditsCharged: 0 });
    }
    if (href.startsWith('https://api.anthropic.com/')) return json({ content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 3, output_tokens: 2 }, stop_reason: 'end_turn' });
    if (href.startsWith('https://api.openai.com/') || href.startsWith('https://api.deepseek.com/')) {
      return json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
    }
    if (href.startsWith('https://generativelanguage.googleapis.com/')) return json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } });
    return json({});
  };
  return {
    requests,
    modelRequests: () => requests.filter((r) => MODEL_HOSTS.includes(r.host) && !r.url.includes('/auth/me') && !r.url.includes('/credits')),
    restore: () => { globalThis.fetch = original; },
  };
}

function installGate({ account = 'none', ownKeys = {}, signedIn = true, config = { projects: {} } } = {}) {
  const accountReads = [];
  const accountFetch = async (url, init) => {
    accountReads.push({ url: String(url), auth: init?.headers?.Authorization || null });
    if (account === 'offline') throw new TypeError('fetch failed');
    return json(ACCOUNTS[account] ?? {});
  };
  const gate = createAiAccessGate({
    getConfig: () => config,
    getSecret: (name) => ownKeys[name] || null,
    account: createAiAccessAccount({ resolveJwt: () => (signedIn ? 'jwt-fixture-account' : null), fetchFn: accountFetch }),
  });
  configureAiAccessGate(gate);
  return { gate, accountReads };
}

function callAllowed(callType, extra = {}) {
  const options = { callType, ...(callType === 'apollo_chat' ? { aiSurface: AI_ACCESS_MEETING_SURFACE } : {}), ...extra };
  return __sivantsDispatcherTest.callSivantsWithDeps(callType, body, options, dispatchDeps);
}

// Every call type config.js knows about, plus the allowed list itself.
function configCallTypes() {
  const types = new Set(AI_ACCESS_ALLOWED_CALL_TYPES);
  for (const [name, value] of Object.entries(configModule)) {
    if (!/CALL_?TYPE/i.test(name)) continue;
    if (Array.isArray(value)) value.forEach((t) => typeof t === 'string' && types.add(t));
    else if (value && typeof value === 'object') Object.keys(value).forEach((t) => types.add(t));
  }
  for (const t of configModule.getSivantsModelCallTypes()) types.add(t);
  return [...types];
}

test('catch-all: every config.js call type is refused on an account with no key and no plan, with zero outbound requests', async () => {
  const types = configCallTypes();
  // #8582 moved seven call types out of these tables (they are agent work now).
  assert.ok(types.length >= 10, `expected the config call-type tables, got ${types.join(',')}`);
  for (const account of ['none', 'missingField']) {
    const net = installNetwork();
    installGate({ account });
    try {
      for (const callType of types) {
        const expectedCode = callType === 'wiki_curator' ? 'CURATOR_COVERED_UNAVAILABLE' : AI_ACCESS_REQUIRED;
        await assert.rejects(callAllowed(callType), { code: expectedCode }, `callSivants ${callType}`);
        await assert.rejects(__sivantsDispatcherTest.callOpenAiSivants('gpt-6-luna', body, { callType }), (err) => err.code === AI_ACCESS_REQUIRED);
        await assert.rejects(__sivantsDispatcherTest.callAnthropicSivants('claude-haiku-5-5', body, { callType }), (err) => err.code === AI_ACCESS_REQUIRED);
        await assert.rejects(__sivantsDispatcherTest.callGeminiApi('gemini-3.5-flash', body, { callType }), (err) => err.code === AI_ACCESS_REQUIRED);
        await assert.rejects(__sivantsDispatcherTest.callDeepseekApi('deepseek-flash', { model: 'deepseek-flash', messages: [{ role: 'user', content: 'x' }] }, { callType }), (err) => err.code === AI_ACCESS_REQUIRED);
        await assert.rejects(chatOnce({ provider: 'anthropic', model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }], callType }), (err) => err.code === AI_ACCESS_REQUIRED);
      }
      assert.equal(net.requests.length, 0, `outbound: ${net.requests.map((r) => r.url).join(', ')}`);
    } finally { net.restore(); }
  }
});

test('catch-all: call types outside the allowed list never reach a provider on a subscribed or own-key account either', async () => {
  const outside = configCallTypes().filter((t) => !AI_ACCESS_ALLOWED_CALL_TYPES.includes(t));
  outside.push('daily_summary', 'reference_delta', 'handoff_summary', 'coordinator_decompose', 'voice_transcription', 'benchmark_run', 'other');
  for (const scenario of [{ account: 'subscribed' }, { account: 'subscribed', ownKeys: { anthropic: 'sk-own-anthropic' } }]) {
    const net = installNetwork();
    installGate(scenario);
    try {
      for (const callType of outside) {
        // #8582 — moved jobs are refused even before the gate (AGENT_WORK_ONLY).
        await assert.rejects(callAllowed(callType), (err) => (err.code === AI_ACCESS_REQUIRED && err.reason === 'call_type_not_allowed')
          || err.code === 'AGENT_WORK_ONLY', callType);
        // #8627a — a saved own key now works for every call type (see the own-key
        // tests below); without one these direct calls are still refused.
        if (scenario.ownKeys) continue;
        await assert.rejects(chatOnce({ provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'sk-own-anthropic', messages: [{ role: 'user', content: 'x' }], callType }), (err) => err.code === AI_ACCESS_REQUIRED);
        const egress = await callModel({ provider: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'sk-own-anthropic', messages: [{ role: 'user', content: 'x' }], callType });
        assert.equal(egress.ok, false);
        assert.equal(egress.code, AI_ACCESS_REQUIRED);
      }
      // apollo_chat belongs to the meeting assistant only.
      await assert.rejects(__sivantsDispatcherTest.callSivantsWithDeps('apollo_chat', body, { callType: 'apollo_chat' }, dispatchDeps), (err) => err.code === AI_ACCESS_REQUIRED);
      assert.equal(net.requests.length, 0, `outbound: ${net.requests.map((r) => r.url).join(', ')}`);
    } finally { net.restore(); }
  }
});

// The curator has its own subscription-only dispatch suite.
for (const callType of AI_ACCESS_ALLOWED_CALL_TYPES.filter(type => type !== 'wiki_curator')) {
  test(`${callType}: own key goes straight to the provider on that key; the account is never read`, async () => {
    const net = installNetwork();
    const { accountReads } = installGate({ account: 'subscribed', ownKeys: { anthropic: 'sk-own-anthropic' } });
    try {
      const result = await callAllowed(callType);
      assert.equal(result.candidates[0].content.parts[0].text, 'ok');
      const sent = net.modelRequests();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].url, 'https://api.anthropic.com/v1/messages');
      assert.equal(sent[0].headers['x-api-key'], 'sk-own-anthropic');
      assert.equal(sent[0].headers.authorization, undefined);
      assert.ok(!net.requests.some((r) => r.host === 'api.sivants.com'), 'never the Sivants proxy');
      assert.equal(accountReads.length, 0, 'Orbit account not consulted');
    } finally { net.restore(); }
  });

  for (const account of ['subscribed', 'trialRunning']) {
    test(`${callType}: ${account} goes through the Sivants proxy on the account session`, async () => {
      const net = installNetwork();
      const { accountReads } = installGate({ account });
      try {
        await callAllowed(callType);
        const sent = net.modelRequests();
        assert.equal(sent.length, 1, sent.map((r) => r.url).join(', '));
        assert.equal(sent[0].url, 'https://api.sivants.com/ai/llm-proxy');
        assert.equal(sent[0].headers.authorization, 'Bearer jwt-fixture-account');
        assert.equal(sent[0].body.callType, callType);
        assert.equal(accountReads.length, 1);
        assert.equal(accountReads[0].url, 'https://api.sivants.com/auth/me');
      } finally { net.restore(); }
    });
  }

  for (const account of ['trialEnded', 'missingField', 'none', 'offline']) {
    test(`${callType}: ${account} has no access and sends nothing`, async () => {
      const net = installNetwork();
      installGate({ account });
      try {
        await assert.rejects(callAllowed(callType), (err) => err.code === AI_ACCESS_REQUIRED && err.reason === 'no_access' && err.retryable === false);
        assert.equal(net.requests.length, 0);
      } finally { net.restore(); }
    });
  }

  test(`${callType}: signed out has no access and sends nothing`, async () => {
    const net = installNetwork();
    const { accountReads } = installGate({ account: 'subscribed', signedIn: false });
    try {
      await assert.rejects(callAllowed(callType), (err) => err.code === AI_ACCESS_REQUIRED);
      assert.equal(net.requests.length, 0);
      assert.equal(accountReads.length, 0);
    } finally { net.restore(); }
  });
}

test('own keys for each provider use that provider host and key, never Orbit', async () => {
  const cases = [
    { keys: { openai: 'sk-own-openai' }, url: 'https://api.openai.com/v1/chat/completions', check: (r) => r.headers.authorization === 'Bearer sk-own-openai' },
    { keys: { GEMINI_API_KEY: 'own-google' }, url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent', check: (r) => r.headers['x-goog-api-key'] === 'own-google' },
    { keys: { deepseek: 'sk-own-deepseek' }, url: 'https://api.deepseek.com/chat/completions', check: (r) => r.headers.authorization === 'Bearer sk-own-deepseek' },
  ];
  for (const { keys, url, check } of cases) {
    const net = installNetwork();
    installGate({ account: 'none', ownKeys: keys });
    try {
      await callAllowed('security_scan');
      const sent = net.modelRequests();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].url, url);
      assert.ok(check(sent[0]), JSON.stringify(sent[0].headers));
      assert.ok(!sent[0].url.includes('key='), 'key is a header, not a URL parameter');
    } finally { net.restore(); }
  }
});

// #8627a — the allowed list limits only the Sivants-paid route. A saved own key
// works for every call type; without one the call is refused before any request.
test('benchmark_run with a saved Google key reaches generativelanguage.googleapis.com on that key', async () => {
  const net = installNetwork();
  installGate({ account: 'subscribed', ownKeys: { GEMINI_API_KEY: 'own-google' } });
  try {
    const result = await callModel({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'own-google', messages: [{ role: 'user', content: 'x' }], callType: 'benchmark_run' });
    assert.equal(result.ok, true, result.error);
    const sent = net.modelRequests();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].host, 'generativelanguage.googleapis.com');
    assert.ok(sent[0].headers['x-goog-api-key'] === 'own-google' || sent[0].url.includes('own-google'), JSON.stringify(sent[0].headers));
    assert.ok(!net.requests.some((r) => r.host === 'api.sivants.com'));
  } finally { net.restore(); }
});

test('benchmark_run with no saved key is refused before any request, even on a subscribed account', async () => {
  for (const account of ['none', 'subscribed']) {
    const net = installNetwork();
    installGate({ account });
    try {
      const result = await callModel({ provider: 'gemini', model: 'gemini-3.5-flash', apiKey: 'unsaved-key', messages: [{ role: 'user', content: 'x' }], callType: 'benchmark_run' });
      assert.equal(result.ok, false);
      assert.equal(result.code, AI_ACCESS_REQUIRED);
      assert.equal(net.requests.length, 0);
    } finally { net.restore(); }
  }
});

test('own key works for coordinator_decompose and voice_transcription on that provider host and key', async () => {
  const cases = [
    { callType: 'coordinator_decompose', provider: 'anthropic', model: 'claude-haiku-5-5', keys: { anthropic: 'sk-own-anthropic' }, host: 'api.anthropic.com', check: (r) => r.headers['x-api-key'] === 'sk-own-anthropic' },
    { callType: 'voice_transcription', provider: 'openai', model: 'gpt-6-luna', keys: { openai: 'sk-own-openai' }, host: 'api.openai.com', check: (r) => r.headers.authorization === 'Bearer sk-own-openai' },
  ];
  for (const { callType, provider, model, keys, host, check } of cases) {
    const net = installNetwork();
    installGate({ account: 'none', ownKeys: keys });
    try {
      await chatOnce({ provider, model, apiKey: Object.values(keys)[0], messages: [{ role: 'user', content: 'x' }], callType });
      const sent = net.modelRequests();
      assert.equal(sent.length, 1, callType);
      assert.equal(sent[0].host, host);
      assert.ok(check(sent[0]), JSON.stringify(sent[0].headers));
    } finally { net.restore(); }
    // Same call with no saved key for that provider: refused, nothing sent.
    const refusedNet = installNetwork();
    installGate({ account: 'subscribed' });
    try {
      await assert.rejects(chatOnce({ provider, model, apiKey: 'unsaved', messages: [{ role: 'user', content: 'x' }], callType }), (err) => err.code === AI_ACCESS_REQUIRED);
      assert.equal(refusedNet.requests.length, 0);
    } finally { refusedNet.restore(); }
  }
});

test('the per-project off switch still applies to an own-key call of a paid check type', async () => {
  const gate = createAiAccessGate({
    getConfig: () => ({ projects: { p: { settings: { paidLlmVerification: false } } } }),
    getSecret: (name) => (name === 'anthropic' ? 'sk-own-anthropic' : null),
  });
  await assert.rejects(gate.authorizeOwnKey({ callType: 'semantic_diff', provider: 'anthropic', project: 'p' }), (err) => err.reason === 'paid_verification_off');
  assert.equal(decideAiAccess({ callType: 'benchmark_run', ownKey: { provider: 'google', key: 'k' } }).route, 'own_key');
  assert.equal(decideAiAccess({ callType: 'benchmark_run', aiAccess: ACCOUNTS.subscribed.aiAccess }).allowed, false, 'never the Sivants route');
});

test("Orbit's provisioned Google key is not the person's own key", async () => {
  const net = installNetwork();
  installGate({ account: 'none', ownKeys: { 'sivants-google-api-key': 'orbit-held-key' } });
  try {
    await assert.rejects(callAllowed('apollo_review'), (err) => err.code === AI_ACCESS_REQUIRED);
    assert.equal(net.requests.length, 0);
  } finally { net.restore(); }
});

test('the per-project paidLlmVerification setting still turns paid checks off, even with an own key', async () => {
  const net = installNetwork();
  installGate({ account: 'subscribed', ownKeys: { anthropic: 'sk-own-anthropic' }, config: { projects: { p: { settings: { paidLlmVerification: false } } } } });
  try {
    for (const callType of ['apollo_review', 'presence_check', 'semantic_diff']) {
      await assert.rejects(callAllowed(callType, { project: 'p' }), (err) => err.code === AI_ACCESS_REQUIRED && err.reason === 'paid_verification_off');
    }
    assert.equal(net.requests.length, 0);
  } finally { net.restore(); }
});

test('a 402 is not retried or sent to another provider, and re-reads the plan at once', async () => {
  const net = installNetwork({ proxyStatus: 402 });
  const { accountReads } = installGate({ account: 'subscribed' });
  try {
    await assert.rejects(callAllowed('security_scan'));
    assert.equal(net.modelRequests().length, 1, net.modelRequests().map((r) => r.url).join(', '));
    assert.equal(accountReads.length, 2, 'cached plan read, then a forced re-read after the 402');
  } finally { net.restore(); }
});

test('the plan is cached for at most 15 minutes', async () => {
  let now = NOW;
  let reads = 0;
  const account = createAiAccessAccount({ resolveJwt: () => 'jwt', now: () => now, fetchFn: async () => { reads += 1; return json(ACCOUNTS.subscribed); } });
  await account.read();
  now += AI_ACCESS_CACHE_TTL_MS - 1;
  await account.read();
  assert.equal(reads, 1);
  now += 2;
  await account.read();
  assert.equal(reads, 2);
  assert.equal(AI_ACCESS_CACHE_TTL_MS, 15 * 60 * 1000);
});

test('the decision table: missing or unreadable aiAccess never grants access', () => {
  const allowed = { callType: 'apollo_review' };
  for (const aiAccess of [undefined, null, {}, { plan: 'trial' }, { plan: 'trial', trialEndsAt: 'not-a-date' }, { plan: 'gold' }, 'subscribed']) {
    assert.equal(decideAiAccess({ ...allowed, aiAccess }).allowed, false, JSON.stringify(aiAccess));
  }
  assert.equal(decideAiAccess({ ...allowed, aiAccess: ACCOUNTS.subscribed.aiAccess }).route, 'sivants');
  assert.equal(decideAiAccess({ ...allowed, aiAccess: ACCOUNTS.trialRunning.aiAccess }).route, 'sivants');
  assert.equal(decideAiAccess({ ...allowed, ownKey: { provider: 'openai', key: 'k' }, aiAccess: null }).route, 'own_key');
  assert.equal(aiTrialDaysLeft(ACCOUNTS.trialRunning.aiAccess, NOW), 5);
});

test('without access the prompt review is skipped and the prompt still goes to approval', async () => {
  const net = installNetwork();
  installGate({ account: 'trialEnded' });
  try {
    let dispatched = 0;
    const result = await __sivantsDispatcherTest.generatePromptReview('[Orbit] Prompt #1 — x\ncomplexity: high\naudit: false\n', {}, {
      callSivantsFn: async () => { dispatched += 1; return {}; },
      resolvePromptReviewModelFn: () => 'gpt-6-luna',
      resolvePromptReviewApiKeyFn: () => null,
      loadConfigFn: () => ({}),
      config: { projects: {} },
      readQueueRows: () => [],
      project: 'p',
    });
    assert.equal(dispatched, 0);
    assert.equal(result.verdict, 'AI_CHECKS_OFF');
    assert.equal(result.fullText, AI_CHECKS_OFF_MESSAGE);
    assert.equal(net.requests.length, 0);

    const statuses = [];
    await performQueuedPromptReview({
      promptId: 7, promptContent: 'x', project: 'p', reviewCfg: {},
      callGeminiReview: async () => result,
      queueUpdateStatus: (_id, status) => statuses.push(status),
      updatePromptReview: () => {},
    });
    assert.deepEqual(statuses, ['pending_approval']);
  } finally { net.restore(); }
});

test("the meeting assistant's Apollo route shows the checks-off message; its other agent routes keep working", async () => {
  let dispatched = 0;
  const service = createMeetingAssistant({
    resolveModel: () => 'claude-haiku-5-5', hasSession: () => true, provider: 'anthropic',
    getAccess: async () => ({ allowed: false, reason: 'no_access' }),
    call: async () => { dispatched += 1; return {}; },
    externalAgents: { 'claude-api': { id: 'claude-api', getStatus: () => ({ available: true, model: 'claude-opus-5', provider: 'anthropic' }) } },
  });
  const apollo = await service.getStatus({ agent: 'sivants' });
  assert.equal(apollo.available, false);
  assert.equal(apollo.unavailableReason, AI_CHECKS_OFF_MESSAGE);
  await assert.rejects(service.ask({ segments: [], history: [], agent: 'sivants', goal: 'x', sessionId: 's' }), (err) => err.code === AI_ACCESS_REQUIRED || err.code === 'MEETING_ASSISTANT_INPUT');
  assert.equal(dispatched, 0);
  const ownClaude = await service.getStatus({ agent: 'claude-api' });
  assert.equal(ownClaude.available, true);

  const ownKey = createMeetingAssistant({
    resolveModel: () => 'claude-haiku-5-5', hasSession: () => false, provider: 'anthropic',
    getAccess: async () => ({ allowed: true, route: 'own_key', provider: 'anthropic' }),
    call: async () => ({}),
  });
  assert.equal((await ownKey.getStatus({ agent: 'sivants' })).available, true, 'own key needs no Sivants sign-in');
});

test('completed runs carry the checks-off note through the list payload', () => {
  const entry = completionListEntry({
    number: '1',
    checks: {
      highFindings: 0, worstSeverity: null, aiChecksOff: AI_CHECKS_OFF_MESSAGE,
      semantic_diff: { source: 'semantic_diff', status: 'ai_access_off', didNotRun: true, aiAccessOff: true },
      presence_check: { source: 'presence_check', status: 'clean', findingCount: 0 },
    },
  });
  assert.equal(entry.checks.aiChecksOff, AI_CHECKS_OFF_MESSAGE);
  assert.equal(entry.checks.semantic_diff.aiAccessOff, true);
  assert.equal(entry.checks.presence_check.aiAccessOff, undefined);
});
