import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGuidedOnboardingStepBlock,
} from '../src/apollo/onboarding-milestones.js';
import {
  buildProgressPayloadFromGuidedState,
  normalizeApolloGuidedOnboardingState,
  reconcileGuidedOnboardingAtTurnStart,
  recordGuidedOnboardingAnswer,
  transitionGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';
import {
  buildOnboardingWorkflowStatus,
  classifyOnboardingAnswerInput,
} from '../src/apollo/onboarding-workflow-tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');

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

function statusFor(cfg) {
  return buildOnboardingWorkflowStatus({
    state: cfg.settings.apolloGuidedOnboarding,
    milestones: cfg.settings.onboardingMilestones,
    active: true,
    path: 'guided',
  });
}

function moveToQ1(cfg) {
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
  cfg.settings.apolloGuidedOnboarding.vanillaPlayReturned = true;
}

test('onboarding workflow status returns the current app-owned instruction', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  reconcileGuidedOnboardingAtTurnStart(cfg);

  const status = statusFor(cfg);
  assert.equal(status.ok, true);
  assert.equal(status.active, true);
  assert.equal(status.path, 'guided');
  assert.equal(status.currentStep, 'qubic_create');
  assert.equal(status.nextInstruction.type, 'create_qubic');
  assert.match(status.nextInstruction.message, /Ready to start/);
});

test('answer workflow state drives Q1 to Q2 without scoring instructions', () => {
  const cfg = config();
  moveToQ1(cfg);

  const q1 = recordGuidedOnboardingAnswer(cfg, { value: 'candyland', source: 'tool:test' });
  cfg.settings.onboardingMilestones[q1.step.milestone] = true;
  let status = statusFor(cfg);
  assert.equal(status.currentStep, 'q3_theme');
  assert.equal(status.progress.completed, 3);
  assert.equal(status.nextInstruction.questionId, 'q2_object');

  const q2 = recordGuidedOnboardingAnswer(cfg, { value: 'a racing comet', source: 'tool:test' });
  cfg.settings.onboardingMilestones[q2.step.milestone] = true;
  status = statusFor(cfg);
  assert.equal(status.currentStep, 'build_prompt_prepare');
  assert.equal(status.progress.completed, 4);
  assert.equal(status.nextInstruction.type, 'prepare_build_prompt');

  const block = buildGuidedOnboardingStepBlock({
    sessionAnswers: {
      q1_vibe_chosen: 'candyland',
      q3_theme_chosen: 'a racing comet',
    },
  });
  assert.doesNotMatch(block, /\bscore\b|\bscoring\b|\bpoints\b|\brules\b|\bdifficulty\b/i);
});

test('off-script side question is classified without advancing the current step', () => {
  const cfg = config();
  moveToQ1(cfg);
  recordGuidedOnboardingAnswer(cfg, { value: 'candyland' });

  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q3_theme');
  assert.equal(classifyOnboardingAnswerInput('can it keep score?').kind, 'side_question');

  const status = statusFor(cfg);
  assert.equal(status.currentStep, 'q3_theme');
  assert.equal(status.nextInstruction.questionId, 'q2_object');
  assert.match(status.nextInstruction.questionText, /What one object should move through your world/);
});

test('Q2 completion yields build prompt approval instruction with card payload', () => {
  const cfg = config();
  moveToQ1(cfg);
  const answers = ['candyland', 'a racing comet'];
  for (const value of answers) {
    const result = recordGuidedOnboardingAnswer(cfg, { value, source: 'tool:test' });
    cfg.settings.onboardingMilestones[result.step.milestone] = true;
  }
  transitionGuidedOnboardingState(cfg, 'build_prompt_approval', { source: 'test', force: true });
  cfg.settings.apolloGuidedOnboarding.buildPrompt.approvalCard = {
    title: 'Theme Preview',
    approvalId: 'approval-1',
    secondaryLine: 'Orbit will apply this theme locally. No coding agent is needed for this step.',
    actions: {
      approve: { label: 'Approve and Build Qubic' },
    },
  };

  const status = statusFor(cfg);
  assert.equal(status.currentStep, 'build_prompt_approval');
  assert.equal(status.progress.completed, 4);
  assert.equal(status.nextInstruction.type, 'review_build_prompt');
  assert.equal(status.nextInstruction.approvalCard.title, 'Theme Preview');
  assert.equal(status.nextInstruction.approvalCard.primaryAction, 'Approve and Build Qubic');
  assert.equal(status.nextInstruction.approvalCard.secondaryAction, 'Orbit will apply this theme locally. No coding agent is needed for this step.');
  assert.equal(status.progress.steps.find(step => step.id === 'qubicBuildQueued').complete, false);
});

test('guided Qubic creation uses local installer without queueing a coding-agent prompt', () => {
  const fnStart = serverSrc.indexOf('function _createGuidedQubicProjectStep');
  const fnEnd = serverSrc.indexOf('function _explainVibeCodingStep', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'Qubic creation helper not found');
  const block = serverSrc.slice(fnStart, fnEnd);

  assert.match(block, /await _installQubicProjectShared\(\{[\s\S]*hiddenUntilBuilt: false,[\s\S]*allowDuringGuidedCreate: true,[\s\S]*PROJECT_REGISTRATION_SOURCES\.GUIDED_QUBIC/);
  assert.match(block, /start\.currentStep !== 'qubic_create'/);
  assert.match(block, /setup\.setupReady !== true/);
  assert.match(block, /qubicCreationInProgress/);
  assert.match(block, /transitionGuidedOnboardingState\(freshConfig, 'qubic_play_vanilla'/);
  assert.doesNotMatch(block, /queueBindings\.queuePrompt|queuePromptWithAtomicNumber|spawnClaudeCode\(/);
});

test('guided path choice remains CTA-only and never installs Qubic through the model tool', () => {
  const caseStart = serverSrc.indexOf("case 'set_onboarding_path':", serverSrc.indexOf('case \'orbit_onboarding_status\':'));
  const caseEnd = serverSrc.indexOf("case 'orbit_create_qubic':", caseStart);
  assert.ok(caseStart > 0 && caseEnd > caseStart, 'set_onboarding_path tool case not found');
  const block = serverSrc.slice(caseStart, caseEnd);

  assert.match(block, /set_onboarding_path is CTA-only and requires a browser-issued path-choice proof/);
  assert.doesNotMatch(block, /_installQubicProjectShared/);
});

test('Apollo Qubic registration side door is disabled while build queue requires existing Qubic', () => {
  const createStart = serverSrc.indexOf("case 'orbit_create_qubic':");
  const createEnd = serverSrc.indexOf('default: {', createStart);
  assert.ok(createStart > 0 && createEnd > createStart, 'orbit_create_qubic tool case not found');
  const createBlock = serverSrc.slice(createStart, createEnd);
  assert.match(createBlock, /slug !== 'qubic'/);
  assert.match(createBlock, /orbit_create_qubic is available to Apollo only for guided-onboarding Qubic registration/);
  assert.match(createBlock, /displayName\.toLowerCase\(\) !== 'qubic'/);
  assert.match(createBlock, /Qubic project creation is handled by the guided qubic_create step/);
  assert.doesNotMatch(createBlock, /_installQubicProjectShared/);
  assert.doesNotMatch(createBlock, /allowDuringGuidedCreate/);

  const themedStart = serverSrc.indexOf('const guidedQubicBuildGate = createOnboardingGitGate(');
  const themedEnd = serverSrc.indexOf('function _queueReadyGuidedQubicBuildStep', themedStart);
  assert.ok(themedStart > 0 && themedEnd > themedStart, 'themed-build Git readiness gate not found');
  const themedBlock = serverSrc.slice(themedStart, themedEnd);
  assert.match(themedBlock, /setupStatus: getProjectGitSetupStatus/);
  assert.match(themedBlock, /return guidedQubicBuildGate\(diskConfig, freshConfig => _queueReadyGuidedQubicBuildStep/);
  assert.doesNotMatch(themedBlock, /_installQubicProjectShared/);
});

test('workflow progress matches server progress payload for each stored answer', () => {
  const cfg = config();
  moveToQ1(cfg);

  for (const value of ['candyland', 'dark mode']) {
    const result = recordGuidedOnboardingAnswer(cfg, { value });
    cfg.settings.onboardingMilestones[result.step.milestone] = true;
    const workflowProgress = statusFor(cfg).progress;
    const serverProgress = buildProgressPayloadFromGuidedState(
      cfg.settings.apolloGuidedOnboarding,
      cfg.settings.onboardingMilestones,
    );
    assert.deepEqual(workflowProgress, serverProgress);
  }
});

