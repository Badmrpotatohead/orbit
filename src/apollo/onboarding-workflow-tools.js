import {
  GUIDED_ONBOARDING_ANSWER_STEPS,
  GUIDED_ONBOARDING_STEP_CONTRACTS,
  getModelContractBlock,
} from './onboarding-milestones.js';
import {
  GUIDED_ANSWER_MISSING_DETAIL,
  guidedQuestionTextForTurn,
  splitAnswerAndTrailingQuestion,
} from './onboarding-intent.js';
import {
  buildProgressPayloadFromGuidedState,
  currentGuidedAnswerStep,
} from './onboarding-state.js';

export const ONBOARDING_WORKFLOW_TOOL_NAMES = new Set([
  'orbit_onboarding_status',
  'orbit_onboarding_answer',
  'orbit_onboarding_prepare_build_prompt',
  'orbit_onboarding_continue',
]);

export const ONBOARDING_WORKFLOW_TOOL_DEFS = [
  {
    name: 'orbit_onboarding_status',
    description: 'Return Orbit-owned guided onboarding state, progress, and the next instruction Apollo must follow.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'orbit_onboarding_answer',
    description: 'Submit the user answer for the current guided onboarding question. Orbit validates, stores, advances, broadcasts progress, and returns the next instruction.',
    parameters: {
      type: 'object',
      properties: {
        answer: { type: 'string' },
        conversationId: { type: 'string' },
        questionId: { type: 'string' },
      },
      required: ['answer'],
    },
  },
  {
    name: 'orbit_onboarding_prepare_build_prompt',
    description: 'Prepare the app-owned local Qubic matched-world build approval card after the vibe and moving-object answers are complete.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'orbit_onboarding_continue',
    description: 'Escape hatch when Apollo is unsure: ask Orbit for the current onboarding instruction instead of improvising.',
    parameters: { type: 'object', properties: {} },
  },
];

const TEACHING_BY_ANSWER_KEY = {
  vibe: GUIDED_ONBOARDING_STEP_CONTRACTS.q1_vibe.teaching,
  object: GUIDED_ONBOARDING_STEP_CONTRACTS.q3_theme.teaching,
};

const FORBIDDEN_BY_ANSWER_KEY = {
  vibe: ['project directory', 'Pipeline', 'setup complete'],
  object: ['direction', 'scene elements', 'light mode', 'dark mode', 'reroll', 'project directory', 'Pipeline'],
};

export function onboardingQuestionId(step) {
  if (!step) return null;
  return `q${step.question}_${step.answerKey}`;
}

export function expectedOnboardingQuestionId(state) {
  return onboardingQuestionId(currentGuidedAnswerStep(state));
}

export function validateOnboardingQuestionId(state, questionId) {
  const provided = String(questionId || '').trim();
  if (!provided) return { ok: true, expected: expectedOnboardingQuestionId(state), received: null };
  const expected = expectedOnboardingQuestionId(state);
  return {
    ok: provided === expected,
    expected,
    received: provided,
  };
}

export function classifyOnboardingAnswerInput(answer) {
  const text = String(answer || '').trim();
  if (!text) return { kind: 'empty' };
  if (splitAnswerAndTrailingQuestion(text).answer) return { kind: 'answer' };
  const lower = text.toLowerCase();
  const asksFeatureQuestion = /\?$/.test(text) && (
    /\b(can|could|will|would|does|do|is|are|should)\b/.test(lower) ||
    /\bscore|scoring|points|difficulty|rules|feature|mode\b/.test(lower)
  );
  if (asksFeatureQuestion) return { kind: 'side_question' };
  return { kind: 'answer' };
}

export function buildOnboardingNextInstruction(state = {}) {
  const contract = getModelContractBlock(state.currentStep);
  if (state.currentStep === 'qubic_create') {
    return {
      type: 'create_qubic',
      message: 'Apollo introduces Qubic and waits for the user to answer Ready to start before Orbit creates the demo project.',
      contract,
    };
  }

  if (state.currentStep === 'qubic_play_vanilla') {
    return {
      type: 'play_qubic_vanilla',
      message: 'Qubic exists in Arcade mode. Ask the user to open it, play it, and come back before customization starts.',
      contract,
    };
  }

  const step = currentGuidedAnswerStep(state);
  if (step) {
    return {
      type: 'ask_question',
      questionId: onboardingQuestionId(step),
      questionText: guidedQuestionTextForTurn({
        canonicalQuestion: step.prompt,
        lastEmittedQuestionText: state.lastEmittedQuestionText || '',
        missingDetail: GUIDED_ANSWER_MISSING_DETAIL[step.answerKey === 'chatSurface' ? 'chat_surface' : step.answerKey],
        expectedInputKind: step.answerKey === 'chatSurface' ? 'chat_surface' : step.answerKey,
      }),
      teachingPoint: TEACHING_BY_ANSWER_KEY[step.answerKey] || null,
      forbiddenTopics: FORBIDDEN_BY_ANSWER_KEY[step.answerKey] || [],
      contract,
    };
  }

  if (state.currentStep === 'build_prompt_prepare') {
    return {
      type: 'prepare_build_prompt',
      message: 'Orbit has the vibe and moving object. Call orbit_onboarding_prepare_build_prompt with no arguments; Orbit owns the curated match and hero tuple.',
      contract,
    };
  }

  if (state.currentStep === 'build_prompt_approval') {
    const approvalCard = state.buildPrompt?.approvalCard || null;
    return {
      type: 'review_build_prompt',
      message: 'Orbit will apply the matched curated world and hero locally after approval. No coding agent is needed for this step.',
      approvalCard: approvalCard ? {
        title: approvalCard.title || 'Theme Preview',
        primaryAction: approvalCard.primaryAction || approvalCard.actions?.approve?.label || approvalCard.action || 'Approve and Build Qubic',
        secondaryAction: approvalCard.secondaryAction || approvalCard.secondaryLine || null,
        approvalId: approvalCard.approvalId || state.buildPrompt?.approvalId || null,
        prepared: true,
      } : null,
      cardPrepared: !!approvalCard,
      contract,
    };
  }

  if (state.currentStep === 'build_prompt_queued') {
    return {
      type: 'queued',
      message: 'Orbit has built Qubic locally from the approved theme.',
      queued: false,
      built: state.buildPrompt?.built === true,
      promptId: state.buildPrompt?.promptId || null,
      contract,
    };
  }

  return {
    type: 'continue',
    message: 'Ask Orbit for the current guided onboarding state before continuing.',
    contract,
  };
}

export function buildOnboardingWorkflowStatus({ state = {}, milestones = {}, active = true, path = 'guided' } = {}) {
  const progress = buildProgressPayloadFromGuidedState(state, milestones);
  return {
    ok: true,
    active,
    path,
    currentStep: state.currentStep || 'opening',
    progress,
    nextInstruction: buildOnboardingNextInstruction(state),
  };
}
