import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SIVANTS_MODEL_DEFAULTS,
  SIVANTS_DEEPSEEK_CALLTYPE_TIER,
  getSivantsModelCallTypes,
  normalizeSivantsModelCallType,
} from '../src/config.js';

// #3936 — every registered Sivants callType must be present in BOTH the model
// defaults map and the DeepSeek tier map. A callType missing from either map
// silently routes through fallback behavior and breaks per-feature cost
// attribution in the API Usage panel.

test('every SIVANTS_MODEL_DEFAULTS callType has a tier mapping', () => {
  for (const callType of getSivantsModelCallTypes()) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(SIVANTS_DEEPSEEK_CALLTYPE_TIER, callType),
      `callType '${callType}' is in SIVANTS_MODEL_DEFAULTS but missing from SIVANTS_DEEPSEEK_CALLTYPE_TIER`,
    );
    const tier = SIVANTS_DEEPSEEK_CALLTYPE_TIER[callType];
    assert.ok(
      tier === 'Low' || tier === 'High',
      `callType '${callType}' has invalid tier '${tier}' (expected 'Low' or 'High')`,
    );
  }
});

test('every SIVANTS_DEEPSEEK_CALLTYPE_TIER callType has a default model entry', () => {
  for (const callType of Object.keys(SIVANTS_DEEPSEEK_CALLTYPE_TIER)) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(SIVANTS_MODEL_DEFAULTS, callType),
      `callType '${callType}' is in SIVANTS_DEEPSEEK_CALLTYPE_TIER but missing from SIVANTS_MODEL_DEFAULTS`,
    );
  }
});

test('the two maps register an identical set of callTypes', () => {
  const defaults = new Set(Object.keys(SIVANTS_MODEL_DEFAULTS));
  const tiers = new Set(Object.keys(SIVANTS_DEEPSEEK_CALLTYPE_TIER));
  assert.deepEqual([...defaults].sort(), [...tiers].sort());
});

test('all #3936 descriptive callTypes are registered in both maps', () => {
  const required = [
    'presence_check',
    'semantic_diff',
  ];
  for (const callType of required) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(SIVANTS_MODEL_DEFAULTS, callType),
      `missing '${callType}' from SIVANTS_MODEL_DEFAULTS`,
    );
    assert.ok(
      Object.prototype.hasOwnProperty.call(SIVANTS_DEEPSEEK_CALLTYPE_TIER, callType),
      `missing '${callType}' from SIVANTS_DEEPSEEK_CALLTYPE_TIER`,
    );
  }
});

test('hyphen aliases normalize to their underscore callTypes', () => {
  const cases = {
    'presence-check': 'presence_check',
    'semantic-diff': 'semantic_diff',
  };
  for (const [alias, expected] of Object.entries(cases)) {
    assert.equal(normalizeSivantsModelCallType(alias), expected);
    assert.ok(
      Object.prototype.hasOwnProperty.call(SIVANTS_MODEL_DEFAULTS, expected),
      `normalized callType '${expected}' is not registered`,
    );
  }
});
