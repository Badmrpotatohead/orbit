import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetGeminiDisabledForTests,
  _runGeminiBootSchemaCheck,
  geminiDisabledReasons,
  isGeminiDisabled,
  resolveInUseDirectGeminiModels,
} from '../src/server.js';

const tools = [{ functionDeclarations: [] }];

test('Gemini boot schema check treats 429 as inconclusive', async () => {
  _resetGeminiDisabledForTests();
  await _runGeminiBootSchemaCheck({
    force: true,
    apiKey: 'test-key',
    tools,
    models: ['gemini-3.8-flash'],
    retryDelayMs: 0,
    validateOnce: async () => ({ status: 429, text: 'rate limited' }),
  });

  assert.equal(isGeminiDisabled('gemini-3.8-flash'), false);
});

test('Gemini boot schema check treats thrown network errors as inconclusive', async () => {
  _resetGeminiDisabledForTests();
  await _runGeminiBootSchemaCheck({
    force: true,
    apiKey: 'test-key',
    tools,
    models: ['gemini-3.8-flash'],
    retryDelayMs: 0,
    validateOnce: async () => {
      throw new Error('fetch failed');
    },
  });

  assert.equal(isGeminiDisabled('gemini-3.8-flash'), false);
});

test('Gemini boot schema check disables only the model with a genuine 400', async () => {
  _resetGeminiDisabledForTests();
  await _runGeminiBootSchemaCheck({
    force: true,
    apiKey: 'test-key',
    tools,
    models: ['gemini-3.8-flash-canary', 'gemini-3.8-flash'],
    retryDelayMs: 0,
    validateOnce: async (model) => (
      model === 'gemini-3.8-flash-canary'
        ? { status: 400, text: 'schema rejected' }
        : { status: 200, text: '{}' }
    ),
  });

  const reasons = geminiDisabledReasons();
  assert.equal(isGeminiDisabled('gemini-3.8-flash-canary'), true);
  assert.match(reasons['gemini-3.8-flash-canary'], /schema rejected/);
  assert.equal(isGeminiDisabled('gemini-3.8-flash'), false);
});


test('zero in-use direct Gemini models clears old failures without making a request', async () => {
  _resetGeminiDisabledForTests();
  await _runGeminiBootSchemaCheck({ apiKey: 'fixture', tools, models: ['gemini-retired'],
    validateOnce: async () => ({ status: 400, text: 'old key' }) });
  assert.equal(isGeminiDisabled(), true);
  await _runGeminiBootSchemaCheck({ config: {}, hasSivantsSession: true, onlyFailed: true,
    validateOnce: async () => assert.fail('covered models must never use the vault check') });
  assert.deepEqual(geminiDisabledReasons(), {});
  assert.equal(isGeminiDisabled(), false);
});

test('unsupported Gemini tiers do not trigger a direct Google check', async () => {
  _resetGeminiDisabledForTests();
  const config = { settings: { orbit_ai: { low_tier_model: 'gemini-3.8-flash' } } };
  const calls = [];
  await _runGeminiBootSchemaCheck({ config, hasSivantsSession: false, apiKey: 'fixture', tools,
    validateOnce: async model => { calls.push(model); return { status: 200, text: '{}' }; } });
  assert.deepEqual(calls, []);
  assert.equal(isGeminiDisabled(), false);
});

test('recovery re-derives new models, removes retired failures, and manual recheck sees current config', async () => {
  _resetGeminiDisabledForTests();
  const config = { settings: { coordinatorAdvisorModel: 'gemini-explicit' }, sivants_models: { custom: 'gemini-custom' } };
  const calls = [];
  const options = { config, hasSivantsSession: false, apiKey: 'fixture', tools,
    validateOnce: async model => { calls.push(model); return { status: 400, text: 'invalid' }; } };
  await _runGeminiBootSchemaCheck(options);
  assert.deepEqual(new Set(calls), new Set(['gemini-explicit', 'gemini-custom']));
  delete config.sivants_models.custom;
  config.settings.coordinatorAdvisorModel = 'gemini-new';
  calls.length = 0;
  await _runGeminiBootSchemaCheck({ ...options, onlyFailed: true });
  assert.deepEqual(new Set(calls), new Set(['gemini-new']));
  assert.equal(isGeminiDisabled('gemini-explicit'), false);
  assert.equal(isGeminiDisabled('gemini-custom'), false);
  calls.length = 0;
  await _runGeminiBootSchemaCheck({ ...options, force: true });
  assert.deepEqual(new Set(calls), new Set(['gemini-new']));
});

test('onboarding overrides cannot add Gemini to the vault check on the covered route', () => {
  const config = { settings: { onboardingConvoModel: 'gemini-request-ignored' } };
  assert.deepEqual(resolveInUseDirectGeminiModels(config, { hasSivantsSession: true }), []);
});


test('an explicit direct Gemini review still validates its vault-key path', async () => {
  _resetGeminiDisabledForTests();
  const calls = [];
  await _runGeminiBootSchemaCheck({ config: { promptReview: { model: 'gemini-3.8-flash' } },
    hasSivantsSession: true, apiKey: 'fixture', tools,
    validateOnce: async model => { calls.push(model); return { status: 200, text: '{}' }; } });
  assert.deepEqual(calls, ['gemini-3.8-flash']);
});
