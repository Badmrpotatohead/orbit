import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { driveBuildPreparationAfterFinalAnswer } from '../src/apollo/guided-build-preparation.js';
import {
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
  transitionGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';

function config({ projectShown = true } = {}) {
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
  cfg.settings.apolloGuidedOnboarding.vanillaPlayReturned = true;
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = projectShown;
  return cfg;
}

async function recordFinalObjectAndDrive(cfg, beats) {
  recordGuidedOnboardingAnswer(cfg, { value: 'Egyptian tomb', source: 'test' });
  const recordedAnswer = recordGuidedOnboardingAnswer(cfg, { value: 'a flying scarab', source: 'test' });
  const getState = () => cfg.settings.apolloGuidedOnboarding;

  return driveBuildPreparationAfterFinalAnswer({
    recordedAnswer,
    getState,
    explainVibeCoding: async () => {
      beats.push('vibe_coding_intro');
      getState().vibeCodingExplained = true;
    },
    draftBuildPrompt: async () => {
      beats.push('build_prompt_draft');
      transitionGuidedOnboardingState(cfg, 'build_prompt_approval', { source: 'test', force: true });
      getState().buildPrompt = {
        ...getState().buildPrompt,
        status: 'ready_for_approval',
        prepared: true,
        queued: false,
      };
    },
  });
}

test('recording Q2 drives Pipeline teaching and a ready approval draft without another advance turn', async () => {
  const cfg = config();
  const beats = [];

  const result = await recordFinalObjectAndDrive(cfg, beats);
  const state = cfg.settings.apolloGuidedOnboarding;

  assert.equal(result.drove, true);
  assert.deepEqual(beats, ['vibe_coding_intro', 'build_prompt_draft']);
  assert.equal(state.vibeCodingExplained, true);
  assert.equal(state.buildPrompt.status, 'ready_for_approval');
  assert.equal(state.buildPrompt.prepared, true);
  assert.equal(state.buildPrompt.queued, false);
  assert.equal(state.currentStep, 'build_prompt_approval');

  const reentry = await driveBuildPreparationAfterFinalAnswer({
    recordedAnswer: { ok: true, step: { answerKey: 'object' } },
    getState: () => state,
    explainVibeCoding: async () => beats.push('duplicate_teaching'),
    draftBuildPrompt: async () => beats.push('duplicate_draft'),
  });
  assert.equal(reentry.drove, false);
  assert.deepEqual(beats, ['vibe_coding_intro', 'build_prompt_draft']);
});

test('recording Q2 leaves the existing create-project pause intact when Qubic is not shown', async () => {
  const cfg = config({ projectShown: false });
  const beats = [];

  const result = await recordFinalObjectAndDrive(cfg, beats);

  assert.equal(result.drove, false);
  assert.equal(result.reason, 'project-not-shown');
  assert.deepEqual(beats, []);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'build_prompt_prepare');
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.prepared, false);
});

