import test from 'node:test';
import assert from 'node:assert/strict';
import {
  disengageInactiveGuidedOnboarding,
  normalizeApolloGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';

const quiet = { log() {} };

// A guided run sitting on icons_intro had its whole apolloGuidedOnboarding object
// archived and deleted mid-tour on 2026-09-11. Losing currentStep is what let
// later steps fire early: with no pointer, nothing gated the rail.
const midRail = (settingsPath, configuredPath, step = 'icons_intro') => ({
  firstLaunchCompleted: true,
  onboarding: { pathChosen: configuredPath },
  settings: {
    onboardingPath: settingsPath,
    onboardingMilestones: { qubicBuilt: true, readyForIcons: true },
    apolloGuidedOnboarding: { version: 2, currentStep: step, answers: {} },
  },
});

const stepAfterNormalize = (cfg) => {
  normalizeApolloGuidedOnboardingState(cfg, { persistMigration: false });
  return cfg.settings.apolloGuidedOnboarding?.currentStep ?? null;
};

// normalizeApolloGuidedOnboardingState nulls BOTH path stores when they disagree,
// then calls straight through to the delete -- handing the guard a null path that
// it had just erased itself.
test('in-flight guided work survives a path-store disagreement', () => {
  for (const [settingsPath, configuredPath, label] of [
    ['guided', 'guided', 'stores agree'],
    [null, 'guided', 'settings store missing'],
    ['guided', 'power', 'stores disagree outright'],
  ]) {
    assert.equal(
      stepAfterNormalize(midRail(settingsPath, configuredPath)),
      'icons_intro',
      `a live rail step must not be archived (${label})`,
    );
  }
});

// firstLaunchCompleted is true for the whole of guided onboarding, so it alone
// must never be read as "this user already finished".
test('a completed first launch does not make a live tour disposable', () => {
  const cfg = midRail(null, 'guided');
  cfg.settings.onboardingMilestones.completedOnboarding = undefined;
  assert.equal(stepAfterNormalize(cfg), 'icons_intro');
});

test('the delete still fires for the cases it was written for', () => {
  const veteran = midRail(null, null, 'complete');
  assert.equal(stepAfterNormalize(veteran), null, 'a finished veteran still archives');

  const power = midRail('power', 'power');
  assert.equal(stepAfterNormalize(power), null, 'a non-guided path still archives');
});

// The caller must be able to say what the path was before it reset it.
test('the guard accepts the path its caller observed on entry', () => {
  const cfg = midRail(null, null);
  const kept = disengageInactiveGuidedOnboarding(cfg, { ...quiet, observedPath: 'guided' });
  assert.equal(kept.changed, false, 'an observed guided path protects the live step');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'icons_intro');

  const dropped = disengageInactiveGuidedOnboarding(midRail(null, null), quiet);
  assert.equal(dropped.changed, true, 'without one, behaviour is unchanged');
});

// Deleting is recoverable in principle; the archive is where it goes.
test('a state that is archived is not destroyed', () => {
  const cfg = midRail('power', 'power');
  normalizeApolloGuidedOnboardingState(cfg, { persistMigration: false });
  assert.equal(cfg.settings.apolloGuidedOnboardingArchived?.currentStep, 'icons_intro');
});
