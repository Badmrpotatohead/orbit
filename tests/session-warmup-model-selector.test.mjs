import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_MODEL_PRICE_TABLE } from '../src/model-prices.js';
import {
  resolveCheapestWarmupModel,
  resolveWarmupModelFallbackReason,
} from '../src/session-warmup-model-selector.js';

function entry(id, overrides = {}) {
  return {
    id,
    category: 'chat',
    curated: true,
    enabled: true,
    deprecated: false,
    ...overrides,
  };
}

test('resolver excludes non-curated, disabled, hidden, deprecated, non-chat, and unpriced candidates', () => {
  const modelState = {
    anthropic: [
      entry('claude-haiku-4-5', { curated: false }),
      entry('claude-haiku-4-5', { enabled: false }),
      entry('claude-haiku-4-5', { hidden: true }),
      entry('claude-haiku-4-5', { deprecated: true }),
      entry('claude-haiku-4-5', { category: 'embedding' }),
      entry('unpriced-claude-model'),
      entry('claude-sonnet-4-6'),
    ],
  };

  assert.equal(resolveCheapestWarmupModel('claude', modelState), 'claude-sonnet-4-6');
});

test('resolver maps scheduler provider ids to their model-state provider arrays', () => {
  const modelState = {
    anthropic: [entry('claude-haiku-4-5')],
    openai: [entry('gpt-4o-mini')],
    antigravity: [entry('gemini-3.1-flash-lite')],
  };

  assert.equal(resolveCheapestWarmupModel('claude', modelState), 'claude-haiku-4-5');
  assert.equal(resolveCheapestWarmupModel('codex', modelState), 'gpt-4o-mini');
  assert.equal(resolveCheapestWarmupModel('gemini', modelState), 'gemini-3.1-flash-lite');
});

test('resolver picks lowest estimated cost and uses lexicographic model id as the tie-break', (t) => {
  const prices = {
    'warmup-high': { input: 3, output: 1 },
    'warmup-tie-z': { input: 1, output: 1 },
    'warmup-tie-a': { input: 1, output: 1 },
  };
  Object.assign(DEFAULT_MODEL_PRICE_TABLE, prices);
  t.after(() => {
    for (const id of Object.keys(prices)) delete DEFAULT_MODEL_PRICE_TABLE[id];
  });

  const modelState = {
    anthropic: [entry('warmup-high'), entry('warmup-tie-z'), entry('warmup-tie-a')],
  };
  assert.equal(resolveCheapestWarmupModel('claude', modelState), 'warmup-tie-a');
});

test('Antigravity resolver excludes every non-Gemini model even when it is cheaper', () => {
  const modelState = {
    antigravity: [
      entry('claude-haiku-4-5', { provider: 'antigravity' }),
      entry('gemini-3.1-pro', { provider: 'antigravity' }),
    ],
  };

  assert.equal(resolveCheapestWarmupModel('gemini', modelState), 'gemini-3.1-pro');
  assert.notEqual(resolveCheapestWarmupModel('gemini', modelState), 'claude-haiku-4-5');
});

test('resolver returns null without throwing for empty or entirely incompatible provider state', () => {
  assert.equal(resolveCheapestWarmupModel('codex', { openai: [] }), null);
  assert.equal(resolveCheapestWarmupModel('gemini', {
    antigravity: [entry('claude-haiku-4-5', { provider: 'antigravity' })],
  }), null);
  assert.equal(resolveWarmupModelFallbackReason('gemini', {
    antigravity: [entry('claude-haiku-4-5', { provider: 'antigravity' })],
  }), 'no CLI-compatible candidates');
  assert.equal(resolveCheapestWarmupModel('unknown', null), null);
});
