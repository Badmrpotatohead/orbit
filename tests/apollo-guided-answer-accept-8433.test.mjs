// #8433 — a detailed free-text answer is the answer. Short holds, "go back", and
// single keywords stay controls. The BEFORE column is the old unanchored
// classifier, kept only in this test so the production patterns stay anchored.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GUIDED_ANSWER_MISSING_DETAIL,
  GUIDED_ANSWER_SECOND_FOLLOWUP,
  classifyGuidedAnswerIntent,
  classifyGuidedTurnIntent,
  embeddedQuestionInAnswer,
  guidedQuestionTextForTurn,
  sameGuidedQuestionText,
} from '../src/apollo/onboarding-intent.js';
import { GUIDED_ONBOARDING_ANSWER_STEPS, buildGuidedOnboardingStepBlock } from '../src/apollo/onboarding-milestones.js';
import {
  normalizeApolloGuidedOnboardingState,
  normalizeChatSurfaceAnswer,
  normalizeGuidedAnswer,
  recordGuidedOnboardingAnswer,
} from '../src/apollo/onboarding-state.js';
import { classifyOnboardingAnswerInput } from '../src/apollo/onboarding-workflow-tools.js';

const TESTER = "I usually start in the terminal, watch the build, and when there's an error I paste the log back into chat so the agent can fix it. Can you walk me through how that should work here?";
const VIBE_PROMPT = GUIDED_ONBOARDING_ANSWER_STEPS[0].prompt;
const OBJECT_PROMPT = GUIDED_ONBOARDING_ANSWER_STEPS[1].prompt;

const OLD_CONTENT = [
  /\bmy\s+(?:vibe|theme|answer|world|object|hero)\s+(?:is|would be|should be|can be)\b/i,
  /\b(?:the\s+)?(?:vibe|theme|world|object|hero)\s*[:=-]\s*\S/i,
  /\b(?:golf|under the sea|underwater|ocean|sea|space station|rocket|dragon|skateboard|coffee cup)\b/i,
];
const OLD_BACK = [/\bgo back\b/i, /\bback up\b/i, /\bprevious question\b/i, /\bstart over\b/i, /\bask me the first question again\b/i, /\byou skipped\b/i, /\bwrong question\b/i];
const OLD_REPEAT = [/\bsay that again\b/i, /\brepeat\b/i, /\bask again\b/i, /\bwhat was the question\b/i];
const OLD_STUCK = [/\bi'?m stuck\b/i, /\bthis is broken\b/i, /\bnot working\b/i, /\berror\b/i, /\bwalk me through\b/i, /\bhelp\b/i];
const OLD_CLARIFY = [/^\?+$/i, /^what\s+do\s+you\s+mean\??$/i, /^what(?:'s| is)\s+a\s+vibe\??$/i];
const OLD_HOLD = [/\b(?:not\s+yet|wait|hold\s+on|don'?t\s+skip|do\s+not\s+skip)\b/i];
const OLD_DECLINE = [/^(?:no|nope|nah)\b/i];

function oldStringIntent(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return 'proceed';
  const hit = (patterns) => patterns.some((pattern) => pattern.test(value));
  if (hit(OLD_CONTENT)) return 'proceed';
  if (hit(OLD_BACK)) return 'back';
  if (hit(OLD_REPEAT)) return 'repeat';
  if (hit(OLD_STUCK)) return 'stuck';
  if (hit(OLD_CLARIFY)) return 'clarify';
  return 'proceed';
}

function oldTurnIntent(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  const stringIntent = oldStringIntent(value);
  if (OLD_HOLD.some((pattern) => pattern.test(value))) return `hold (${stringIntent})`;
  if (/\?\s*$/.test(value) || /^(?:what|why|how|where|when|who|can|could|would|will|is|are|do|does|tell\s+me|explain)\b/i.test(value)) {
    return `side_question (${stringIntent})`;
  }
  if (OLD_DECLINE.some((pattern) => pattern.test(value))) return `decline (${stringIntent})`;
  if (stringIntent !== 'proceed') return `${stringIntent} (not stored)`;
  return 'proceed / step-local-content';
}

function afterTurnIntent(text, expectedInputKind) {
  const intent = classifyGuidedTurnIntent(text, {
    currentStep: expectedInputKind === 'chat_surface' ? 'foundation_mcp' : expectedInputKind === 'object' ? 'q3_theme' : 'q1_vibe',
    answers: {},
    expectedInputKind,
  });
  return `${intent.kind} / ${intent.reason}`;
}

const ROWS = [
  { reply: TESTER, kind: 'vibe' },
  { reply: 'wait', kind: 'vibe' },
  { reply: 'hold on', kind: 'vibe' },
  { reply: 'not yet', kind: 'vibe' },
  { reply: 'go back', kind: 'vibe' },
  { reply: "I'm stuck", kind: 'vibe' },
  { reply: 'repeat', kind: 'vibe' },
  { reply: 'what do you mean?', kind: 'vibe' },
  { reply: 'golf', kind: 'vibe' },
  { reply: 'dragon', kind: 'object' },
  { reply: 'terminal', kind: 'chat_surface' },
  { reply: 'dark', kind: 'vibe' },
  { reply: 'back alley brawl', kind: 'vibe' },
  { reply: 'you skipped this but my vibe is under the sea', kind: 'vibe' },
  { reply: 'what worlds work here?', kind: 'vibe' },
  { reply: 'nope, more like a desert world', kind: 'vibe' },
  { reply: 'The build logs an error sometimes, but the world I want is a coral reef with a sea turtle.', kind: 'vibe' },
];

test('table: detailed replies are answers, short controls stay controls', () => {
  const lines = ['reply | before | after string | after turn'];
  for (const row of ROWS) {
    const before = oldTurnIntent(row.reply);
    const afterString = classifyGuidedAnswerIntent(row.reply);
    const afterTurn = afterTurnIntent(row.reply, row.kind);
    lines.push(`${JSON.stringify(row.reply)} | ${before} | ${afterString} | ${afterTurn}`);
    assert.ok(row.reply.length > 0);
  }
  console.log(lines.join('\n'));
  assert.ok(ROWS.length >= 12);

  const testerTurn = classifyGuidedTurnIntent(TESTER, {
    currentStep: 'q1_vibe', answers: {}, expectedInputKind: 'vibe',
  });
  assert.equal(testerTurn.kind, 'proceed');
  assert.equal(testerTurn.reason, 'step-local-content:vibe');
  assert.equal(classifyGuidedAnswerIntent(TESTER), 'proceed');
  assert.equal(oldStringIntent(TESTER), 'stuck');
  assert.match(embeddedQuestionInAnswer(TESTER), /walk me through/i);

  for (const hold of ['wait', 'hold on', 'not yet']) {
    assert.equal(classifyGuidedTurnIntent(hold, { expectedInputKind: 'vibe' }).kind, 'hold', hold);
  }
  assert.equal(classifyGuidedTurnIntent('go back', { expectedInputKind: 'vibe' }).reason, 'short-back');
  assert.equal(classifyGuidedAnswerIntent('golf'), 'proceed');
  assert.equal(classifyGuidedAnswerIntent('dragon'), 'proceed');
  assert.equal(classifyGuidedAnswerIntent('terminal'), 'proceed');
  assert.equal(classifyGuidedTurnIntent('what worlds work here?', { expectedInputKind: 'vibe' }).kind, 'side_question');
  assert.equal(classifyGuidedTurnIntent('nope, more like a desert world', { expectedInputKind: 'vibe' }).reason, 'step-local-content:vibe');
});

test('a mixed answer is stored without the question, and the question is handed to the next block', () => {
  const stored = normalizeGuidedAnswer(TESTER);
  assert.ok(stored);
  assert.doesNotMatch(stored, /\?/);
  assert.match(stored, /error/i);
  assert.match(stored, /terminal/i);

  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: {
        version: 2,
        currentStep: 'q1_vibe',
        answers: { vibe: null, object: null, chatSurface: null },
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  const recorded = recordGuidedOnboardingAnswer(cfg, { value: TESTER, answerIntent: 'proceed' });
  assert.equal(recorded.ok, true, recorded.reason);
  assert.equal(recorded.state.answers.vibe, stored);
  assert.doesNotMatch(recorded.state.answers.vibe, /\?/);

  const chatCfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: {
        version: 2,
        currentStep: 'foundation_mcp',
        answers: { vibe: 'Golf', object: 'a soaring eagle', chatSurface: null },
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(chatCfg);
  const chat = recordGuidedOnboardingAnswer(chatCfg, { value: TESTER, answerIntent: 'proceed' });
  assert.equal(chat.ok, true, chat.reason);
  assert.equal(chat.state.answers.chatSurface, 'terminal');
  assert.equal(normalizeChatSurfaceAnswer(TESTER), 'terminal');

  const question = embeddedQuestionInAnswer(TESTER);
  const nextBlock = buildGuidedOnboardingStepBlock({
    sessionAnswers: { q1_vibe_chosen: stored },
    pendingUserQuestion: question,
  });
  assert.match(nextBlock, /walk me through/i);
  assert.match(nextBlock, /Do not repeat a question you already asked/);
  assert.equal(classifyOnboardingAnswerInput(TESTER).kind, 'answer');
  assert.equal(classifyOnboardingAnswerInput('can it keep score?').kind, 'side_question');
});

test('the same question text is never instructed twice in a row', () => {
  const first = guidedQuestionTextForTurn({
    canonicalQuestion: VIBE_PROMPT,
    lastEmittedQuestionText: '',
    missingDetail: GUIDED_ANSWER_MISSING_DETAIL.vibe,
    expectedInputKind: 'vibe',
  });
  const second = guidedQuestionTextForTurn({
    canonicalQuestion: VIBE_PROMPT,
    lastEmittedQuestionText: first,
    missingDetail: GUIDED_ANSWER_MISSING_DETAIL.vibe,
    expectedInputKind: 'vibe',
  });
  const third = guidedQuestionTextForTurn({
    canonicalQuestion: VIBE_PROMPT,
    lastEmittedQuestionText: second,
    missingDetail: GUIDED_ANSWER_MISSING_DETAIL.vibe,
    expectedInputKind: 'vibe',
  });
  assert.equal(first, VIBE_PROMPT);
  assert.equal(sameGuidedQuestionText(first, second), false);
  assert.equal(second.includes(VIBE_PROMPT), false);
  assert.match(second, /still need the kind of world/i);
  assert.equal(sameGuidedQuestionText(second, third), false);
  assert.equal(third, GUIDED_ANSWER_SECOND_FOLLOWUP);

  const chatFirst = 'Where do you usually chat with your AI — claude.ai, a terminal like Claude Code, or right here with me?';
  const chatSecond = guidedQuestionTextForTurn({
    canonicalQuestion: chatFirst,
    lastEmittedQuestionText: chatFirst,
    missingDetail: GUIDED_ANSWER_MISSING_DETAIL.chat_surface,
    expectedInputKind: 'chat_surface',
  });
  assert.equal(chatSecond.includes(chatFirst), false);
  assert.match(chatSecond, /still need where you usually chat/i);

  const repeatBlock = buildGuidedOnboardingStepBlock({
    lastEmittedQuestionText: VIBE_PROMPT,
    cfg: { settings: { apolloGuidedOnboarding: { currentStep: 'q1_vibe', lastEmittedQuestionText: VIBE_PROMPT } } },
  });
  assert.equal(repeatBlock.includes(VIBE_PROMPT), false);
  assert.match(repeatBlock, /still need the kind of world/i);
  assert.match(repeatBlock, /Do not quote it/);

  const objectRepeat = buildGuidedOnboardingStepBlock({
    sessionAnswers: { q1_vibe_chosen: 'golf' },
    lastEmittedQuestionText: OBJECT_PROMPT,
  });
  assert.equal(objectRepeat.includes(OBJECT_PROMPT), false);
  assert.match(objectRepeat, /still need the one object/i);
});
