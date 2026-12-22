// Regression — a stale on-disk artifact must not skip the Image Studio steps.
// The reality observers for pieces_embedded / app_icon_set used to sniff the Qubic project
// directory for any image asset / icon.png. A themed build (or leftovers from a prior run)
// drops such files, so reconciliation marked those steps done and skipped past them — the user
// was never offered custom pieces or an app icon (review finding #4). The observers now trust
// only the embed milestone + durable evidence.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  normalizeApolloGuidedOnboardingState,
  recordOnboardingEvidence,
  deriveGuidedOnboardingReality,
} from '../src/apollo/onboarding-state.js';

function withStaleQubic(run) {
  const root = mkdtempSync(join(tmpdir(), 'qubic-stale-'));
  try {
    mkdirSync(join(root, 'assets', 'images'), { recursive: true });
    writeFileSync(join(root, 'icon.png'), 'PNG');                 // stale app icon
    writeFileSync(join(root, 'assets', 'images', 'x.png'), 'PNG'); // stale piece art
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A config sitting just before the Image Studio steps: everything through the themed play is
// done, but pieces/app-icon have NOT been embedded (no milestone, no durable evidence).
function beforeIconsConfig(qubicPath) {
  const cfg = {
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
    onboarding: { pathChosen: 'guided' },
    projects: { qubic: { path: qubicPath } },
  };
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Neon';
  cfg.settings.apolloGuidedOnboarding.answers.object = 'comet';
  for (const id of ['guided_path_selected', 'qubic_project_scaffold_valid', 'vanilla_play_return_recorded',
    'object_answer_recorded', 'build_prompt_prepared', 'build_prompt_approved_or_queued',
    'qubic_build_completed', 'themed_play_return_recorded']) recordOnboardingEvidence(cfg, { id });
  return cfg;
}

test('a stale icon.png / piece image does not skip the pieces step', () => {
  withStaleQubic((root) => {
    const cfg = beforeIconsConfig(root);
    const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
    assert.equal(reality.currentStep, 'icons_intro',
      `stale artifacts skipped the Image Studio pieces step (reality=${reality.currentStep})`);
  });
});

test('once pieces are really embedded (milestone), reality moves to the app-icon step', () => {
  withStaleQubic((root) => {
    const cfg = beforeIconsConfig(root);
    cfg.settings.onboardingMilestones.iconsEmbedded = true; // real embed
    const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
    assert.equal(reality.currentStep, 'app_icon_intro');
  });
});
