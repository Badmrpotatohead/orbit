import { normalizeApiUsageCallType } from './verification-input-trim.js';
import { hasApiUsagePricing, normalizeApiUsageEventTimestamp } from './api-usage-cost.js';

export const API_USAGE_BILLING_SOURCES = new Set(['sivants', 'byok', 'system', 'subscription', 'local']);

export function normalizeApiUsageBillingSource(value) {
  const normalized = String(value || '').trim().toLowerCase();
  return API_USAGE_BILLING_SOURCES.has(normalized) ? normalized : null;
}

// Call types whose jobs #8579 deleted. Old api_usage rows keep these labels (and
// INTERNAL_BACKGROUND_CALL_TYPES keeps classifying them) so history still reads
// correctly; nothing new can be recorded under them.
export const RETIRED_API_USAGE_CALL_TYPES = new Set([
  'apollo_autopsy',
  'note_enrichment',
  'weekly_changelog',
  'dashboard_gemini_proxy',
  'onboarding_reaction',
  'qubic_match',
  'qubic_theme',
  // #8580
  'integrity_triage',
  'handoff_profile_update',
  'handoff_readme_update',
  'audit_extraction',
  'chat_title',
]);

export function isRetiredApiUsageCallType(callType) {
  return RETIRED_API_USAGE_CALL_TYPES.has(normalizeApiUsageCallType(callType));
}

export const INTERNAL_BACKGROUND_CALL_TYPES = new Set([
  'apollo_autopsy',
  'apollo_review',
  'sweep_fix_prompt',
  'apollo_chat',
  'integrity_triage',
  'advisor',
  'code_impact',
  'coordinator_decompose',
  'qa_check',
  'daily_summary',
  'reference_delta',
  'presence_check',
  'semantic_diff',
  'note_enrichment',
  'deploy_analysis',
  'drift_check',
  'weekly_changelog',
  'dashboard_gemini_proxy',
  'model_discovery',
  'handoff_profile_update',
  'handoff_readme_update',
  'handoff_summary',
  'audit_extraction',
  'chat_title',
  'onboarding_reaction',
]);

export function resolveApiUsageBillingSource({ provider = null, model = null, isByok = false, modelOverride = null, system = false, callType = null } = {}) {
  const normalizedCallType = normalizeApiUsageCallType(callType);
  if (INTERNAL_BACKGROUND_CALL_TYPES.has(normalizedCallType)) {
    return system ? 'system' : 'sivants';
  }
  const normalizedOverride = String(modelOverride || '').trim().toLowerCase();
  const normalizedProvider = String(provider || '').trim().toLowerCase();
  const normalizedModel = String(model || '').trim().toLowerCase();
  if (system || normalizedOverride === 'system') return 'system';
  if (isByok === true || ['byok', 'user_key', 'user-key', 'vault'].includes(normalizedOverride)) return 'byok';
  if (normalizedOverride === 'sivants') return 'sivants';
  // Provider and model are deliberately normalized here so all callers classify
  // from the same shape. Model alone cannot distinguish BYOK from subscription.
  void normalizedProvider;
  void normalizedModel;
  return 'sivants';
}

export function recordApiUsageRowWithCostGuard({
  provider = null,
  model = null,
  callType,
  project = null,
  sessionId = null,
  agent = null,
  taskId = null,
  task_id = null,
  promptTokens = 0,
  completionTokens = 0,
  cacheReadInputTokens = 0,
  latencyMs = null,
  latency_ms = null,
  ttftMs = null,
  ttft_ms = null,
  tokensPerSec = null,
  tokens_per_sec = null,
  usageSource = null,
  usage_source = null,
  billingSource = 'sivants',
  ts = null,
  benchmarkRunId = null,
}, {
  pricing,
  calculateCost,
  recordApiUsage,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const normalizedProvider = provider == null ? null : String(provider).toLowerCase();
  const normalizedModel = model == null ? null : String(model);
  const normalizedCallType = normalizeApiUsageCallType(callType);
  if (RETIRED_API_USAGE_CALL_TYPES.has(normalizedCallType)) {
    log(`[api-usage] refused to record retired call_type=${normalizedCallType} (#8579)`);
    return;
  }
  const normalizedBillingSource = normalizeApiUsageBillingSource(billingSource) || 'sivants';
  const marginalFreeSource = normalizedBillingSource === 'subscription' || normalizedBillingSource === 'local';
  // One normalized instant drives BOTH the persisted timestamp and the cost
  // multiplier below (#7690). A delayed DeepSeek record must be priced at the
  // moment the usage happened, not at the moment this row reached SQLite.
  const recordedTimestamp = normalizeApiUsageEventTimestamp(ts, now());
  let costUsd = null;
  let imputedUsd = null;

  try {
    const calculatedCost = calculateCost({
      pricing,
      model: normalizedModel || 'unknown',
      promptTokens: Number(promptTokens) || 0,
      completionTokens: Number(completionTokens) || 0,
      cacheReadInputTokens: Number(cacheReadInputTokens) || 0,
      at: recordedTimestamp,
      warn: (message) => log(message),
    });
    if (marginalFreeSource) {
      costUsd = 0;
      imputedUsd = hasApiUsagePricing(pricing, normalizedModel || 'unknown') ? calculatedCost : null;
    } else {
      costUsd = calculatedCost;
    }
  } catch (err) {
    log(`[api-usage] COST CALC FAILED model=${normalizedModel} call_type=${normalizedCallType}: ${err?.message || err}; recording tokens with cost_usd=null`);
    if (marginalFreeSource) costUsd = 0;
  }

  recordApiUsage({
    ts: recordedTimestamp,
    provider: normalizedProvider,
    model: normalizedModel,
    call_type: normalizedCallType,
    project,
    session_id: sessionId,
    agent,
    task_id: task_id ?? taskId,
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cache_read_input_tokens: cacheReadInputTokens,
    cost_usd: costUsd,
    imputed_usd: imputedUsd,
    latency_ms: latency_ms ?? latencyMs,
    ttft_ms: ttft_ms ?? ttftMs,
    tokens_per_sec: tokens_per_sec ?? tokensPerSec,
    usage_source: usage_source ?? usageSource,
    billing_source: normalizedBillingSource,
    ...(benchmarkRunId != null && benchmarkRunId !== '' ? { benchmark_run_id: String(benchmarkRunId) } : {}),
  });
}
