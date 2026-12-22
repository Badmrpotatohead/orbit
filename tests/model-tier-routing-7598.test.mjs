import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { mapCodewhaleReasoningEffort } from '../src/codewhale-runner.js';
import { __sivantsDispatcherTest, parseContentTagFull } from '../src/server.js';
import { resolvePromptRoutingPlan } from '../src/prompt-routing-plan.js';

const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

function loadTierReader(modelTiers) {
  const start = dashboardSource.indexOf('const _MT_PROFILE_STRING_FIELDS');
  const end = dashboardSource.indexOf('\nfunction _mtModelOptionsHtml', start);
  assert.notEqual(start, -1, 'the model-tier field contract must exist');
  assert.notEqual(end, -1, 'the model-tier reader must precede the model picker');
  const source = `${dashboardSource.slice(start, end)}\nglobalThis.readSavedTier = _mtTierCfg;`;
  const context = vm.createContext({ state: { modelTiers }, Object });
  vm.runInContext(source, context, { filename: 'dashboard-model-tier-reader.js' });
  return context.readSavedTier;
}

test('card and picker normalize only canonical saved effort and fallback fields', () => {
  const cardStart = dashboardSource.indexOf('function _mtTierCard(tier)');
  const bodyStart = dashboardSource.indexOf('function _mtTierBody(tier)');
  const bodyEnd = dashboardSource.indexOf('\nfunction _mtTierAuthSection', bodyStart);
  assert.match(dashboardSource.slice(cardStart, bodyStart), /const cfg = _mtTierCfg\(tier\)/);
  assert.match(dashboardSource.slice(bodyStart, bodyEnd), /const cfg = _mtTierCfg\(tier\)/);

  const readSavedTier = loadTierReader({
    high: {
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      effort: ' high ',
      fallbackModel: ' gemini-3.8-flash ',
      effortLevel: 'max',
      fallback: 'stale-model',
    },
  });

  const high = readSavedTier({ key: 'high' });
  assert.equal(high.effort, 'high');
  assert.equal(high.fallbackModel, 'gemini-3.8-flash');
  assert.equal(Object.hasOwn(high, 'effortLevel'), false);
  assert.equal(Object.hasOwn(high, 'fallback'), false);

  const unset = loadTierReader({ high: { provider: 'deepseek', model: 'deepseek-v4-pro' } })({ key: 'high' });
  assert.equal(unset.effort, 'default');
  assert.equal(unset.fallbackModel, '');
});

test('high-tier launch routing reads the canonical high record only', () => {
  assert.match(spawnSource, /const _routingPlan = resolvePromptRoutingPlan/);
  const plan = resolvePromptRoutingPlan({ content: 'complexity: high' }, { modelTiers: {
    high: { model: 'claude-opus-5', effort: 'high', provider: 'anthropic' },
    high_ui: { model: 'gpt-6-sol', effort: 'ultra' }, high_backend: { model: 'gpt-6-luna' },
  } });
  assert.equal(plan.tierKey, 'high');
  assert.equal(plan.model, 'claude-opus-5');
  assert.equal(plan.appliedEffort, 'high');
});

test('high-tier fallback and effort use the same saved fields through launch resolution', () => {
  const config = {
    modelTiers: {
      high: {
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        effort: 'high',
        fallbackModel: 'gemini-3.8-flash',
      },
    },
  };
  const tag = parseContentTagFull('complexity: high\n\nDo the work.', config.modelTiers);
  assert.equal(tag.model, 'deepseek-v4-pro');
  assert.equal(tag.effort, 'high');
  assert.equal(mapCodewhaleReasoningEffort(tag.effort), 'high', 'High intentionally maps to CodeWhale high, not max');
  assert.equal(__sivantsDispatcherTest.resolveFallbackTierModel({
    content: 'complexity: high',
    metadata: { resolvedProvider: 'deepseek' },
  }, config), 'gemini-3.8-flash');

  assert.equal(__sivantsDispatcherTest.resolveFallbackTierModel({
    content: 'complexity: high',
    metadata: { resolvedProvider: 'deepseek' },
  }, { modelTiers: { high_ui: { fallbackModel: 'stale-model' } } }), null);
});
