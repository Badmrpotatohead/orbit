// #5700 — Apollo chat got zero prompt-cache hits because the system prompt was
// ordered volatile-first: `Current time` (minute granularity) and the live
// queue/project snapshot sat ABOVE ~74 KB of static reference material. Implicit
// prefix caching matches from the start of the prompt, so the cacheable prefix
// was only the ~2-3 KB of persona text before the timestamp.
//
// Two independent invariants are locked here:
//   1. Prompt ordering — all static content precedes all volatile content.
//   2. Pricing — gemini-3.1-flash-lite has a cachedInput rate, so a cache hit is
//      actually billed at the cached rate instead of silently at full input price.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { calculateApiUsageCost } from '../src/api-usage-cost.js';
import { DEFAULT_API_PRICING } from '../src/config.js';
import { PRICING_OVERRIDES } from '../src/model-prices.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

function apolloPromptRegion() {
  const source = readFileSync(join(repoRoot, 'src', 'server.js'), 'utf8');
  const start = source.indexOf('const staticPromptSections =');
  const end = source.indexOf('const _apolloPrompt =', start);
  assert.ok(start > 0, 'staticPromptSections not found — prompt assembly was renamed');
  assert.ok(end > start, '_apolloPrompt assembly not found after the section arrays');
  return source.slice(start, end);
}

test('static prompt sections are assembled before volatile ones', () => {
  const region = apolloPromptRegion();
  const staticStart = region.indexOf('const staticPromptSections =');
  const volatileStart = region.indexOf('const volatilePromptSections =');
  assert.ok(volatileStart > staticStart, 'volatile sections must be declared after static ones');
});

test('the minute-granularity timestamp lives only in the volatile half', () => {
  const region = apolloPromptRegion();
  const volatileStart = region.indexOf('const volatilePromptSections =');
  const timestamps = [...region.matchAll(/Current time: \$\{currentTime\}/g)].map((m) => m.index);

  assert.ok(timestamps.length > 0, 'the Current time line disappeared entirely');
  for (const at of timestamps) {
    assert.ok(
      at > volatileStart,
      'a `Current time` line is in the static half — it changes every minute and would '
      + 'invalidate the whole cached prefix below it',
    );
  }
});

test('the large static blocks are in the static half, above the volatile snapshot', () => {
  const region = apolloPromptRegion();
  const volatileStart = region.indexOf('const volatilePromptSections =');

  for (const marker of ['referenceBlock', 'APOLLO_CONVENTIONS', 'actionMarkerBlock', 'mcpThirdPartyBlock']) {
    const at = region.indexOf(marker);
    assert.ok(at > 0, `${marker} is no longer part of the prompt assembly`);
    assert.ok(at < volatileStart, `${marker} must sit in the static (cacheable) prefix`);
  }
});

test('the live queue/project snapshot is in the volatile half', () => {
  const region = apolloPromptRegion();
  const volatileStart = region.indexOf('const volatilePromptSections =');

  for (const marker of ['...parts', 'onboardingBlock']) {
    const at = region.indexOf(marker);
    assert.ok(at > 0, `${marker} is no longer part of the prompt assembly`);
    assert.ok(at > volatileStart, `${marker} changes per turn and must not precede static content`);
  }
  assert.ok(!region.includes('buildManifestContextSection('), 'manifest documents now belong in the reference index');
});

test('the "reference information provided below" instruction still precedes the reference block', () => {
  const region = apolloPromptRegion();
  const instruction = region.indexOf('use ONLY the reference information provided below');
  const reference = region.indexOf('referenceBlock');
  assert.ok(instruction > 0, 'reference-usage instruction is missing');
  assert.ok(reference > instruction, 'the instruction says "below" — referenceBlock must follow it');
});

test('gemini-3.1-flash-lite has a cachedInput rate in both pricing sources', () => {
  // PRICING_OVERRIDES wins over DEFAULT_API_PRICING in resolveApiUsageRates, so a
  // rate present in only one of them is a rate that never gets applied.
  assert.equal(DEFAULT_API_PRICING['gemini-3.1-flash-lite'].cachedInput, 0.025);
  assert.equal(PRICING_OVERRIDES['gemini-3.1-flash-lite'].cachedInput, 0.000000025);
});

test('a cache hit on apollo_chat is billed at the cached rate, not full input', () => {
  const warnings = [];
  const opts = {
    pricing: DEFAULT_API_PRICING,
    model: 'gemini-3.1-flash-lite',
    promptTokens: 20_000,
    completionTokens: 500,
    warn: (message) => warnings.push(message),
  };

  const uncached = calculateApiUsageCost({ ...opts, cacheReadInputTokens: 0 });
  const cached = calculateApiUsageCost({ ...opts, cacheReadInputTokens: 18_000 });

  assert.ok(cached < uncached, 'an 18k-token cache hit must cost less than a full-price turn');
  assert.deepEqual(
    warnings.filter((m) => m.includes('cachedInput pricing is missing')),
    [],
    'the missing-cachedInput fallback must not fire for the Apollo default model',
  );

  // 2,000 missed @ $0.25/1M + 18,000 cached @ $0.025/1M + 500 out @ $1.50/1M
  assert.equal(cached.toFixed(6), (0.0005 + 0.00045 + 0.00075).toFixed(6));
});
