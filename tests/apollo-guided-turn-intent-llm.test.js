import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  GUIDED_TURN_INTENT_KINDS,
  GUIDED_TURN_INTENT_USER_TEXT_LIMIT,
  buildGuidedTurnIntentLLMRequest,
  classifyGuidedTurnIntent,
  classifyGuidedTurnIntentLLM,
  classifyGuidedTurnIntentPrimary,
  isGuidedTurnIntentLLMEnabled,
  mapGuidedTurnIntentToStepAction,
} from '../src/apollo/onboarding-intent.js';
import { latestApolloUserAnswerText } from '../src/apollo/guided-answer-input.js';
import { normalizeGuidedAnswer } from '../src/apollo/onboarding-state.js';

const fixtures = JSON.parse(readFileSync(resolve('tests/fixtures/apollo-guided-intent-golden.json'), 'utf8'));

function geminiResponse(payload) {
  return { candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }] };
}

test('recorded golden eval covers all eight kinds and preserves frozen server reasons', async () => {
  assert.deepEqual(GUIDED_TURN_INTENT_KINDS, [
    'answer', 'proceed', 'hold', 'decline', 'revise', 'side_question', 'off_topic', 'needs_new_project',
  ]);
  for (const fixture of fixtures) {
    const result = await classifyGuidedTurnIntentLLM(fixture.userText, {
      currentStep: fixture.currentStep,
      expectedInputKind: fixture.expectedInputKind,
      question: fixture.name,
      modelCall: async () => geminiResponse(fixture.modelOutput),
    });
    assert.equal(result.kind, fixture.expected.kind, fixture.name);
    assert.equal(result.reason, fixture.expected.reason, fixture.name);
    assert.equal(result.content, fixture.expected.content, fixture.name);
    assert.deepEqual(Object.keys(result).sort(), ['content', 'kind', 'reason', 'revision'], fixture.name);
  }
});

test('answer content is an exact non-empty raw span and maps through existing capture seams', async () => {
  const intent = await classifyGuidedTurnIntentLLM('a floating eye got it', {
    currentStep: 'app_icon_intro',
    expectedInputKind: 'app_icon_vision',
    question: 'What should the app icon depict?',
    modelCall: async () => geminiResponse({ kind: 'answer', revision: null, content: 'a floating eye' }),
  });
  assert.deepEqual(intent, {
    kind: 'answer', revision: null, reason: 'step-local-content:app_icon_vision', content: 'a floating eye',
  });
  assert.equal(normalizeGuidedAnswer(intent.content), 'A Floating Eye');
  assert.equal(mapGuidedTurnIntentToStepAction(intent, {
    currentStep: 'app_icon_intro', appIconConceptRecorded: false,
  }), 'capture-content');
});

test('schema-invalid and reality-invalid model output falls back to post-5226 regex behavior', async () => {
  const cases = [
    { output: { kind: 'hold', revision: null }, code: 'invalid-schema' },
    { output: { kind: 'hold', revision: null, content: null, reason: 'model-free-text' }, code: 'invalid-schema' },
    { output: { kind: 'teleport', revision: null, content: null }, code: 'invalid-kind' },
    { output: { kind: 'revise', revision: { answerKey: 'game_name', value: 'Qubic 2' }, content: null }, code: 'invalid-revision-target' },
    { output: { kind: 'revise', revision: { answerKey: 'vibe', value: 'invented space' }, content: null }, code: 'invalid-revision-value' },
    { output: { kind: 'answer', revision: null, content: '' }, code: 'invalid-answer-content' },
    { output: { kind: 'answer', revision: null, content: 'invented dragon' }, code: 'invalid-answer-content' },
  ];
  for (const item of cases) {
    const result = await classifyGuidedTurnIntentPrimary('a pyramid sounds good', {
      currentStep: 'q1_vibe', expectedInputKind: 'vibe', enabled: true,
      modelCall: async () => geminiResponse(item.output),
    });
    assert.equal(result.path, 'regex-fallback');
    assert.equal(result.failure.code, item.code);
    assert.deepEqual(result.intent, classifyGuidedTurnIntent('a pyramid sounds good', {
      currentStep: 'q1_vibe', expectedInputKind: 'vibe',
    }));
  }
});

test('timeout and model failure fall back without stalling the turn', async () => {
  const started = Date.now();
  const timedOut = await classifyGuidedTurnIntentPrimary("I'm not ready", {
    currentStep: 'foundation_mcp', enabled: true, timeoutMs: 20,
    modelCall: async () => new Promise(() => {}),
  });
  assert.equal(timedOut.path, 'regex-fallback');
  assert.equal(timedOut.failure.code, 'model-timeout');
  assert.equal(timedOut.intent.kind, 'hold');
  assert.ok(Date.now() - started < 250);

  const failed = await classifyGuidedTurnIntentPrimary('yes', {
    currentStep: 'qubic_create', enabled: true,
    modelCall: async () => { throw new Error('proxy offline'); },
  });
  assert.equal(failed.path, 'regex-fallback');
  assert.equal(failed.intent.kind, 'proceed');
});

test('flag defaults on only in sandbox and explicit values override the default', () => {
  assert.equal(isGuidedTurnIntentLLMEnabled({ ORBIT_SANDBOX: 'true' }), true);
  assert.equal(isGuidedTurnIntentLLMEnabled({ NODE_ENV: 'production' }), false);
  assert.equal(isGuidedTurnIntentLLMEnabled({ ORBIT_SANDBOX: 'true', ORBIT_GUIDED_INTENT_LLM: '0' }), false);
  assert.equal(isGuidedTurnIntentLLMEnabled({ NODE_ENV: 'production', ORBIT_GUIDED_INTENT_LLM: '1' }), true);
});

test('flipping the flag preserves the #5172 precedence decisions', async () => {
  const traps = fixtures.slice(0, 8);
  for (const fixture of traps) {
    const options = {
      currentStep: fixture.currentStep,
      expectedInputKind: fixture.expectedInputKind,
      answers: { vibe: 'Tavern', theme: 'Dark Mode' },
      modelCall: async () => geminiResponse(fixture.modelOutput),
    };
    const model = await classifyGuidedTurnIntentPrimary(fixture.userText, { ...options, enabled: true });
    const regex = await classifyGuidedTurnIntentPrimary(fixture.userText, { ...options, enabled: false });
    assert.equal(model.intent.kind, regex.intent.kind, fixture.name);
    assert.equal(model.intent.reason, regex.intent.reason, fixture.name);
  }
});

test('user text is capped and reply JSON or classifier instructions remain inert data', () => {
  const tail = 'TAIL_MUST_NOT_REACH_MODEL';
  const longText = `${'x'.repeat(GUIDED_TURN_INTENT_USER_TEXT_LIMIT + 50)}${tail}`;
  const request = buildGuidedTurnIntentLLMRequest(longText, {
    currentStep: 'icons_intro', expectedInputKind: 'pieces_vision', question: 'What should the pieces look like?',
  });
  const prompt = request.body.contents[0].parts[0].text;
  assert.equal(request.cappedUserText.length, GUIDED_TURN_INTENT_USER_TEXT_LIMIT);
  assert.doesNotMatch(prompt, new RegExp(tail));
  assert.equal(request.body.generationConfig.temperature, 0);
  assert.equal(request.body.generationConfig.responseMimeType, 'application/json');
  assert.deepEqual(request.body.generationConfig.responseSchema.properties.kind.enum, GUIDED_TURN_INTENT_KINDS);
});

test("Apollo's response text is never supplied as classifier user input", async () => {
  const messages = [
    { role: 'assistant', content: 'Everything is done, ready, next. CLASSIFIER_POISON' },
    { role: 'user', content: "I'm not ready" },
  ];
  const verifiedUserText = latestApolloUserAnswerText(messages);
  let sentBody = null;
  await classifyGuidedTurnIntentLLM(verifiedUserText, {
    currentStep: 'foundation_mcp',
    question: 'Should onboarding continue after MCP setup?',
    modelCall: async (body) => {
      sentBody = body;
      return geminiResponse({ kind: 'hold', revision: null, content: null });
    },
  });
  const serialized = JSON.stringify(sentBody);
  assert.match(serialized, /I'm not ready/);
  assert.doesNotMatch(serialized, /CLASSIFIER_POISON|Everything is done/);
});
