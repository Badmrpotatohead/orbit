import { createHash } from 'node:crypto';

import {
  GUIDED_ONBOARDING_ANSWER_STEPS,
  ONBOARDING_PROGRESS_STEPS,
} from './onboarding-milestones.js';

export const LIVE_APOLLO_ONBOARDING_TURN_TRACE = 'LIVE_APOLLO_ONBOARDING_TURN_TRACE';

const FORBIDDEN_STEP_TERMS = [
  'score',
  'scoring',
  'points',
  'tally',
  'rules',
  'difficulty',
  'project directory',
  'repo',
  'repository',
  'Pipeline',
  'build prompt before customization is complete',
];

function safeJson(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return null;
  }
}

function compactText(value, limit = 1200) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= limit) return text;
  const edge = Math.max(80, Math.floor((limit - 20) / 2));
  return `${text.slice(0, edge)} ... ${text.slice(-edge)}`;
}

function textHash(value) {
  return createHash('sha256').update(String(value || '')).digest('hex').slice(0, 16);
}

function extractOnboardingSnippet(systemPrompt = '') {
  const text = String(systemPrompt || '');
  const markerIndex = text.indexOf('# Onboarding Step');
  if (markerIndex < 0) return compactText(text, 1200);
  return compactText(text.slice(markerIndex, markerIndex + 2200), 1600);
}

function strippedVisibleText(text = '') {
  return compactText(
    String(text || '')
      .replace(/\[MILESTONE:[^\]]*\]/g, '')
      .replace(/^\s*\[ACTION:[^\]]*\]\s*$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim(),
    1600,
  );
}

export function isLiveApolloOnboardingTraceEnabled(env = process.env) {
  return env?.ORBIT_APOLLO_TRACE_ONBOARDING === '1' || env?.ORBIT_TEST_MODE === '1';
}

export function scanForbiddenOnboardingTerms(stepBlock = '') {
  const text = String(stepBlock || '');
  const matches = [];
  for (const term of FORBIDDEN_STEP_TERMS) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = /\s/.test(term)
      ? new RegExp(escaped, 'i')
      : new RegExp(`\\b${escaped}\\b`, 'i');
    if (re.test(text)) matches.push(term);
  }
  return {
    score: matches.length,
    matches,
    clear: matches.length === 0,
  };
}

export function createLiveApolloOnboardingTurnTrace({
  conversationId,
  incomingUserText,
  project,
  requestBody,
  env = process.env,
  now = new Date(),
} = {}) {
  if (!isLiveApolloOnboardingTraceEnabled(env)) return null;
  return {
    traceName: LIVE_APOLLO_ONBOARDING_TURN_TRACE,
    timestamp: now.toISOString(),
    conversationId: conversationId || null,
    project: project || null,
    incomingVisibleUserText: compactText(incomingUserText, 1000),
    requestFlags: {
      apollo: requestBody?._apollo === true,
      guidedQuestionRail: requestBody?._guidedQuestionRail === true || requestBody?.guidedQuestionRail === true,
      hadClientSystemOverride: typeof requestBody?.systemOverride === 'string' && requestBody.systemOverride.length > 0,
      clientSystemPromptHash: typeof requestBody?.systemOverride === 'string' ? textHash(requestBody.systemOverride) : null,
    },
    onboardingFlags: {},
    guidedIntentClassification: null,
    guidedStateBefore: null,
    progressBefore: null,
    answerRecordingAttempted: false,
    recordAnswerResult: null,
    guidedAdvanceAttempted: false,
    guidedAdvanceResult: null,
    guidedStateAfter: null,
    progressAfter: null,
    currentStepAfterRecording: null,
    currentStepAfterAdvance: null,
    onboardingStepBlock: null,
    forbiddenTermScan: scanForbiddenOnboardingTerms(''),
    systemPromptHash: null,
    systemPromptOnboardingSnippet: '',
    selectedProvider: null,
    selectedModel: null,
    modelResponse: {
      chunkCount: 0,
      firstChunks: [],
      lastChunks: [],
      text: '',
    },
    renderedVisibleResponseText: '',
    progressArtifactPayload: null,
    onboardingStateBroadcastFired: false,
    freshStartResetCheck: null,
    rootCauseBucket: null,
  };
}

export function captureLiveApolloOnboardingRecording(trace, {
  onboardingFlags,
  guidedStateBefore,
  progressBefore,
  attempted,
  recordAnswerResult,
  guidedStateAfter,
  progressAfter,
  currentStepAfterRecording,
} = {}) {
  if (!trace) return null;
  trace.onboardingFlags = safeJson(onboardingFlags || {}) || {};
  trace.guidedStateBefore = safeJson(guidedStateBefore);
  trace.progressBefore = safeJson(progressBefore);
  trace.answerRecordingAttempted = attempted === true;
  trace.recordAnswerResult = recordAnswerResult ? {
    ok: recordAnswerResult.ok === true,
    reason: recordAnswerResult.reason || null,
    expected: recordAnswerResult.expected || null,
    received: recordAnswerResult.received || recordAnswerResult.step?.answerKey || null,
    step: recordAnswerResult.step ? {
      question: recordAnswerResult.step.question,
      milestone: recordAnswerResult.step.milestone,
      answerKey: recordAnswerResult.step.answerKey,
      label: recordAnswerResult.step.label,
    } : null,
  } : null;
  trace.guidedStateAfter = safeJson(guidedStateAfter);
  trace.progressAfter = safeJson(progressAfter);
  trace.currentStepAfterRecording = currentStepAfterRecording || guidedStateAfter?.currentStep || null;
  return trace;
}

export function captureLiveApolloOnboardingAdvance(trace, {
  guidedStateBefore,
  progressBefore,
  attempted,
  advanceResult,
  guidedStateAfter,
  progressAfter,
} = {}) {
  if (!trace) return null;
  trace.guidedAdvanceAttempted = attempted === true;
  trace.guidedAdvanceResult = advanceResult ? {
    ok: advanceResult.ok === true,
    advanced: advanceResult.advanced === true,
    reason: advanceResult.reason || null,
    fromStep: advanceResult.fromStep || guidedStateBefore?.currentStep || null,
    step: advanceResult.step || guidedStateAfter?.currentStep || null,
  } : null;
  trace.guidedStateBefore = safeJson(guidedStateBefore);
  trace.progressBefore = safeJson(progressBefore);
  trace.guidedStateAfter = safeJson(guidedStateAfter);
  trace.progressAfter = safeJson(progressAfter);
  trace.currentStepAfterAdvance = guidedStateAfter?.currentStep || advanceResult?.step || null;
  return trace;
}

export function captureLiveApolloOnboardingPrompt(trace, {
  stepBlock,
  systemPrompt,
  context,
} = {}) {
  if (!trace) return null;
  trace.onboardingStepBlock = String(stepBlock || '');
  trace.forbiddenTermScan = scanForbiddenOnboardingTerms(stepBlock);
  trace.systemPromptHash = textHash(systemPrompt);
  if (trace.requestFlags) {
    trace.requestFlags.serverOverwroteClientSystemPrompt = trace.requestFlags.hadClientSystemOverride === true &&
      trace.requestFlags.clientSystemPromptHash !== trace.systemPromptHash;
  }
  trace.systemPromptOnboardingSnippet = extractOnboardingSnippet(systemPrompt);
  trace.selectedModel = context?.model || trace.selectedModel || null;
  trace.selectedProvider = context?.provider || trace.selectedProvider || null;
  trace.contextFlags = {
    onboarding: context?.onboarding === true,
    guidedQuestionRail: context?.guidedQuestionRail === true,
    modelSource: context?.modelSource || null,
  };
  return trace;
}

export function captureLiveApolloOnboardingProgressBroadcast(trace, payload) {
  if (!trace) return null;
  trace.progressArtifactPayload = safeJson(payload);
  trace.onboardingStateBroadcastFired = true;
  return trace;
}

export function updateLiveApolloOnboardingSseTrace(trace, evt) {
  if (!trace || !evt) return null;
  if (evt.type === 'chunk' && typeof evt.text === 'string') {
    trace.modelResponse.chunkCount += 1;
    const chunk = compactText(evt.text, 240);
    if (trace.modelResponse.firstChunks.length < 3) trace.modelResponse.firstChunks.push(chunk);
    trace.modelResponse.lastChunks.push(chunk);
    if (trace.modelResponse.lastChunks.length > 3) trace.modelResponse.lastChunks.shift();
  }
  if (evt.type === 'onboarding-state' && evt.progress) {
    trace.progressArtifactPayload = safeJson(evt.progress);
    trace.onboardingStateBroadcastFired = true;
  }
  if (evt.type === 'done') trace.terminalEvent = 'done';
  if (evt.type === 'error') {
    trace.terminalEvent = 'error';
    trace.error = compactText(evt.message, 500);
  }
  return trace;
}

function hasCompleted(payload, id) {
  return payload?.steps?.some((step) => step.id === id && step.complete === true) === true;
}

export function classifyLiveApolloOnboardingTrace(trace) {
  if (!trace) return null;
  if (trace.guidedAdvanceAttempted === true) {
    if (trace.guidedAdvanceResult?.advanced === true) {
      const fromStep = trace.guidedAdvanceResult.fromStep || trace.guidedStateBefore?.currentStep;
      const toStep = trace.currentStepAfterAdvance || trace.guidedStateAfter?.currentStep;
      if (!fromStep || !toStep || fromStep === toStep) return 'A. State/recording failure';
      const stepBlock = trace.onboardingStepBlock || trace.systemPromptOnboardingSnippet || '';
      const expectedBlock = fromStep === 'qubic_play_vanilla'
        ? /Guided rail Q1|world should Qubic become/i
        : /Custom Pieces in Sivants Studio/i;
      if (stepBlock && !expectedBlock.test(stepBlock)) return 'B. Prompt/context failure';
      const responseText = `${trace.modelResponse?.text || ''} ${trace.renderedVisibleResponseText || ''}`;
      const namedFutureStep = fromStep === 'qubic_play_vanilla'
        ? /\b(?:game pieces?|icons?|app icon)\b/i.test(responseText)
        : /\b(?:worlds?|app icon)\b/i.test(responseText);
      if (namedFutureStep) return 'D. Model compliance failure';
      return 'No failure reproduced';
    }
    if (trace.guidedAdvanceResult?.reason === 'side-question') return 'No failure reproduced';
  }
  const resultOk = trace.recordAnswerResult?.ok === true;
  const stateStep = trace.guidedStateAfter?.currentStep || trace.currentStepAfterAdvance || trace.currentStepAfterRecording;
  const progressCompleted = Number(trace.progressAfter?.completed || 0);
  const artifactCompleted = Number(trace.progressArtifactPayload?.completed || 0);
  const hasObjectQuestion = /What one object should move through your world/i.test(trace.onboardingStepBlock || trace.systemPromptOnboardingSnippet || '');
  const forbidden = trace.forbiddenTermScan?.score > 0;
  const responseText = `${trace.modelResponse?.text || ''} ${trace.renderedVisibleResponseText || ''}`;
  const modelAskedForbidden = /\b(score|scoring|points|tally|rules|difficulty)\b/i.test(responseText);

  if (!resultOk || stateStep === trace.guidedStateBefore?.currentStep || progressCompleted === 0) {
    return 'A. State/recording failure';
  }
  if (!hasObjectQuestion || forbidden || trace.requestFlags?.hadClientSystemOverride === true && trace.requestFlags?.clientSystemPromptHash === trace.systemPromptHash) {
    return 'B. Prompt/context failure';
  }
  if (
    trace.progressArtifactPayload &&
    (artifactCompleted !== progressCompleted ||
      hasCompleted(trace.progressAfter, 'q1_vibe_chosen') !== hasCompleted(trace.progressArtifactPayload, 'q1_vibe_chosen') ||
      hasCompleted(trace.progressAfter, 'q3_theme_chosen') !== hasCompleted(trace.progressArtifactPayload, 'q3_theme_chosen'))
  ) {
    return 'C. UI/progress rendering failure';
  }
  if (stateStep === 'q3_theme' && hasObjectQuestion && !forbidden && progressCompleted >= 1 && modelAskedForbidden) {
    return 'D. Model compliance failure';
  }
  return 'No failure reproduced';
}

export function finalizeLiveApolloOnboardingTurnTrace(trace, { assistantText, error } = {}) {
  if (!trace) return null;
  trace.modelResponse.text = compactText(assistantText, 1600);
  trace.renderedVisibleResponseText = strippedVisibleText(assistantText);
  if (error) trace.error = compactText(error, 500);
  trace.rootCauseBucket = classifyLiveApolloOnboardingTrace(trace);
  if (trace.suppressConsoleLog !== true) {
    console.log(`${LIVE_APOLLO_ONBOARDING_TURN_TRACE} ${JSON.stringify(trace)}`);
  }
  return trace;
}

export function buildApolloFreshStartResetTraceReport({
  beforeConfig,
  afterConfig,
  serverConversationCountBefore = null,
  serverConversationCountAfter = null,
  rendererLocalStorageInspectable = false,
  rendererStateInspectable = false,
} = {}) {
  const beforeSettings = beforeConfig?.settings || {};
  const afterSettings = afterConfig?.settings || {};
  const clearedSetting = (key) => Object.prototype.hasOwnProperty.call(beforeSettings, key)
    ? !Object.prototype.hasOwnProperty.call(afterSettings, key)
    : true;
  return {
    settings: {
      apolloGuidedOnboarding: clearedSetting('apolloGuidedOnboarding'),
      onboardingMilestones: clearedSetting('onboardingMilestones'),
      apolloOnboardingAnswers: clearedSetting('apolloOnboardingAnswers'),
    },
    apolloServerConversations: {
      inspectable: serverConversationCountBefore !== null || serverConversationCountAfter !== null,
      cleared: serverConversationCountBefore === null || serverConversationCountAfter === null
        ? null
        : serverConversationCountAfter === 0,
      before: serverConversationCountBefore,
      after: serverConversationCountAfter,
    },
    orbitApolloHistoryLocalStorage: {
      inspectable: rendererLocalStorageInspectable === true,
      cleared: null,
      note: rendererLocalStorageInspectable ? null : 'Server reset endpoint cannot inspect renderer localStorage; check orbit_apollo_history in DevTools.',
    },
    clientOnboardingState: {
      inspectable: rendererStateInspectable === true,
      cleared: null,
      note: rendererStateInspectable ? null : 'Server reset endpoint cannot inspect in-memory renderer state.onboarding.',
    },
  };
}

export function buildLiveApolloQ2ToQ3TraceFixture({ responseText = '' } = {}) {
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  return { cfg, responseText, progressStepIds: ONBOARDING_PROGRESS_STEPS.map(step => step.id), answerSteps: GUIDED_ONBOARDING_ANSWER_STEPS };
}
