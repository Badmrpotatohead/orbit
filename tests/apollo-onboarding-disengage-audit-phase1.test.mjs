// Phase 1 sweep — disengage over-broad-delete audit (v2 §5).
//
// disengageInactiveGuidedOnboarding archives+deletes a guided state it judges to be stale
// veteran residue. #5614 (09c3d6d8) stopped it deleting a path-less pre-choice screen. This
// pins the SAME over-broad delete one step deeper: a re-onboarding that has ADVANCED past
// pre-choice while a stale completedOnboarding flag lingers from the first run. The guard
// must preserve live guided progress (fail-open: a wiped, bounced user is not cheap) while
// still archiving a genuinely finished veteran and non-guided residue.

import test from 'node:test';
import assert from 'node:assert/strict';

import { disengageInactiveGuidedOnboarding } from '../src/apollo/onboarding-state.js';

function cfgWith({ path, completed, currentStep, answers = {}, evidence = {} }) {
  return {
    settings: {
      onboardingPath: path,
      onboardingMilestones: completed ? { completedOnboarding: true } : {},
      apolloGuidedOnboarding: currentStep
        ? { version: 2, currentStep, answers: { vibe: null, object: null, marks: null, icon: null, chatSurface: null, ...answers }, stepEvidence: evidence }
        : undefined,
    },
    onboarding: { pathChosen: path || null },
    projects: {},
  };
}

function disengaged(cfg) {
  const before = cfg.settings.apolloGuidedOnboarding;
  const res = disengageInactiveGuidedOnboarding(cfg, { log: () => {} });
  return { deleted: res.changed === true && !cfg.settings.apolloGuidedOnboarding && !!before };
}

test('PRESERVES an advanced re-onboarding carrying a stale completed flag (the audited hole)', () => {
  const cfg = cfgWith({
    path: 'guided', completed: true, currentStep: 'q1_vibe',
    answers: { vibe: 'Basketball' }, evidence: { vibe_answer_recorded: { met: true } },
  });
  assert.equal(disengaged(cfg).deleted, false, 're-onboarding progress was wiped');
  assert.equal(cfg.settings.apolloGuidedOnboarding?.currentStep, 'q1_vibe');
});

test('PRESERVES a path-less pre-choice screen (existing #5614 behavior, unchanged)', () => {
  for (const step of ['opening', 'path_choice']) {
    const cfg = cfgWith({ path: null, completed: true, currentStep: step });
    assert.equal(disengaged(cfg).deleted, false, `pre-choice ${step} was deleted`);
  }
});

test('PRESERVES a fresh guided mid-flow (engaged, never disengaged)', () => {
  const cfg = cfgWith({ path: 'guided', completed: false, currentStep: 'qubic_create' });
  assert.equal(disengaged(cfg).deleted, false);
});

test('still DISENGAGES a genuinely finished veteran (guided, at complete)', () => {
  const cfg = cfgWith({ path: 'guided', completed: true, currentStep: 'complete' });
  assert.equal(disengaged(cfg).deleted, true, 'finished veteran residue should be archived');
  assert.ok(cfg.settings.apolloGuidedOnboardingArchived, 'state should be archived, not lost');
});

test('still DISENGAGES non-guided (power/skip) residue', () => {
  const cfg = cfgWith({ path: 'power', completed: true, currentStep: 'q1_vibe' });
  assert.equal(disengaged(cfg).deleted, true, 'a non-guided path means the guided rail is inactive residue');
});

test('preserving a re-onboarding does not reactivate the tour without engagement', () => {
  // The safety argument for preserving: reactivation is gated by engagement, not existence.
  // A preserved-but-completed state stays put; only clearing completed (a real re-trigger)
  // makes it engaged again. This test documents that contract so a future edit can't quietly
  // break the fail-open fix by re-coupling deletion to reactivation.
  const cfg = cfgWith({ path: 'guided', completed: true, currentStep: 'q1_vibe', answers: { vibe: 'Basketball' } });
  disengageInactiveGuidedOnboarding(cfg, { log: () => {} });
  assert.ok(cfg.settings.apolloGuidedOnboarding, 'state preserved');
  // completed flag still set → not engaged → no auto-reactivation path fires off existence.
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, true);
});
