// Phase 1 — fail-open flip: hedged confirmations advance instead of freezing (v2 §5, §5c).
//
// The §1 failure: at "Ready to start?" (qubic_create) a tentative "I guess?" was classified
// as a side-question, so mapGuidedTurnIntentToStepAction returned 'hold' and the step froze.
// The flip makes the LIVE decision seam — classifyGuidedTurnIntent → mapGuidedTurnIntentToStepAction,
// the exact pair the server's _advanceGuidedQubicBuildPhase consumes — return 'advance' on a
// tentative yes. This is an ADVANCEMENT-path change (generous), per §5c; narration stays
// leashed elsewhere.
//
// Crucially it does NOT weaken §5a: the decision only proposes 'advance'. The machine still
// refuses to move past qubic_create without the real scaffold evidence
// (validateGuidedTransitionContracts), so the advance is only realized when the create action
// actually runs and lays evidence — no reconciliation oscillation. The last test pins that.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyGuidedTurnIntent,
  mapGuidedTurnIntentToStepAction,
} from '../src/apollo/onboarding-intent.js';
import {
  normalizeApolloGuidedOnboardingState,
  transitionGuidedOnboardingState,
  recordOnboardingEvidence,
} from '../src/apollo/onboarding-state.js';

// Steps where a bare yes/no is expected (no expectedInputKind) — the confirmation/action seam.
const CONFIRM_STEPS = ['qubic_create', 'build_prompt_prepare', 'build_prompt_approval', 'qubic_play_vanilla'];

function liveAction(text, step) {
  const intent = classifyGuidedTurnIntent(text, { currentStep: step, answers: {}, expectedInputKind: null });
  return { kind: intent.kind, action: mapGuidedTurnIntentToStepAction(intent, { currentStep: step }) };
}

const TENTATIVE_YES = ['I guess?', 'maybe?', 'i think so', 'ok fine', 'sure why not', 'yeah I suppose', 'fine'];

test('tentative-yes hedges advance every confirmation/action step (was: froze)', () => {
  for (const step of CONFIRM_STEPS) {
    for (const text of TENTATIVE_YES) {
      const { kind, action } = liveAction(text, step);
      assert.equal(kind, 'proceed', `${step}: "${text}" should read as proceed, got ${kind}`);
      assert.equal(action, 'advance', `${step}: "${text}" should advance, got ${action}`);
    }
  }
});

test('the flip does not swallow genuine declines, holds, or questions', () => {
  const mustNotAdvance = {
    'no': 'decline',
    'no, I guess not': 'decline',
    'I guess not': null,        // ambiguous negation — must not advance, exact kind unimportant
    'maybe not': null,
    'not yet': null,
    'wait': null,
    'what is Qubic?': 'side_question',
  };
  for (const step of CONFIRM_STEPS) {
    for (const [text, expectKind] of Object.entries(mustNotAdvance)) {
      const { kind, action } = liveAction(text, step);
      assert.notEqual(action, 'advance', `${step}: "${text}" must NOT advance (got action=${action}, kind=${kind})`);
      if (expectKind) assert.equal(kind, expectKind, `${step}: "${text}" expected kind ${expectKind}, got ${kind}`);
    }
  }
});

test('answer steps are untouched — a hedge there is still captured as content, not a bare proceed', () => {
  for (const step of [['q1_vibe', 'vibe'], ['q3_theme', 'object']]) {
    const intent = classifyGuidedTurnIntent('I guess?', { currentStep: step[0], answers: {}, expectedInputKind: step[1] });
    assert.ok(String(intent.reason).startsWith('step-local-content:'),
      `${step[0]}: hedge should capture as content, got reason=${intent.reason}`);
    assert.notEqual(intent.reason, 'tentative-affirmative', `${step[0]}: answer seam must not use the confirm-step flip`);
  }
});

test('§5a: the flip cannot advance the machine without the real evidence being laid', () => {
  // A hedge makes the DECISION 'advance', but the state machine still refuses to leave
  // qubic_create until qubic_project_scaffold_valid exists. So the advance is realized only
  // when the create action actually runs and records evidence — reconciliation can never be
  // left holding a pointer past a missing milestone.
  const cfg = {
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  recordOnboardingEvidence(cfg, { id: 'guided_path_selected' });
  transitionGuidedOnboardingState(cfg, 'path_choice', { source: 'app' });
  transitionGuidedOnboardingState(cfg, 'qubic_create', { source: 'app' });
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_create');

  // No scaffold evidence yet → the machine rejects the advance even though the user "said yes".
  const premature = transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', { source: 'app' });
  assert.equal(premature.ok, false, 'advance must be refused until the create actually happens');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_create');

  // The real create lays evidence; now the advance is legal.
  recordOnboardingEvidence(cfg, { id: 'qubic_project_scaffold_valid' });
  const real = transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', { source: 'qubic-create' });
  assert.equal(real.ok, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_play_vanilla');
});
