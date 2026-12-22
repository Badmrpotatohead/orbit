// Regression — intent-seam freezes/corruptions found in the comprehensive onboarding review.
// Each case is a real user reply that used to stall or corrupt the flow.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyGuidedTurnIntent,
  mapGuidedTurnIntentToStepAction,
} from '../src/apollo/onboarding-intent.js';

const isCapture = (i) => typeof i.reason === 'string' && i.reason.startsWith('step-local-content:');
function answer(text, step, expectedInputKind, answers = {}) {
  return classifyGuidedTurnIntent(text, { currentStep: step, answers, expectedInputKind });
}
function confirmAction(text, step) {
  const i = classifyGuidedTurnIntent(text, { currentStep: step, answers: {}, expectedInputKind: null });
  return { kind: i.kind, action: mapGuidedTurnIntentToStepAction(i, { currentStep: step }) };
}

test('#2 an object answer containing a cue word is captured, not misrouted into a vibe revision', () => {
  // vibe already chosen; the user is answering Q2 for the first time (object unset).
  for (const text of ["let's go with a dragon", 'a light switch', 'go with a racing comet']) {
    const i = answer(text, 'q3_theme', 'object', { vibe: 'Neon' });
    assert.ok(isCapture(i), `"${text}" should capture as the object, got kind=${i.kind} reason=${i.reason}`);
    assert.notEqual(i.kind, 'revise', `"${text}" must not silently revise the vibe`);
  }
});

test('#2 an EXPLICITLY targeted revision still works at an answer step', () => {
  const i = answer('actually change the vibe to space', 'q3_theme', 'object', { vibe: 'Neon' });
  assert.equal(i.kind, 'revise');
  assert.equal(i.revision.answerKey, 'vibe');
});

test('#3 naming the world/object ("call it X") at an answer step is captured, not frozen', () => {
  for (const text of ['call it Candyland', "let's name it a neon city"]) {
    const i = answer(text, 'q1_vibe', 'vibe');
    assert.ok(isCapture(i), `"${text}" should capture as the vibe, got kind=${i.kind} reason=${i.reason}`);
    assert.notEqual(i.reason, 'unsupported-revision-target', `"${text}" must not freeze on the rename clarifier`);
  }
});

test('#4 verbose affirmatives advance the build-approval step (was: froze)', () => {
  for (const text of ['yep send it off to the pipeline', 'sure, ship it', 'yes send it', 'yeah go for it']) {
    const { action } = confirmAction(text, 'build_prompt_approval');
    assert.equal(action, 'advance', `"${text}" should advance the approval`);
  }
});

test('#6 verbose affirmatives advance the worlds-unlock offer (was: froze)', () => {
  for (const text of ['yes add them all', 'sure, throw in all four']) {
    const { action } = confirmAction(text, 'icons_embed');
    assert.equal(action, 'advance', `"${text}" should advance the worlds offer`);
  }
});

test('the leading-affirmative rescue never overrides a decline, hold, or question', () => {
  const mustNotAdvance = ['no thanks', 'wait not yet', 'what does pipeline mean?', 'how does this work?', "no don't"];
  for (const text of mustNotAdvance) {
    const { action } = confirmAction(text, 'build_prompt_approval');
    assert.notEqual(action, 'advance', `"${text}" must not advance`);
  }
});
