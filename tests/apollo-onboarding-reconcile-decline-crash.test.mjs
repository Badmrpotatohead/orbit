// Regression — reconciliation must honor contract donePredicates, not one success id/step.
//
// Found in the comprehensive onboarding review. deriveGuidedOnboardingReality used to scan a
// single hand-picked success evidence id per step, so it was blind to a step satisfied by its
// declared ALTERNATIVE (a decline/skip whose id lives only in the contract-only registry, or
// q1_vibe_confirm which had no reality-registry entry at all). Two live consequences, both
// pinned here:
//   1. A user who legitimately declined worlds-unlock / pieces / app-icon got reconciled BACK
//      onto that step every turn — an unleaveable bounce loop.
//   2. Parking on q1_vibe_confirm made reconcile force an illegal advance and THROW, crashing
//      the user's turn.
// The fix drives reality from each step's full contract donePredicate via the same predicate
// engine transitions use.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeApolloGuidedOnboardingState,
  transitionGuidedOnboardingState,
  recordOnboardingEvidence,
  recordGuidedOnboardingAnswer,
  reconcileGuidedOnboardingAtTurnStart,
} from '../src/apollo/onboarding-state.js';

function guided() {
  const c = { settings: { onboardingPath: 'guided', onboardingMilestones: {} }, onboarding: { pathChosen: 'guided' }, projects: {} };
  normalizeApolloGuidedOnboardingState(c);
  return c;
}
const S = (c) => c.settings.apolloGuidedOnboarding.currentStep;

// Lay everything needed to sit legitimately at a late step, then exercise the decline.
function fastForwardTo(cfg, throughStep) {
  const chain = ['guided_path_selected', 'qubic_project_scaffold_valid', 'vanilla_play_return_recorded'];
  for (const id of chain) recordOnboardingEvidence(cfg, { id });
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Neon';
  cfg.settings.apolloGuidedOnboarding.answers.object = 'comet';
  for (const id of ['object_answer_recorded', 'build_prompt_prepared', 'build_prompt_approved_or_queued',
    'qubic_build_completed', 'themed_play_return_recorded']) recordOnboardingEvidence(cfg, { id });
  cfg.settings.apolloGuidedOnboarding.currentStep = throughStep;
}

test('declining worlds-unlock at icons_embed does not bounce the user back (was: infinite loop)', () => {
  const cfg = guided();
  fastForwardTo(cfg, 'icons_embed');
  for (const id of ['pieces_embedded', 'app_icon_set']) recordOnboardingEvidence(cfg, { id });
  // User declines the optional worlds unlock; the contract records the decline id.
  cfg.settings.apolloGuidedOnboarding.worldsUnlockDeclined = true;
  recordOnboardingEvidence(cfg, { id: 'worlds_unlock_declined' });
  const adv = transitionGuidedOnboardingState(cfg, 'foundation_agent', { source: 'icons-embed-declined' });
  assert.equal(adv.ok, true, adv.reason || '');
  const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.notEqual(recon.direction, 'regression', `bounced back to ${recon.to}`);
  assert.equal(S(cfg), 'foundation_agent');
});

test('declining pieces at icons_intro does not bounce back', () => {
  const cfg = guided();
  fastForwardTo(cfg, 'icons_intro');
  cfg.settings.apolloGuidedOnboarding.piecesStepDeclined = true;
  recordOnboardingEvidence(cfg, { id: 'pieces_step_declined' });
  const adv = transitionGuidedOnboardingState(cfg, 'app_icon_intro', { source: 'skip:pieces' });
  assert.equal(adv.ok, true, adv.reason || '');
  const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.notEqual(recon.direction, 'regression', `bounced back to ${recon.to}`);
  assert.equal(S(cfg), 'app_icon_intro');
});

test('parking on q1_vibe_confirm does not throw on reconcile (was: crash)', () => {
  const cfg = guided();
  for (const id of ['guided_path_selected', 'qubic_project_scaffold_valid', 'vanilla_play_return_recorded']) {
    recordOnboardingEvidence(cfg, { id });
  }
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  recordGuidedOnboardingAnswer(cfg, { value: 'Neon' }); // real vibe answer
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe_confirm';
  assert.doesNotThrow(() => {
    const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
    // With a recorded vibe and no confirmation required, the step auto-satisfies and reality
    // moves forward to q3_theme — never a rejected force-advance that throws.
    assert.notEqual(recon.direction, 'regression');
  });
});

test('q1_vibe_confirm is skipped (auto-satisfied) once a vibe is recorded — normal path unbroken', () => {
  const cfg = guided();
  for (const id of ['guided_path_selected', 'qubic_project_scaffold_valid', 'vanilla_play_return_recorded']) {
    recordOnboardingEvidence(cfg, { id });
  }
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  recordGuidedOnboardingAnswer(cfg, { value: 'Neon' });
  // Legal: q1_vibe -> q3_theme (the confirm step is optional and needs no confirmation here).
  const adv = transitionGuidedOnboardingState(cfg, 'q3_theme', { source: 'app' });
  assert.equal(adv.ok, true, adv.reason || '');
  const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.notEqual(recon.direction, 'regression');
  assert.equal(S(cfg), 'q3_theme');
});
