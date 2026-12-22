import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  APOLLO_GUIDED_ONBOARDING_VERSION,
  APP_DRIVEN_TRANSITION_SOURCES,
  deriveGuidedOnboardingReality,
  goBackGuidedOnboardingAnswer,
  normalizeApolloGuidedOnboardingState,
  reconcileGuidedOnboardingAtTurnStart,
  transitionGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';
import {
  GUIDED_ONBOARDING_STATE_ORDER,
  buildGuidedOnboardingStepBlock,
} from '../src/apollo/onboarding-milestones.js';
import { ONBOARDING_INVARIANTS } from '../src/apollo/onboarding-invariants.js';

function config(currentStep = 'opening') {
  return {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: {
        version: APOLLO_GUIDED_ONBOARDING_VERSION,
        currentStep,
        answers: { vibe: null, marks: null, theme: null, icon: null },
        buildPrompt: {},
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
}

function withQubic(callback) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-qubic-reality-'));
  mkdirSync(join(root, 'context'), { recursive: true });
  writeFileSync(join(root, 'context', 'conventions.md'), '# Conventions\n', 'utf8');
  writeFileSync(join(root, 'ORBIT.md'), '# Orbit\n', 'utf8');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log — Qubic\n', 'utf8');
  try {
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('Fixture A: pointer drift regresses to missing Qubic and briefs for one turn only', () => {
  const cfg = config('q3_theme');
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Golf';
  const beforeVersion = cfg.settings.apolloGuidedOnboarding.version;

  const result = reconcileGuidedOnboardingAtTurnStart(cfg);

  assert.equal(result.changed, true);
  assert.equal(result.direction, 'regression');
  assert.equal(result.source, 'reconcile:regression');
  assert.equal(result.from, 'q3_theme');
  assert.equal(result.to, 'qubic_create');
  assert.equal(result.briefing.framing, "Qubic isn't in your Projects anymore, so I moved us back one step. I can create it again when you're ready.");
  assert.equal(cfg.settings.apolloGuidedOnboarding.version, beforeVersion);
  assert.equal(cfg.settings.apolloGuidedOnboarding.briefing, undefined);
  assert.equal(cfg.settings.apolloGuidedOnboarding.lastReconciliation.source, 'reconcile:regression');

  const firstBlock = buildGuidedOnboardingStepBlock({
    cfg,
    currentStep: 'qubic_create',
    reconciliation: result,
  });
  assert.match(firstBlock, /# Reconciliation - this turn only/);
  assert.match(firstBlock, /Qubic isn't in your Projects anymore/);

  const nextResult = reconcileGuidedOnboardingAtTurnStart(cfg);
  const laterBlock = buildGuidedOnboardingStepBlock({ cfg, currentStep: 'qubic_create' });
  assert.equal(nextResult.changed, false);
  assert.equal(nextResult.briefing, null);
  assert.doesNotMatch(laterBlock, /# Reconciliation - this turn only/);
});

test('Fixture B: conversation momentum cannot move a matching missing-Qubic state', () => {
  const cfg = config('qubic_create');
  cfg.conversationHistory = [{ role: 'assistant', content: 'The theme is looking great; keep going.' }];
  cfg.modelOutput = 'Move to the theme step.';
  const before = structuredClone(cfg);

  const result = reconcileGuidedOnboardingAtTurnStart(cfg);
  const block = buildGuidedOnboardingStepBlock({ cfg, currentStep: 'qubic_create' });

  assert.equal(result.changed, false);
  assert.deepEqual(cfg, before);
  assert.doesNotMatch(block, /# Reconciliation - this turn only/);
  assert.match(block, /This block is the authoritative state/);
  assert.match(block, /follow THIS/);
});

test('evidence derivation never reads pointer, progress, conversation, or model fields', () => {
  const forbidden = new Set(['currentStep', 'allowedNextSteps', 'progress', 'conversationHistory', 'modelOutput']);
  const state = new Proxy({ answers: {}, buildPrompt: {} }, {
    get(target, property, receiver) {
      if (forbidden.has(property)) throw new Error(`forbidden read: ${String(property)}`);
      return Reflect.get(target, property, receiver);
    },
  });
  const cfg = config('complete');
  delete cfg.settings.apolloGuidedOnboarding;

  assert.doesNotThrow(() => deriveGuidedOnboardingReality(cfg, state));
  assert.equal(deriveGuidedOnboardingReality(cfg, state).currentStep, 'qubic_create');
});

test('stale later answers never outrank the earliest missing structural prerequisite', () => {
  const cfg = config('build_prompt_prepare');
  Object.assign(cfg.settings.apolloGuidedOnboarding, {
    answers: { vibe: 'Tavern', theme: 'Dark' },
    vanillaPlayReturned: true,
    buildPromptPrepared: true,
    buildPromptQueued: true,
    buildPrompt: { prepared: true, queued: true, built: true, status: 'built' },
    themedPlayReturned: true,
    worldsUnlocked: true,
  });
  Object.assign(cfg.settings.onboardingMilestones, {
    iconsEmbedded: true,
    appIconSet: true,
    worldsUnlocked: true,
    agentSetupComplete: true,
    mcpSetupComplete: true,
    firstProjectImported: true,
    orbitBasicsRead: true,
  });

  const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'qubic_create');
  assert.equal(reality.firstUnmet, 'qubic_project_scaffold_valid');
});

test('a stale Qubic registry path is missing until directory and scaffold all exist', () => {
  const cfg = config('qubic_play_vanilla');
  cfg.projects.qubic = { path: join(tmpdir(), `deleted-qubic-${Date.now()}`) };
  let reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'qubic_create');

  withQubic((root) => {
    cfg.projects.qubic = { path: root, git: { state: 'initialized_committed' } };
    cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
    reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
    assert.equal(reality.currentStep, 'qubic_play_vanilla');
    const scaffold = reality.evidence.find((item) => item.id === 'qubic_project_scaffold_valid');
    assert.deepEqual(scaffold.observed, {
      gitReady: true,
      registered: true,
      directory: true,
      contextFiles: true,
      orbitMd: true,
      completionLog: true,
    });
  });
});

test('human return gates require durable evidence before later facts are considered', () => withQubic((root) => {
  const cfg = config('q3_theme');
  cfg.projects.qubic = { path: root, git: { state: 'initialized_committed' } };
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Golf';

  let reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'qubic_play_vanilla');

  cfg.settings.apolloGuidedOnboarding.vanillaPlayReturned = true;
  reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'q3_theme');
}));

test('the full prerequisite registry reaches complete only after foundation and guide evidence', () => withQubic((root) => {
  const cfg = config('foundation_orbit_doc');
  cfg.projects.qubic = { path: root, git: { state: 'initialized_committed' } };
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  Object.assign(cfg.settings.apolloGuidedOnboarding, {
    answers: { vibe: 'Golf', object: 'A Golf Ball' },
    vanillaPlayReturned: true,
    themedPlayReturned: true,
    worldsUnlocked: true,
    buildPromptPrepared: true,
    buildPromptQueued: true,
    buildPrompt: { prepared: true, queued: true, built: true, status: 'built' },
  });
  Object.assign(cfg.settings.onboardingMilestones, {
    iconsEmbedded: true,
    appIconSet: true,
    worldsUnlocked: true,
    agentSetupComplete: true,
    mcpSetupComplete: true,
    firstProjectImported: true,
    orbitBasicsRead: true,
  });

  const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'complete');
  assert.equal(reality.firstUnmet, null);
  assert.deepEqual(reality.evidence.map((item) => item.id), [
    'guided_path_selected',
    'qubic_project_scaffold_valid',
    'vanilla_play_return_recorded',
    'vibe_answer_recorded',
    'object_answer_recorded',
    'build_prompt_prepared',
    'build_prompt_approved_or_queued',
    'qubic_build_completed',
    'themed_play_return_recorded',
    'pieces_embedded',
    'app_icon_set',
    'embed_step_completed',
    'coding_agent_configured',
    'mcp_connection_configured',
    'first_real_project_imported',
    'orbit_guide_completed',
  ]);
}));

test('reconciliation direction sources hard-reject the wrong direction and other automatic regressions', () => {
  const regressionCfg = config('q1_vibe');
  let result = transitionGuidedOnboardingState(regressionCfg, 'q3_theme', {
    source: 'reconcile:regression',
    force: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reconcile-direction-mismatch');

  const advanceCfg = config('q3_theme');
  result = transitionGuidedOnboardingState(advanceCfg, 'q1_vibe', {
    source: 'reconcile:advance',
    force: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reconcile-direction-mismatch');

  result = transitionGuidedOnboardingState(advanceCfg, 'q1_vibe', {
    source: 'app:build-phase',
    force: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'automatic-regression-not-allowed');
  assert.equal(APP_DRIVEN_TRANSITION_SOURCES.has('reconcile:regression'), true);
  assert.equal(APP_DRIVEN_TRANSITION_SOURCES.has('reconcile:advance'), true);
});

test('user-back still clears the edited answer and every dependent answer', () => {
  const cfg = config('q3_theme');
  cfg.settings.apolloGuidedOnboarding.answers = { vibe: 'Golf', object: 'A Golf Ball' };
  cfg.settings.apolloOnboardingAnswers = { q1_vibe_chosen: 'Golf', q3_theme_chosen: 'A Golf Ball' };
  cfg.settings.onboardingMilestones = { q1_vibe_chosen: true, q3_theme_chosen: true };

  const state = goBackGuidedOnboardingAnswer(cfg);

  assert.equal(state.currentStep, 'q1_vibe');
  assert.equal(state.lastTransitionSource, 'user-back');
  assert.equal(state.answers.vibe, null);
  assert.equal(state.answers.object, null);
  assert.equal(cfg.settings.apolloOnboardingAnswers.q1_vibe_chosen, undefined);
  assert.equal(cfg.settings.apolloOnboardingAnswers.q3_theme_chosen, undefined);
});

test('normalization never silently corrects a valid pointer', () => {
  const cfg = config('q3_theme');
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Golf';
  normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q3_theme');

  cfg.settings.apolloGuidedOnboarding.answers.theme = 'Dark';
  normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'q3_theme');
});

test('every guided step block carries the sovereign POSITION instruction', () => {
  const invariant = ONBOARDING_INVARIANTS.find((item) => item.id === 'position_block_sovereign');
  assert.ok(invariant);
  for (const currentStep of GUIDED_ONBOARDING_STATE_ORDER) {
    const cfg = config(currentStep);
    const sessionAnswers = currentStep === 'q3_theme'
      ? { q1_vibe_chosen: 'Golf' }
      : GUIDED_ONBOARDING_STATE_ORDER.indexOf(currentStep) > GUIDED_ONBOARDING_STATE_ORDER.indexOf('q3_theme')
        ? { q1_vibe_chosen: 'Golf', q3_theme_chosen: 'Dark' }
        : {};
    const block = buildGuidedOnboardingStepBlock({
      cfg,
      currentStep,
      sessionAnswers,
      pathChosen: 'guided',
    });
    assert.match(block, /This block is the authoritative state/, currentStep);
    assert.match(block, /conversation is stale — follow THIS/, currentStep);
  }
});

test('the turn-start hook precedes every onboarding-dependent reference and block selection', () => {
  const source = readFileSync(resolve('src/server.js'), 'utf8');
  const start = source.indexOf('async function buildApolloSystemPrompt');
  const end = source.indexOf('return { systemPrompt:', start);
  const block = source.slice(start, end);
  const hook = block.indexOf('reconcileGuidedOnboardingAtTurnStart');
  assert.ok(hook > 0);
  for (const marker of [
    '_apolloBuildReferenceBlock(slug)',
    '_getApolloGuidedQuestionRailState({ save: true })',
    'buildOnboardingStepBlock(milestones',
  ]) {
    assert.ok(block.indexOf(marker) > hook, `${marker} must follow reconciliation`);
  }
  assert.match(block, /persistGuidedOnboardingState/);
  assert.match(block, /\[apollo:onboarding:reconciliation\]/);
});
