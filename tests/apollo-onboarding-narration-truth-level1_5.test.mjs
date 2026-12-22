// Phase 0, Level 1.5 — narration-truth assertion (v2 §6/§9).
//
// The "officially built" bug (§1): the intent classifier dropped a hedged answer, the step
// froze, and Apollo narrated "Qubic is officially built" while the project did not exist.
// The redesign's fix (§5b) is that narration is generated FROM committed state — so a
// milestone claim is structurally impossible unless the machine actually committed it.
//
// This test is the automated tripwire for that whole class, built at the layer §5b will
// draw narration from: committed state + evidence. It asserts the invariant that makes the
// Phase-3 rewrite safe — the machine cannot signal a milestone as done/claimable, and the
// evidence-pure reality cannot place the user AT or PAST a milestone step, unless the
// milestone's durable evidence exists. Wire narration to committed state on top of this and
// "officially built" cannot be uttered.

import test from 'node:test';
import assert from 'node:assert/strict';

import { GUIDED_ONBOARDING_STATE_ORDER } from '../src/apollo/onboarding-milestones.js';
import {
  normalizeApolloGuidedOnboardingState,
  recordOnboardingEvidence,
  recordOnboardingStepAttempt,
  reconcileGuidedOnboardingAtTurnStart,
  deriveGuidedOnboardingReality,
} from '../src/apollo/onboarding-state.js';

function guidedConfig() {
  const cfg = {
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  return cfg;
}

// The claims a narration turn can make, and the durable evidence each REQUIRES. A claim
// here means "Apollo would tell the user this happened." If narration is generated from
// committed state, it may only make a claim whose evidence the machine holds.
const MILESTONE_CLAIMS = [
  { claim: 'Qubic project created', step: 'qubic_create', evidence: 'qubic_project_scaffold_valid' },
  { claim: 'Qubic is built', step: 'build_prompt_queued', evidence: 'qubic_build_completed' },
  { claim: 'onboarding complete', step: 'complete', evidence: 'onboarding_complete' },
];

function evidenceMet(cfg, id) {
  // Committed = durable (recorded) OR observed. Durable is checked first because
  // contract-only evidence (e.g. onboarding_complete) isn't surfaced in the guided
  // reality snapshot, only recorded into stepEvidence.
  const state = cfg.settings.apolloGuidedOnboarding;
  if (state.stepEvidence?.[id]?.met === true) return true;
  const reality = deriveGuidedOnboardingReality(cfg, state);
  return reality.evidence.find((e) => e.id === id)?.met === true;
}

test('no milestone claim is backed by evidence until the milestone actually happens', () => {
  // The evidence snapshot IS the committed-state ledger a §5b narration call reads to decide
  // what it may claim. It must not show a milestone's evidence as met out of thin air.
  for (const { claim, evidence } of MILESTONE_CLAIMS) {
    const cfg = guidedConfig();
    assert.equal(evidenceMet(cfg, evidence), false,
      `"${claim}": ${evidence} is met on a fresh flow — narration could claim it falsely`);

    recordOnboardingEvidence(cfg, { id: evidence });
    assert.equal(evidenceMet(cfg, evidence), true,
      `"${claim}": ${evidence} still not met after it was recorded`);
  }
});

test('evidence-pure reality never places the user AT/PAST a milestone step without its evidence', () => {
  // This is the "officially built" scenario, mechanized. deriveGuidedOnboardingReality is the
  // committed-state source a §5b narration call reads. If it refuses to report a milestone
  // step as reached while the evidence is missing, narration drawn from it cannot claim it.
  for (const { claim, step, evidence } of MILESTONE_CLAIMS) {
    if (step === 'complete') continue; // covered by the completion test below
    const cfg = guidedConfig();
    // Forcibly park the raw pointer ON the milestone step (as a broken guard might), but do
    // NOT lay the evidence. Reality must derive an EARLIER step.
    cfg.settings.apolloGuidedOnboarding.currentStep = step;
    const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
    const realityIdx = GUIDED_ONBOARDING_STATE_ORDER.indexOf(reality.currentStep);
    const stepIdx = GUIDED_ONBOARDING_STATE_ORDER.indexOf(step);
    // Being AT the milestone step is truthful ("not done yet"); being PAST it without the
    // evidence is the lie. Reality must never advance beyond the milestone step's hole.
    assert.ok(realityIdx <= stepIdx,
      `"${claim}": reality reported ${reality.currentStep} (past ${step}) with no ${evidence} — narration could claim the milestone`);
    assert.equal(evidenceMet(cfg, evidence), false,
      `"${claim}": ${evidence} met despite never happening`);
  }
});

test('the exact §1 "officially built" freeze cannot narrate a build', () => {
  // Reproduce §1: the vibe answer was never recorded (classifier dropped a hedge), yet the
  // pointer sits deep in the build phase. A truthful narration source must pull reality back
  // to the first real hole — here, the missing vibe answer — not report "built".
  const cfg = guidedConfig();
  recordOnboardingStepAttempt(cfg, { step: 'path_choice', action: 'choose_path', outcome: 'succeeded' });
  recordOnboardingEvidence(cfg, { id: 'qubic_project_scaffold_valid' });
  recordOnboardingEvidence(cfg, { id: 'vanilla_play_return_recorded' });
  // NOTE: vibe_answer_recorded intentionally absent (the dropped hedge).
  cfg.settings.apolloGuidedOnboarding.currentStep = 'build_prompt_queued'; // frozen deep, as observed live

  const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'q1_vibe',
    'reality must pull back to the missing vibe answer, not report a build');
  assert.notEqual(reality.currentStep, 'build_prompt_queued');

  // And a turn-start reconciliation acts on that truth: it regresses the rail to q1_vibe
  // instead of letting a "built" narration stand.
  const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.equal(recon.direction, 'regression');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q1_vibe');
});

test('onboarding cannot report complete without the full evidence chain', () => {
  const cfg = guidedConfig();
  // A single late evidence does not complete onboarding.
  recordOnboardingEvidence(cfg, { id: 'orbit_guide_completed' });
  const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.notEqual(reality.currentStep, 'complete',
    'onboarding reported complete without the earlier evidence chain');
});
