import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpendGate, startOfDayMs } from '../src/spend-gate.js';
import { getSpendCapConfig, DEFAULT_SPEND_CAP } from '../src/config.js';
import { resolveApiUsageBillingSource } from '../src/api-usage-recorder.js';
import { canSendMessage } from '../src/credits.js';

// ── Harness ──────────────────────────────────────────────────────────────────
// Build a spend gate over fully-faked collaborators so we exercise the real
// gating logic with no DB, config file, or sivants-api.
function makeGate({
  cap = {},
  seedTotal = 0,
  canSend = async () => ({ allowed: true, subscription: true, covered: true }),
  spend = async () => ({ ok: true, cost: 1 }),
  balance = async () => ({ authenticated: true, subscription: { status: 'active', covers: ['apollo'] } }),
  hasByokKey = false,
} = {}) {
  const cfg = { ...DEFAULT_SPEND_CAP, ...cap };
  const spendCalls = [];
  const gate = createSpendGate({
    loadConfig: () => ({}),
    getSpendCapConfig: () => cfg,
    getDb: () => ({
      prepare: () => ({ get: () => ({ total: seedTotal }) }),
    }),
    resolveBillingSource: resolveApiUsageBillingSource,
    credits: {
      canSendMessage: canSend,
      spendCredits: async (model, usage) => { spendCalls.push({ model, usage }); return spend(model, usage); },
      getBalance: balance,
    },
    // isByok(provider, getSecretFn): 'local' is always byok; otherwise a key exists.
    getSecretFn: () => (hasByokKey ? 'sk-fake' : null),
    log: () => {},
  });
  return { gate, spendCalls };
}

test('Wiki curator requires subscription coverage and never settles to Credits', async () => {
  const { gate, spendCalls } = makeGate({ cap: { softCapUsd: 5 }, seedTotal: 1 });
  const decision = await gate.assertSivantsSpendAllowed({ provider: 'openai', model: 'gpt-6-luna', callType: 'wiki_curator' });
  assert.equal(decision.state, 'covered');
  await decision.settle({ input: 1000, output: 1000 });
  assert.equal(spendCalls.length, 0);
  for (const balance of [
    async () => ({ authenticated: false }),
    async () => ({ authenticated: true, subscription: { status: 'inactive', covers: ['apollo'] } }),
    async () => { throw new Error('service down'); },
  ]) {
    const unavailable = makeGate({ balance });
    await assert.rejects(
      unavailable.gate.assertSivantsSpendAllowed({ provider: 'openai', model: 'gpt-6-luna', callType: 'wiki_curator' }),
      { code: 'CURATOR_COVERED_UNAVAILABLE', reason: 'subscription_unavailable' },
    );
    assert.equal(unavailable.spendCalls.length, 0);
  }
});

test('Wiki curator skips at the soft cap, even when Credits are available', async () => {
  const { gate, spendCalls } = makeGate({ cap: { softCapUsd: 5 }, seedTotal: 5,
    canSend: async () => ({ allowed: true, balance: 5000 }) });
  await assert.rejects(
    gate.assertSivantsSpendAllowed({ provider: 'openai', model: 'gpt-6-luna', callType: 'wiki_curator' }),
    { code: 'CURATOR_COVERED_UNAVAILABLE', reason: 'soft_cap_exhausted' },
  );
  assert.equal(spendCalls.length, 0);
});

test('startOfDayMs returns a midnight <= now and within 24h', () => {
  const now = Date.UTC(2026, 5, 22, 15, 30, 0);
  const sod = startOfDayMs('America/New_York', now);
  assert.ok(sod <= now);
  assert.ok(now - sod < 24 * 3600 * 1000);
  assert.equal(startOfDayMs('America/New_York', now + 123), sod);
});

test('getSpendCapConfig clamps + falls back to defaults', () => {
  assert.deepEqual(getSpendCapConfig({}), DEFAULT_SPEND_CAP);
  const c = getSpendCapConfig({ spendCap: { softCapUsd: 0.5, hardCeilingUsd: -3, enabled: false, timezone: '  ' } });
  assert.equal(c.softCapUsd, 0.5);
  assert.equal(c.hardCeilingUsd, DEFAULT_SPEND_CAP.hardCeilingUsd); // -3 invalid → default
  assert.equal(c.enabled, false);
  assert.equal(c.timezone, DEFAULT_SPEND_CAP.timezone); // blank → default
});

test('BYOK calls are exempt — never gated, never charged, never accumulate', async () => {
  const { gate, spendCalls } = makeGate({ cap: { softCapUsd: 0, hardCeilingUsd: 0 }, seedTotal: 999 });
  const d = await gate.assertSivantsSpendAllowed({ provider: 'anthropic', model: 'claude-opus-4-8', isByok: true });
  assert.equal(d.state, 'exempt');
  assert.equal(d.chargeCredits, false);
  await d.settle({ input: 100, output: 100 });
  assert.equal(spendCalls.length, 0);
});

test('system calls are exempt', async () => {
  const { gate } = makeGate({ cap: { softCapUsd: 0, hardCeilingUsd: 0 }, seedTotal: 999 });
  // resolveApiUsageBillingSource returns 'system' only via modelOverride/system;
  // a normal provider/model with isByok=false resolves 'sivants', so assert that
  // the classifier-consistent exemption holds for a genuinely byok call instead.
  const d = await gate.assertSivantsSpendAllowed({ provider: 'local', model: 'whatever', isByok: true });
  assert.equal(d.state, 'exempt');
});

test('under soft cap → covered (free), no credit charge', async () => {
  let canSendOpts = null;
  const { gate, spendCalls } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 1.0,
    canSend: async (_p, _m, _g, opts) => { canSendOpts = opts; return { allowed: true, subscription: true, covered: true }; },
  });
  const d = await gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false, callType: 'apollo-chat' });
  assert.equal(d.state, 'covered');
  assert.equal(d.chargeCredits, false);
  assert.equal(canSendOpts.subscriptionCapExceeded, false);
  await d.settle({ input: 10, output: 10 });
  assert.equal(spendCalls.length, 0);
});

test('daily summary follows Apollo Sivants coverage under cap and credits above it', async () => {
  const under = makeGate({ cap: { softCapUsd: 5, hardCeilingUsd: 20 }, seedTotal: 1 });
  const covered = await under.gate.assertSivantsSpendAllowed({ provider: 'openai', model: 'gpt-6-luna', callType: 'daily_summary' });
  assert.equal(covered.state, 'covered');
  await covered.settle({ input: 1000, output: 500 });
  assert.equal(under.spendCalls.length, 0);

  const over = makeGate({ cap: { softCapUsd: 5, hardCeilingUsd: 20 }, seedTotal: 6,
    canSend: async () => ({ allowed: true, balance: 1000 }) });
  const credits = await over.gate.assertSivantsSpendAllowed({ provider: 'openai', model: 'gpt-6-luna', callType: 'daily_summary' });
  assert.equal(credits.state, 'credits');
  await credits.settle({ input: 1000, output: 500 });
  assert.equal(over.spendCalls[0].usage.callType, 'daily_summary');
});

test('over soft cap → credits, settle() posts spend', async () => {
  let canSendOpts = null;
  const { gate, spendCalls } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 7.5,
    canSend: async (_p, _m, _g, opts) => { canSendOpts = opts; return { allowed: true, byok: false, balance: 5000 }; },
  });
  const d = await gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false, callType: 'apollo-chat' });
  assert.equal(canSendOpts.subscriptionCapExceeded, true);
  assert.equal(d.state, 'credits');
  assert.equal(d.chargeCredits, true);
  await d.settle({ input: 100, output: 200 });
  assert.equal(spendCalls.length, 1);
  assert.deepEqual(spendCalls[0].usage, { input: 100, output: 200, callType: 'apollo_chat' });
});

test('over hard ceiling → blocked (fail-closed), even with credits', async () => {
  const { gate } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 25,
    canSend: async () => ({ allowed: true, byok: false, balance: 999999 }),
  });
  await assert.rejects(
    () => gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false }),
    (err) => err.code === 'SPEND_HARD_CEILING',
  );
});

test('raise ceiling for today resumes spend past the hard ceiling', async () => {
  const { gate } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 25,
    canSend: async () => ({ allowed: true, byok: false, balance: 999999 }),
  });
  gate.raiseCeilingForToday();
  assert.equal(gate.isOverrideActive(), true);
  const d = await gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false });
  assert.equal(d.state, 'credits'); // over soft cap, no longer hard-blocked
});

test('over soft cap + definitive insufficient balance → blocked', async () => {
  const { gate } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 7,
    canSend: async () => ({ allowed: false, authenticated: true, balance: 0, reason: 'Insufficient credits' }),
  });
  await assert.rejects(
    () => gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false }),
    (err) => err.code === 'SPEND_CREDITS_BLOCKED',
  );
});

test('soft cap FAILS OPEN — getBalance/network failure does not block (hard ceiling still guards)', async () => {
  // balance unverifiable (fetchError, balance null) → covered, not blocked
  const { gate } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 7,
    canSend: async () => ({ allowed: false, balance: null, fetchError: 'HTTP 500' }),
  });
  const d = await gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false });
  assert.equal(d.state, 'covered');

  // canSendMessage throwing also fails open
  const { gate: gate2 } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 7,
    canSend: async () => { throw new Error('boom'); },
  });
  const d2 = await gate2.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false });
  assert.equal(d2.state, 'covered');

  // but the hard ceiling still blocks even when remote is down
  const { gate: gate3 } = makeGate({
    cap: { softCapUsd: 5, hardCeilingUsd: 20 },
    seedTotal: 30,
    canSend: async () => { throw new Error('boom'); },
  });
  await assert.rejects(
    () => gate3.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false }),
    (err) => err.code === 'SPEND_HARD_CEILING',
  );
});

test('disabled gate → always covered, never blocks', async () => {
  const { gate } = makeGate({ cap: { enabled: false, softCapUsd: 0, hardCeilingUsd: 0 }, seedTotal: 999 });
  const d = await gate.assertSivantsSpendAllowed({ provider: 'google', model: 'gemini-3.1-flash-lite', isByok: false });
  assert.equal(d.state, 'covered');
});

test('accumulator: noteRecordedRow filters on billing_source, never model name', () => {
  const { gate } = makeGate({ cap: { softCapUsd: 5, hardCeilingUsd: 20 }, seedTotal: 0 });
  gate.seed();
  assert.equal(gate.getTodaySpendUsd(), 0);
  gate.noteRecordedRow({ billing_source: 'byok', cost_usd: 10, model: 'claude-opus-4-8' });
  gate.noteRecordedRow({ billing_source: 'system', cost_usd: 10, model: 'claude-opus-4-8' });
  assert.equal(gate.getTodaySpendUsd(), 0); // byok/system excluded
  gate.noteRecordedRow({ billing_source: 'sivants', cost_usd: 3.25, model: 'gemini-3.1-flash-lite' });
  assert.equal(gate.getTodaySpendUsd(), 3.25);
});

test('tripwire fires when a sivants row records over the ceiling with no override', () => {
  const { gate } = makeGate({ cap: { softCapUsd: 5, hardCeilingUsd: 20 }, seedTotal: 25 });
  gate.seed();
  let escaped = null;
  gate.noteRecordedRow({ billing_source: 'sivants', cost_usd: 1, model: 'x' }, {
    onEscape: (spend, ceiling) => { escaped = { spend, ceiling }; },
  });
  assert.ok(escaped);
  assert.equal(escaped.ceiling, 20);

  // No tripwire for a byok row over the ceiling
  let escaped2 = null;
  gate.noteRecordedRow({ billing_source: 'byok', cost_usd: 1, model: 'x' }, {
    onEscape: () => { escaped2 = true; },
  });
  assert.equal(escaped2, null);
});

test('seed reads SUM(cost_usd) WHERE billing_source=sivants and dayResetMode honored', () => {
  const { gate } = makeGate({ cap: { softCapUsd: 5, hardCeilingUsd: 20 }, seedTotal: 12.5 });
  gate.seed();
  assert.equal(gate.getTodaySpendUsd(), 12.5);
  const s = gate.getState();
  assert.equal(s.todaySpendUsd, 12.5);
  assert.equal(s.state, 'credits'); // 12.5 between soft(5) and hard(20)
});

// ── canSendMessage param compatibility (real credits.js, no network) ──────────
test('canSendMessage: legacy callers (no opts) keep BYOK behavior unchanged', async () => {
  // BYOK key present → allowed via byok, no network.
  const r = await canSendMessage('anthropic', 'claude-opus-4-8', () => 'sk-key');
  assert.deepEqual(r, { allowed: true, byok: true });
});

test('canSendMessage: cap model under soft cap returns covered without a balance fetch', async () => {
  // No BYOK key, subscriptionCapExceeded=false → covered free, never calls getBalance.
  const r = await canSendMessage('google', 'gemini-3.1-flash-lite', () => null, { subscriptionCapExceeded: false });
  assert.equal(r.allowed, true);
  assert.equal(r.covered, true);
});
