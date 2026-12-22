// Regression — a revised Q2 moving-object answer must trip the "queued build is now stale"
// guard. sameFingerprintValues compared a 'theme' key that the canonical fingerprint never
// emits (it emits 'object'), so an object revision after the build was queued silently
// matched the old fingerprint and the rebuild warning never fired — the user shipped a build
// using their OLD hero object.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
  recordBuildInputFingerprint,
  reviseGuidedOnboardingAnswer,
} from '../src/apollo/onboarding-state.js';

function queuedBuildConfig() {
  const cfg = { settings: { onboardingPath: 'guided', onboardingMilestones: {} }, onboarding: { pathChosen: 'guided' }, projects: {} };
  normalizeApolloGuidedOnboardingState(cfg);
  // recordGuidedOnboardingAnswer keys off currentStep and replaces the state object each call,
  // so always re-read the live state rather than holding a stale reference.
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  recordGuidedOnboardingAnswer(cfg, { value: 'Basketball' });
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q3_theme';
  recordGuidedOnboardingAnswer(cfg, { value: 'a bouncing ball' });
  // Queue the build and snapshot the fingerprint at queue time (on the LIVE state).
  const st = cfg.settings.apolloGuidedOnboarding;
  st.buildPromptQueued = true;
  st.buildPrompt = { ...st.buildPrompt, status: 'queued', prepared: true, queued: true };
  recordBuildInputFingerprint(cfg, 'queued');
  return cfg;
}

test('revising the moving object after queueing flags the build as stale (was: silently matched)', () => {
  const cfg = queuedBuildConfig();
  const res = reviseGuidedOnboardingAnswer(cfg, { answerKey: 'object', value: 'a screaming comet', source: 'user-revise:test' });
  assert.equal(res.ok, true, res.reason || '');
  assert.equal(res.buildStage, 'queued-or-later');
  assert.equal(res.buildInputMismatch, true, 'object revision did not flag the queued build for rebuild');
});

test('revising the object to the SAME value does not flag a rebuild', () => {
  const cfg = queuedBuildConfig();
  const res = reviseGuidedOnboardingAnswer(cfg, { answerKey: 'object', value: 'a bouncing ball', source: 'user-revise:test' });
  // Same normalized value → no real change → no rebuild demanded.
  assert.equal(res.buildInputMismatch, false, 'a no-op object revision should not demand a rebuild');
});

test('revising the vibe after queueing also flags stale (control — always worked)', () => {
  const cfg = queuedBuildConfig();
  const res = reviseGuidedOnboardingAnswer(cfg, { answerKey: 'vibe', value: 'Space', source: 'user-revise:test' });
  assert.equal(res.buildInputMismatch, true);
});
