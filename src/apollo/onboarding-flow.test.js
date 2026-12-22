import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGuidedOnboardingStepBlock,
  GUIDED_ONBOARDING_STATE_ORDER,
} from './onboarding-milestones.js';
import {
  buildOnboardingPositionLine,
  buildProgressPayloadFromGuidedState,
  getGuidedSessionAnswers,
  normalizeApolloGuidedOnboardingState,
  recordGuidedOnboardingAnswer,
  transitionGuidedOnboardingState,
} from './onboarding-state.js';

// Hardening plan map:
// A: Golden happy-path coverage pins the intended guided rail from fresh state to complete.
// B: Guard-integrity coverage pins malformed input, illegal transitions, and normalization rules.
// C: KNOWN-BAD coverage documents Maddie's remaining off-script sequences as they behave today.
//
// Flip contract: when the intent layer lands, update the KNOWN-BAD assertions from
// "documents the bug" to "asserts the fix" in this file. Those tests define acceptance.

function freshConfig() {
  return { settings: {} };
}

function stripUpdatedAt(value) {
  const copy = structuredClone(value);
  delete copy.updatedAt;
  return copy;
}

function assertStep(state, currentStep, allowedNextSteps) {
  assert.equal(state.currentStep, currentStep);
  assert.deepEqual(state.allowedNextSteps, allowedNextSteps);
  assert.equal(state.lastUnclassifiedForce, undefined);
}

function assertEmittedPositionMatchesState(cfg, blockArgs) {
  const block = buildGuidedOnboardingStepBlock({ ...blockArgs, cfg });
  const expectedPosition = buildOnboardingPositionLine(cfg);
  assert.equal(block.split('\n').slice(1, 5).join('\n'), expectedPosition);
}

function moveToQ1Vibe(cfg) {
  assert.equal(transitionGuidedOnboardingState(cfg, 'path_choice', { source: 'unit-test' }).ok, true);
  assert.equal(transitionGuidedOnboardingState(cfg, 'qubic_create', { source: 'unit-test' }).ok, true);
  assert.equal(transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', { source: 'qubic-create', force: true }).ok, true);
  assert.equal(transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'qubic-vanilla-played', force: true }).ok, true);
}

test('every v2 guided state emits the matching progress position label', () => {
  const expectedLabelByState = {
    opening: 'Qubic created',
    path_choice: 'Qubic created',
    qubic_create: 'Qubic created',
    qubic_play_vanilla: 'First play',
    q1_vibe: 'Q1 vibe',
    q1_vibe_confirm: 'Q1 vibe',
    q3_theme: 'Q2 moving object',
    build_prompt_prepare: 'Build prompt approval',
    build_prompt_approval: 'Build prompt approval',
    build_prompt_queued: 'Build prompt queued',
    qubic_play_themed: 'Qubic built / play',
    icons_intro: 'Game pieces (Sivants Studio)',
    app_icon_intro: 'App icon (Sivants Studio)',
    icons_embed: 'Extra worlds',
    foundation_agent: 'Agent setup',
    foundation_mcp: 'MCP setup',
    foundation_import: 'First real project',
    foundation_orbit_doc: 'Orbit basics',
    complete: 'Orbit basics',
  };

  assert.deepEqual(Object.keys(expectedLabelByState), GUIDED_ONBOARDING_STATE_ORDER);
  for (const currentStep of GUIDED_ONBOARDING_STATE_ORDER) {
    const block = buildGuidedOnboardingStepBlock({ currentStep });
    const position = block.split('\n').find(line => line.startsWith('POSITION:'));
    assert.ok(position.endsWith(` — ${expectedLabelByState[currentStep]}`), currentStep);
  }
});

test.describe('FIXED by #4799', () => {
  test('classifies first-question back intent without recording it as q1_vibe', () => {
    const cfg = freshConfig();
    moveToQ1Vibe(cfg);

    const result = recordGuidedOnboardingAnswer(cfg, {
      value: 'Ask me the first question again',
      source: 'user',
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'intent');
    assert.equal(result.intent, 'repeat');
    assert.equal(result.state.answers.vibe, null);
    assert.equal(getGuidedSessionAnswers(result.state).q1_vibe_chosen, undefined);
    assert.equal(result.state.currentStep, 'q1_vibe');
  });

  test('classifies q3_theme back intent, clears q1 mirrors, and re-asks Q1', () => {
    const cfg = freshConfig();
    moveToQ1Vibe(cfg);
    assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'golf', source: 'user' }).ok, true);
    cfg.settings.onboardingMilestones = { q1_vibe_chosen: true };
    cfg.settings.apolloOnboardingAnswers = { q1_vibe_chosen: 'golf' };

    const result = recordGuidedOnboardingAnswer(cfg, {
      value: 'You skipped steps! go back',
      source: 'user',
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'intent');
    assert.equal(result.intent, 'back');
    assert.equal(result.state.answers.theme, null);
    assert.equal(getGuidedSessionAnswers(result.state).q3_theme_chosen, undefined);
    assert.equal(result.state.answers.vibe, null);
    assert.equal(result.state.progress.q1_vibe_chosen, false);
    assert.equal(cfg.settings.apolloOnboardingAnswers.q1_vibe_chosen, undefined);
    assert.equal(cfg.settings.onboardingMilestones.q1_vibe_chosen, undefined);
    assertStep(result.state, 'q1_vibe', ['q1_vibe_confirm', 'q3_theme']);

    const normalizedAgain = normalizeApolloGuidedOnboardingState(cfg).state;
    assert.equal(normalizedAgain.answers.vibe, null);
    assertStep(normalizedAgain, 'q1_vibe', ['q1_vibe_confirm', 'q3_theme']);
  });
});

test.describe('KNOWN-BAD: documents remaining broken behavior - flip these when their slices land', () => {
  test('documents that q3_theme cannot transition back to q1_vibe without force today', () => {
    const cfg = freshConfig();
    moveToQ1Vibe(cfg);
    assert.equal(recordGuidedOnboardingAnswer(cfg, { value: 'golf', source: 'user' }).ok, true);

    const result = transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'user' });

    // Should eventually: a guarded back-edge.
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'illegal-transition');
    assert.equal(result.state.currentStep, 'q3_theme');
  });

  test('pins same-step transition behavior without force', () => {
    const cfg = freshConfig();
    moveToQ1Vibe(cfg);

    const result = transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'user' });

    // Current guard permits nextStep === currentStep without force.
    assert.equal(result.ok, true);
    assert.equal(result.state.currentStep, 'q1_vibe');
    assert.deepEqual(result.state.allowedNextSteps, ['q1_vibe_confirm', 'q3_theme']);
  });
});

test.describe('A: golden happy-path guided onboarding flow', () => {
  test('walks the golden guided onboarding path from fresh state to complete', () => {
    const cfg = freshConfig();
    let normalized = normalizeApolloGuidedOnboardingState(cfg);
    assertStep(normalized.state, 'opening', ['path_choice']);

    let transition = transitionGuidedOnboardingState(cfg, 'path_choice', { source: 'user' });
    assert.equal(transition.ok, true);
    assertStep(transition.state, 'path_choice', ['qubic_create', 'complete']);

    cfg.settings.onboardingPath = 'guided';
    normalized = normalizeApolloGuidedOnboardingState(cfg);
    assertStep(normalized.state, 'qubic_create', ['qubic_play_vanilla']);

    transition = transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', { source: 'qubic-create', force: true });
    assert.equal(transition.ok, true);
    assertStep(transition.state, 'qubic_play_vanilla', ['q1_vibe']);

    transition = transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'qubic-vanilla-played', force: true });
    assert.equal(transition.ok, true);
    assertStep(transition.state, 'q1_vibe', ['q1_vibe_confirm', 'q3_theme']);

    let answer = recordGuidedOnboardingAnswer(cfg, { value: 'golf', source: 'user' });
    assert.equal(answer.ok, true);
    assertStep(answer.state, 'q3_theme', ['build_prompt_prepare']);
    assert.equal(answer.state.progress.q1_vibe_chosen, true);
    assertEmittedPositionMatchesState(cfg, {
      currentStep: 'q3_theme',
      sessionAnswers: getGuidedSessionAnswers(answer.state),
      pathChosen: 'guided',
    });

    answer = recordGuidedOnboardingAnswer(cfg, { value: 'dark', source: 'user' });
    assert.equal(answer.ok, true);
    assertStep(answer.state, 'build_prompt_prepare', ['build_prompt_approval']);
    assert.equal(answer.state.buildPromptPrepared, false);

    transition = transitionGuidedOnboardingState(cfg, 'build_prompt_approval', { source: 'user' });
    assert.equal(transition.ok, true);
    assertStep(transition.state, 'build_prompt_approval', ['build_prompt_queued']);
    assert.equal(transition.state.buildPrompt.status, 'ready_for_approval');

    transition = transitionGuidedOnboardingState(cfg, 'build_prompt_queued', { source: 'user' });
    assert.equal(transition.ok, true);
    assertStep(transition.state, 'build_prompt_queued', ['qubic_play_themed']);
    assert.equal(transition.state.buildPromptQueued, true);
    assert.equal(transition.state.progress.qubicBuildQueued, true);

    const appDrivenHops = [
      ['qubic-build-complete', 'qubic_play_themed', ['icons_intro']],
      ['pieces-intro', 'icons_intro', ['app_icon_intro']],
      ['pieces-embed', 'app_icon_intro', ['icons_embed']],
      ['app-icon-embed', 'icons_embed', ['foundation_agent']],
      ['foundation', 'foundation_agent', ['foundation_mcp']],
      ['foundation', 'foundation_mcp', ['foundation_import']],
      ['foundation', 'foundation_import', ['foundation_orbit_doc']],
      ['foundation', 'foundation_orbit_doc', ['complete']],
      ['foundation', 'complete', []],
    ];

    for (const [source, nextStep, allowedNextSteps] of appDrivenHops) {
      transition = transitionGuidedOnboardingState(cfg, nextStep, { source, force: true });
      assert.equal(transition.ok, true, `${source} -> ${nextStep}`);
      assertStep(transition.state, nextStep, allowedNextSteps);
      if (nextStep === 'foundation_import') {
        assertEmittedPositionMatchesState(cfg, {
          currentStep: 'foundation_import',
          sessionAnswers: getGuidedSessionAnswers(transition.state),
          pathChosen: 'guided',
        });
      }
    }

    assert.equal(transition.state.completedOnboarding, true);
    const progress = buildProgressPayloadFromGuidedState(transition.state);
    assert.equal(progress.allDone, true);
  });
});

test.describe('B: guard integrity and normalization', () => {
  test('rejects theme answers before vibe', () => {
    const result = recordGuidedOnboardingAnswer(freshConfig(), {
      answerKey: 'object',
      value: 'dark',
      source: 'user',
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'illegal-transition');
  });

  test('rejects empty and placeholder answers', () => {
    for (const value of ['', '   ', '<answer>']) {
      const cfg = freshConfig();
      moveToQ1Vibe(cfg);
      const result = recordGuidedOnboardingAnswer(cfg, {
        value,
        source: 'user',
      });

      assert.equal(result.ok, false, value);
      assert.equal(result.reason, 'empty-answer', value);
    }
  });

  test('truncates answers at 500 characters', () => {
    const value = 'x'.repeat(525);
    const cfg = freshConfig();
    moveToQ1Vibe(cfg);
    const result = recordGuidedOnboardingAnswer(cfg, {
      value,
      source: 'user',
    });

    assert.equal(result.ok, true);
    assert.equal(result.state.answers.vibe.length, 500);
    // #4968 — normalization slices to 500 (cleanAnswer) then title-cases the lead word.
    assert.equal(result.state.answers.vibe, `X${'x'.repeat(499)}`);
  });

  test('rejects unknown transition step names', () => {
    const result = transitionGuidedOnboardingState(freshConfig(), 'future_step', {
      source: 'unit-test',
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'unknown-step');
  });

  test('normalizes idempotently apart from updatedAt', () => {
    const cfg = freshConfig();
    const first = normalizeApolloGuidedOnboardingState(cfg).state;
    const second = normalizeApolloGuidedOnboardingState(cfg).state;

    assert.deepEqual(stripUpdatedAt(second), stripUpdatedAt(first));
  });

  test('does not pull a forward currentStep backward during normalization', () => {
    const cfg = {
      settings: {
        onboardingPath: 'guided',
        apolloGuidedOnboarding: {
          version: 2,
          currentStep: 'foundation_import',
        },
      },
    };

    const { state } = normalizeApolloGuidedOnboardingState(cfg);

    assert.equal(state.currentStep, 'foundation_import');
    assert.deepEqual(state.allowedNextSteps, ['foundation_orbit_doc']);
  });
});
