import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGuidedOnboardingStepBlock,
} from '../src/apollo/onboarding-milestones.js';
import {
  buildProgressPayloadFromGuidedState,
  getGuidedSessionAnswers,
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
  advanceGuidedPlayBeatOnUserReply,
} from '../src/apollo/onboarding-state.js';
import {
  buildApolloFreshStartResetTraceReport,
  captureLiveApolloOnboardingAdvance,
  captureLiveApolloOnboardingProgressBroadcast,
  captureLiveApolloOnboardingPrompt,
  captureLiveApolloOnboardingRecording,
  createLiveApolloOnboardingTurnTrace,
  finalizeLiveApolloOnboardingTurnTrace,
  scanForbiddenOnboardingTerms,
  updateLiveApolloOnboardingSseTrace,
} from '../src/apollo/onboarding-live-trace.js';

function config() {
  return {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
}

function moveToQ1(cfg) {
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
}

function simulateLiveEquivalentQ1ToQ2Trace() {
  const cfg = config();
  moveToQ1(cfg);

  const trace = createLiveApolloOnboardingTurnTrace({
    conversationId: 'trace-q1-q2',
    incomingUserText: 'candyland',
    project: 'orbit',
    requestBody: {
      _apollo: true,
      systemOverride: 'stale client prompt from before the live wrapper refresh',
      authorization: 'Bearer should-not-be-copied',
      env: { API_KEY: 'should-not-be-copied' },
    },
    env: { ORBIT_APOLLO_TRACE_ONBOARDING: '1' },
    now: new Date('2026-06-29T00:00:00.000Z'),
  });
  trace.suppressConsoleLog = true;

  const guidedStateBefore = JSON.parse(JSON.stringify(cfg.settings.apolloGuidedOnboarding));
  const progressBefore = buildProgressPayloadFromGuidedState(guidedStateBefore, cfg.settings.onboardingMilestones);
  const recordAnswerResult = recordGuidedOnboardingAnswer(cfg, {
    value: 'candyland',
    source: 'user:trace-test',
  });
  cfg.settings.onboardingMilestones[recordAnswerResult.step.milestone] = true;
  cfg.settings.apolloOnboardingAnswers = {
    [recordAnswerResult.step.milestone]: cfg.settings.apolloGuidedOnboarding.answers[recordAnswerResult.step.answerKey],
  };
  const progressAfter = buildProgressPayloadFromGuidedState(
    cfg.settings.apolloGuidedOnboarding,
    cfg.settings.onboardingMilestones,
  );

  captureLiveApolloOnboardingRecording(trace, {
    onboardingFlags: {
      active: true,
      planner: 'apollo',
      apolloAsPlanner: true,
      completedOnboarding: false,
      path: 'guided',
      powerPath: false,
    },
    guidedStateBefore,
    progressBefore,
    attempted: true,
    recordAnswerResult,
    guidedStateAfter: cfg.settings.apolloGuidedOnboarding,
    progressAfter,
    currentStepAfterRecording: cfg.settings.apolloGuidedOnboarding.currentStep,
  });

  const stepBlock = buildGuidedOnboardingStepBlock({
    sessionAnswers: getGuidedSessionAnswers(cfg.settings.apolloGuidedOnboarding),
  });
  const systemPrompt = [
    'You are Apollo, the AI assistant built into Orbit by Sivants LLC.',
    stepBlock,
  ].join('\n');
  captureLiveApolloOnboardingPrompt(trace, {
    stepBlock,
    systemPrompt,
    context: {
      model: 'gemini-3.1-flash-lite',
      modelSource: 'sivants_models',
      onboarding: true,
      guidedQuestionRail: true,
    },
  });
  captureLiveApolloOnboardingProgressBroadcast(trace, progressAfter);
  updateLiveApolloOnboardingSseTrace(trace, { type: 'chunk', text: 'Candyland is locked.' });
  updateLiveApolloOnboardingSseTrace(trace, { type: 'chunk', text: 'What one object should move through your world?' });
  updateLiveApolloOnboardingSseTrace(trace, { type: 'done' });
  finalizeLiveApolloOnboardingTurnTrace(trace, {
    assistantText: 'Candyland is locked. What one object should move through your world?',
  });

  return { cfg, trace, stepBlock, progressAfter };
}

test('trace captures live-equivalent Q1 to Q2 fields', () => {
  const { trace } = simulateLiveEquivalentQ1ToQ2Trace();

  assert.equal(trace.traceName, 'LIVE_APOLLO_ONBOARDING_TURN_TRACE');
  assert.equal(trace.conversationId, 'trace-q1-q2');
  assert.equal(trace.incomingVisibleUserText, 'candyland');
  assert.ok(trace.guidedStateBefore);
  assert.ok(trace.guidedStateAfter);
  assert.ok(trace.progressBefore);
  assert.ok(trace.progressAfter);
  assert.equal(trace.answerRecordingAttempted, true);
  assert.equal(trace.recordAnswerResult.ok, true);
  assert.equal(trace.recordAnswerResult.step.answerKey, 'vibe');
  assert.match(trace.onboardingStepBlock, /What one object should move through your world/);
  assert.match(trace.systemPromptHash, /^[a-f0-9]{16}$/);
  assert.match(trace.systemPromptOnboardingSnippet, /Guided rail Q2 of 2/);
  assert.equal(trace.progressArtifactPayload.completed, 3);
});

test('Q1 trace proves answers.vibe, q3_theme, and no scoring terms', () => {
  const { trace, stepBlock } = simulateLiveEquivalentQ1ToQ2Trace();

  // #4968 — record-time normalization title-cases the persisted answer.
  assert.equal(trace.guidedStateAfter.answers.vibe, 'Candyland');
  assert.equal(trace.currentStepAfterRecording, 'q3_theme');
  assert.equal(trace.progressAfter.completed >= 1, true);
  assert.match(stepBlock, /What one object should move through your world/);
  assert.doesNotMatch(stepBlock, /\bscore\b|\bscoring\b|\bpoints\b|\btally\b|\bdifficulty\b/i);
  assert.equal(scanForbiddenOnboardingTerms(stepBlock).matches.includes('score'), false);
  assert.equal(trace.forbiddenTermScan.matches.includes('score'), false);
});

test('play-return trace records phase advancement without pretending an answer was recorded', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'qubic_play_vanilla';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe'];
  const before = structuredClone(cfg.settings.apolloGuidedOnboarding);
  const progressBefore = buildProgressPayloadFromGuidedState(before, cfg.settings.onboardingMilestones);
  const trace = createLiveApolloOnboardingTurnTrace({
    conversationId: 'trace-play-return',
    incomingUserText: 'love it',
    project: 'orbit',
    requestBody: { _apollo: true },
    env: { ORBIT_APOLLO_TRACE_ONBOARDING: '1' },
  });
  trace.suppressConsoleLog = true;
  const advanceResult = advanceGuidedPlayBeatOnUserReply(cfg, {
    latestUserText: 'love it',
    turnIntent: { kind: 'off_topic', revision: null, reason: 'ambiguous-or-off-topic' },
  });
  const progressAfter = buildProgressPayloadFromGuidedState(
    cfg.settings.apolloGuidedOnboarding,
    cfg.settings.onboardingMilestones,
  );
  captureLiveApolloOnboardingAdvance(trace, {
    guidedStateBefore: before,
    progressBefore,
    attempted: true,
    advanceResult,
    guidedStateAfter: cfg.settings.apolloGuidedOnboarding,
    progressAfter,
  });
  finalizeLiveApolloOnboardingTurnTrace(trace, { assistantText: 'What kind of world should Qubic have?' });

  assert.equal(trace.answerRecordingAttempted, false);
  assert.equal(trace.guidedAdvanceAttempted, true);
  assert.equal(trace.guidedAdvanceResult.advanced, true);
  assert.equal(trace.guidedStateAfter.currentStep, 'q1_vibe');
  assert.equal(trace.guidedStateAfter.vanillaPlayReturned, true);
  assert.equal(trace.rootCauseBucket, 'No failure reproduced');
});

test('play-return trace still catches a model naming a forbidden future step', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'qubic_play_vanilla';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe'];
  const before = structuredClone(cfg.settings.apolloGuidedOnboarding);
  const trace = createLiveApolloOnboardingTurnTrace({
    conversationId: 'trace-fake-fork',
    incomingUserText: 'love it',
    project: 'orbit',
    requestBody: { _apollo: true },
    env: { ORBIT_APOLLO_TRACE_ONBOARDING: '1' },
  });
  trace.suppressConsoleLog = true;
  const advanceResult = advanceGuidedPlayBeatOnUserReply(cfg, {
    latestUserText: 'love it',
    turnIntent: { kind: 'off_topic', revision: null, reason: 'ambiguous-or-off-topic' },
  });
  captureLiveApolloOnboardingAdvance(trace, {
    guidedStateBefore: before,
    progressBefore: buildProgressPayloadFromGuidedState(before, cfg.settings.onboardingMilestones),
    attempted: true,
    advanceResult,
    guidedStateAfter: cfg.settings.apolloGuidedOnboarding,
    progressAfter: buildProgressPayloadFromGuidedState(cfg.settings.apolloGuidedOnboarding, cfg.settings.onboardingMilestones),
  });
  trace.onboardingStepBlock = '# Onboarding Step - Guided rail Q1\nWhat kind of world should Qubic become?';
  finalizeLiveApolloOnboardingTurnTrace(trace, {
    assistantText: 'Ready to customize the vibe, or would you rather pick your game pieces first?',
  });
  assert.equal(trace.rootCauseBucket, 'D. Model compliance failure');
});

test('progress payload is consistent with server progress and checklist IDs', () => {
  const { trace } = simulateLiveEquivalentQ1ToQ2Trace();
  const serverIds = trace.progressAfter.steps.map(step => step.id);
  const payloadIds = trace.progressArtifactPayload.steps.map(step => step.id);

  assert.equal(trace.progressAfter.completed, 3);
  assert.equal(trace.progressArtifactPayload.completed, 3);
  assert.deepEqual(payloadIds, serverIds);
  assert.equal(trace.progressAfter.steps.find(step => step.id === 'q1_vibe_chosen').complete, true);
  assert.equal(trace.progressArtifactPayload.steps.find(step => step.id === 'q1_vibe_chosen').complete, true);
});

test('trace is disabled by default and does not copy auth or env data', () => {
  const disabled = createLiveApolloOnboardingTurnTrace({
    conversationId: 'disabled',
    incomingUserText: 'sword and shield',
    requestBody: { _apollo: true },
    env: {},
  });
  assert.equal(disabled, null);

  const { trace } = simulateLiveEquivalentQ1ToQ2Trace();
  const serialized = JSON.stringify(trace);
  assert.doesNotMatch(serialized, /Bearer should-not-be-copied/);
  assert.doesNotMatch(serialized, /API_KEY/);
  assert.doesNotMatch(serialized, /should-not-be-copied/);
});

test('fresh-start reset report distinguishes inspectable and renderer-only state', () => {
  const report = buildApolloFreshStartResetTraceReport({
    beforeConfig: {
      settings: {
        apolloGuidedOnboarding: { currentStep: 'q3_theme' },
        onboardingMilestones: { q1_vibe_chosen: true },
        apolloOnboardingAnswers: { q1_vibe_chosen: 'candyland' },
      },
    },
    afterConfig: { settings: {} },
    serverConversationCountBefore: 2,
    serverConversationCountAfter: 2,
  });

  assert.equal(report.settings.apolloGuidedOnboarding, true);
  assert.equal(report.settings.onboardingMilestones, true);
  assert.equal(report.settings.apolloOnboardingAnswers, true);
  assert.equal(report.apolloServerConversations.inspectable, true);
  assert.equal(report.apolloServerConversations.cleared, false);
  assert.equal(report.orbitApolloHistoryLocalStorage.inspectable, false);
  assert.equal(report.clientOnboardingState.inspectable, false);
});
