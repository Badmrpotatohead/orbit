import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _applySivantsModelsUpdate,
  _isClaudeAuthFailureSignature,
  _mergeQuotaUsedPct,
  _quotaAlertLabel,
  _summarizeUserApiUsageForSettings,
  getQuotaData,
  setClaudeUsageProbeStatus,
  updateClaudeSessionSnapshot,
} from './devtools.js';
import {
  DEFAULT_API_PRICING,
  isSivantsCoveredModel,
  SIVANTS_COVERED_MODEL_ALLOWLIST,
  SIVANTS_MODEL_DEFAULTS,
  sanitizeSivantsModels,
} from '../config.js';
import { calculateApiUsageCost } from '../api-usage-cost.js';
import { _summarizeApiUsage } from '../api-usage-summary.js';

test('_mergeQuotaUsedPct prefers the higher non-null percentage', () => {
  assert.equal(_mergeQuotaUsedPct(0, 31), 31);
  assert.equal(_mergeQuotaUsedPct(8, 0), 8);
  assert.equal(_mergeQuotaUsedPct(12, 7), 12);
  assert.equal(_mergeQuotaUsedPct(null, 8), 8);
  assert.equal(_mergeQuotaUsedPct(undefined, null), null);
});

test('devtools Sivants model save accepts auto values without validation errors', () => {
  const diskConfig = {
    settings: { devMode: true },
    sivants_models: {
      qa_check: 'gemini-3.1-flash-lite',
      code_impact: 'gemini-3.1-flash-lite',
      apollo_review: 'gemini-3.1-flash-lite',
    },
  };

  const result = _applySivantsModelsUpdate({ qa_check: 'auto', code_impact: null }, diskConfig, {
    callTypeDefaults: SIVANTS_MODEL_DEFAULTS,
    pricing: DEFAULT_API_PRICING,
    sanitizeModels: sanitizeSivantsModels,
  });

  assert.equal(result.ok, true);
  assert.equal(result.models.qa_check, null);
  assert.equal(result.models.code_impact, null);
  assert.equal(diskConfig.sivants_models.qa_check, null);
  assert.equal(diskConfig.sivants_models.code_impact, null);
});

test('settings API usage summary exposes aggregate-only UI fields', () => {
  const result = _summarizeUserApiUsageForSettings([
    {
      ts: 1000,
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      call_type: 'apollo_review',
      project: 'orbit',
      session_id: 'secret-session',
      prompt_tokens: 10,
      completion_tokens: 5,
      cache_read_input_tokens: 2,
      cost_usd: 0.0012,
      billing_source: 'byok',
      user_id: 'other-user',
    },
    {
      ts: 2000,
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      call_type: 'apollo_review',
      project: 'orbit',
      session_id: 'secret-session-2',
      prompt_tokens: 20,
      completion_tokens: 7,
      cost_usd: 0.0023,
      internal_payload: { prompt: 'do not leak' },
    },
  ], DEFAULT_API_PRICING, 7, 0, 3000);

  assert.equal(result.totals.calls, 2);
  assert.equal(result.totals.tokens, 42);
  assert.equal(result.byProvider[0].provider, 'gemini');
  assert.equal(result.by_call_type_model[0].call_type, 'apollo_review');
  assert.equal(result.by_call_type_model[0].model, 'gemini-3.1-flash-lite');
  const serialized = JSON.stringify(result);
  assert(!serialized.includes('secret-session'));
  assert(!serialized.includes('other-user'));
  assert(!serialized.includes('internal_payload'));
  assert(!serialized.includes('billing_source'));
  assert(!serialized.includes('project'));
});

test('settings API usage summary separates subscription imputed estimates from actual marginal cost', () => {
  const result = _summarizeUserApiUsageForSettings([
    {
      ts: 1000,
      provider: 'openai',
      model: 'gpt-5.5',
      call_type: 'agent-session',
      prompt_tokens: 1000,
      completion_tokens: 1000,
      cost_usd: 0,
      imputed_usd: 0.035,
      billing_source: 'subscription',
    },
    {
      ts: 2000,
      provider: 'openai',
      model: 'gpt-5.5',
      call_type: 'apollo_chat',
      prompt_tokens: 1000,
      completion_tokens: 1000,
      cost_usd: 0.035,
      billing_source: 'byok',
    },
    {
      ts: 3000,
      provider: 'google',
      model: 'gemini-3.1-flash-lite',
      call_type: 'apollo_review',
      prompt_tokens: 100,
      completion_tokens: 50,
      cost_usd: 0.0001,
      billing_source: 'sivants',
    },
  ], DEFAULT_API_PRICING, 7, 0, 4000);

  const byokEstimate = calculateApiUsageCost({ model: 'gpt-5.5', promptTokens: 1000, completionTokens: 1000, at: 2000 });
  const coveredEstimate = calculateApiUsageCost({ model: 'gemini-3.1-flash-lite', promptTokens: 100, completionTokens: 50, at: 3000 });
  assert.ok(Math.abs(result.totals.cost_usd - (0.035 + byokEstimate + coveredEstimate)) < 1e-12);
  assert.ok(Math.abs(result.totals.actual_cost_usd - 0.0351) < 1e-12);
  assert.equal(result.byProvider.find((row) => row.provider === 'openai').estimated_cost_usd, 0.035 + byokEstimate);
  const subscriptionRow = result.by_call_type_model.find((row) => row.billing_source === 'subscription');
  assert.equal(subscriptionRow.estimated_cost_usd, 0.035);
  assert.equal(subscriptionRow.cost, 0.035);
  assert.equal(subscriptionRow.actual_cost_usd, 0);
  assert.equal(subscriptionRow.imputed_usd, 0.035);
});

test('settings API usage summary zeroes mislabeled subscription call-type estimates', () => {
  const result = _summarizeUserApiUsageForSettings([
    {
      ts: 1000,
      provider: 'anthropic',
      model: 'claude-opus-4-8',
      call_type: 'claude_subscription',
      prompt_tokens: 100,
      completion_tokens: 50,
      cost_usd: 5,
      billing_source: 'sivants',
    },
  ], DEFAULT_API_PRICING, 7, 0, 2000);

  assert.equal(result.totals.cost_usd, 0);
  assert.equal(result.by_call_type_model[0].estimated_cost_usd, 0);
  assert.equal(result.by_call_type_model[0].cost, 0);
});

test('Sivants covered model allowlist contains only covered runtime models', () => {
  assert.deepEqual(SIVANTS_COVERED_MODEL_ALLOWLIST, [
    'gpt-6-luna',
    'gpt-5.6-luna',
    'claude-haiku-5-5',
    'gemini-3.1-flash-lite',
    'deepseek-flash',
    'deepseek-v4-pro',
  ]);
  assert.equal(isSivantsCoveredModel('gemini-3.1-flash-lite'), true);
  assert.equal(isSivantsCoveredModel('claude-haiku-5-5'), true);
  assert.equal(isSivantsCoveredModel('gemini-3.5-flash'), false);
  assert.equal(isSivantsCoveredModel('deepseek-v4-flash'), true, 'legacy Flash alias resolves through the registry');
  assert.equal(isSivantsCoveredModel('deepseek-v4-pro'), true);
});

test('settings API usage summary counts only Sivants-billed off-allowlist models', () => {
  const result = _summarizeUserApiUsageForSettings([
    {
      provider: 'gemini',
      model: 'gemini-3.5-flash',
      call_type: 'apollo_review',
      prompt_tokens: 10,
      completion_tokens: 2,
      billing_source: 'sivants',
    },
    {
      provider: 'gemini',
      model: 'gemini-3.5-flash',
      call_type: 'apollo_review',
      prompt_tokens: 10,
      completion_tokens: 2,
      billing_source: 'byok',
    },
    {
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'advisor',
      prompt_tokens: 10,
      completion_tokens: 2,
      billing_source: 'sivants',
    },
    {
      provider: 'anthropic',
      model: 'claude-opus-4-7',
      call_type: 'agent-session',
      prompt_tokens: 10,
      completion_tokens: 2,
      billing_source: 'system',
    },
  ], DEFAULT_API_PRICING, 7, 0, 3000);

  assert.equal(result.off_allowlist_sivants_billed, 1);
  assert.equal(result.totals.off_allowlist_sivants_billed, 1);
  assert.equal(result.totals.calls, 4);
});

test('settings API usage summary splits event-time DeepSeek estimates and preserves recorded actual costs', () => {
  const peakTs = Date.parse('2026-07-20T01:30:00.000Z');
  const offPeakTs = Date.parse('2026-07-20T04:30:00.000Z');
  const result = _summarizeUserApiUsageForSettings([
    {
      ts: peakTs,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'apollo_review',
      prompt_tokens: 10,
      completion_tokens: 2,
      cost_usd: 0.02,
      billing_source: 'sivants',
    },
    {
      ts: offPeakTs,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'apollo_review',
      prompt_tokens: 10,
      completion_tokens: 2,
      cost_usd: 0.03,
      billing_source: 'sivants',
    },
    {
      ts: peakTs,
      provider: 'gemini',
      model: 'gemini-3.1-flash-lite',
      call_type: 'apollo_review',
      prompt_tokens: 10,
      completion_tokens: 2,
      cost_usd: 0.01,
      billing_source: 'sivants',
    },
  ], DEFAULT_API_PRICING, 7, peakTs - 1000, offPeakTs + 1000);

  const peakEstimate = ((10 * 1.32) + (2 * 3.96)) / 1_000_000;
  const offPeakEstimate = ((10 * 0.66) + (2 * 1.98)) / 1_000_000;
  const geminiEstimate = calculateApiUsageCost({ model: 'gemini-3.1-flash-lite', promptTokens: 10, completionTokens: 2, at: peakTs });
  assert.equal(result.totals.peak_cost_usd, peakEstimate);
  assert.ok(Math.abs(result.totals.offpeak_cost_usd - (offPeakEstimate + geminiEstimate)) < 1e-12);
  assert.equal(result.totals.peak_calls, 1);
  assert.ok(Math.abs(result.totals.cost_usd - (peakEstimate + offPeakEstimate + geminiEstimate)) < 1e-12);
  assert.ok(Math.abs(result.totals.actual_cost_usd - 0.06) < 1e-12);
});

// ── #7690 — Settings/devtools summaries price rows at the persisted event
// instant, never at render time. 2026-07-20 is a Monday: 01:30Z is inside
// DeepSeek's 01:00–04:00 UTC peak window, 04:30Z is off-peak, 06:30Z is peak.

const EVENT_TIME_CACHE_MODEL = 'unit-test/deepseek-cache-model';
const EVENT_TIME_CACHE_PRICING = {
  [EVENT_TIME_CACHE_MODEL]: { input: 0.28, output: 0.42, cachedInput: 0.028 },
};

const EVENT_TIME_PEAK_TS = Date.parse('2026-07-20T01:30:00.000Z');
const EVENT_TIME_OFFPEAK_TS = Date.parse('2026-07-20T04:30:00.000Z');
const EVENT_TIME_PEAK_RENDER_TS = Date.parse('2026-07-20T06:30:00.000Z');

function _eventTimeCost(at, {
  pricing = DEFAULT_API_PRICING,
  model = 'deepseek-v4-pro',
  promptTokens = 1000,
  completionTokens = 100,
  cacheReadInputTokens = 0,
} = {}) {
  return calculateApiUsageCost({
    pricing,
    model,
    promptTokens,
    completionTokens,
    cacheReadInputTokens,
    at,
    warn: () => {},
  });
}

test('settings API usage summary prices delayed rows at the event instant while rendering off-peak', () => {
  const atEvent = _eventTimeCost(EVENT_TIME_PEAK_TS);
  const atRender = _eventTimeCost(EVENT_TIME_OFFPEAK_TS);
  assert.ok(atEvent > atRender, 'fixture must straddle the peak boundary');

  const result = _summarizeUserApiUsageForSettings([
    {
      ts: EVENT_TIME_PEAK_TS,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'apollo_review',
      prompt_tokens: 1000,
      completion_tokens: 100,
      cost_usd: 0.5,
      billing_source: 'sivants',
    },
  ], DEFAULT_API_PRICING, 7, EVENT_TIME_PEAK_TS - 1000, EVENT_TIME_OFFPEAK_TS, null, EVENT_TIME_OFFPEAK_TS);

  assert.ok(Math.abs(result.totals.cost_usd - atEvent) < 1e-12, 'summary estimate must agree with event-time pricing');
  assert.notEqual(result.totals.cost_usd, atRender);
  assert.equal(result.totals.peak_cost_usd, atEvent);
  assert.equal(result.totals.peak_calls, 1);
  assert.equal(result.totals.actual_cost_usd, 0.5, 'explicit provider actual cost is preserved');
});

test('settings API usage summary does not peak-price off-peak rows while rendering in peak', () => {
  const atEvent = _eventTimeCost(EVENT_TIME_OFFPEAK_TS);
  const atRender = _eventTimeCost(EVENT_TIME_PEAK_RENDER_TS);
  assert.ok(atRender > atEvent, 'render-side instant would have peak-priced this row');

  const result = _summarizeUserApiUsageForSettings([
    {
      ts: EVENT_TIME_OFFPEAK_TS,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'apollo_review',
      prompt_tokens: 1000,
      completion_tokens: 100,
      billing_source: 'sivants',
    },
  ], DEFAULT_API_PRICING, 7, EVENT_TIME_OFFPEAK_TS - 1000, EVENT_TIME_PEAK_RENDER_TS, null, EVENT_TIME_PEAK_RENDER_TS);

  assert.ok(Math.abs(result.totals.cost_usd - atEvent) < 1e-12);
  assert.equal(result.totals.peak_cost_usd, 0);
  assert.equal(result.totals.peak_calls, 0);
});

test('settings API usage summary preserves imputed subscription cost and actual provider cost', () => {
  const result = _summarizeUserApiUsageForSettings([
    {
      ts: EVENT_TIME_PEAK_TS,
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      call_type: 'apollo_review',
      prompt_tokens: 1000,
      completion_tokens: 100,
      cost_usd: 0,
      imputed_usd: 0.42,
      billing_source: 'subscription',
    },
    {
      ts: EVENT_TIME_PEAK_TS,
      provider: 'openai',
      model: 'gpt-5.5',
      call_type: 'apollo_chat',
      prompt_tokens: 100,
      completion_tokens: 10,
      cost_usd: 0.77,
      billing_source: 'byok',
    },
  ], DEFAULT_API_PRICING, 7, EVENT_TIME_PEAK_TS - 1000, EVENT_TIME_OFFPEAK_TS, null, EVENT_TIME_OFFPEAK_TS);

  const subscriptionRow = result.by_call_type_model.find((row) => row.billing_source === 'subscription');
  assert.equal(subscriptionRow.imputed_usd, 0.42, 'persisted imputed value is not rewritten');
  assert.equal(subscriptionRow.cost, 0.42);
  assert.equal(result.totals.actual_cost_usd, 0.77, 'provider actual cost is preserved');
  assert.equal(result.totals.actual_cost_calls, 2);
});

test('settings API usage summary reprices cache hits at the event instant', () => {
  const cachedAtEvent = _eventTimeCost(EVENT_TIME_PEAK_TS, {
    pricing: EVENT_TIME_CACHE_PRICING,
    model: EVENT_TIME_CACHE_MODEL,
    promptTokens: 21000,
    completionTokens: 120,
    cacheReadInputTokens: 20000,
  });
  const cachedAtRender = _eventTimeCost(EVENT_TIME_OFFPEAK_TS, {
    pricing: EVENT_TIME_CACHE_PRICING,
    model: EVENT_TIME_CACHE_MODEL,
    promptTokens: 21000,
    completionTokens: 120,
    cacheReadInputTokens: 20000,
  });
  const uncachedAtEvent = _eventTimeCost(EVENT_TIME_PEAK_TS, {
    pricing: EVENT_TIME_CACHE_PRICING,
    model: EVENT_TIME_CACHE_MODEL,
    promptTokens: 21000,
    completionTokens: 120,
  });

  const result = _summarizeUserApiUsageForSettings([
    {
      ts: EVENT_TIME_PEAK_TS,
      provider: 'deepseek',
      model: EVENT_TIME_CACHE_MODEL,
      call_type: 'apollo_chat',
      prompt_tokens: 21000,
      completion_tokens: 120,
      cache_read_input_tokens: 20000,
      billing_source: 'sivants',
    },
  ], EVENT_TIME_CACHE_PRICING, 7, EVENT_TIME_PEAK_TS - 1000, EVENT_TIME_OFFPEAK_TS, null, EVENT_TIME_OFFPEAK_TS);

  assert.ok(Math.abs(result.totals.cost_usd - cachedAtEvent) < 1e-12);
  assert.equal(result.totals.peak_cost_usd, cachedAtEvent);
  assert.ok(result.totals.cost_usd < uncachedAtEvent, 'cache hits remain cheaper than misses');
  assert.ok(result.totals.cost_usd > cachedAtRender, 'the event-side peak multiplier is applied to the cached rate');
});

test('nullable persisted prices preserve event-time estimates, unknown actuals and marginal-free sources', () => {
  const at = Date.parse('2026-07-20T01:30:00Z');
  for (const summarize of [_summarizeUserApiUsageForSettings, _summarizeApiUsage]) {
    for (const missing of [null, undefined]) {
      const row = { ts: at, model: 'deepseek-v4-pro', provider: 'deepseek', call_type: 'apollo_chat', prompt_tokens: 10, completion_tokens: 2, imputed_usd: missing, cost_usd: missing };
      const result = summarize([row], DEFAULT_API_PRICING, 1, at - 1000, at + 1000);
      assert.equal(result.totals.estimated_cost_usd, ((10 * 1.32) + (2 * 3.96)) / 1_000_000);
      assert.equal(result.totals.actual_cost_calls, 0, 'unknown actual cost is not a recorded zero');
      assert.equal(result.totals.actual_cost_usd, 0);
      for (const billing_source of ['subscription', 'local']) {
        const marginal = summarize([{ ...row, billing_source, cost_usd: 0 }], DEFAULT_API_PRICING, 1, at - 1000, at + 1000);
        assert.equal(marginal.totals.estimated_cost_usd, 0);
        assert.equal(marginal.totals.actual_cost_usd, 0);
        assert.equal(marginal.totals.actual_cost_calls, 1, 'a recorded zero remains known');
      }
      const persisted = summarize([{ ...row, imputed_usd: 0, cost_usd: 0.42 }], DEFAULT_API_PRICING, 1, at - 1000, at + 1000);
      assert.equal(persisted.totals.estimated_cost_usd, 0, 'persisted imputed zero is authoritative');
      assert.equal(persisted.totals.actual_cost_usd, 0.42, 'persisted actual is never repriced');
    }
  }
});

test('Claude quota auth failures expose auth-down state instead of stale fallback only', () => {
  updateClaudeSessionSnapshot({
    connected: true,
    fiveHour: { usedPct: 42, resetsAt: 4102444800 },
    sevenDay: { usedPct: 23, resetsAt: 4102444800 },
    lastUpdated: Date.now(),
  });

  updateClaudeSessionSnapshot({
    connected: false,
    error: 'API Error: 401 Invalid authentication credentials. Please run /login.',
    lastUpdated: Date.now(),
  });

  const quota = getQuotaData();
  assert.equal(_isClaudeAuthFailureSignature({ error: 'Please run /login' }), true);
  assert.equal(quota.claudeAuthDown, true);
  assert.equal(quota.claude.status, 'auth_down');
  assert.equal(quota.claude.session.needsReconnect, true);
  assert.match(quota.claudeAuthMessage, /run \/login/);
  assert.equal(quota.claude.fiveHour.usedPct, 42);
});

test('Claude quota auth-down state clears on the next successful snapshot', () => {
  updateClaudeSessionSnapshot({
    connected: true,
    fiveHour: { usedPct: 17, resetsAt: 4102444800 },
    sevenDay: { usedPct: 9, resetsAt: 4102444800 },
    fable: { usedPct: 4, resetsAt: 4102444800 },
    lastUpdated: Date.now(),
    error: null,
  });

  const quota = getQuotaData();
  assert.equal(quota.claudeAuthDown, false);
  assert.equal(quota.claude.status, 'ok');
  assert.equal(quota.claude.session.needsReconnect, false);
  assert.equal(quota.claudeAuthMessage, null);
  assert.equal(quota.claude.fiveHour.usedPct, 17);
  assert.equal(quota.claude.sevenDay.usedPct, 9);
  assert.equal(quota.claude.fable.usedPct, 4);
});

test('Claude quota data exposes probe timeout and backoff status for stale UI copy', () => {
  const now = Date.now();
  updateClaudeSessionSnapshot({
    connected: true,
    fiveHour: { usedPct: 31, resetsAt: 4102444800 },
    sevenDay: { usedPct: 11, resetsAt: 4102444800 },
    lastUpdated: now - 25 * 60 * 1000,
    error: null,
  });
  setClaudeUsageProbeStatus({
    lastFailureAt: now - 1000,
    lastFailureReason: 'timeout',
    backoffUntil: now + 2 * 60 * 1000,
    backoffReason: 'retry_after_timeout',
  });

  const quota = getQuotaData();
  assert.equal(quota.claude.status, 'stale');
  assert.equal(quota.claude.probeStatus.lastFailureReason, 'timeout');
  assert.equal(quota.claude.probeStatus.backoffReason, 'retry_after_timeout');
  assert.equal(quota.claude.probeStatus.backoffActive, true);

  setClaudeUsageProbeStatus({
    lastFailureAt: null,
    lastFailureReason: null,
    backoffUntil: null,
    backoffReason: null,
  });
});

test('_buildAntigravitySlot preserves Argon-only usage and status-line groups', async () => {
  const { _buildAntigravitySlot } = await import('./devtools.js');
  const now = 1000000;
  const argon = { label: 'Argon Models', weekly: { usedPct: 63 }, fiveHour: { usedPct: 88 } };
  const usageSlot = _buildAntigravitySlot({ models: [] }, { groups: { argon }, lastUpdated: now }, now);
  assert.equal(usageSlot.source, 'usage-cli');
  assert.equal(usageSlot.groups.argon, argon);
  assert.equal(usageSlot.stale, false);

  const statusSlot = _buildAntigravitySlot({ models: [] }, null, now, 600000, {
    lastUpdated: now,
    meters: { argon: { meter: 'argon weekly', lastRemainingFraction: 0.37 } },
  });
  assert.equal(statusSlot.source, 'agy-statusline');
  assert.deepEqual(Object.keys(statusSlot.groups), ['argon']);
  assert.equal(statusSlot.groups.argon.label, 'Argon Models');
  assert.equal(statusSlot.groups.argon.weekly.usedPct, 63);
});

test('_buildAntigravitySlot computes fallback usedPct correctly and preserves zero usage', async () => {
  const { _buildAntigravitySlot } = await import('./devtools.js');
  const agyData = {
    status: 'ok',
    models: [
      { modelId: 'gemini-3.6-flash-high', label: 'Gemini 3.6 Flash (High)', remainingPercent: 81, resetTime: '2026-08-13T17:53:30.000Z' }
    ]
  };

  const slotWithNullUsage = _buildAntigravitySlot(agyData, null);
  assert.equal(slotWithNullUsage.groups.gemini.weekly, null);
  assert.equal(slotWithNullUsage.groups.gemini.fiveHour.usedPct, 19);
  assert.equal(slotWithNullUsage.groups.gemini.fiveHour.remainingPct, 81);
  assert.equal(slotWithNullUsage.groups.gemini.fiveHour.source, 'loopback-5h');

  const slotWithFullFiveHour = _buildAntigravitySlot({
    status: 'ok',
    models: [{ modelId: 'gemini-3.6-flash-high', remainingPercent: 100, resetTime: '2026-08-14T01:50:34.000Z' }],
  }, null);
  assert.equal(slotWithFullFiveHour.groups.gemini.weekly, null);
  assert.equal(slotWithFullFiveHour.groups.gemini.fiveHour.usedPct, 0);

  const agyUsageZero = {
    account: 'test@example.com',
    groups: {
      gemini: {
        label: 'Gemini Models',
        weekly: { usedPct: 0, remainingPct: 100, resetsAt: null, resetsInText: null },
        fiveHour: { usedPct: 0, remainingPct: 100, resetsAt: null, resetsInText: null }
      }
    }
  };

  const slotWithZeroUsage = _buildAntigravitySlot(agyData, agyUsageZero);
  assert.equal(slotWithZeroUsage.groups.gemini.weekly.usedPct, 0);
  assert.equal(slotWithZeroUsage.groups.gemini.fiveHour.usedPct, 0);

  const slotWithNoSignal = _buildAntigravitySlot({ status: 'ok', models: [] }, null);
  assert.equal(slotWithNoSignal.groups, null);
});

test('_quotaAlertLabel includes the triggered provider and window name instead of generic placeholder', () => {
  const allUsageAlert = { id: 'used-80', provider: 'all_usage', limitType: 'usage', threshold: 80 };

  // Claude 5-hour
  const claudeFiveLabel = _quotaAlertLabel(allUsageAlert, 93, {
    provider: 'claude',
    providerName: 'Claude',
    limitType: 'fiveHour',
    limitName: '5-hour',
  });
  assert.equal(claudeFiveLabel, 'Claude 5-hour quota at 93% used (threshold: 80%)');

  // Claude 7-day
  const claudeSevenLabel = _quotaAlertLabel(allUsageAlert, 85, {
    provider: 'claude',
    providerName: 'Claude',
    limitType: 'sevenDay',
    limitName: '7-day',
  });
  assert.equal(claudeSevenLabel, 'Claude 7-day quota at 85% used (threshold: 80%)');

  // Claude Fable
  const claudeFableLabel = _quotaAlertLabel(allUsageAlert, 91, {
    provider: 'claude',
    providerName: 'Claude',
    limitType: 'fable',
    limitName: 'Fable',
  });
  assert.equal(claudeFableLabel, 'Claude Fable quota at 91% used (threshold: 80%)');

  // Codex weekly
  const codexWeeklyLabel = _quotaAlertLabel(allUsageAlert, 95, {
    provider: 'codex',
    providerName: 'Codex',
    limitType: 'weekly',
    limitName: 'weekly',
  });
  assert.equal(codexWeeklyLabel, 'Codex weekly quota at 95% used (threshold: 80%)');

  // Antigravity group
  const agyGroupLabel = _quotaAlertLabel(allUsageAlert, 12, {
    provider: 'agy',
    providerName: 'Antigravity (Gemini)',
    limitType: 'remaining',
    limitName: 'remaining',
  });
  assert.equal(agyGroupLabel, 'Antigravity (Gemini) quota low — 12% remaining (threshold: 80%)');

  // Direct Claude alert
  const directClaudeAlert = { id: 'claude-80', provider: 'claude', limitType: 'fiveHour', threshold: 80 };
  assert.equal(
    _quotaAlertLabel(directClaudeAlert, 88, { provider: 'claude', providerName: 'Claude', limitType: 'fiveHour', limitName: '5-hour' }),
    'Claude 5-hour quota at 88% used (threshold: 80%)'
  );
});
