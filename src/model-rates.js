// ── Model rates (USD per 1M tokens) ──────────────────────────
// Used by chat.js and available to other server-side modules.
// Falls back to hardcoded if the model rates file is missing.
//
// SCOPE — read before editing (#6618). This is the THIRD of Orbit's price
// tables and it is deliberately NOT the source of truth for billing:
//   1. src/data/model-prices.json  CANONICAL. USD per single token. Feeds the
//      capture proxy, benchmark cost accounting, and session-warmup selection,
//      and now also generates the catalog-backed half of PRICING_OVERRIDES.
//   2. src/config.js DEFAULT_API_PRICING  USD per 1M. Fallback for api_usage
//      cost and the apollo_chat rolling spend cap.
//   3. THIS TABLE  USD per 1M. Chat cost DISPLAY (chat.js) and the coordinator
//      advisor's calcMsgCost only. Nothing here reaches the api_usage table.
// context/unified-model-registry.md keeps this table separate on purpose, so
// it is not merged away — but where a model appears here AND in a table above,
// the values must agree. tests/model-pricing-consistency-6618.test.mjs enforces
// that, with an explicit ledger of the divergences that are still unresolved.
//
// NOTE: calcMsgCost ignores cachedInput entirely; cached rates here are inert.

import { peakMultiplierForModel } from './peak-pricing.js';

const DEEPSEEK_FLASH_RATE = Object.freeze({ input: 0.15, output: 0.60, cachedInput: 0.003 });
const DEEPSEEK_PRO_RATE = Object.freeze({ input: 0.66, output: 1.98, cachedInput: 0.022 });

export const MODEL_RATES = {
  // Fable 5.2: $8/$40 base, $0.20 cache read, $10/$16 cache writes.
  'claude-fable-5-2':       { input: 8.00, output: 40.00, cachedInput: 0.20, cacheWriteInput: 10.00, cacheWrite1hInput: 16.00 },
  // Anthropic — every rate below re-verified 2026-08-24 (#6619) against
  // https://platform.claude.com/docs/en/about-claude/pricing "Model pricing".
  // The four Opus-family rows had been carrying $15/$75, which is the RETIRED
  // Claude Opus 4.1 / Opus 4 tier, not the 4.6+ tier. Haiku 4.5 had been
  // carrying $0.80/$4.00, which is the retired Claude Haiku 3.5 tier. Both
  // look like a whole block that was never moved off the previous generation.
  'claude-haiku-4-5':          { input: 1.00,  output: 5.00, cachedInput: 0.10, cacheWriteInput: 1.25, cacheWrite1hInput: 2.00 },
  'claude-sonnet-4-5':         { input: 3.00,  output: 15.00, cachedInput: 0.30, cacheWriteInput: 3.75, cacheWrite1hInput: 6.00 },
  'claude-sonnet-4-6':         { input: 3.00,  output: 15.00, cachedInput: 0.30, cacheWriteInput: 3.75, cacheWrite1hInput: 6.00 },
  // Official Anthropic introductory API pricing through August 31, 2026:
  // https://www.anthropic.com/news/claude-sonnet-5
  // (Now the standard price — the scheduled 2026-09-01 rise to $3/$15 was
  // cancelled; see the claude-sonnet-5-introductory-pricing note on the
  // pricing page. Rate unchanged either way.)
  'claude-sonnet-5':           { input: 2.00,  output: 10.00, cachedInput: 0.20, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 },
  // Claude Sonnet 5.5 official API rates: $2 input / $10 output / $0.10 cache
  // read per 1M tokens, $2.50 for 5-minute writes, and $4 for 1-hour writes.
  'claude-sonnet-5-6': { input: 2, output: 10, cachedInput: 0.1, cacheWriteInput: 2.5, cacheWrite1hInput: 4, batch: { input: 1.0, output: 5.0, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite1hInput: 2.0 } },
  'claude-sonnet-5-5':         { input: 2.00,  output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite1hInput: 4.00 },
  // Claude Haiku 5.5 official API rates: $0.10/$0.50 for prompts up to 100K
  // tokens, then $0.50/$2.50 above 100K. Cache writes are $0.125/$0.625 for
  // five minutes and $0.20/$1.00 for one hour; batch rates are half of each
  // corresponding tier. The display table keeps the standard tier at top level
  // and preserves the over-100K tier explicitly.
  'claude-haiku-5-5':          {
    input: 0.10, output: 0.50, cachedInput: 0.01, cacheWriteInput: 0.125, cacheWrite1hInput: 0.20,
    longContext: { input: 0.50, output: 2.50, cachedInput: 0.05, cacheWriteInput: 0.625, cacheWrite1hInput: 1.00 },
    batch: {
      shortContext: { input: 0.05, output: 0.25, cachedInput: 0.005, cacheWriteInput: 0.0625, cacheWrite1hInput: 0.10 },
      longContext: { input: 0.25, output: 1.25, cachedInput: 0.025, cacheWriteInput: 0.3125, cacheWrite1hInput: 0.50 },
    },
  },
  // Fable 5 sits ABOVE the Opus tier, at $10/$50 — it is not $15/$75 and it is
  // not $5/$25. config.js and PRICING_OVERRIDES both said $5/$25 until #6619.
  'claude-fable-5-1':          { input: 10.00, output: 50.00, cachedInput: 0.25, cacheWriteInput: 12.50, cacheWrite1hInput: 20.00 },
  'claude-fable-5':            { input: 10.00, output: 50.00, cachedInput: 1.00, cacheWriteInput: 12.50, cacheWrite1hInput: 20.00 },
  // claude-opus-4-6 appears in no other price table, so the cross-table
  // consistency suite could not see it. It was stale for the same reason as
  // its siblings and is corrected here alongside them.
  'claude-opus-4-6':           { input: 5.00,  output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-opus-4-8':           { input: 5.00,  output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  'claude-opus-4-7':           { input: 5.00,  output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  // Claude Opus 5.5: $4 input / $20 output, with $0.20 cache reads.
  // Source: https://platform.claude.com/docs/en/about-claude/pricing
  'claude-opus-5-6': { input: 4, output: 20, cachedInput: 0.2, cacheWriteInput: 5, cacheWrite1hInput: 8, batch: { input: 2.0, output: 10.0, cachedInput: 0.1, cacheWriteInput: 2.5, cacheWrite1hInput: 4.0 } },
  'claude-opus-5-5':           { input: 4.00,  output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite1hInput: 8.00 },
  // Opus 5 remains priced for historical rows and compatibility.
  'claude-opus-5':             { input: 5.00,  output: 25.00, cachedInput: 0.50, cacheWriteInput: 6.25, cacheWrite1hInput: 10.00 },
  // Google
  'gemini-2.5-flash-lite':         { input: 0.10,  output: 0.40  },
  'gemini-2.5-flash':              { input: 0.30,  output: 2.50  },
  'gemini-2.5-pro':                { input: 1.25,  output: 10.00 },
  'gemini-2.5-pro-preview':        { input: 1.25,  output: 10.00 },
  'gemini-3.1-flash-lite':         { input: 0.25,  output: 1.50, cachedInput: 0.025 },
  'gemini-3.5-flash':              { input: 1.50,  output: 9.00, cachedInput: 0.15 },
  // Google Gemini API public rates (USD per 1M tokens).
  // Source: https://ai.google.dev/gemini-api/docs/pricing
  'gemini-3.5-flash-lite':         { input: 0.30,  output: 2.50, cachedInput: 0.03 },
  // Gemini 3.6 Flash shares Gemini 3.7 Flash's introductory pricing through
  // December 31, 2026; standard pricing begins January 1, 2027.
  'gemini-3.6-flash':              { input: 0.75,  output: 3.75, cachedInput: 0.075 },
  // Gemini 3.7 Flash introductory pricing through December 31, 2026. Standard
  // pricing becomes $1.50 input / $7.50 output on January 1, 2027.
  'gemini-3.7-flash':              { input: 0.75,  output: 3.75, cachedInput: 0.075 },
  // Gemini 3.8 Flash introductory pricing through December 31, 2026. Standard
  // pricing becomes $1.50 input / $7.50 output on January 1, 2027.
  'gemini-3.8-flash':              { input: 0.75,  output: 3.75, cachedInput: 0.075 },
  // Gemini 4 Argon standard introductory rate through November 30, 2026;
  // its dated service tiers are preserved in src/data/model-prices.json.
  'gemini-4-argon':                { input: 2.00,  output: 10.00, cachedInput: 0.10 },
  // Gemini 4 Carbon: introductory standard rate through November 30, 2026,
  // then $4/$0.20/$20 per million input/cached/output tokens.
  'gemini-4-carbon': {
    input: 2.00, output: 10.00, cachedInput: 0.10,
    pricingSchedule: {
      effectiveAt: '2026-12-01T00:00:00.000Z',
      rates: { input: 4.00, output: 20.00, cachedInput: 0.20 },
    },
    pricingTiers: {
      batchIntroductory: { input: 1.00, output: 5.00, cachedInput: 0.05, effectiveThrough: '2026-11-30' },
      batchStandard: { input: 2.00, output: 10.00, cachedInput: 0.10, effectiveFrom: '2026-12-01' },
      flexIntroductory: { input: 1.00, output: 5.00, cachedInput: 0.05, effectiveThrough: '2026-11-30' },
      flexStandard: { input: 2.00, output: 10.00, cachedInput: 0.10, effectiveFrom: '2026-12-01' },
      priorityIntroductory: { input: 3.60, output: 18.00, cachedInput: 0.18, effectiveThrough: '2026-11-30' },
      priorityStandard: { input: 7.20, output: 36.00, cachedInput: 0.36, effectiveFrom: '2026-12-01' },
    },
  },
  // Gemini Helium uses separate standard, batch, flex and priority rates.
  'gemini-helium': {
    input: 1.50, output: 7.50, cachedInput: 0.075,
    pricingTiers: {
      batch: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      flex: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      priority: { input: 2.70, output: 13.50, cachedInput: 0.135 },
    },
  },
  // Hydrogen remains available for existing requests.
  'gemini-4-hydrogen': {
    input: 1.50, output: 7.50, cachedInput: 0.075,
    pricingTiers: {
      batch: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      flex: { input: 0.75, output: 3.75, cachedInput: 0.0375 },
      priority: { input: 2.70, output: 13.50, cachedInput: 0.135 },
    },
  },
  // Gemini 4 Neon standard rates are $3/$0.15/$15 per million input/cached/output.
  'gemini-4-neon': {
    input: 3.00, output: 15.00, cachedInput: 0.15,
    pricingTiers: {
      batch: { input: 1.50, output: 7.50, cachedInput: 0.075 },
      flex: { input: 1.50, output: 7.50, cachedInput: 0.075 },
      priority: { input: 5.40, output: 27.00, cachedInput: 0.27 },
    },
  },
  // August 24, 2026 (#6619): https://ai.google.dev/gemini-api/docs/pricing,
  // "Gemini 3.1 Pro Preview", Standard tier — $2.00 in / $12.00 out for prompts
  // <= 200k tokens. (Prompts over 200k are billed $4.00 / $18.00; this table has
  // no prompt-length dimension, so it carries the <= 200k rate, which is what
  // PRICING_OVERRIDES already used.) The old $1.25/$5.00 was the Gemini 2.5 Pro
  // tier and had been shadowed by PRICING_OVERRIDES for billing all along.
  'gemini-3.1-pro-preview':        { input: 2.00,  output: 12.00 },
  // DeepSeek off-peak base rates. The shared UTC weekday multiplier applies at
  // calculation time; aliases stay here for legacy display/cost callers.
  'deepseek-flash':                DEEPSEEK_FLASH_RATE,
  'deepseek-v4-flash':             DEEPSEEK_FLASH_RATE,
  'deepseek-v4-flash-vision-exp':  DEEPSEEK_FLASH_RATE,
  'deepseek-chat':                 DEEPSEEK_FLASH_RATE,
  'deepseek-reasoner':             DEEPSEEK_FLASH_RATE,
  'deepseek-v4-pro':               DEEPSEEK_PRO_RATE,
  // Official Kimi API Platform rates (USD per 1M tokens): https://platform.kimi.ai/
  'kimi-k3':                       { input: 3.00,  output: 15.00, cachedInput: 0.30 },
  'kimi-k2.7-code':                { input: 0.95,  output: 4.00,  cachedInput: 0.19 },
  'kimi-k2.6':                     { input: 0.95,  output: 4.00,  cachedInput: 0.16 },
  // Official xAI API pricing: https://docs.x.ai/developers/pricing
  // Grok 4.7 standard short-context tier (<200K prompt tokens):
  // $2 input / $0.50 cached input / $6 output per 1M tokens. The official
  // long-context and US-regional premiums remain tiered and are not flattened.
  'grok-4.7':                   { input: 2.00, output: 6.00, cachedInput: 0.50, longContextThresholdTokens: 200_000, longContextInclusive: true, longContext: { input: 4.00, output: 12.00, cachedInput: 1.00 } },
  'grok-4.6':                   { input: 2.00, output: 6.00, cachedInput: 0.50, longContextThresholdTokens: 200_000, longContextInclusive: true, longContext: { input: 4.00, output: 12.00, cachedInput: 1.00 } },
  // OpenAI
  'gpt-4o-mini':               { input: 0.15,  output: 0.60  },
  'gpt-4o':                    { input: 2.50,  output: 10.00 },
  // August 24, 2026 (#6619): https://developers.openai.com/api/docs/pricing —
  // o3 standard is $2.00 in / $0.50 cached in / $8.00 out per 1M. The $10/$40
  // here was the pre-cut launch price. src/data/model-prices.json (which feeds
  // the capture proxy and benchmark accounting) already had the current rate.
  'o3':                        { input: 2.00,  output: 8.00, cachedInput: 0.50 },
  // July 23, 2026: converted from model-prices.js per-token rates × 1,000,000
  // (input $0.000005 → $5.00, output $0.000030 → $30.00, cached $0.0000005 → $0.50).
  'gpt-5.5':                   { input: 5.00,  output: 30.00, cachedInput: 0.50 },
  'gpt-5.4-mini':              { input: 0.75,  output: 4.50, cachedInput: 0.075 },
  // GPT-6 Astra: https://developers.openai.com/api/docs/models/gpt-6-astra
  'gpt-6-astra':               { input: 10.00, output: 50.00, cachedInput: 1.00 },
  // GPT-6.2 rates are official Standard prices. Every published processing,
  // context, background and cache-write tier stays explicit below.
  'gpt-6.2-astra': {
    input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00,
    longContextThresholdTokens: 272_000,
    longContext: { input: 16.00, output: 80.00, cachedInput: 0.80, cacheWriteInput: 20.00, cacheWrite12hInput: 40.00 },
    batch: { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
    flex: { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
    fast: { input: 16.00, output: 80.00, cachedInput: 0.80, cacheWriteInput: 20.00, cacheWrite12hInput: 40.00 },
    regional: { input: 8.80, output: 44.00, cachedInput: 0.44, cacheWriteInput: 11.00, cacheWrite12hInput: 22.00 },
    background2h: { input: 5.60, output: 28.00, cachedInput: 0.28, cacheWriteInput: 7.00, cacheWrite12hInput: 14.00 },
    background8h: { input: 4.80, output: 24.00, cachedInput: 0.24, cacheWriteInput: 6.00, cacheWrite12hInput: 12.00 },
    batchLongContext: { input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
    flexLongContext: { input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
    fastLongContext: { input: 32.00, output: 160.00, cachedInput: 1.60, cacheWriteInput: 40.00, cacheWrite12hInput: 80.00 },
    regionalLongContext: { input: 17.60, output: 88.00, cachedInput: 0.88, cacheWriteInput: 22.00, cacheWrite12hInput: 44.00 },
    ultrafast: { input: 24.00, output: 120.00, cachedInput: 1.20, cacheWriteInput: 30.00, cacheWrite12hInput: 60.00, through: '2027-02-28' },
    ultrafastAfter: { input: 48.00, output: 240.00, cachedInput: 2.40, cacheWriteInput: 60.00, cacheWrite12hInput: 120.00, from: '2027-03-01' },
    regionalMultiplier: 1.10,
    fedRampMultiplier: 1.10,
    ultrafastAfterMultiplier: 6,
  },
  // GPT-6.3 Astra official standard rates: $8 input, $0.40 cached input, $40 output per 1M tokens.
  'gpt-6.3-astra': {
    input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00,
    longContextThresholdTokens: 272_000,
    longContext: { input: 16.00, output: 60.00, cachedInput: 0.80, cacheWriteInput: 20.00, cacheWrite12hInput: 40.00 },
    batch: { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
    fast: { input: 16.00, output: 80.00, cachedInput: 0.80, cacheWriteInput: 20.00, cacheWrite12hInput: 40.00 },
    regional: { input: 8.80, output: 44.00, cachedInput: 0.44, cacheWriteInput: 11.00, cacheWrite12hInput: 22.00 },
    background2h: { input: 5.60, output: 28.00, cachedInput: 0.28, cacheWriteInput: 7.00, cacheWrite12hInput: 14.00 },
    background8h: { input: 4.80, output: 24.00, cachedInput: 0.24, cacheWriteInput: 6.00, cacheWrite12hInput: 12.00 },
    batchLongContext: { input: 8.00, output: 30.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
    fastLongContext: { input: 32.00, output: 120.00, cachedInput: 1.60, cacheWriteInput: 40.00, cacheWrite12hInput: 80.00 },
    regionalLongContext: { input: 17.60, output: 66.00, cachedInput: 0.88, cacheWriteInput: 22.00, cacheWrite12hInput: 44.00 },
    regionalMultiplier: 1.10,
    fedRampMultiplier: 1.10,
  },
  'gpt-6.2-sol': {
    input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00,
    longContextThresholdTokens: 272_000,
    longContext: { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
    batch: { input: 1.00, output: 5.00, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50 },
    flex: { input: 1.00, output: 5.00, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50 },
    fast: { input: 4.00, output: 20.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
    regional: { input: 2.20, output: 11.00, cachedInput: 0.11, cacheWriteInput: 2.75, cacheWrite12hInput: 5.50 },
    background2h: { input: 1.40, output: 7.00, cachedInput: 0.07, cacheWriteInput: 1.75, cacheWrite12hInput: 3.50 },
    background8h: { input: 1.20, output: 6.00, cachedInput: 0.06, cacheWriteInput: 1.50, cacheWrite12hInput: 3.00 },
    batchLongContext: { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
    flexLongContext: { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
    fastLongContext: { input: 8.00, output: 40.00, cachedInput: 0.40, cacheWriteInput: 10.00, cacheWrite12hInput: 20.00 },
    regionalLongContext: { input: 4.40, output: 22.00, cachedInput: 0.22, cacheWriteInput: 5.50, cacheWrite12hInput: 11.00 },
    ultrafast: { input: 6.00, output: 30.00, cachedInput: 0.30, cacheWriteInput: 7.50, cacheWrite12hInput: 15.00, through: '2027-02-28' },
    ultrafastAfter: { input: 12.00, output: 60.00, cachedInput: 0.60, cacheWriteInput: 15.00, cacheWrite12hInput: 30.00, from: '2027-03-01' },
    regionalMultiplier: 1.10,
    fedRampMultiplier: 1.10,
    ultrafastAfterMultiplier: 6,
  },
  // GPT-6.1 Terra standard rates; context, cache-write and service tiers stay explicit.
  'gpt-6.1-terra':             {
    input: 1.00, output: 5.00, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50,
    longContext: { input: 2.00, output: 7.50, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
    batch: { input: 0.50, output: 2.50, cachedInput: 0.025, cacheWriteInput: 0.625, cacheWrite12hInput: 1.25 },
    flex: { input: 0.50, output: 2.50, cachedInput: 0.025, cacheWriteInput: 0.625, cacheWrite12hInput: 1.25 },
    regional: { input: 1.10, output: 5.50, cachedInput: 0.055, cacheWriteInput: 1.375, cacheWrite12hInput: 2.75 },
    fast: { input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50, cacheWrite12hInput: 5.00 },
    background2h: { input: 0.70, output: 3.50, cachedInput: 0.035, cacheWriteInput: 0.875, cacheWrite12hInput: 1.75 },
    background8h: { input: 0.60, output: 3.00, cachedInput: 0.030, cacheWriteInput: 0.75, cacheWrite12hInput: 1.50 },
    batchLongContext: { input: 1.00, output: 3.75, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50 },
    flexLongContext: { input: 1.00, output: 3.75, cachedInput: 0.05, cacheWriteInput: 1.25, cacheWrite12hInput: 2.50 },
    regionalLongContext: { input: 2.20, output: 8.25, cachedInput: 0.11, cacheWriteInput: 2.75, cacheWrite12hInput: 5.50 },
    fastLongContext: { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00, cacheWrite12hInput: 10.00 },
  },
  // GPT-6 Sol/Luna: https://developers.openai.com/api/docs/pricing
  'gpt-6-sol':                 { input: 2.00, output: 10.00, cachedInput: 0.20 },
  'gpt-6-luna':                {
    input: 0.10, output: 0.50, cachedInput: 0.01, cacheWriteInput: 0.125, cacheWrite12hInput: 0.25,
    background2h: { input: 0.07, output: 0.35, cachedInput: 0.007, cacheWriteInput: 0.0875, cacheWrite12hInput: 0.175 },
    background8h: { input: 0.06, output: 0.30, cachedInput: 0.006, cacheWriteInput: 0.075, cacheWrite12hInput: 0.15 },
  },
  // GPT-6.1 Sol's standard short-context rate is the default. Its named
  // long-context tier remains explicit instead of being flattened into it.
  'gpt-6.1-sol':               {
    input: 2.00, output: 10.00, cachedInput: 0.10, cacheWriteInput: 2.50,
    longContext: { input: 4.00, output: 15.00, cachedInput: 0.20, cacheWriteInput: 5.00 },
  },
  // GPT-5.6 family. Sol was $5/$30 at GA (July 9, 2026) and #6619 re-verified that
  // on Aug 24; OpenAI's current model/compare pages now publish $4/$0.40/$20, and
  // src/data/model-prices.json (canonical) carries the same. Terra and Luna were
  // cut on July 30, 2026 (Terra -20%, Luna -80%); those two were RIGHT here and
  // stale everywhere else for two weeks — #6618 propagated both.
  // Source: https://developers.openai.com/api/docs/pricing
  'gpt-5.6-sol':               { input: 4.00,  output: 20.00, cachedInput: 0.40 },
  'gpt-5.6-terra':             { input: 2.00,  output: 12.00, cachedInput: 0.20 },
  'gpt-5.6-luna':              { input: 0.20,  output: 1.20, cachedInput: 0.02 },
  // xAI retired grok-code-fast-1 and now serves its alias through this slug.
  'grok-build-0.1':            { input: 1.00,  output: 2.00, cachedInput: 0.20 },
  // Z.AI public API pricing for the exact lower-case model IDs.
  'glm-5.4': { input: 1.40, output: 4.40, cachedInput: 0.26 },
  'glm-5.3':                   { input: 1.40,  output: 4.40, cachedInput: 0.26 },
  // Official Z.AI GLM-5.3-Flash standard rates:
  // $0.15 input, $0.03 cached input, and $0.50 output per 1M tokens.
  'glm-5.3-flash':             { input: 0.15,  output: 0.50,  cachedInput: 0.03 },
  'glm-5.3-flashx':            { input: 0.37,  output: 1.25,  cachedInput: 0.075 },
  'glm-5.2':                   { input: 1.40,  output: 4.40, cachedInput: 0.26 },
  'glm-4.5':                   { input: 0.60,  output: 2.20, cachedInput: 0.11 },
  // MiniMax M3 permanent standard rate for <=512K context: $0.30/$1.20/$0.06 per 1M.
  'MiniMax-M3':                { input: 0.30,  output: 1.20, cachedInput: 0.06 },
  // MiniMax M3.1 Flash standard API rates: $0.15/$0.60/$0.015 per 1M.
  // Source: https://platform.minimax.io/docs/pricing/overview
  'MiniMax-M4': { input: 0.80, output: 3.10, cachedInput: 0.05 },
  'MiniMax-M4-Highspeed': { input: 1.60, output: 6.20, cachedInput: 0.10 },
  'MiniMax-M3.1-Flash':        { input: 0.15,  output: 0.60, cachedInput: 0.015 },
  // Meta Model API standard rates; search grounding is billed separately.
  'muse-spark-1.3':            { input: 1.25,  output: 4.25, cachedInput: 0.15 },
  'muse-spark-1.3-contributor':{ input: 0.10,  output: 0.20, cachedInput: 0.002 },
  'muse-wonder-1.0':            { input: 4.00,  output: 20.00, cachedInput: 0.20 },
  'muse-ember-1.1': { input: 0.07, output: 0.35, cachedInput: 0.002 },
  'muse-ember-1.0':             { input: 0.10, output: 0.50, cachedInput: 0.004, longContextThresholdTokens: 200_000, longContext: { input: 0.30, output: 1.50, cachedInput: 0.012 } },
};

/**
 * Calculate cost in USD for a single API call.
 * Returns null if the model is not in MODEL_RATES.
 */
export function calcMsgCost(model, inputTokens, outputTokens, at = Date.now()) {
  const rate = MODEL_RATES[model];
  if (!rate) return null;
  const multiplier = peakMultiplierForModel(model, at);
  const timestamp = at instanceof Date ? at.getTime() : typeof at === 'number' ? at : Date.parse(at);
  const effective = rate.pricingSchedule
    && Number.isFinite(timestamp)
    && timestamp >= Date.parse(rate.pricingSchedule.effectiveAt)
    ? { ...rate, ...rate.pricingSchedule.rates }
    : rate;
  const useLongContext = effective.longContextInclusive ? Number(inputTokens) >= effective.longContextThresholdTokens : Number(inputTokens) > effective.longContextThresholdTokens;
  const selected = effective.longContext && useLongContext ? effective.longContext : effective;
  return ((inputTokens / 1_000_000 * selected.input) + (outputTokens / 1_000_000 * selected.output)) * multiplier;
}
