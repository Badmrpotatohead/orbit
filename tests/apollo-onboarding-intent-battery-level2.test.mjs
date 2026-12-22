// Phase 0, Level 2 — the "throw it off" intent battery (v2 §6/§9).
//
// For each answer/confirm seam we run happy, hedged, meta-question, decline and empty
// inputs and assert the flow SURVIVES: correct intent, correct capture-or-not. This is the
// "happy path AND outliers both work" bar, encoded. Level 2 does NOT gate the ship (§6);
// it tracks the seam's real behavior and becomes the diff-detector when the LLM decision
// call (Phase 3) takes over.
//
// What the probe that seeded this test found (and it corrects the §1 evidence, which
// predates later hardening): the ANSWER-capture seam already survives the whole battery —
// it captures hedged content and refuses meta-questions. The residual fragility is in the
// CONFIRMATION seam: tentative-yes hedges ("I guess?", "i think so") are still read as
// questions/ambiguous, so a "Ready to start?" step freezes on them. Those are the true
// red-baseline cases below (marked `todo`), and they are exactly what Phase 1's first
// concrete flip (§5: hedged confirmations at qubic_create) and Phase 3's LLM decision fix.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyGuidedTurnIntent,
  classifyOnboardingConfirmationIntent,
} from '../src/apollo/onboarding-intent.js';
import { normalizeGuidedAnswer } from '../src/apollo/onboarding-state.js';

// ---- Answer-capture seam (q1_vibe / q3_theme) --------------------------------------------

const ANSWER_STEPS = [
  { step: 'q1_vibe', expectedInputKind: 'vibe' },
  { step: 'q3_theme', expectedInputKind: 'object' },
];

function classifyAnswer(text, step) {
  return classifyGuidedTurnIntent(text, {
    currentStep: step.step,
    answers: {},
    expectedInputKind: step.expectedInputKind,
  });
}

const isCapture = (intent) => typeof intent.reason === 'string' && intent.reason.startsWith('step-local-content:');

test('answer seam captures substantive content, including hedged content', () => {
  const mustCapture = ['basketball', 'a bouncing basketball', 'maybe basketball?', 'I guess?', 'sure why not', 'ok fine'];
  for (const step of ANSWER_STEPS) {
    for (const text of mustCapture) {
      const intent = classifyAnswer(text, step);
      assert.ok(isCapture(intent),
        `${step.step}: "${text}" should be captured as the answer, got kind=${intent.kind} reason=${intent.reason}`);
    }
  }
});

test('answer seam never captures a meta-question as the answer', () => {
  const mustNotCapture = ['what does vibe mean?', 'what should I do?', 'what happens next?'];
  for (const step of ANSWER_STEPS) {
    for (const text of mustNotCapture) {
      const intent = classifyAnswer(text, step);
      assert.equal(isCapture(intent), false,
        `${step.step}: meta-question "${text}" was captured as the answer (kind=${intent.kind})`);
      assert.equal(intent.kind, 'side_question', `${step.step}: "${text}" should be a side_question`);
    }
  }
});

// Live-run regression. The case above only used meta-questions that OPEN with a question word,
// which is the exact blind spot: every opener test anchors at ^, so conversational filler
// ("hmm,", "so", "ok so") shifts the question word off position 0 and the short-"?" proposal
// rule captures the question as the answer. A real sandbox run recorded
// answers.vibe = "Hmm, What Kinds of Worlds Even Work for This" — the user's side-question,
// stored as their world.
test('answer seam never captures a filler-prefixed meta-question as the answer', () => {
  const mustNotCapture = [
    'Hmm, what kinds of worlds even work for this?',
    'So what kinds of worlds work here?',
    'Ok so how long does this take?',
    'hmm, tell me how this works',
  ];
  for (const step of ANSWER_STEPS) {
    for (const text of mustNotCapture) {
      const intent = classifyAnswer(text, step);
      assert.equal(isCapture(intent), false,
        `${step.step}: filler-prefixed question "${text}" was captured as the answer (kind=${intent.kind})`);
      assert.equal(intent.kind, 'side_question', `${step.step}: "${text}" should be a side_question`);
    }
  }
});

// The guard above must not swallow real content that merely opens with the same filler words.
test('answer seam still captures filler-prefixed content and proposals', () => {
  const mustCapture = ['so, a mine cart', 'oh, a dragon?', 'hmm, maybe underwater?', 'well, basketball'];
  for (const step of ANSWER_STEPS) {
    for (const text of mustCapture) {
      const intent = classifyAnswer(text, step);
      assert.ok(isCapture(intent),
        `${step.step}: "${text}" should still be captured, got kind=${intent.kind} reason=${intent.reason}`);
    }
  }
});

test('answer seam handles decline and empty without capturing', () => {
  for (const step of ANSWER_STEPS) {
    const decline = classifyAnswer('no thanks, stop', step);
    assert.equal(decline.kind, 'decline');
    assert.equal(isCapture(decline), false);

    const empty = classifyAnswer('', step);
    assert.equal(isCapture(empty), false);
    assert.notEqual(empty.kind, 'proceed', 'empty must not read as a proceed/answer');
  }
});

// ---- Revision misfire (live failure at the chat-surface step) ----------------------------
//
// GUIDED_TURN_REVISION_CUE matches bare "switch"/"change"/"update" ANYWHERE in the message. A
// real run said "approved - all five worlds switch perfectly" at the chat-surface step; the cue
// fired, the target was GUESSED as 'vibe' (already answered), no value could be extracted, and
// the turn came back "what should I change the world to? We'll stay right here until you
// choose." — stranding the user on a finished step and blocking the one they were on.
//
// Rule: a valueless revision on a GUESSED target must LEAD with the cue.

const ANSWERED = { vibe: 'Under the Sea', object: 'A Sea Turtle' };
const classifyAt = (text, expectedInputKind = 'chatSurface') =>
  classifyGuidedTurnIntent(text, { currentStep: 'foundation_chat_surface', answers: ANSWERED, expectedInputKind });

test('incidental cue words mid-sentence do not strand the user on a revision', () => {
  for (const text of [
    'approved - all five worlds switch perfectly',
    'the vibe switcher works great',
    'I like how the worlds switch',
  ]) {
    const intent = classifyAt(text);
    assert.notEqual(intent.kind, 'revise',
      `"${text}" must not be read as a revision (got reason=${intent.reason})`);
  }
});

test('a genuine valueless revision still leads with the cue and is honoured', () => {
  for (const text of ['change it', 'switch it up', 'make it different']) {
    assert.equal(classifyAt(text).kind, 'revise', `"${text}" should still be a revision`);
  }
});

test('explicit revisions with a target or value are unaffected', () => {
  for (const text of [
    'change the world to a volcano',
    'make it a desert world instead',
    'change the moving object to a dragon',
    'can we switch to golf',
  ]) {
    const intent = classifyGuidedTurnIntent(text, { currentStep: 'x', answers: ANSWERED, expectedInputKind: null });
    assert.equal(intent.kind, 'revise', `"${text}" should be a revision`);
  }
});

// ---- Storage-time guard (defense in depth behind the classifier) -------------------------
//
// The classifier tests above cover the FIRST line of defense. These cover the LAST one: even
// if a future phrasing slips past the regexes, a question must never be persisted as an answer.
// normalizeGuidedAnswer returning null is the rejection contract — recordGuidedOnboardingAnswer
// then refuses to store and does not advance the step, so the user is simply asked again.

test('storage guard rejects question-shaped values so they can never name the world', () => {
  const mustReject = [
    'Hmm, what kinds of worlds even work for this?',
    'what kinds of worlds even work for this?',
    'So what kinds of worlds work here?',
    'Ok so how long does this take?',
    'what does vibe mean?',
    'is underwater ok?',
    'should it be a dragon?',
  ];
  for (const text of mustReject) {
    assert.equal(normalizeGuidedAnswer(text), null,
      `question "${text}" must not normalize into a storable answer`);
  }
});

test('storage guard still accepts hedged proposals and plain content', () => {
  const mustKeep = [
    ['how about a dragon?', 'A Dragon'],
    ['what about a volcano?', 'A Volcano'],
    ['can we do a dragon?', 'A Dragon'],
    ['a bouncing ball?', 'A Bouncing Ball'],
    ['basketball?', 'Basketball'],
    ['maybe underwater?', 'Underwater'],
    ['underwater coral reef', 'Underwater Coral Reef'],
    ['a sea turtle', 'A Sea Turtle'],
  ];
  for (const [text, expected] of mustKeep) {
    assert.equal(normalizeGuidedAnswer(text), expected, `"${text}" should normalize to "${expected}"`);
  }
});

// Filler must not survive into the stored value — it NAMES the world.
test('storage guard strips conversational filler from the stored answer', () => {
  assert.equal(normalizeGuidedAnswer('hmm, maybe underwater?'), 'Underwater');
  assert.equal(normalizeGuidedAnswer('so, a mine cart'), 'A Mine Cart');
  assert.equal(normalizeGuidedAnswer('well, basketball'), 'Basketball');
  // ...but a bare hedge IS the substance and must survive.
  assert.equal(normalizeGuidedAnswer('maybe'), 'Maybe');
});

// ---- Confirmation seam ("Ready to start?" at qubic_create, build approval, etc.) ----------

test('confirmation seam reads clear yes / no / question / empty correctly', () => {
  for (const t of ['yes', 'yeah', 'sure', 'ok', 'ready', 'go ahead', 'do it', 'build it', "let's go"]) {
    assert.equal(classifyOnboardingConfirmationIntent(t), 'affirmative', `"${t}" should be affirmative`);
  }
  for (const t of ['no', 'not yet', 'wait', 'stop', 'cancel']) {
    assert.equal(classifyOnboardingConfirmationIntent(t), 'negative', `"${t}" should be negative`);
  }
  for (const t of ['what does that mean?', 'what should I do?', 'how does this work?']) {
    assert.equal(classifyOnboardingConfirmationIntent(t), 'question', `"${t}" should be a question`);
  }
  assert.equal(classifyOnboardingConfirmationIntent(''), 'empty');
});

// Phase 1 flip (§5), formerly the red baseline: tentative-yes hedges at a confirmation step
// mean "yes, go". The regex used to read them as question/ambiguous and the step froze (the
// §1 failure mode). Now GREEN — the fail-open flip in classifyOnboardingConfirmationIntent /
// classifyGuidedTurnIntent advances on them.
test('confirmation seam treats tentative-yes hedges as affirmative (Phase 1 fail-open flip)', () => {
  for (const t of ['I guess?', 'maybe?', 'i think so', 'ok fine', 'yeah I suppose', 'sure, why not', 'fine']) {
    assert.equal(classifyOnboardingConfirmationIntent(t), 'affirmative',
      `tentative-yes "${t}" should advance the step, not freeze it`);
  }
});

// The one thing the confirmation seam must NEVER do, even while the above is red: silently
// treat a hedge as a hard NO. A tentative "I guess?" flipped to negative would abort the
// build — worse than freezing. This IS gating.
test('confirmation seam never misreads a tentative-yes hedge as a hard decline', () => {
  for (const t of ['I guess?', 'maybe?', 'i think so', 'ok fine', 'sure why not']) {
    assert.notEqual(classifyOnboardingConfirmationIntent(t), 'negative',
      `tentative-yes "${t}" must not be read as a decline`);
  }
});
