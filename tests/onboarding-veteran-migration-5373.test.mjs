import assert from 'node:assert/strict';
import test from 'node:test';

import { deriveEvidenceSnapshot } from '../src/apollo/onboarding-state.js';
import { backfillVeteranQubicTourMilestones } from '../src/apollo/onboarding-migration.js';

function config(settings = {}) {
  return {
    settings: {
      onboardingMilestones: {},
      apolloGuidedOnboarding: {},
      ...settings,
    },
    projects: {},
  };
}

function isApolloPlannerOnboardingActive(settings = {}) {
  const milestones = settings.onboardingMilestones || {};
  const onboardingPlanner = settings.onboardingPlanner;
  const apolloAsPlanner = onboardingPlanner === 'apollo' ||
    (!onboardingPlanner && !milestones.completedOnboarding && !milestones.firstApolloAction);
  return apolloAsPlanner && !milestones.completedOnboarding;
}

test('veteran onboarding backfill exits Apollo tour and satisfies Qubic build evidence', () => {
  const cfg = config({ onboardingComplete: true });

  const result = backfillVeteranQubicTourMilestones(cfg);

  assert.equal(result.changed, true);
  assert.equal(cfg.settings.onboardingMilestones.qubicBuilt, true);
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, true);
  assert.equal(deriveEvidenceSnapshot(cfg, cfg.settings.apolloGuidedOnboarding).evidence.qubic_build_completed, true);
  assert.equal(isApolloPlannerOnboardingActive(cfg.settings), false);
});

test('fresh config is untouched and existing true milestones are not regressed', () => {
  const fresh = config();
  const freshBefore = structuredClone(fresh);
  assert.deepEqual(backfillVeteranQubicTourMilestones(fresh), { changed: false });
  assert.deepEqual(fresh, freshBefore);

  const existing = config({
    onboardingComplete: true,
    onboardingMilestones: { qubicBuilt: true, completedOnboarding: true },
  });
  const existingBefore = structuredClone(existing);
  assert.deepEqual(backfillVeteranQubicTourMilestones(existing), { changed: false });
  assert.deepEqual(existing, existingBefore);

  const legacy = config({ onboardingMilestones: { firstPromptShipped: true } });
  assert.equal(backfillVeteranQubicTourMilestones(legacy).changed, true);
  assert.equal(legacy.settings.onboardingMilestones.qubicBuilt, true);
  assert.equal(legacy.settings.onboardingMilestones.completedOnboarding, true);
});
