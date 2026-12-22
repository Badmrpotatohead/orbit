// ============================================================================
// Benchmark Mode Phase 1 — Egress orchestration (#3862, S2)
// ----------------------------------------------------------------------------
// Thin unified calling layer for API-mode benchmark runs. Given a config of
// (provider, model, messages), returns a normalized
//   { ok, text, usage:{input,output}, costUSD, raw, provider, model, error }
// shape. This is ORCHESTRATION, not a new egress framework:
//   • anthropic / openai / gemini  -> reuse chat.js chatOnce()  (lazy-imported)
//   • deepseek / ollama            -> native fetch against api-executor.js
//                                     PROVIDERS endpoint config (OpenAI-compatible
//                                     /v1/chat/completions, non-streaming)
//   • cost                         -> model-rates.js calcMsgCost()
// No LiteLLM. No new HTTP framework. chat.js is imported dynamically so a
// dry-run benchmark (acceptance / CI) never loads its dependency tree.
// ============================================================================

import { PROVIDERS } from './api-executor.js';
import { PHASE1_PROVIDERS } from './benchmark-schema.js';
import { getProviderApiKeyAsync } from './provider-key-aliases.js';
import { getAiAccessGate } from './ai-access-gate.js';
import {
  OPENAI_COMPAT_MAP,
  buildProviderRequestBody,
  convertProviderMessages,
  getBenchmarkEffortRequestMetadata,
} from './provider-message-format.js';
import {
  benchmarkAdapterProvider,
  calculateResolvedBenchmarkCost,
  canonicalProvider,
  resolveBenchmarkRate,
} from './benchmark-model-resolver.js';

// Spec provider name -> chat.js adapter provider name.
const CHAT_PROVIDER_MAP = {
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
};

const DEFAULT_EGRESS_TIMEOUT_MS = 120_000;

/** True if provider is a recognized Phase-1 provider. */
export function isPhase1Provider(provider) {
  return PHASE1_PROVIDERS.includes(benchmarkAdapterProvider(provider));
}

export function normalizeBenchmarkUsage(u) {
  if (!u || typeof u !== 'object') return { input: 0, output: 0, cached: 0 };
  // Adapters use both the internal input/output shape and provider-native
  // OpenAI/Gemini names. Keep all of them at the egress boundary so review
  // accounting cannot silently turn a successful Luna call into zero tokens.
  const input = Number(u.input ?? u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? u.promptTokenCount ?? 0) || 0;
  const output = Number(u.output ?? u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? u.candidatesTokenCount ?? 0) || 0;
  const cached = Number(u.cached ?? u.cachedTokens ?? u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cachedContentTokenCount ?? 0) || 0;
  const rawReasoning = u.reasoning ?? u.reasoningTokens ?? u.reasoning_tokens
    ?? u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens
    ?? u.thoughtsTokenCount;
  const reasoning = rawReasoning == null ? null : Number(rawReasoning);
  return { input, output, cached, reasoning: Number.isFinite(reasoning) ? reasoning : null };
}

const normUsage = normalizeBenchmarkUsage;

function buildBenchmarkHeaders(opts = {}) {
  const runId = opts.benchmarkRunId ?? opts.benchmark_run_id;
  if (runId == null || runId === '') return {};
  return { 'X-Orbit-Benchmark-Run': String(runId) };
}

/**
 * Call a model once for a benchmark run.
 *
 * @param {object} opts
 * @param {string} opts.provider   anthropic|openai|gemini|deepseek|ollama
 * @param {string} opts.model      provider-specific model id
 * @param {Array}  opts.messages   [{ role, content }, ...]
 * @param {string} [opts.systemPrompt]
 * @param {(provider:string)=>(string|null|Promise<string|null>)} [opts.getApiKey]
 *        resolves the API key for a provider (vault/secret lookup). Not needed
 *        for ollama (local) or dryRun.
 * @param {number} [opts.timeoutMs]
 * @param {boolean} [opts.dryRun]  when true, no network call is made
 * @param {(opts:object)=>({text:string,usage?:object})} [opts.dryRunResponder]
 *        deterministic responder for dryRun mode. Receives the full opts.
 * @returns {Promise<{ok,text,usage,costUSD,raw,provider,model,error}>}
 */
export async function callModel(opts = {}) {
  const requestedProvider = String(opts.provider || '').trim().toLowerCase();
  const identityProvider = canonicalProvider(requestedProvider);
  const provider = benchmarkAdapterProvider(identityProvider);
  const model = opts.model;
  const messages = Array.isArray(opts.messages) ? opts.messages : [];
  const timeoutMs = opts.timeoutMs || DEFAULT_EGRESS_TIMEOUT_MS;

  const benchmarkHeaders = buildBenchmarkHeaders(opts);
  const rate = resolveBenchmarkRate({ provider: identityProvider, model }, opts.rateOptions);
  const effortMetadata = getBenchmarkEffortRequestMetadata(identityProvider, {
    model,
    effort: opts.effort,
  });
  const base = {
    ok: false,
    text: '',
    usage: { input: 0, output: 0 },
    costUSD: null,
    costStatus: rate.source === 'missing' ? 'unavailable' : 'available',
    pricingAvailability: rate,
    raw: null,
    provider: requestedProvider,
    canonicalProvider: identityProvider,
    adapterProvider: provider,
    model,
    error: null,
    ...effortMetadata,
  };

  if (!isPhase1Provider(provider)) {
    return { ...base, error: `unsupported provider '${provider}' (Phase 1: ${PHASE1_PROVIDERS.join(', ')})` };
  }
  if (!model) return { ...base, error: 'model is required' };
  if (!messages.length) return { ...base, error: 'messages is required and must be non-empty' };

  // ── Dry-run: deterministic, no spend, no network ──
  if (opts.dryRun) {
    const responder = typeof opts.dryRunResponder === 'function'
      ? opts.dryRunResponder
      : () => ({ text: '', usage: { input: 0, output: 0 } });
    let r;
    try { r = responder(opts) || {}; }
    catch (err) { return { ...base, error: `dryRunResponder threw: ${err.message}` }; }
    const usage = normUsage(r.usage);
    return {
      ...base,
      ok: true,
      text: String(r.text ?? ''),
      usage,
      costUSD: calculateResolvedBenchmarkCost(rate, usage.input, usage.output, usage.cached),
      costStatus: base.costStatus,
      pricingAvailability: rate,
      raw: { dryRun: true, ...(r.raw || {}) },
      stopReason: r.stopReason || null, refusal: r.refusal === true,
      benchmarkRunId: opts.benchmarkRunId ?? null,
      error: null,
    };
  }

  // #8581 — benchmark egress runs on the person's own provider keys, but the AI
  // access gate still decides whether this call type may reach a provider. Only
  // benchmark_review and benchmark_review_consolidation are allowed; a local
  // Ollama model is not a provider request.
  if (provider !== 'ollama') {
    try {
      await getAiAccessGate().authorizeOwnKey({ callType: opts.callType || 'benchmark_run', provider, project: opts.project || null });
    } catch (err) {
      return { ...base, error: err.message, code: err.code || null };
    }
  }

  try {
    if (CHAT_PROVIDER_MAP[provider]) {
      return await callViaChat(provider, opts, base, timeoutMs, benchmarkHeaders);
    }
    if (OPENAI_COMPAT_MAP[provider]) {
      return await callViaOpenAICompat(provider, opts, base, timeoutMs, benchmarkHeaders);
    }
    return { ...base, error: `no egress path wired for provider '${provider}'` };
  } catch (err) {
    return { ...base, error: err?.message || String(err) };
  }
}

// ── anthropic / openai / gemini via chat.js (lazy import) ──
async function callViaChat(provider, opts, base, timeoutMs, benchmarkHeaders = {}) {
  const chatProvider = CHAT_PROVIDER_MAP[provider];
  let apiKey = opts.apiKey;
  if (!apiKey && typeof opts.getApiKey === 'function') {
    apiKey = await getProviderApiKeyAsync(opts.getApiKey, provider);
  }
  if (!apiKey) return { ...base, error: `no API key available for provider '${provider}'` };

  const { chatOnce } = await import('./chat.js');
  const result = await withTimeout(
    chatOnce({
      messages: opts.messages,
      provider: chatProvider,
      model: opts.model,
      apiKey,
      systemPrompt: opts.systemPrompt,
      effort: opts.effort,
      maxTokens: opts.maxTokens,
      outputSchema: opts.outputSchema,
      headers: benchmarkHeaders,
      callType: opts.callType || 'benchmark_run',
      project: opts.project || null,
    }),
    timeoutMs,
    `${provider} egress`,
  );
  const usage = normUsage(result.usage);
  return {
    ...base,
    ok: true,
    text: String(result.text ?? ''),
    usage,
    costUSD: calculateResolvedBenchmarkCost(base.pricingAvailability, usage.input, usage.output, usage.cached),
    costStatus: base.costStatus,
    pricingAvailability: base.pricingAvailability,
    raw: result,
    stopReason: result.usage?.stopReason || null,
    refusal: result.usage?.refusal === true,
    benchmarkRunId: opts.benchmarkRunId ?? null,
    error: null,
  };
}

// ── deepseek / xai / ollama via native fetch (OpenAI-compatible chat completions) ──
async function callViaOpenAICompat(provider, opts, base, timeoutMs, benchmarkHeaders = {}) {
  const key = OPENAI_COMPAT_MAP[provider];
  const def = PROVIDERS[key];
  if (!def) return { ...base, error: `PROVIDERS has no entry for '${key}'` };

  // ollama base URL may be overridden via opts.baseUrl (custom host/port).
  const baseUrl = (opts.baseUrl || def.baseUrl || '').replace(/\/$/, '');
  if (!baseUrl) return { ...base, error: `no baseUrl for provider '${provider}'` };
  const url = `${baseUrl}${def.path}`;

  let apiKey = opts.apiKey;
  if (!apiKey && def.keyAliases && typeof opts.getApiKey === 'function') {
    apiKey = await getProviderApiKeyAsync(opts.getApiKey, provider);
  }
  if (def.keyAliases && !apiKey) {
    return { ...base, error: `no API key available for provider '${provider}'` };
  }

  const headers = { 'Content-Type': 'application/json', ...benchmarkHeaders };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const body = buildProviderRequestBody(provider, {
    model: opts.model,
    providerMessages: convertProviderMessages(provider, opts.messages),
    systemPrompt: opts.systemPrompt || '',
    stream: false,
    temperature: opts.temperature ?? 0,
    maxTokens: opts.maxTokens, outputSchema: opts.outputSchema,
    effort: opts.effort,
  });

  const resp = await withTimeout(
    fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }),
    timeoutMs,
    `${provider} egress`,
  );
  const rawText = await resp.text();
  if (!resp.ok) {
    return { ...base, error: `${provider} HTTP ${resp.status}: ${rawText.slice(0, 500)}` };
  }
  let json;
  try { json = JSON.parse(rawText); }
  catch { return { ...base, error: `${provider} returned non-JSON body: ${rawText.slice(0, 300)}` }; }

  const text = json?.choices?.[0]?.message?.content ?? '';
  const usage = normUsage(json?.usage);
  return {
    ...base,
    ok: true,
    text: String(text),
    usage,
    costUSD: calculateResolvedBenchmarkCost(base.pricingAvailability, usage.input, usage.output),
    costStatus: base.costStatus,
    pricingAvailability: base.pricingAvailability,
    raw: json,
    stopReason: json?.choices?.[0]?.finish_reason || null,
    refusal: !!json?.choices?.[0]?.message?.refusal || json?.choices?.[0]?.finish_reason === 'content_filter',
    benchmarkRunId: opts.benchmarkRunId ?? null,
    error: null,
  };
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      if (t.unref) t.unref();
    }),
  ]);
}
