import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  normalizeGuidedAnswer, isQuestionShapedAnswer, recordGuidedOnboardingAnswer,
  getGuidedSessionAnswers, canonicalizeBuildInputFingerprintValues,
  buildProgressPayloadFromGuidedState,
} from '../src/apollo/onboarding-state.js';
import { classifyGuidedTurnIntentPrimary } from '../src/apollo/onboarding-intent.js';
import { normalizeGuidedBuildAnswers } from '../src/apollo/onboarding-build-prompt.js';
import {
  normalizeQubicMatchResult, normalizeQubicObjectLabel, resolveFallbackWorld, QUBIC_WORLD_LIBRARY,
} from '../src/qubic-theme.js';

const cases = [
  ['spinning disco ball sounds great', 'Spinning Disco Ball'],
  ['a disco ball please', 'A Disco Ball'],
  ['i think a spinning disco ball', 'A Spinning Disco Ball'],
  ['yeah the disco ball', 'The Disco Ball'],
  ['disco sounds fun', 'Disco'],
  ['how about a dragon?', 'A Dragon'],
  ['maybe', 'Maybe'],
  ["ok, sure, let's go with disco for sure! lol", 'Disco'],
  ['I want a dragon would be cool', 'A Dragon'],
  ['a dragon would be fun, I guess, please!', 'A Dragon'],
  ['a dragon sounds good', 'A Dragon'],
  ['a dragon sounds cool', 'A Dragon'],
  ['the sounds of space', 'The Sounds of Space'],
];

for (const [raw, expected] of cases) {
  test(`deterministic extraction: ${raw}`, () => {
    assert.equal(normalizeGuidedAnswer(raw), expected);
    assert.equal(normalizeGuidedAnswer(expected), expected);
  });
}

test('questions remain rejected before punctuation is stripped', () => {
  for (const raw of ['what worlds work here?', 'is a dragon possible?', 'hmm, how does this work?']) {
    assert.equal(isQuestionShapedAnswer(raw), true);
    assert.equal(normalizeGuidedAnswer(raw), null);
  }
  assert.equal(isQuestionShapedAnswer('how about a dragon?'), false);
});

function configAtVibe() {
  return {
    settings: { onboardingPath: 'guided', apolloGuidedOnboarding: {
      version: 2, currentStep: 'q1_vibe', answers: {},
    } },
    onboarding: { pathChosen: 'guided' }, projects: {},
  };
}

test('existing low-tier extraction accepts only whole-word contiguous user spans', async () => {
  for (const [raw, content, expected] of [
    ['spinning disco ball sounds great', 'spinning disco ball', 'Spinning Disco Ball'],
    ['disco sounds fun', 'disco', 'Disco'],
    ['spinning disco ball sounds great', 'glittering disco ball', 'Spinning Disco Ball'],
    ['spinning disco ball sounds great', 'spinning ball', 'Spinning Disco Ball'],
    ['basketball sounds fun', 'ball', 'Basketball'],
  ]) {
    const result = await classifyGuidedTurnIntentPrimary(raw, {
      currentStep: 'q1_vibe', expectedInputKind: 'vibe', enabled: true,
      modelCall: async () => ({ kind: 'answer', content, revision: null }),
    });
    assert.equal(result.path, raw.includes(content) && content !== 'ball' ? 'model' : 'regex-fallback');
    const cfg = configAtVibe();
    const stored = recordGuidedOnboardingAnswer(cfg, {
      value: result.intent.kind === 'answer' ? result.intent.content : raw, answerIntent: 'proceed',
    });
    assert.equal(stored.ok, true);
    assert.equal(stored.state.answers.vibe, expected);
  }
});

test('model failure and disabled model both retain deterministic extraction for Q1 and Q2', async () => {
  for (const enabled of [true, false]) {
    const cfg = configAtVibe();
    for (const [raw, expectedInputKind] of [['disco sounds fun', 'vibe'], ['spinning disco ball sounds great', 'object']]) {
      const result = await classifyGuidedTurnIntentPrimary(raw, {
        currentStep: cfg.settings.apolloGuidedOnboarding.currentStep, expectedInputKind, enabled,
        modelCall: async () => { throw new Error('offline'); },
      });
      assert.equal(recordGuidedOnboardingAnswer(cfg, {
        value: result.intent.kind === 'answer' ? result.intent.content : raw, answerIntent: 'proceed',
      }).ok, true);
    }
    assert.deepEqual(normalizeGuidedBuildAnswers(cfg.settings.apolloGuidedOnboarding), {
      vibe: 'Disco', object: 'Spinning Disco Ball', marks: '', icon: '',
    });
  }
});

test('model extraction cannot launder a question into a stored answer', async () => {
  const raw = 'what worlds work here?';
  for (const expectedInputKind of ['vibe', 'object']) {
    const result = await classifyGuidedTurnIntentPrimary(raw, {
      currentStep: expectedInputKind === 'vibe' ? 'q1_vibe' : 'q3_theme', expectedInputKind, enabled: true,
      modelCall: async () => ({ kind: 'answer', content: 'worlds', revision: null }),
    });
    assert.equal(result.path, 'regex-fallback');
    assert.equal(result.intent.kind, 'side_question');
  }
});

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
function serverFunction(name, nextAnchor, bindings = {}) {
  const start = server.indexOf(`  function ${name}(`);
  assert.ok(start >= 0);
  const end = server.indexOf(nextAnchor, start);
  assert.ok(end > start);
  return runInNewContext(`${server.slice(start, end)}\n${name}`, bindings);
}

test('clean answers reach acknowledgement, build body/title, world name, fingerprint and rail', () => {
  const cfg = configAtVibe();
  assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'disco sounds fun' }).ok, true);
  assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'spinning disco ball sounds great' }).ok, true);
  const state = cfg.settings.apolloGuidedOnboarding;
  assert.deepEqual(getGuidedSessionAnswers(state), { q1_vibe_chosen: 'Disco', q3_theme_chosen: 'Spinning Disco Ball' });
  const fingerprint = canonicalizeBuildInputFingerprintValues(cfg, state);
  assert.equal(fingerprint.vibe, 'Disco');
  assert.equal(fingerprint.object, 'Spinning Disco Ball');
  const rail = buildProgressPayloadFromGuidedState(state);
  assert.equal(rail.steps.find((step) => step.id === 'q1_vibe_chosen').complete, true);
  assert.equal(rail.steps.find((step) => step.id === 'q3_theme_chosen').complete, true);
  assert.doesNotMatch(JSON.stringify(rail), /sounds fun|sounds great/i);

  const deriveLabel = serverFunction('_deriveWorldLabelFromVibe', '  // Deterministic world + hero match');
  state.qubicMatch = { worldId: 'arcade', worldLabel: deriveLabel(state.answers.vibe), objectLabel: state.answers.object };
  const compose = serverFunction('_composeGuidedQubicBuildDraft', '  // Staged guided-build flow', {
    normalizeQubicMatchResult, normalizeQubicObjectLabel, resolveFallbackWorld, QUBIC_WORLD_LIBRARY,
    _heroImageDataUri: () => null,
  });
  const draft = compose(state);
  assert.equal(draft.payload.worldLabel, 'Disco');
  assert.match(draft.readableTitle, /Launch Disco with spinning disco ball/i);
  assert.match(draft.displayBody, /"movingObject": "Spinning Disco Ball"/);
  assert.doesNotMatch(draft.displayBody, /sounds fun|sounds great/i);

  const ackStart = server.indexOf("      case 'vibe_coding_intro': {");
  const ackEnd = server.indexOf("      case 'build_prompt_draft':", ackStart);
  const ack = runInNewContext(`let text; switch ('vibe_coding_intro') { ${server.slice(ackStart, ackEnd)} } text;`, {
    context: { object: state.answers.object },
  });
  assert.match(ack, /Love it - Spinning Disco Ball coming right up/);
  assert.doesNotMatch(ack, /sounds great/i);
});
