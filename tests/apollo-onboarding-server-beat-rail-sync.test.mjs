// The extra-worlds unlock is the one guided step finished by a Pipeline action instead of a
// chat turn: the server applies the world mutation, advances the guided pointer, and narrates
// the next step. Two things had gone wrong with that seam on a live run (2026-09-14):
//
//   1. The attempt it records (icons_embed / unlock_qubic_worlds) was not in the step's action
//      table, so every attempt was rejected as an unknown pair and the step kept no trail.
//   2. The Apollo window refreshes onboarding state after each CHAT turn. No chat turn follows
//      a server beat, and the onboarding-state broadcast is unreliable, so the rail stayed on
//      "Extra worlds" while the chat narrated the first-project step the server had moved to.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  recordOnboardingStepAttempt,
  transitionGuidedOnboardingState,
  buildProgressPayloadFromGuidedState,
  normalizeApolloGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';

const here = dirname(fileURLToPath(import.meta.url));

// A config sitting at icons_embed with everything before it done, the shape the worlds
// unlock runs against.
function configAtWorldsStep() {
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {
        q1_vibe_chosen: true,
        q3_theme_chosen: true,
        qubicBuilt: true,
        iconsEmbedded: true,
        appIconSet: true,
        agentSetupComplete: true,
        mcpSetupComplete: true,
      },
      apolloGuidedOnboarding: {
        version: 2,
        currentStep: 'icons_embed',
        answers: { vibe: 'Ballerina', object: 'Pointe Shoes' },
        progress: {
          q1_vibe_chosen: true,
          q3_theme_chosen: true,
          qubicBuildQueued: true,
          qubicBuilt: true,
          iconsEmbedded: true,
          appIconSet: true,
          worldsUnlocked: false,
        },
        buildPrompt: { status: 'built', queued: true, built: true },
        buildPromptQueued: true,
        stepEvidence: {
          app_icon_set: { met: true, at: new Date().toISOString(), source: 'test' },
        },
      },
    },
  };
  normalizeApolloGuidedOnboardingState(cfg);
  return cfg;
}

test('the worlds unlock records a real attempt instead of an unknown step/action pair', () => {
  const cfg = configAtWorldsStep();
  const done = recordOnboardingStepAttempt(cfg, {
    step: 'icons_embed', action: 'unlock_qubic_worlds', outcome: 'succeeded',
  });
  assert.equal(done.ok, true, done.reason || '');
  assert.equal(done.evidenceId, 'embed_step_completed');

  const declined = recordOnboardingStepAttempt(configAtWorldsStep(), {
    step: 'icons_embed', action: 'unlock_qubic_worlds', outcome: 'declined',
  });
  assert.equal(declined.ok, true, declined.reason || '');
});

test('after the unlock the rail points at the step the server actually narrates', () => {
  const cfg = configAtWorldsStep();
  const gs = cfg.settings.apolloGuidedOnboarding;

  // What the unlock handler does once the world mutation lands.
  gs.worldsUnlocked = true;
  gs.progress = { ...gs.progress, worldsUnlocked: true };
  cfg.settings.onboardingMilestones.worldsUnlocked = true;
  recordOnboardingStepAttempt(cfg, {
    step: 'icons_embed', action: 'unlock_qubic_worlds', outcome: 'succeeded',
  });
  const moved = transitionGuidedOnboardingState(cfg, 'foundation_import', {
    source: 'worlds-unlocked', force: true,
  });
  assert.equal(moved.ok, true, moved.reason || '');

  const rail = buildProgressPayloadFromGuidedState(
    cfg.settings.apolloGuidedOnboarding,
    cfg.settings.onboardingMilestones,
  );
  const current = rail.steps.find((s) => s.current);
  assert.equal(current?.id, 'firstProjectImported');
  assert.equal(rail.steps.find((s) => s.id === 'worldsUnlocked')?.complete, true);
});

