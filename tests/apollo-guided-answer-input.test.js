import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGuidedOnboardingStepBlock,
} from '../src/apollo/onboarding-milestones.js';
import {
  buildProgressPayloadFromGuidedState,
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
} from '../src/apollo/onboarding-state.js';
import {
  latestApolloUserAnswerText,
} from '../src/apollo/guided-answer-input.js';

function config() {
  return {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
}

function moveToQ1(cfg) {
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
}

test('live shared answer extraction records visible Q1 and skips hidden CTA turns', () => {
  const text = latestApolloUserAnswerText([
    { role: 'assistant', parts: [{ text: 'What world should Qubic look like?' }] },
    { role: 'user', parts: [{ text: '[CTA_RESPONSE:build_together|Walk me through it]' }], _hidden: true, _synthetic: true },
    { role: 'user', parts: [{ text: 'candyland' }] },
  ]);

  assert.equal(text, 'candyland');

  const cfg = config();
  moveToQ1(cfg);
  const result = recordGuidedOnboardingAnswer(cfg, { value: text });
  assert.equal(result.ok, true);
  // #4968 — record-time normalization title-cases the persisted answer.
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.vibe, 'Candyland');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q3_theme');
});

test('Q2 answer advances to build preparation and cannot become scoring', () => {
  const cfg = config();
  moveToQ1(cfg);

  recordGuidedOnboardingAnswer(cfg, { value: 'candyland' });
  recordGuidedOnboardingAnswer(cfg, { value: 'dark mode' });

  const state = cfg.settings.apolloGuidedOnboarding;
  // #4968 — record-time normalization title-cases the persisted answers.
  assert.equal(state.answers.vibe, 'Candyland');
  assert.equal(state.answers.theme, 'Dark Mode');
  assert.equal(state.currentStep, 'build_prompt_prepare');

  const block = buildGuidedOnboardingStepBlock({
    sessionAnswers: {
      q1_vibe_chosen: state.answers.vibe,
      q3_theme_chosen: state.answers.theme,
    },
  });
  assert.match(block, /Orbit owns the approval\/build handoff in separate steps/);
  assert.doesNotMatch(block, /\bscore\b|\bscoring\b|\bpoints\b|\btally\b|\brules\b|\bdifficulty\b/i);
});

test('live shared progress increments after Q1 and Q2', () => {
  const cfg = config();
  moveToQ1(cfg);

  recordGuidedOnboardingAnswer(cfg, { value: latestApolloUserAnswerText([{ role: 'user', content: 'candyland' }]) });
  recordGuidedOnboardingAnswer(cfg, { value: latestApolloUserAnswerText([{ role: 'user', parts: [{ text: 'dark mode' }] }]) });

  const payload = buildProgressPayloadFromGuidedState(
    cfg.settings.apolloGuidedOnboarding,
    cfg.settings.onboardingMilestones,
  );
  assert.equal(payload.completed, 4);
  assert.equal(payload.steps.find(step => step.id === 'q1_vibe_chosen').complete, true);
  assert.equal(payload.steps.find(step => step.id === 'q3_theme_chosen').complete, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'build_prompt_prepare');
});

test('marker-only user text is non-authoritative and does not advance guided state', () => {
  assert.equal(latestApolloUserAnswerText([{ role: 'user', content: '[MILESTONE:q3_theme_chosen|score]' }]), '');
  assert.equal(latestApolloUserAnswerText([{ role: 'user', content: '[ACTION:queue_prompt|qubic|bad]' }]), '');

  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  const beforeStep = cfg.settings.apolloGuidedOnboarding.currentStep;
  const text = latestApolloUserAnswerText([{ role: 'user', content: '[MILESTONE:q1_vibe_chosen|candyland]' }]);
  const result = recordGuidedOnboardingAnswer(cfg, { value: text });
  assert.equal(result.ok, false);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, beforeStep);
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.vibe, null);
});
