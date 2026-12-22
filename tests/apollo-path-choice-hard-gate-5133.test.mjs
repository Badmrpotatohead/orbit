import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _setSaveConfig,
  mintOnboardingPathChoiceNonce,
  setOnboardingPath,
} from '../src/apollo/bindings/operate.js';
import { normalizeApolloGuidedOnboardingState } from '../src/apollo/onboarding-state.js';
import { saveConfig } from '../src/config.js';

function freshConfig() {
  return { settings: { onboardingMilestones: {} }, onboarding: {}, projects: {} };
}

test('path choice requires a single-use CTA proof before any mutation', async () => {
  const cfg = freshConfig();
  const saved = [];
  _setSaveConfig((value) => saved.push(value));
  try {
    const denied = await setOnboardingPath(cfg, { path: 'power' });
    assert.equal(denied.status, 'failed_recoverable');
    assert.equal(denied.reason, 'invalid-path-choice-proof');
    assert.equal(cfg.settings.onboardingPath, undefined);
    assert.equal(saved.length, 0);

    const sessionId = 'dashboard-session';
    const nonce = mintOnboardingPathChoiceNonce(sessionId);
    const accepted = await setOnboardingPath(cfg, { path: 'power', nonce, sessionId });
    assert.equal(accepted.status, 'ok');
    assert.equal(cfg.settings.onboardingPath, 'power');
    assert.equal(cfg.onboarding.pathChosen, 'power');
    assert.equal(saved.length, 1);

    const replay = await setOnboardingPath(cfg, { path: 'power', nonce, sessionId });
    assert.equal(replay.reason, 'invalid-path-choice-proof');
  } finally {
    _setSaveConfig(saveConfig);
  }
});

test('path choice rejects a valid proof outside opening/path_choice without writes', async () => {
  const cfg = freshConfig();
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  _setSaveConfig(() => { throw new Error('must not save'); });
  try {
    const result = await setOnboardingPath(cfg, {
      path: 'guided',
      nonce: mintOnboardingPathChoiceNonce('dashboard-session'),
      sessionId: 'dashboard-session',
    });
    assert.equal(result.reason, 'not-at-path-choice');
    assert.equal(cfg.settings.onboardingPath, undefined);
    assert.equal(cfg.onboarding.pathChosen, undefined);
  } finally {
    _setSaveConfig(saveConfig);
  }
});

test('normalization resolves conflicting path stores to no path and re-offers choice', () => {
  const cfg = freshConfig();
  cfg.settings.onboardingPath = 'guided';
  cfg.onboarding.pathChosen = 'power';
  const { state, changed } = normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(changed, true);
  assert.equal(cfg.settings.onboardingPath, null);
  assert.equal(cfg.onboarding.pathChosen, null);
  assert.equal(state.currentStep, 'path_choice');
});
