import assert from 'node:assert/strict';
import test from 'node:test';
import { createSpendGate } from '../src/spend-gate.js';
import { getApolloChatRollingCapConfig, DEFAULT_APOLLO_CHAT_ROLLING_CAP } from '../src/config.js';
import { createApolloChatUsageCapError, isApolloChatUsageCapResponse, shouldFallbackIncludedHaiku } from '../src/apollo-chat-model.js';

// ── Harness ──────────────────────────────────────────────────────────────────
// A fake api_usage table + a controllable clock. The fake db evaluates the
// gate's real rolling-sum query by honoring the bound params (call_type, ts).
// This exercises the TRUE SLIDING SUM: rows age out as the clock advances.
const HOUR = 3600 * 1000;

function makeGate({ rows = [], cap = {}, startNow = 1_000 * HOUR, settings = {} } = {}) {
  const store = rows.slice();
  let nowMs = startNow;
  const cfg = { ...DEFAULT_APOLLO_CHAT_ROLLING_CAP, ...cap };
  const gate = createSpendGate({
    loadConfig: () => ({ settings }),
    getSpendCapConfig: () => ({ enabled: true, softCapUsd: 5, hardCeilingUsd: 20, timezone: 'UTC', dayResetMode: 'calendar' }),
    getApolloChatRollingCapConfig: () => cfg,
    getDb: () => ({
      // Mirrors the gate's query:
      //   SELECT SUM(cost_usd), MIN(ts) FROM api_usage
      //    WHERE call_type = ? AND ts >= ?
      prepare: () => ({
        get: (callType, windowStartMs) => {
          const inWindow = store.filter((r) => r.call_type === callType && r.ts >= windowStartMs);
          const total = inWindow.reduce((s, r) => s + (Number(r.cost_usd) || 0), 0);
          const oldest = inWindow.length ? Math.min(...inWindow.map((r) => r.ts)) : null;
          return { total, oldest };
        },
      }),
    }),
    resolveBillingSource: () => 'sivants',
    credits: { canSendMessage: async () => ({ allowed: true }), spendCredits: async () => ({ ok: true }) },
    getSecretFn: () => null,
    now: () => nowMs,
    log: () => {},
  });
  return {
    gate,
    addRow: (row) => store.push(row),
    advance: (ms) => { nowMs += ms; },
    setNow: (ms) => { nowMs = ms; },
    now: () => nowMs,
  };
}

test('config: getApolloChatRollingCapConfig clamps + falls back to defaults', () => {
  assert.deepEqual(getApolloChatRollingCapConfig({}), DEFAULT_APOLLO_CHAT_ROLLING_CAP);
  assert.equal(DEFAULT_APOLLO_CHAT_ROLLING_CAP.capUsd, 0.02);
  assert.equal(DEFAULT_APOLLO_CHAT_ROLLING_CAP.windowHours, 5);
  const c = getApolloChatRollingCapConfig({ apolloChatRollingCap: { capUsd: 0.05, windowHours: -2, enabled: false } });
  assert.equal(c.capUsd, 0.05);
  assert.equal(c.windowHours, DEFAULT_APOLLO_CHAT_ROLLING_CAP.windowHours); // -2 invalid → default
  assert.equal(c.enabled, false);
});

test('(a) rolling sum EXCLUDES apollo_chat rows older than the 5h window', () => {
  const now = 1_000 * HOUR;
  const { gate } = makeGate({
    startNow: now,
    rows: [
      { call_type: 'apollo_chat', cost_usd: 0.03, ts: now - 6 * HOUR },   // outside window
      { call_type: 'apollo_chat', cost_usd: 0.004, ts: now - 4 * HOUR },  // inside
      { call_type: 'apollo_chat', cost_usd: 0.003, ts: now - 1 * HOUR },  // inside
    ],
  });
  const state = gate.getApolloChatRollingState();
  // Only the two in-window rows count → 0.007, NOT 0.037.
  assert.equal(Math.round(state.spentUsd * 1e6) / 1e6, 0.007);
  assert.equal(state.blocked, false);
  assert.equal(state.remainingUsd, Math.round((0.02 - 0.007) * 1e6) / 1e6);
});

test('(b) a sequence of apollo_chat calls crossing $0.02 blocks the next call', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({ startNow: now, rows: [] });
  // Under the cap → allowed.
  h.addRow({ call_type: 'apollo_chat', cost_usd: 0.008, ts: now - 30 * 60 * 1000 });
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed());
  h.addRow({ call_type: 'apollo_chat', cost_usd: 0.008, ts: now - 20 * 60 * 1000 });
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed());
  // This crosses $0.02 (0.008+0.008+0.006 = 0.022) → the NEXT call blocks.
  h.addRow({ call_type: 'apollo_chat', cost_usd: 0.006, ts: now - 5 * 60 * 1000 });
  assert.throws(
    () => h.gate.assertApolloChatRollingAllowed(),
    (err) => err.code === 'APOLLO_CHAT_ROLLING_CAP' && err.userFacing === true,
  );
  assert.equal(h.gate.getApolloChatRollingState().blocked, true);
});

test('(b2) block message EXPLAINS the limit and when it lifts, without leaking internal jargon', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({ startNow: now, rows: [{ call_type: 'apollo_chat', cost_usd: 0.03, ts: now - HOUR }] });
  let caught = null;
  try { h.gate.assertApolloChatRollingAllowed(); } catch (err) { caught = err; }
  assert.ok(caught, 'expected a block');
  const msg = caught.message.toLowerCase();

  // Must tell the user what the limit is and that it lifts on its own — the old copy
  // ("taking a quick breather") said neither, which left a blocked user with no idea
  // what happened or when they could continue.
  assert.match(msg, /hour/, 'message must name the time window (e.g. "5-hour")');
  assert.match(msg, /limit|usage/, 'message must say it is a usage limit');
  assert.match(msg, /automatic|lifts|on its own/, 'message must say it clears on its own');
  assert.ok(caught.clearsAtMs, 'error must carry a machine-readable clearsAtMs');

  // Still no truly-internal plumbing terms — these are implementation, not user language.
  for (const jargon of ['spend gate', 'call type', 'call_type', 'capusd', '$0.02', 'usd', 'windowms']) {
    assert.ok(!msg.includes(jargon), `block message leaked internal jargon: "${jargon}"`);
  }
});

test('(c) block CLEARS once enough time passes for the sum to drop back under $0.02', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({
    startNow: now,
    rows: [
      // Two rows just under 5h old; together 0.024 > cap → blocked now.
      { call_type: 'apollo_chat', cost_usd: 0.012, ts: now - 4.9 * HOUR },
      { call_type: 'apollo_chat', cost_usd: 0.012, ts: now - 4.5 * HOUR },
    ],
  });
  assert.throws(() => h.gate.assertApolloChatRollingAllowed(), (e) => e.code === 'APOLLO_CHAT_ROLLING_CAP');

  // Advance 30 min: the first row (now 5.4h old) ages out; only 0.012 remains → under cap.
  h.advance(30 * 60 * 1000);
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed());
  assert.equal(h.gate.getApolloChatRollingState().blocked, false);
});

test('(d) other call_types are UNAFFECTED by the apollo_chat cap', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({
    startNow: now,
    rows: [
      { call_type: 'apollo_review', cost_usd: 5.0, ts: now - HOUR },
      { call_type: 'semantic_diff', cost_usd: 2.0, ts: now - HOUR },
      { call_type: 'image_generation', cost_usd: 3.0, ts: now - HOUR },
    ],
  });
  // Huge non-apollo_chat spend, but the apollo_chat rolling sum sees $0 → not blocked.
  const state = h.gate.getApolloChatRollingState();
  assert.equal(state.spentUsd, 0);
  assert.equal(state.blocked, false);
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed());
});

test('disabled guard → never blocks, even far over the cap', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({
    startNow: now,
    cap: { enabled: false },
    rows: [{ call_type: 'apollo_chat', cost_usd: 1.0, ts: now - HOUR }],
  });
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed());
  assert.equal(h.gate.getApolloChatRollingState().blocked, false);
});

test('guard is inert when no rolling-cap config resolver is injected', () => {
  const gate = createSpendGate({
    loadConfig: () => ({}),
    getSpendCapConfig: () => ({ enabled: true, softCapUsd: 5, hardCeilingUsd: 20, timezone: 'UTC', dayResetMode: 'calendar' }),
    // getApolloChatRollingCapConfig intentionally omitted
    getDb: () => ({ prepare: () => ({ get: () => ({ total: 999, oldest: 1 }) }) }),
    resolveBillingSource: () => 'sivants',
    credits: { canSendMessage: async () => ({ allowed: true }), spendCredits: async () => ({ ok: true }) },
    getSecretFn: () => null,
    log: () => {},
  });
  assert.doesNotThrow(() => gate.assertApolloChatRollingAllowed());
  assert.equal(gate.getApolloChatRollingState().enabled, false);
});

test('(e) onboarding spend does NOT count against the cap once onboarding completes', () => {
  const now = 1_000 * HOUR;
  const completedAt = now - 2 * HOUR;
  const h = makeGate({
    startNow: now,
    settings: { onboardingCompletedAt: completedAt },
    rows: [
      // Heavy one-time onboarding spend, BEFORE completion — must be ignored.
      { call_type: 'apollo_chat', cost_usd: 0.05, ts: now - 3 * HOUR },
      // A little real usage AFTER onboarding — the only thing that should count.
      { call_type: 'apollo_chat', cost_usd: 0.006, ts: now - 1 * HOUR },
    ],
  });
  assert.equal(h.gate.getApolloChatRollingState().spentUsd, 0.006);
  assert.doesNotThrow(() => h.gate.assertApolloChatRollingAllowed(),
    'a fresh-out-of-onboarding user must not be blocked by onboarding spend');
});

test('(e2) without the completion stamp, spend still counts normally (no regression)', () => {
  const now = 1_000 * HOUR;
  const h = makeGate({
    startNow: now,
    settings: {}, // never stamped
    rows: [
      { call_type: 'apollo_chat', cost_usd: 0.05, ts: now - 3 * HOUR },
      { call_type: 'apollo_chat', cost_usd: 0.006, ts: now - 1 * HOUR },
    ],
  });
  assert.equal(h.gate.getApolloChatRollingState().spentUsd, 0.056);
  assert.throws(() => h.gate.assertApolloChatRollingAllowed(), (e) => e.code === 'APOLLO_CHAT_ROLLING_CAP');
});

test('covered proxy 402/429 and quota bodies map to the Apollo chat cap without model fallback', () => {
  for (const [status, body] of [[402, {}], [429, { error: 'too many requests' }], [400, { error: 'insufficient_quota' }]]) {
    assert.equal(isApolloChatUsageCapResponse(status, body), true);
    const error = createApolloChatUsageCapError(status, body);
    assert.equal(error.code, 'APOLLO_CHAT_ROLLING_CAP');
    assert.equal(error.paused, true);
    assert.equal(shouldFallbackIncludedHaiku({ provider: 'anthropic', model: 'claude-haiku-5-5', included: true, error }), false);
  }
});
