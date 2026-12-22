import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyGuidedAnswerIntent,
  classifyOnboardingConfirmationIntent,
} from './onboarding-intent.js';

test('classifies guided answer control and process intents deterministically', () => {
  const cases = [
    ['Walk me through it', 'stuck'],
    ['Ask me the first question again', 'back'],
    ['You skipped steps! go back', 'back'],
    ['say that again', 'repeat'],
    ['what was the question', 'repeat'],
    ["I'm stuck", 'stuck'],
    ['what do you mean?', 'clarify'],
    ["what's a vibe?", 'clarify'],
    ['?', 'clarify'],
  ];

  for (const [input, expected] of cases) {
    assert.equal(classifyGuidedAnswerIntent(input), expected, input);
    assert.equal(classifyGuidedAnswerIntent(input.toUpperCase()), expected, input);
  }
});

test('biases apparent answer content toward proceed', () => {
  const proceedInputs = [
    'golf',
    'under the sea',
    'dark',
    'a cozy tavern vibe, go dark',
    'back alley brawl',
    'you skipped this but my vibe is under the sea',
  ];

  for (const input of proceedInputs) {
    assert.equal(classifyGuidedAnswerIntent(input), 'proceed', input);
  }
});

test('does not treat the bare word back as back intent', () => {
  assert.equal(classifyGuidedAnswerIntent('back'), 'proceed');
  assert.equal(classifyGuidedAnswerIntent('back alley brawl'), 'proceed');
});

test('accepts natural confirmation shorthand for app-owned onboarding actions', () => {
  for (const input of ['Y', 'yes', 'yeah', 'yep', 'yup', 'sure!', 'OK', 'ready', 'go ahead', 'do it', "let's rock", 'sounds great', '👍', '✅']) {
    assert.equal(classifyOnboardingConfirmationIntent(input), 'affirmative', input);
  }
});

test('keeps negative, question, and ambiguous confirmation intent distinct', () => {
  for (const input of ['no', 'nope', 'not yet', 'wait', "don't do it", 'later']) {
    assert.equal(classifyOnboardingConfirmationIntent(input), 'negative', input);
  }
  for (const input of ['what is Qubic?', 'can you explain it?', 'tell me more']) {
    assert.equal(classifyOnboardingConfirmationIntent(input), 'question', input);
  }
  assert.equal(classifyOnboardingConfirmationIntent('let us proceed with the demonstration'), 'ambiguous');
  assert.equal(classifyOnboardingConfirmationIntent(''), 'empty');
});
