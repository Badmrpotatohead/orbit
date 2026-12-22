import assert from 'node:assert/strict';
import test from 'node:test';

import {
  applyBenchmarkReviewDefaults,
  applyPromptReviewDefaults,
  applySivantsModelDefaults,
  getSivantsModel,
  migrateOrbitAiSettings,
  normalizePromptReviewModel,
} from '../src/config.js';

test('persisted Orbit review settings advance from GPT-5.6 Luna to GPT-6 Luna', () => {
  const config = {
    settings: {
      orbit_ai: {
        low_tier_model: 'gpt-5.6-luna',
        high_tier_model: 'gpt-5.6-luna',
        review_fallback_model: 'gpt-5.6-luna',
      },
      promptReview: { model: 'gpt-5.6-luna', enabled: true, modes: { high: 'auto' } },
    },
    benchmarkReview: { provider: 'openai', model: 'gpt-5.6-luna' },
    sivants_models: { apollo_review: 'gpt-5.6-luna', daily_summary: 'gpt-5.6-luna' },
  };

  assert.equal(applyPromptReviewDefaults(config), true);
  assert.equal(migrateOrbitAiSettings(config.settings), true);
  assert.equal(applyBenchmarkReviewDefaults(config), true);
  assert.equal(applySivantsModelDefaults(config), true);

  assert.equal(config.settings.promptReview.model, 'gpt-6-luna');
  assert.equal(config.settings.orbit_ai.low_tier_model, 'gpt-6-luna');
  assert.equal(config.settings.orbit_ai.high_tier_model, 'gpt-6-luna');
  assert.equal(config.settings.orbit_ai.review_fallback_model, 'gpt-6-luna');
  assert.equal(config.benchmarkReview.model, 'gpt-6-luna');
  assert.equal(config.sivants_models.apollo_review, null);
  assert.equal(config.sivants_models.code_impact, null);
  assert.equal(getSivantsModel('apollo_review', config), 'gpt-6-luna');
  assert.equal(getSivantsModel('code_impact', config), 'gpt-6-luna');
});

test('the old built-in prompt-review model name is a GPT-6 Luna alias', () => {
  assert.equal(normalizePromptReviewModel('gpt-5.6-luna'), 'gpt-6-luna');
});
