// A tier whose model is unavailable must degrade onto a provider the operator is
// signed in to, never the hard-coded OpenAI gpt-6-luna -- the failure a
// Claude-only Linux install hit: "Low tier (gpt-6-luna) quota exhausted".
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  SAFE_MODEL_TIER_DEFAULTS,
  applyUnsafeModelTierSelfHeal,
  pickSignedInTierSubstitute,
  resolveSignedInProviders,
  resolveValidatedTierModel,
  setSignedInProvidersResolver,
  tierSettingPath,
} from '../src/config.js';
import { describeNoTierFallback } from '../src/tier-fallback-message.js';

const curated = {
  anthropic: ['claude-haiku-5-5', 'claude-sonnet-5', 'claude-opus-5-5'],
  openai: ['gpt-6-luna', 'gpt-6-sol'],
};
// The server's live resolver is the signed-in evidence; config records none.
const claudeOnly = () => {
  setSignedInProvidersResolver(() => ['anthropic']);
  return {
    modelTiers: { low: { provider: 'google', model: 'gemini-2.5-flash', fallbackModel: null } },
    settings: { modelState: {} },
  };
};

test.afterEach(() => setSignedInProvidersResolver(null));

test('no signed-in evidence keeps the historical fixed default', () => {
  const picked = pickSignedInTierSubstitute('low', { signedIn: null });
  assert.deepEqual(picked, SAFE_MODEL_TIER_DEFAULTS.low);
});

test('Claude-only operator: Low tier substitutes Claude Haiku, not gpt-6-luna', () => {
  const picked = pickSignedInTierSubstitute('low', { signedIn: new Set(['anthropic']) });
  assert.deepEqual(picked, { provider: 'anthropic', model: 'claude-haiku-5-5' });
});

test('the fixed default is still preferred when its provider is signed in', () => {
  const picked = pickSignedInTierSubstitute('low', { signedIn: new Set(['openai', 'anthropic']) });
  assert.deepEqual(picked, { provider: 'openai', model: 'gpt-6-luna' });
});

test('no signed-in provider with a model for the tier returns null, never an unusable provider', () => {
  assert.equal(pickSignedInTierSubstitute('low', { signedIn: new Set(['xai']) }), null);
  assert.equal(pickSignedInTierSubstitute('low', {
    signedIn: new Set(['anthropic']),
    isKnown: (m) => m !== 'claude-haiku-5-5',
  }), null);
});

test('resolveValidatedTierModel heals an unavailable Low tier onto the signed-in provider', () => {
  const result = resolveValidatedTierModel(claudeOnly(), 'low', null, curated);
  assert.equal(result.allowed, true);
  assert.equal(result.substituted, true);
  assert.equal(result.provider, 'anthropic');
  assert.equal(result.model, 'claude-haiku-5-5');
  assert.match(result.warning, /signed-in provider default "claude-haiku-5-5"/);
});

test('boot self-heal writes the Claude model, not gpt-6-luna, for a Claude-only install', () => {
  const config = claudeOnly();
  const { changed, warnings } = applyUnsafeModelTierSelfHeal(config);
  assert.equal(changed, true);
  assert.equal(config.modelTiers.low.provider, 'anthropic');
  assert.equal(config.modelTiers.low.model, 'claude-haiku-5-5');
  assert.match(warnings.join('\n'), /gemini-2\.5-flash -> claude-haiku-5-5/);
});

test('a configured fallback is used as configured, whatever signed-in detection says', () => {
  const config = claudeOnly();
  config.modelTiers.low.fallbackModel = 'gpt-6-luna';
  const result = resolveValidatedTierModel(config, 'low', null, curated);
  assert.equal(result.model, 'gpt-6-luna');
  assert.equal(result.provider, 'openai');
  assert.match(result.warning, /configured fallback/);
});

test('a configured fallback on a provider detection cannot see (deepseek) is not swapped out', () => {
  const config = claudeOnly();
  config.modelTiers.low.fallbackModel = 'deepseek-v4-pro';
  const result = resolveValidatedTierModel(config, 'low', null, { ...curated, deepseek: ['deepseek-v4-pro'] });
  assert.equal(result.model, 'deepseek-v4-pro');
  assert.equal(result.provider, 'deepseek');
});

test('a stale persisted signedInProviders list is ignored', () => {
  const config = {
    modelTiers: { low: { provider: 'google', model: 'gemini-2.5-flash', fallbackModel: null } },
    settings: { modelState: {}, signedInProviders: ['anthropic'] },
  };
  assert.equal(resolveSignedInProviders(config), null);
  const { changed } = applyUnsafeModelTierSelfHeal(config);
  assert.equal(changed, true);
  assert.equal(config.modelTiers.low.model, SAFE_MODEL_TIER_DEFAULTS.low.model,
    'with no live evidence self-heal keeps the historical fixed default');
});

test('when no signed-in provider can serve the tier, the warning names the setting to change', () => {
  const config = claudeOnly();
  setSignedInProvidersResolver(() => ['xai']);
  const result = resolveValidatedTierModel(config, 'low', null, curated);
  assert.equal(result.allowed, false);
  assert.match(result.warning, /Settings → Model Tiers & Agents → Low/);
  assert.match(result.warning, /signed-in providers \(xai\)/);
});

test('the live resolver is the only evidence when registered; claudePath is the fallback without one', () => {
  setSignedInProvidersResolver(() => ['openai']);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-claude-'));
  try {
    const claudePath = join(dir, 'claude');
    writeFileSync(claudePath, '#!/bin/sh\n');
    assert.deepEqual([...resolveSignedInProviders({ settings: { claudePath } })], ['openai']);
    setSignedInProvidersResolver(null);
    assert.deepEqual([...resolveSignedInProviders({ settings: { claudePath } })], ['anthropic']);
    assert.equal(resolveSignedInProviders({ settings: { claudePath: join(dir, 'missing') } }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tierSettingPath names the Settings card for each tier', () => {
  assert.equal(tierSettingPath('low'), 'Settings → Model Tiers & Agents → Low');
  assert.equal(tierSettingPath('coordinatorReview'), 'Settings → Model Tiers & Agents → Coordinator review');
});

test('the no-fallback toast says what failed and which setting to change', () => {
  const message = describeNoTierFallback({
    promptNumber: 1,
    tierName: 'Low tier (gpt-6-luna)',
    tier: 'low',
    failureReason: 'auth',
    signedInProviders: new Set(['anthropic']),
  });
  assert.match(message, /^Prompt #1 failed on Low tier \(gpt-6-luna\): not signed in to this provider/);
  assert.match(message, /no fallback model on another provider/);
  assert.match(message, /signed in to \(anthropic\), or set a fallback model, in Settings → Model Tiers & Agents → Low\.$/);
  assert.doesNotMatch(message, /quota exhausted/);
  assert.match(describeNoTierFallback({ failureReason: 'quota', tier: 'high' }), /quota exhausted.*→ High/);
});
