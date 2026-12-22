import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildProgressPayloadFromGuidedState,
  reconcileGuidedOnboardingAtTurnStart,
  getGuidedSessionAnswers,
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
  recordOnboardingEvidence,
  transitionGuidedOnboardingState,
  deriveGuidedOnboardingReality,
} from '../src/apollo/onboarding-state.js';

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

function withTempProject(name, callback) {
  const root = join(process.cwd(), `.tmp-${name}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(root, { recursive: true });
  try {
    return callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function scaffoldQubic(root) {
  mkdirSync(join(root, 'context'), { recursive: true });
  writeFileSync(join(root, 'context', 'conventions.md'), '# Conventions\n', 'utf8');
  writeFileSync(join(root, 'ORBIT.md'), '# Orbit\n', 'utf8');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log — Qubic\n', 'utf8');
}

function moveToQ1(cfg) {
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.currentStep = 'q1_vibe';
  cfg.settings.apolloGuidedOnboarding.allowedNextSteps = ['q1_vibe_confirm', 'q3_theme'];
  cfg.settings.apolloGuidedOnboarding.vanillaPlayReturned = true;
}

test('Q1-Q2 answers store in persisted app state and Q2 does not complete onboarding', () => {
  const cfg = config();
  moveToQ1(cfg);

  assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'cosmic marble' }).ok, true);
  assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'a racing comet' }).ok, true);

  const state = cfg.settings.apolloGuidedOnboarding;
  // #4968 — record-time normalization title-cases the persisted answers.
  assert.deepEqual(state.answers, {
    vibe: 'Cosmic Marble',
    marks: null,
    object: 'A Racing Comet',
    icon: null,
    chatSurface: null,
  });
  assert.equal(state.currentStep, 'build_prompt_prepare');
  assert.equal(state.completedOnboarding, false);
  assert.equal(cfg.settings.onboardingMilestones.completedOnboarding, undefined);
});

test('reopening normalizes legacy persisted answers without silently moving the pointer', () => {
  const cfg = config();
  cfg.settings.apolloOnboardingAnswers = {
    q1_vibe_chosen: 'tavern',
  };
  cfg.settings.apolloGuidedOnboarding = { version: 2, currentStep: 'q1_vibe' };
  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(state.answers.vibe, 'tavern');
  assert.equal(state.currentStep, 'q1_vibe');
  assert.equal(state.migratedFromMarkersAt !== null, true);
});

test('illegal out-of-order answer transitions do not advance state', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  const result = recordGuidedOnboardingAnswer(cfg, {
    answerKey: 'object',
    value: 'a racing comet',
    source: 'stale-ui',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'illegal-transition');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'opening');
  assert.equal(cfg.settings.apolloGuidedOnboarding.answers.object, null);
});

test('build prompt queued is checked only after queue success transition', () => {
  const cfg = config();
  moveToQ1(cfg);
  for (const value of ['ocean', 'a racing comet']) {
    recordGuidedOnboardingAnswer(cfg, { value });
  }
  transitionGuidedOnboardingState(cfg, 'build_prompt_approval', { source: 'test' });
  let payload = buildProgressPayloadFromGuidedState(cfg.settings.apolloGuidedOnboarding, cfg.settings.onboardingMilestones);
  assert.equal(payload.steps.find(step => step.id === 'qubicBuildQueued').complete, false);

  transitionGuidedOnboardingState(cfg, 'build_prompt_queued', { source: 'queue-success' });
  payload = buildProgressPayloadFromGuidedState(cfg.settings.apolloGuidedOnboarding, cfg.settings.onboardingMilestones);
  assert.equal(payload.steps.find(step => step.id === 'qubicBuildQueued').complete, true);
});

test('build prompt approval state is prepared but not queued after Q2', () => {
  const cfg = config();
  moveToQ1(cfg);
  for (const value of ['ocean', 'a racing comet']) {
    recordGuidedOnboardingAnswer(cfg, { value });
  }

  transitionGuidedOnboardingState(cfg, 'build_prompt_approval', { source: 'app:answers-complete' });
  const state = cfg.settings.apolloGuidedOnboarding;

  assert.equal(state.currentStep, 'build_prompt_approval');
  assert.equal(state.buildPromptPrepared, true);
  assert.equal(state.buildPromptQueued, false);
  assert.equal(state.buildPrompt.status, 'ready_for_approval');
  assert.notEqual(state.progress.qubicBuildQueued, true);
});

test('model marker-shaped legacy text is not needed for session answers', () => {
  const cfg = config();
  moveToQ1(cfg);
  recordGuidedOnboardingAnswer(cfg, { value: 'candyland' });
  // #4968 — record-time normalization title-cases the persisted answer.
  assert.deepEqual(getGuidedSessionAnswers(cfg.settings.apolloGuidedOnboarding), {
    q1_vibe_chosen: 'Candyland',
  });
});

test('progress reads persisted guided state instead of raw milestone tags', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.onboardingMilestones.q1_vibe_chosen = true;
  cfg.settings.onboardingMilestones.qubicBuildQueued = true;

  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  const payload = buildProgressPayloadFromGuidedState(state, cfg.settings.onboardingMilestones);

  assert.equal(state.currentStep, 'opening');
  assert.equal(payload.steps.find(step => step.id === 'q1_vibe_chosen').complete, false);
  assert.equal(payload.steps.find(step => step.id === 'qubicBuildQueued').complete, false);
});

test('completed onboarding archives guided state instead of reviving the tour', () => {
  const cfg = config();
  cfg.settings.onboardingMilestones.qubicBuildQueued = true;

  let result = normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(result.state.currentStep, 'opening');
  assert.equal(result.state.progress.qubicBuildQueued, false);

  cfg.settings.onboardingMilestones.completedOnboarding = true;
  result = normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(result.state, null);
  assert.equal(cfg.settings.apolloGuidedOnboarding, undefined);
  assert.equal(cfg.settings.apolloGuidedOnboardingArchived.currentStep, 'opening');
});

test('turn-start reconciliation advances to qubic_create when guided path has no Qubic project', () => {
  const cfg = config();
  normalizeApolloGuidedOnboardingState(cfg);
  const result = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.equal(result.to, 'qubic_create');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_create');
});

test('progress follows the guided narrative and marks bypassed Extra worlds as optional', () => {
  const cfg = config();
  cfg.settings.apolloGuidedOnboarding = {
    version: 2,
    currentStep: 'foundation_import',
    answers: { vibe: 'Golf', object: 'A Racing Comet' },
    progress: {
      qubicBuildQueued: true,
      qubicBuilt: true,
      iconsEmbedded: true,
      appIconSet: true,
      agentSetupComplete: true,
      mcpSetupComplete: true,
    },
    buildPromptQueued: true,
    buildPrompt: { built: true },
  };

  const payload = buildProgressPayloadFromGuidedState(
    cfg.settings.apolloGuidedOnboarding,
    cfg.settings.onboardingMilestones,
  );
  const worlds = payload.steps.find((step) => step.id === 'worldsUnlocked');
  const current = payload.steps.find((step) => step.current);

  assert.equal(current.id, 'firstProjectImported');
  assert.equal(worlds.complete, true);
  assert.equal(worlds.skipped, true);
  assert.match(worlds.label, /optional.*skipped/i);
});

test('turn-start reconciliation advances to qubic_play_vanilla only when the Qubic scaffold is valid', () => withTempProject('qubic-vanilla', (qubicRoot) => {
  const cfg = config();
  scaffoldQubic(qubicRoot);
  cfg.projects.qubic = { path: qubicRoot, git: { state: 'initialized_committed' } };
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  const result = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.equal(result.to, 'qubic_play_vanilla');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_play_vanilla');
  assert.equal(cfg.settings.onboardingMilestones.qubicCreatedDuringOnboarding, undefined);
}));

test('fresh Qubic creation marks only the normal post-create play path', () => withTempProject('ready-qubic', (qubicRoot) => {
  const cfg = config();
  scaffoldQubic(qubicRoot);
  cfg.projects.qubic = { path: qubicRoot, git: { state: 'initialized_committed' } };
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  recordOnboardingEvidence(cfg, { id: 'qubic_project_scaffold_valid', source: 'test-fixture' });
  const fresh = transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', {
    source: 'qubic-create',
    force: true,
  });
  assert.equal(fresh.ok, true);
  assert.equal(cfg.settings.onboardingMilestones.qubicCreatedDuringOnboarding, true);

  const existing = transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', {
    source: 'qubic-create-existing',
    force: true,
  });
  assert.equal(existing.ok, true);
  assert.equal(cfg.settings.onboardingMilestones.qubicCreatedDuringOnboarding, undefined);
}));

test('reconciliation does not trap users with durable return and build evidence at qubic_play_vanilla', () => withTempProject('qubic-themed', (qubicRoot) => {
  const cfg = config();
  scaffoldQubic(qubicRoot);
  cfg.projects.qubic = { path: qubicRoot, git: { state: 'initialized_committed' } };
  normalizeApolloGuidedOnboardingState(cfg);
  cfg.settings.apolloGuidedOnboarding.qubicProjectShown = true;
  cfg.settings.apolloGuidedOnboarding = {
    version: 2,
    currentStep: 'q3_theme',
    qubicProjectShown: true,
    answers: { vibe: 'golf', object: null },
    vanillaPlayReturned: true,
  };
  let result = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.equal(result.changed, false);

  cfg.settings.apolloGuidedOnboarding = {
    version: 2,
    currentStep: 'build_prompt_queued',
    buildPromptQueued: true,
    qubicProjectShown: true,
    buildPrompt: { built: true, status: 'built' },
    answers: { vibe: 'golf', object: 'a golf ball' },
    vanillaPlayReturned: true,
  };
  result = reconcileGuidedOnboardingAtTurnStart(cfg);
  assert.equal(result.to, 'qubic_play_themed');
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'qubic_play_themed');
}));

test('v1 guided state resets to a fresh v2 shape without migrating ordering-dependent fields', () => {
  const cfg = config();
  cfg.settings.apolloGuidedOnboarding = {
    version: 1,
    currentStep: 'build_prompt_queued',
    qubicProjectShown: true,
    answers: { vibe: 'old vibe', theme: 'old theme' },
    customElements: 'old elements',
    buildPromptQueued: true,
    lastTransitionSource: 'old-source',
  };
  cfg.settings.apolloOnboardingAnswers = {
    q1_vibe_chosen: 'legacy vibe',
    q3_theme_chosen: 'legacy theme',
  };

  const { state } = normalizeApolloGuidedOnboardingState(cfg);

  assert.equal(state.version, 2);
  assert.equal(state.currentStep, 'opening');
  assert.equal(state.answers.vibe, null);
  assert.equal(state.answers.object, null);
  assert.equal(state.customElements, undefined);
  assert.equal(state.buildPromptQueued, false);
  assert.equal(state.lastTransitionSource, undefined);
});

test('back-half progress derives Qubic build and icon completion from artifacts', () => withTempProject('qubic-artifacts', (qubicRoot) => {
  const cfg = config();
  cfg.projects.qubic = {
    path: qubicRoot,
    completion_log: 'COMPLETION_LOG.md',
    hiddenUntilBuilt: true,
  };
  writeFileSync(join(qubicRoot, 'index.html'), [
    '<!doctype html>',
    '<html lang="en" data-theme="light">',
    '<title>Qubic</title>',
    '<style>',
    '  --mark-p1: "stars";',
    '  --mark-p2: "moons";',
    '.cell.x::after { content: var(--mark-p1); color: var(--p1-color); }',
    '</style>',
  ].join('\n'), 'utf8');
  mkdirSync(join(qubicRoot, 'assets', 'images'), { recursive: true });
  writeFileSync(join(qubicRoot, 'assets', 'images', 'piece.png'), 'not-real-png', 'utf8');

  const { state } = normalizeApolloGuidedOnboardingState(cfg);
  const payload = buildProgressPayloadFromGuidedState(state, cfg.settings.onboardingMilestones);

  assert.equal(state.progress.qubicBuilt, true);
  assert.equal(state.progress.iconsEmbedded, true);
  assert.equal(payload.steps.find(step => step.id === 'qubicBuilt').complete, true);
  assert.equal(payload.steps.find(step => step.id === 'iconsEmbedded').complete, true);
}));

test('back-half progress derives agent/import from cfg, but MCP requires the onboarding signal', () => {
  const cfg = config();
  cfg.settings._claudeCliFound = true;
  cfg.servers = [{ name: 'local-mcp' }];
  cfg.projects.qubic = { path: 'C:/Sivants Projects/Orbit/.missing-qubic-test-path' };
  cfg.projects.demo = { path: 'C:/Sivants Projects/Orbit/.missing-demo-test-path', tags: ['demo'] };
  cfg.projects.realapp = { path: 'C:/Sivants Projects/Orbit' };

  const { state } = normalizeApolloGuidedOnboardingState(cfg);

  assert.equal(state.progress.agentSetupComplete, true);
  assert.equal(state.progress.firstProjectImported, true);
  // A pre-existing MCP server (cfg.servers) must NOT count as onboarding MCP setup — onboarding
  // MCP means connecting THIS chat surface to THIS Orbit, which a generic server doesn't prove.
  // A power user with connectors was being auto-skipped past the MCP step.
  assert.equal(state.progress.mcpSetupComplete, false);
});

test('a pre-existing MCP server does not auto-satisfy the foundation_mcp step (no skip)', () => {
  const cfg = config();
  cfg.servers = [{ name: 'local-mcp' }];
  normalizeApolloGuidedOnboardingState(cfg);
  const reality = deriveGuidedOnboardingReality(cfg, cfg.settings.apolloGuidedOnboarding);
  const mcp = reality.evidence.find((e) => e.id === 'mcp_connection_configured');
  assert.equal(mcp?.met, false, 'foundation_mcp was auto-satisfied by a generic MCP server');
});

test('back-half artifact derivation returns false instead of throwing when paths are absent', () => {
  const cfg = config();
  cfg.projects.qubic = { path: 'C:/Sivants Projects/Orbit/.missing-qubic-test-path' };

  const { state } = normalizeApolloGuidedOnboardingState(cfg);

  assert.equal(state.progress.qubicBuilt, false);
  assert.equal(state.progress.iconsEmbedded, false);
  assert.equal(state.progress.mcpSetupComplete, false);
  assert.equal(state.progress.agentSetupComplete, false);
  assert.equal(state.progress.firstProjectImported, false);
});
