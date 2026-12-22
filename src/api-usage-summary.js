// #7986: shared pure reducers; routes send only compact summaries across the worker boundary.
import { calculateApiUsageCost, normalizeApiUsageEventTimestamp } from './api-usage-cost.js';
import { SUBSCRIPTION_ESTIMATE_CALL_TYPES } from './spend-gate.js';
import { isSivantsCoveredModel } from './config.js';
import { normalizeApiUsageCallType } from './verification-input-trim.js';
import { isPeakModel, isWithinPeakWindowUtc } from './peak-pricing.js';

// Stream only fields consumed by the reducers. The previous .all().map()
// loaded and copied every record (including unused session/task text) on the
// server thread; the live sample attributed >700 MB of allocations to it.
export function* iterateApiUsage(db, { provider = null, since = 0, until, source = null }) {
  const params = [since, until];
  let where = 'ts >= ? AND ts < ?';
  if (provider) { where += ' AND provider = ?'; params.push(provider); }
  if (source === 'background') where += " AND lower(billing_source) IN ('sivants','system','subscription','local')";
  if (source === 'byok') where += " AND lower(billing_source) = 'byok'";
  const rows = db.prepare(`SELECT ts, provider, model, call_type, agent, billing_source,
    prompt_tokens, completion_tokens, cache_read_input_tokens, cost_usd, imputed_usd, usage_source
    FROM api_usage WHERE ${where} ORDER BY ts ASC`).iterate(...params);
  for (const row of rows) {
    row.call_type = normalizeApiUsageCallType(row.call_type);
    if (row.usage_source === 'unsupported_estimation') {
      row.prompt_tokens = row.completion_tokens = row.cache_read_input_tokens = null;
    }
    yield row;
  }
}

export function buildApiUsageSummary(db, input) {
  if (input.nodePage) return buildApiUsageNodePage(db, input);
  const { pricing = {}, days, since, until, provider = null, settings = false } = input;
  const rows = iterateApiUsage(db, input);
  if (settings) return _summarizeUserApiUsageForSettings(rows, pricing, days, since, until, provider, until);
  const previousRows = iterateApiUsage(db, { ...input, since: input.prevSince, until: since });
  return _summarizeApiUsage(rows, pricing, days, since, until, previousRows, provider, until);
}

// Native ledger IDs identify observations from one authenticated node. Session
// and task IDs identify executions, not individual calls: never use them to
// merge mirrored/moved observations. Those rows remain local-only until the
// ledger persists an event origin. No ledger or pricing changes here.
export function buildApiUsageNodePage(db, input) {
  const { prevSince, since, until, pricing = {}, after = 0 } = input;
  const provider = input.provider === 'all' ? null : input.provider;
  const params = [prevSince, until, after];
  let where = 'ts >= ? AND ts < ? AND id > ?';
  if (provider) { where += ' AND provider = ?'; params.push(provider); }
  // 500 compact observations stay below the workspace gateway's 1 MiB cap;
  // the extra row establishes whether another page exists without a COUNT scan.
  const rows = db.prepare(`SELECT id, ts, provider, model, call_type, agent,
    session_id, task_id, billing_source, prompt_tokens, completion_tokens,
    cache_read_input_tokens, cost_usd, imputed_usd, usage_source
    FROM api_usage WHERE ${where} ORDER BY id LIMIT 501`).all(...params);
  const more = rows.length > 500;
  const page = rows.slice(0, 500);
  let excluded = 0;
  const records = [];
  for (const row of page) {
    if (row.session_id || row.task_id) { excluded += 1; continue; }
    row.call_type = normalizeApiUsageCallType(row.call_type);
    if (row.usage_source === 'unsupported_estimation') {
      row.prompt_tokens = row.completion_tokens = row.cache_read_input_tokens = null;
    }
    // Reuse the accounting owner verbatim, including historical event pricing,
    // actual-evidence counts and subscription/local marginal-zero semantics.
    const summary = _summarizeApiUsage([row], pricing, 0, since, until, [], provider, until);
    records.push({ id: row.id, ts: row.ts, provider: row.provider || 'unknown',
      call_type: row.call_type, billing_source: row.billing_source,
      metrics: { ...summary.totals, imputed_usd: summary.by_call_type[0]?.imputed_usd || 0 } });
  }
  return { ok: true, records, excluded, more,
    next: more ? page.at(-1).id : null,
    period: { prevSince, since, until }, provider: provider || 'all',
    provenance: 'native-ledger-v1' };
}

function _apiUsageRowCostForSettings(pricing, row, rowEventAt) {
  const callType = normalizeApiUsageCallType(row?.call_type || 'other');
  const billingSource = String(row?.billing_source || '').toLowerCase();
  const imputed = _apiUsageRowImputed(row);
  if (imputed != null) return imputed;
  if (SUBSCRIPTION_ESTIMATE_CALL_TYPES.has(callType) || billingSource === 'subscription' || billingSource === 'local') return 0;
  return calculateApiUsageCost({
    pricing,
    model: row?.model,
    promptTokens: row?.prompt_tokens,
    completionTokens: row?.completion_tokens,
    cacheReadInputTokens: row?.cache_read_input_tokens,
    // #7690 — reprice from the persisted event instant, never from render time.
    at: rowEventAt,
  });
}

function _apiUsageRowImputed(row) {
  if (row?.imputed_usd == null) return null;
  const imputed = Number(row?.imputed_usd);
  return Number.isFinite(imputed) && imputed >= 0 ? imputed : null;
}

function _apiUsageRowActual(row) {
  if (row?.cost_usd == null) return null;
  const actual = Number(row?.cost_usd);
  return Number.isFinite(actual) && actual >= 0 ? actual : null;
}

export function _summarizeUserApiUsageForSettings(rows, pricing, days, since, until, provider = null, nowMs = Date.now()) {
  const byProvider = new Map();
  const byCallTypeModel = new Map();
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cost = 0;
  let actualCost = 0;
  let actualCostCalls = 0;
  let peakCost = 0;
  let peakCalls = 0;
  let deepseekCalls = 0;
  let offAllowlistSivantsBilledCount = 0;

  for (const row of rows) {
    const prompt = Math.max(0, Math.floor(Number(row?.prompt_tokens) || 0));
    const completion = Math.max(0, Math.floor(Number(row?.completion_tokens) || 0));
    const total = prompt + completion;
    // #7690 — one event instant per row drives both its cost and its peak split,
    // so a delayed row cannot be priced at render time while being classified at
    // event time (or vice versa).
    const rowEventAt = normalizeApiUsageEventTimestamp(row?.ts, nowMs);
    const rowCost = _apiUsageRowCostForSettings(pricing, row, rowEventAt);
    const rowActual = _apiUsageRowActual(row);
    const providerKey = String(row?.provider || 'unknown');
    const callType = normalizeApiUsageCallType(row?.call_type || 'other');
    const model = String(row?.model || 'unknown');
    const agent = String(row?.agent || '').trim();
    const billingSource = String(row?.billing_source || '').toLowerCase();
    const isMarginalFreeSource = billingSource === 'subscription' || billingSource === 'local';
    const rowImputed = _apiUsageRowImputed(row);
    if (billingSource === 'sivants' && !isSivantsCoveredModel(model)) {
      offAllowlistSivantsBilledCount += 1;
    }

    calls += 1;
    promptTokens += prompt;
    completionTokens += completion;
    cost += rowCost;
    if (rowActual != null) { actualCost += rowActual; actualCostCalls += 1; }
    if (isPeakModel(row?.model) && isWithinPeakWindowUtc(rowEventAt)) {
      peakCost += rowCost;
      peakCalls += 1;
    }
    if (isPeakModel(row?.model)) deepseekCalls += 1;

    const providerRow = byProvider.get(providerKey) || {
      provider: providerKey,
      calls: 0,
      tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cost: 0,
      estimated_cost_usd: 0,
      imputed_usd: 0,
      actual_cost_usd: 0,
      actual_cost_calls: 0,
    };
    providerRow.calls += 1;
    providerRow.tokens += total;
    providerRow.prompt_tokens += prompt;
    providerRow.completion_tokens += completion;
    providerRow.total_tokens += total;
    providerRow.cost += rowCost;
    providerRow.estimated_cost_usd += rowCost;
    if (rowImputed != null) providerRow.imputed_usd += rowImputed;
    if (rowActual != null) { providerRow.actual_cost_usd += rowActual; providerRow.actual_cost_calls += 1; }
    byProvider.set(providerKey, providerRow);

    const typeModelKey = `${callType}\u0000${agent || 'unknown'}\u0000${model}\u0000${billingSource || 'unknown'}`;
    const typeModelRow = byCallTypeModel.get(typeModelKey) || {
      call_type: callType,
      agent: agent || null,
      model,
      ...(isMarginalFreeSource ? { billing_source: billingSource } : {}),
      calls: 0,
      tokens: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      cost: 0,
      estimated_cost_usd: 0,
      imputed_usd: 0,
      actual_cost_usd: 0,
      actual_cost_calls: 0,
    };
    typeModelRow.calls += 1;
    typeModelRow.tokens += total;
    typeModelRow.prompt_tokens += prompt;
    typeModelRow.completion_tokens += completion;
    typeModelRow.total_tokens += total;
    typeModelRow.cost += rowCost;
    typeModelRow.estimated_cost_usd += rowCost;
    if (rowImputed != null) typeModelRow.imputed_usd += rowImputed;
    if (rowActual != null) { typeModelRow.actual_cost_usd += rowActual; typeModelRow.actual_cost_calls += 1; }
    byCallTypeModel.set(typeModelKey, typeModelRow);
  }

  const sortByCost = (a, b) => b.cost - a.cost;
  return {
    ok: true,
    provider: provider || 'all',
    days,
    period: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    totals: {
      calls,
      tokens: promptTokens + completionTokens,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      cost,
      cost_usd: cost,
      estimated_cost_usd: cost,
      actual_cost_usd: actualCost,
      actual_cost_calls: actualCostCalls,
      peak_cost_usd: peakCost,
      offpeak_cost_usd: cost - peakCost,
      peak_calls: peakCalls,
      deepseek_calls: deepseekCalls,
      off_allowlist_sivants_billed: offAllowlistSivantsBilledCount,
    },
    byProvider: Array.from(byProvider.values()).sort(sortByCost),
    by_call_type_model: Array.from(byCallTypeModel.values()).sort(sortByCost),
    generated_at: new Date().toISOString(),
    deepseek_in_peak_now: isWithinPeakWindowUtc(Date.now()),
    peak_cost_usd: peakCost,
    offpeak_cost_usd: cost - peakCost,
    peak_calls: peakCalls,
    deepseek_calls: deepseekCalls,
    off_allowlist_sivants_billed: offAllowlistSivantsBilledCount,
  };
}

function _apiUsageRowCost(pricing, row, rowEventAt) {
  const callType = normalizeApiUsageCallType(row?.call_type || 'other');
  const billingSource = String(row?.billing_source || '').toLowerCase();
  const imputed = _apiUsageRowImputed(row);
  if (imputed != null) return imputed;
  if (SUBSCRIPTION_ESTIMATE_CALL_TYPES.has(callType) || billingSource === 'subscription' || billingSource === 'local') return 0;
  return calculateApiUsageCost({
    pricing,
    model: row?.model,
    promptTokens: row?.prompt_tokens,
    completionTokens: row?.completion_tokens,
    cacheReadInputTokens: row?.cache_read_input_tokens,
    // #7690 — reprice from the persisted event instant, never from render time.
    at: rowEventAt,
  });
}

export function _summarizeApiUsage(rows, pricing, days, since, until, previousRows = [], provider = null, nowMs = Date.now()) {
  const byCallType = new Map();
  const byProvider = new Map();
  const daily = new Map();
  let calls = 0;
  let promptTokens = 0;
  let completionTokens = 0;
  let cost = 0;
  let actualCost = 0;
  let actualCostCalls = 0;
  let peakCost = 0;
  let peakCalls = 0;
  let deepseekCalls = 0;
  let offAllowlistSivantsBilledCount = 0;
  const dayMs = 24 * 60 * 60 * 1000;

  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(until - (i + 1) * dayMs);
    const key = d.toISOString().slice(0, 10);
    daily.set(key, { date: key, calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, estimated_cost_usd: 0, actual_cost_usd: 0, actual_cost_calls: 0 });
  }

  for (const row of rows) {
    const prompt = Number(row.prompt_tokens) || 0;
    const completion = Number(row.completion_tokens) || 0;
    // #7690 — one event instant per row drives both its cost and its peak split.
    const rowEventAt = normalizeApiUsageEventTimestamp(row?.ts, nowMs);
    const rowCost = _apiUsageRowCost(pricing, row, rowEventAt);
    const rowActual = _apiUsageRowActual(row);
    const rowImputed = _apiUsageRowImputed(row);
    const total = prompt + completion;
    calls += 1;
    promptTokens += prompt;
    completionTokens += completion;
    cost += rowCost;
    if (rowActual != null) { actualCost += rowActual; actualCostCalls += 1; }
    if (isPeakModel(row?.model)) {
      deepseekCalls += 1;
      if (isWithinPeakWindowUtc(rowEventAt)) {
        peakCost += rowCost;
        peakCalls += 1;
      }
    }

    const type = normalizeApiUsageCallType(row.call_type || 'other');
    const billingSource = String(row.billing_source || '').toLowerCase();
    const isMarginalFreeSource = billingSource === 'subscription' || billingSource === 'local';
    const typeKey = `${type}\u0000${billingSource || 'unknown'}`;
    const typeRow = byCallType.get(typeKey) || { call_type: type, ...(isMarginalFreeSource ? { billing_source: billingSource } : {}), calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, estimated_cost_usd: 0, imputed_usd: 0, actual_cost_usd: 0, actual_cost_calls: 0 };
    typeRow.calls += 1;
    typeRow.prompt_tokens += prompt;
    typeRow.completion_tokens += completion;
    typeRow.total_tokens += total;
    typeRow.estimated_cost_usd += rowCost;
    if (rowImputed != null) typeRow.imputed_usd += rowImputed;
    if (rowActual != null) { typeRow.actual_cost_usd += rowActual; typeRow.actual_cost_calls += 1; }
    byCallType.set(typeKey, typeRow);

    const providerKey = row.provider || 'unknown';
    if (billingSource === 'sivants' && !isSivantsCoveredModel(row.model)) {
      offAllowlistSivantsBilledCount += 1;
    }
    const providerRow = byProvider.get(providerKey) || { provider: providerKey, calls: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, estimated_cost_usd: 0, imputed_usd: 0, actual_cost_usd: 0, actual_cost_calls: 0 };
    providerRow.calls += 1;
    providerRow.prompt_tokens += prompt;
    providerRow.completion_tokens += completion;
    providerRow.total_tokens += total;
    providerRow.estimated_cost_usd += rowCost;
    if (rowImputed != null) providerRow.imputed_usd += rowImputed;
    if (rowActual != null) { providerRow.actual_cost_usd += rowActual; providerRow.actual_cost_calls += 1; }
    byProvider.set(providerKey, providerRow);

    const dayKey = new Date(Number(row.ts) || Date.now()).toISOString().slice(0, 10);
    const dayRow = daily.get(dayKey);
    if (dayRow) {
      dayRow.calls += 1;
      dayRow.prompt_tokens += prompt;
      dayRow.completion_tokens += completion;
      dayRow.total_tokens += total;
      dayRow.estimated_cost_usd += rowCost;
      if (rowActual != null) { dayRow.actual_cost_usd += rowActual; dayRow.actual_cost_calls += 1; }
    }
  }

  let previousCost = 0;
  for (const row of previousRows) previousCost += _apiUsageRowCost(pricing, row, normalizeApiUsageEventTimestamp(row?.ts, nowMs));
  const deltaPercent = previousCost > 0 ? ((cost - previousCost) / previousCost) * 100 : (cost > 0 ? 100 : 0);

  return {
    ok: true,
    provider: provider || 'all',
    days,
    period: { since: new Date(since).toISOString(), until: new Date(until).toISOString() },
    previous_period: { since: new Date(since - days * dayMs).toISOString(), until: new Date(since).toISOString() },
    totals: {
      calls,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      estimated_cost_usd: cost,
      actual_cost_usd: actualCost,
      actual_cost_calls: actualCostCalls,
      peak_cost_usd: peakCost,
      offpeak_cost_usd: cost - peakCost,
      peak_calls: peakCalls,
      deepseek_calls: deepseekCalls,
      off_allowlist_sivants_billed: offAllowlistSivantsBilledCount,
    },
    delta: {
      previous_estimated_cost_usd: previousCost,
      estimated_cost_delta_usd: cost - previousCost,
      estimated_cost_delta_percent: deltaPercent,
    },
    by_call_type: Array.from(byCallType.values()).sort((a, b) => b.estimated_cost_usd - a.estimated_cost_usd),
    byType: Array.from(byCallType.values()).sort((a, b) => b.estimated_cost_usd - a.estimated_cost_usd),
    byProvider: Array.from(byProvider.values()).sort((a, b) => b.estimated_cost_usd - a.estimated_cost_usd),
    daily: Array.from(daily.values()),
    pricing_updated_at: pricing?._updatedAt || null,
    generated_at: new Date().toISOString(),
    deepseek_in_peak_now: isWithinPeakWindowUtc(Date.now()),
    peak_cost_usd: peakCost,
    offpeak_cost_usd: cost - peakCost,
    peak_calls: peakCalls,
    deepseek_calls: deepseekCalls,
    off_allowlist_sivants_billed: offAllowlistSivantsBilledCount,
  };
}
