import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  classifyGuidedAnswerIntent,
  classifyGuidedTurnIntent,
  mapGuidedTurnIntentToStepAction,
} from '../src/apollo/onboarding-intent.js';
import {
  advanceGuidedPlayBeatOnUserReply,
  normalizeApolloGuidedOnboardingState,
  normalizeGuidedAnswer,
  reviseGuidedOnboardingAnswer,
} from '../src/apollo/onboarding-state.js';
import { buildGuidedOnboardingStepBlock } from '../src/apollo/onboarding-milestones.js';
import { latestApolloUserAnswerText } from '../src/apollo/guided-answer-input.js';

const ANSWERS = { vibe: 'Tavern', object: 'Flying Dragon' };

function config(currentStep = 'icons_intro') {
  return {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloOnboardingAnswers: {
        q1_vibe_chosen: 'Tavern',
        q3_theme_chosen: 'Flying Dragon',
      },
      apolloGuidedOnboarding: {
        version: 2,
        currentStep,
        allowedNextSteps: ['sentinel-next'],
        answers: { vibe: 'Tavern', object: 'Flying Dragon', marks: null, icon: null },
        progress: { q1_vibe_chosen: true, q3_theme_chosen: true },
        buildPromptPrepared: false,
        buildPromptQueued: false,
        buildPrompt: { status: 'idle', prepared: false, queued: false },
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
}

function classify(text, overrides = {}) {
  return classifyGuidedTurnIntent(text, {
    currentStep: 'icons_embed',
    answers: ANSWERS,
    expectedInputKind: null,
    ...overrides,
  });
}

test('guided turn classifier trap table freezes structured precedence and revision values', () => {
  const cases = [
    {
      text: 'yes, but change the world first',
      kind: 'revise', answerKey: 'vibe', raw: null, normalized: null,
      reason: 'revision-value-missing',
    },
    {
      text: 'can we change it to space?',
      kind: 'revise', answerKey: 'vibe', raw: 'space', normalized: 'Space',
      reason: 'explicit-supported-revision',
    },
    {
      text: "I'm not ready",
      kind: 'hold', answerKey: null, raw: null, normalized: null,
      reason: 'negated-hold',
    },
    {
      text: 'not done yet',
      kind: 'hold', answerKey: null, raw: null, normalized: null,
      reason: 'negated-hold',
    },
    {
      text: "don't skip",
      kind: 'hold', answerKey: null, raw: null, normalized: null,
      reason: 'negated-hold',
    },
    {
      text: 'no, leave them alone',
      kind: 'decline', answerKey: null, raw: null, normalized: null,
      reason: 'explicit-decline',
    },
    {
      text: 'not yet',
      kind: 'hold', answerKey: null, raw: null, normalized: null,
      reason: 'negated-hold',
    },
    {
      text: "I don't have a project",
      kind: 'needs_new_project', answerKey: null, raw: null, normalized: null,
      reason: 'foundation-no-project', currentStep: 'foundation_import',
    },
  ];

  for (const item of cases) {
    const result = classify(item.text, { currentStep: item.currentStep || 'icons_embed' });
    assert.deepEqual(Object.keys(result).sort(), ['kind', 'reason', 'revision']);
    assert.equal(result.kind, item.kind, item.text);
    assert.equal(result.reason, item.reason, item.text);
    assert.equal(result.revision?.answerKey || null, item.answerKey, item.text);
    assert.equal(result.revision?.value ?? null, item.raw, item.text);
    const normalized = result.revision?.value ? normalizeGuidedAnswer(result.revision.value) : null;
    assert.equal(normalized, item.normalized, item.text);
  }
});

test('canonical post-answer revision targets vibe, preserves the moving object, and normalizes persisted value', () => {
  const intent = classify('wait, I changed my mind, make it space themed', {
    currentStep: 'icons_intro',
  });
  assert.deepEqual(intent, {
    kind: 'revise',
    revision: { answerKey: 'vibe', value: 'space' },
    reason: 'explicit-supported-revision',
  });

  const cfg = config('icons_intro');
  const currentStep = cfg.settings.apolloGuidedOnboarding.currentStep;
  const allowedNextSteps = structuredClone(cfg.settings.apolloGuidedOnboarding.allowedNextSteps);
  const result = reviseGuidedOnboardingAnswer(cfg, {
    ...intent.revision,
    source: 'user-revise:canonical-conversation',
  });

  assert.equal(result.ok, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.vibe, 'Space');
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.object, 'Flying Dragon');
  assert.equal(cfg.settings.apolloOnboardingAnswers.q1_vibe_chosen, 'Space');
  assert.equal(cfg.settings.apolloOnboardingAnswers.q3_theme_chosen, 'Flying Dragon');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, currentStep);
  assert.deepEqual(cfg.settings.apolloGuidedOnboarding.allowedNextSteps, allowedNextSteps);
  assert.equal(cfg.settings.apolloGuidedOnboarding.customElements, undefined);
  assert.equal(cfg.settings.apolloGuidedOnboarding.piecesVision, undefined);
  assert.equal(cfg.settings.apolloGuidedOnboarding.appIconVision, undefined);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPromptPrepared, false);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPromptQueued, false);
});

test('moving-object revisions persist the normalized replacement', () => {
  const cfg = config('icons_intro');
  const intent = classify('switch the moving object to a racing comet');
  assert.deepEqual(intent.revision, { answerKey: 'object', value: 'a racing comet' });
  const result = reviseGuidedOnboardingAnswer(cfg, {
    ...intent.revision,
    source: 'user-revise:object-conversation',
  });
  assert.equal(result.ok, true);
  assert.equal(result.revision.to, 'A Racing Comet');
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.object, 'A Racing Comet');
  assert.equal(cfg.settings.apolloOnboardingAnswers.q3_theme_chosen, 'A Racing Comet');
});

test('unsupported game-name revisions hold and never alias into vibe or theme', () => {
  for (const text of ['call it Blasteroids', 'rename the game to Blasteroids']) {
    assert.deepEqual(classify(text), {
      kind: 'hold',
      revision: null,
      reason: 'unsupported-revision-target',
    });
  }
});

test('content collection accepts substantive local answers while advancement defaults conservatively', () => {
  assert.deepEqual(classify('how about space?', {
      currentStep: 'q1_vibe', answers: { vibe: null, object: null }, expectedInputKind: 'vibe',
  }), {
    kind: 'proceed', revision: null, reason: 'step-local-content:vibe',
  });
  assert.deepEqual(classify('a racing comet', {
    currentStep: 'q3_theme', answers: { vibe: 'Space', object: null }, expectedInputKind: 'object',
  }), {
    kind: 'proceed', revision: null, reason: 'step-local-content:object',
  });
  assert.equal(classify('banana', { currentStep: 'build_prompt_approval' }).kind, 'off_topic');
  assert.equal(classify('what happens next?', { currentStep: 'build_prompt_approval' }).kind, 'side_question');
  assert.equal(classify('yes', { currentStep: 'build_prompt_approval' }).kind, 'proceed');
});

test('capture-content steps preserve substantive answers that include incidental affirmations', () => {
  const cases = [
    {
      text: 'a space world sounds great', currentStep: 'q1_vibe', expectedInputKind: 'vibe',
      answers: { vibe: null, object: null },
    },
    {
      text: 'a racing comet sounds good', currentStep: 'q3_theme', expectedInputKind: 'object',
      answers: { vibe: 'Space', object: null },
    },
    {
      text: 'a dragon works for me', currentStep: 'icons_intro', expectedInputKind: 'pieces_vision',
      actionOptions: { currentStep: 'icons_intro', piecesVisionRecorded: false },
    },
    {
      text: 'a floating eye got it', currentStep: 'app_icon_intro', expectedInputKind: 'app_icon_vision',
      actionOptions: { currentStep: 'app_icon_intro', appIconConceptRecorded: false },
    },
    {
      text: 'a pyramid again sounds good', currentStep: 'app_icon_intro', expectedInputKind: 'app_icon_vision',
      actionOptions: { currentStep: 'app_icon_intro', appIconConceptRecorded: false },
    },
  ];

  for (const item of cases) {
    const intent = classify(item.text, item);
    assert.deepEqual(intent, {
      kind: 'proceed', revision: null, reason: `step-local-content:${item.expectedInputKind}`,
    }, item.text);
    if (item.actionOptions) {
      assert.equal(mapGuidedTurnIntentToStepAction(intent, item.actionOptions), 'capture-content', item.text);
    }
  }
});

test('capture-content precedence keeps bare affirmations and explicit revisions distinct', () => {
  for (const text of ['sounds good', 'yep', 'works for me']) {
    assert.deepEqual(classify(text, {
      currentStep: 'app_icon_intro', expectedInputKind: 'app_icon_vision',
    }), {
      kind: 'proceed', revision: null, reason: 'explicit-proceed',
    }, text);
  }

  assert.deepEqual(classify('change it to a ship', {
    currentStep: 'app_icon_intro', expectedInputKind: 'app_icon_vision',
  }), {
    kind: 'revise',
    revision: { answerKey: 'vibe', value: 'ship' },
    reason: 'explicit-supported-revision',
  });
});

test('legacy answer-intent classifier keeps its exact string contract', () => {
  assert.equal(classifyGuidedAnswerIntent('golf'), 'proceed');
  assert.equal(classifyGuidedAnswerIntent('go back'), 'back');
  assert.equal(classifyGuidedAnswerIntent('repeat'), 'repeat');
  assert.equal(classifyGuidedAnswerIntent("I'm stuck"), 'stuck');
  assert.equal(classifyGuidedAnswerIntent('what do you mean?'), 'clarify');
});

test('revision transaction invalidates prepared evidence but keeps the current rail pointer', () => {
  const cfg = config('build_prompt_approval');
  Object.assign(cfg.settings.apolloGuidedOnboarding, {
    buildPromptPrepared: true,
    buildPrompt: {
      status: 'ready_for_approval', prepared: true, queued: false,
      approvalId: 'approval-1', approvalCard: { title: 'stale' },
      draftTitle: 'Build Tavern', draftBody: 'old prompt', vibe: 'tavern', mode: 'dark',
    },
  });
  const beforeStep = cfg.settings.apolloGuidedOnboarding.currentStep;
  const result = reviseGuidedOnboardingAnswer(cfg, {
    answerKey: 'vibe', value: 'space', source: 'user-revise:prepared-conversation',
  });

  assert.equal(result.ok, true);
  assert.equal(result.buildStage, 'prepared-not-queued');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, beforeStep);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPromptPrepared, false);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.status, 'idle');
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.prepared, false);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.approvalCard, null);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.draftBody, null);
  assert.equal(cfg.settings.apolloGuidedOnboarding.revisionRequiresRebuild, undefined);
});

test('post-queue revision records mismatch without clearing truthful queue/build evidence', () => {
  const cfg = config('qubic_play_themed');
  Object.assign(cfg.settings.apolloGuidedOnboarding, {
    buildPromptPrepared: true,
    buildPromptQueued: true,
    buildPrompt: {
      status: 'built', prepared: true, queued: true, built: true,
      promptId: 42, vibe: 'tavern', mode: 'dark',
    },
  });
  const result = reviseGuidedOnboardingAnswer(cfg, {
    answerKey: 'vibe', value: 'space', source: 'user-revise:built-conversation',
  });

  assert.equal(result.ok, true);
  assert.equal(result.buildInputMismatch, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_play_themed');
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPromptQueued, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.status, 'built');
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.promptId, 42);
  assert.equal(cfg.settings.apolloGuidedOnboarding.buildPrompt.built, true);
  assert.deepEqual(cfg.settings.apolloGuidedOnboarding.revisionRequiresRebuild, {
    reason: 'buildInputMismatch',
    buildInputMismatch: true,
    answerKey: 'vibe',
    from: 'Tavern',
    to: 'Space',
    source: 'user-revise:built-conversation',
    at: result.revision.at,
  });
});

test('revision transaction requires an existing answer and stores no raw conversation text', () => {
  const cfg = config('q1_vibe');
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.answers.vibe = null;
  cfg.settings.apolloOnboardingAnswers.q1_vibe_chosen = undefined;
  const result = reviseGuidedOnboardingAnswer(cfg, {
    answerKey: 'vibe', value: 'space', source: 'user-revise:bounded-id',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing-existing-answer');
  assert.equal(cfg.settings.apolloGuidedOnboarding.lastAnswerRevision, undefined);
});

test('revision briefing is ephemeral, plain-language, and distinguishes build mismatch', () => {
  const preCfg = config('icons_intro');
  const pre = reviseGuidedOnboardingAnswer(preCfg, {
    answerKey: 'vibe', value: 'space', source: 'user-revise:pre',
  });
  const preBlock = buildGuidedOnboardingStepBlock({
    cfg: preCfg, currentStep: 'icons_intro', revision: pre,
  });
  assert.match(preBlock, /# REVISION - this turn only/);
  assert.match(preBlock, /Got it — I changed the world from Tavern to Space/);
  assert.match(preBlock, /stay right here and use Space going forward/i);

  const postCfg = config('icons_intro');
  Object.assign(postCfg.settings.apolloGuidedOnboarding, {
    buildPromptQueued: true,
    buildPrompt: { status: 'queued', prepared: true, queued: true, promptId: 9 },
  });
  const post = reviseGuidedOnboardingAnswer(postCfg, {
    answerKey: 'vibe', value: 'space', source: 'user-revise:post',
  });
  const postBlock = buildGuidedOnboardingStepBlock({
    cfg: postCfg, currentStep: 'icons_intro', revision: post,
  });
  assert.match(postBlock, /The build already in Pipeline still uses Tavern/);
  assert.match(postBlock, /not starting another build automatically/);

  const nextTurnBlock = buildGuidedOnboardingStepBlock({ cfg: preCfg, currentStep: 'icons_intro' });
  assert.doesNotMatch(nextTurnBlock, /# REVISION - this turn only/);
});

test('per-seam mapping covers proceed, negation, question, revision, decline, and off-topic', () => {
  const intents = {
    proceed: { kind: 'proceed', revision: null, reason: 'explicit-proceed' },
    content: { kind: 'proceed', revision: null, reason: 'step-local-content:pieces_vision' },
    hold: { kind: 'hold', revision: null, reason: 'negated-hold' },
    question: { kind: 'side_question', revision: null, reason: 'side-question' },
    revision: { kind: 'revise', revision: { answerKey: 'vibe', value: 'space' }, reason: 'explicit-supported-revision' },
    decline: { kind: 'decline', revision: null, reason: 'explicit-decline' },
    offTopic: { kind: 'off_topic', revision: null, reason: 'ambiguous-or-off-topic' },
  };

  for (const step of ['qubic_play_vanilla', 'qubic_play_themed']) {
    assert.equal(mapGuidedTurnIntentToStepAction(intents.proceed, { currentStep: step }), 'advance');
    for (const intent of [intents.hold, intents.question, intents.revision, intents.offTopic]) {
      assert.equal(mapGuidedTurnIntentToStepAction(intent, { currentStep: step }), 'hold', step);
    }
  }

  assert.equal(mapGuidedTurnIntentToStepAction(intents.content, {
    currentStep: 'icons_intro', piecesVisionRecorded: false,
  }), 'capture-content');
  for (const intent of [intents.hold, intents.question, intents.revision, intents.offTopic]) {
    assert.equal(mapGuidedTurnIntentToStepAction(intent, {
      currentStep: 'icons_intro', piecesVisionRecorded: false,
    }), 'hold');
  }
  assert.equal(mapGuidedTurnIntentToStepAction(intents.proceed, {
    currentStep: 'icons_intro', piecesVisionRecorded: true, piecesPrefilled: false,
  }), 'advance');
  assert.equal(mapGuidedTurnIntentToStepAction(intents.content, {
    currentStep: 'app_icon_intro', appIconConceptRecorded: false,
  }), 'capture-content');

  assert.equal(mapGuidedTurnIntentToStepAction(intents.proceed, {
    currentStep: 'icons_embed', worldsOfferPending: true,
  }), 'advance');
  assert.equal(mapGuidedTurnIntentToStepAction(intents.decline, {
    currentStep: 'icons_embed', worldsOfferPending: true,
  }), 'decline');
  for (const intent of [intents.hold, intents.question, intents.revision, intents.offTopic]) {
    assert.equal(mapGuidedTurnIntentToStepAction(intent, {
      currentStep: 'icons_embed', worldsOfferPending: true,
    }), 'hold');
  }

  for (const step of ['foundation_agent', 'foundation_mcp', 'foundation_import', 'foundation_orbit_doc']) {
    assert.equal(mapGuidedTurnIntentToStepAction(intents.proceed, { currentStep: step }), 'advance');
    for (const intent of [intents.hold, intents.question, intents.revision, intents.offTopic, intents.decline]) {
      assert.equal(mapGuidedTurnIntentToStepAction(intent, { currentStep: step }), 'hold', step);
    }
  }
  assert.equal(mapGuidedTurnIntentToStepAction({
    kind: 'needs_new_project', revision: null, reason: 'foundation-no-project',
  }, { currentStep: 'foundation_import' }), 'needs-new-project');
});

test('plain reaction advances the vanilla play beat and records the play return', () => {
  const cfg = config('qubic_play_vanilla');
  cfg.settings.apolloGuidedOnboarding.answers = { vibe: null, object: null, marks: null, icon: null };
  const turnIntent = classify('love it', {
    currentStep: 'qubic_play_vanilla',
    answers: cfg.settings.apolloGuidedOnboarding.answers,
  });
  assert.equal(turnIntent.kind, 'off_topic');

  const result = advanceGuidedPlayBeatOnUserReply(cfg, {
    latestUserText: 'love it',
    turnIntent,
  });

  assert.equal(result.ok, true);
  assert.equal(result.advanced, true);
  assert.equal(result.step, 'q1_vibe');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q1_vibe');
  assert.equal(cfg.settings.apolloGuidedOnboarding.vanillaPlayReturned, true);
});

test('play beats hold only empty replies and pure side questions', () => {
  for (const currentStep of ['qubic_play_vanilla', 'qubic_play_themed']) {
    const emptyCfg = config(currentStep);
    const empty = advanceGuidedPlayBeatOnUserReply(emptyCfg, { latestUserText: '   ' });
    assert.equal(empty.advanced, false, currentStep);
    assert.equal(empty.reason, 'empty-user-reply', currentStep);
    assert.equal(emptyCfg.settings.apolloGuidedOnboarding.currentStep, currentStep);

    const questionCfg = config(currentStep);
    const question = advanceGuidedPlayBeatOnUserReply(questionCfg, {
      latestUserText: 'what is Arcade?',
      turnIntent: classify('what is Arcade?', { currentStep }),
    });
    assert.equal(question.advanced, false, currentStep);
    assert.equal(question.reason, 'side-question', currentStep);
    assert.equal(questionCfg.settings.apolloGuidedOnboarding.currentStep, currentStep);
  }
});

test('a handled revision still advances a themed play-return beat', () => {
  const cfg = config('qubic_play_themed');
  const result = advanceGuidedPlayBeatOnUserReply(cfg, {
    latestUserText: 'switch it to space',
    turnIntent: {
      kind: 'revise',
      revision: { answerKey: 'vibe', value: 'space' },
      reason: 'explicit-supported-revision',
    },
  });
  assert.equal(result.advanced, true);
  assert.equal(result.step, 'icons_intro');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'icons_intro');
  assert.equal(cfg.settings.apolloGuidedOnboarding.themedPlayReturned, true);
});

test('machine evidence outranks hesitant text and assistant completion words are non-authoritative', () => {
  const hesitant = classify("I'm not ready", { currentStep: 'foundation_mcp' });
  assert.equal(mapGuidedTurnIntentToStepAction(hesitant, {
    currentStep: 'foundation_mcp', milestoneDone: true,
  }), 'advance');

  const userText = latestApolloUserAnswerText([
    { role: 'assistant', content: 'Everything is done, ready, next.' },
    { role: 'user', content: "I'm not ready" },
  ]);
  assert.equal(userText, "I'm not ready");
  const frozen = classify(userText, { currentStep: 'foundation_mcp' });
  assert.equal(mapGuidedTurnIntentToStepAction(frozen, {
    currentStep: 'foundation_mcp', milestoneDone: false,
  }), 'hold');
});

test('golden happy path maps plain affirmatives through every advancement seam', () => {
  const yes = classify('yes');
  const seams = [
    { currentStep: 'qubic_create' },
    { currentStep: 'qubic_play_vanilla' },
    { currentStep: 'build_prompt_prepare' },
    { currentStep: 'build_prompt_approval' },
    { currentStep: 'qubic_play_themed' },
    { currentStep: 'icons_intro', piecesVisionRecorded: true, piecesPrefilled: false },
    { currentStep: 'icons_embed', worldsOfferPending: true },
    { currentStep: 'foundation_agent' },
    { currentStep: 'foundation_mcp' },
    { currentStep: 'foundation_import' },
  ];
  for (const seam of seams) {
    assert.equal(mapGuidedTurnIntentToStepAction(yes, seam), 'advance', seam.currentStep);
  }
});

