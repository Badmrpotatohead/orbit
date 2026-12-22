// #6905 — guard the structured-clone boundary that killed first-run onboarding.
//
// buildApolloSystemPrompt → buildOnboardingStepBlock (server.js, `cfg: config`)
// → buildGuidedOnboardingStepBlock → prependOnboardingPositionBlock
// → cfgFromStepArgs (returns the LIVE config) → buildOnboardingPositionLine,
// which deep-copies it with structuredClone. server.js hangs `_helpers` on that
// live config — async binding functions Apollo's read bindings call — and
// functions are not structured-cloneable, so the copy threw
// `DataCloneError: <function source> could not be cloned.` and guided
// onboarding died at step 1/13 in ~7ms, before any model call.
//
// These tests must fail if a function (or anything else uncloneable) can again
// reach that boundary.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildOnboardingPositionLine,
  toCloneableOnboardingConfig,
} from '../src/apollo/onboarding-state.js';

// Mirrors the live shape server.js builds at the `config._helpers = {...}`
// assignment, plus the ordinary onboarding state the position block reads.
function liveServerConfig() {
  const getCachedStatuses = async () => [];
  return {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: {
        version: 2,
        currentStep: 'qubic_create',
        answers: {},
        progress: {},
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
    globalContextDir: '/tmp/orbit-global',
    _helpers: {
      getCachedStatuses,
      getCachedStatus: async (slug) => (await getCachedStatuses()).find(s => s?.slug === slug) || null,
      getCachedCompletionEntries: (slug, count) => [slug, count],
    },
  };
}

test('the payload crossing the onboarding structured-clone boundary is cloneable', () => {
  const payload = toCloneableOnboardingConfig(liveServerConfig());
  assert.doesNotThrow(
    () => structuredClone(payload),
    'config projected for buildOnboardingPositionLine must survive structuredClone',
  );
});

test('toCloneableOnboardingConfig drops _helpers and any function-valued key', () => {
  const cfg = liveServerConfig();
  cfg.someCallback = () => 'nope';
  const payload = toCloneableOnboardingConfig(cfg);

  assert.equal(payload._helpers, undefined, '_helpers must not reach the clone boundary');
  assert.equal(payload.someCallback, undefined, 'function-valued keys must not reach the clone boundary');
  // Real onboarding state must still cross intact — the fix must not degrade
  // the position block by dropping the state it reports on.
  assert.equal(payload.settings.apolloGuidedOnboarding.currentStep, 'qubic_create');
  assert.equal(payload.onboarding.pathChosen, 'guided');
  assert.deepEqual(payload.projects, {});
});

test('buildOnboardingPositionLine survives the live server config that carries _helpers', () => {
  const cfg = liveServerConfig();
  let line;
  assert.doesNotThrow(() => { line = buildOnboardingPositionLine(cfg); });
  assert.match(line, /^POSITION: Step 1 of 13 — Qubic created$/m);
  assert.match(line, /^THIS TURN: /m);
  // The projection is a copy: the caller's live helpers are untouched.
  assert.equal(typeof cfg._helpers.getCachedStatuses, 'function');
});
