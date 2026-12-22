import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APP_DRIVEN_TRANSITION_SOURCES,
  buildOnboardingPositionLine,
  buildOnboardingAgentDetectionBlock,
  chooseAutoDefaultAgent,
  applyAutoDefaultAgent,
  agentLabelFromId,
  currentGuidedAnswerStep,
  deriveGuidedOnboardingReality,
  isAppDrivenTransitionSource,
  normalizeApolloGuidedOnboardingState,
  normalizeChatSurfaceAnswer,
  normalizeGuidedAnswer,
  recordGuidedOnboardingAnswer,
  transitionGuidedOnboardingState,
} from './onboarding-state.js';

// #4970 — coding-agent auto-default + detection payload for the foundation_agent beat.
test.describe('foundation_agent auto-default', () => {
  const claude = { id: 'claude', label: 'Claude Code', path: 'x' };
  const codex = { id: 'codex', label: 'Codex', path: 'y' };

  test('buildOnboardingAgentDetectionBlock renders the none-found payload', () => {
    assert.equal(buildOnboardingAgentDetectionBlock({ agents: [], foundNames: [], found: false }), [
      'DETECTED AGENTS: none detected',
      'CURRENT DEFAULT: none',
      'NONE FOUND: yes',
    ].join('\n'));
  });

  test('buildOnboardingAgentDetectionBlock renders found agents and the current default', () => {
    assert.equal(buildOnboardingAgentDetectionBlock(
      { agents: [claude, codex], foundNames: ['Claude Code', 'Codex'], found: true },
      { currentDefaultLabel: 'Claude Code' },
    ), [
      'DETECTED AGENTS: Claude Code, Codex',
      'CURRENT DEFAULT: Claude Code',
      'NONE FOUND: no',
    ].join('\n'));
  });

  test('chooseAutoDefaultAgent: one → that one, several → Claude Code, none → null', () => {
    assert.equal(chooseAutoDefaultAgent({ agents: [codex] })?.id, 'codex');
    assert.equal(chooseAutoDefaultAgent({ agents: [codex, claude] })?.id, 'claude');
    assert.equal(chooseAutoDefaultAgent({ agents: [] }), null);
  });

  test('applyAutoDefaultAgent sets a single detected agent when no default exists', () => {
    const cfg = { settings: {} };
    const res = applyAutoDefaultAgent(cfg, { agents: [claude] });
    assert.equal(res.changed, true);
    assert.equal(res.defaultAgentId, 'claude');
    assert.equal(cfg.settings.defaultAgent, 'claude');
  });

  test('applyAutoDefaultAgent prefers Claude Code among several detected', () => {
    const cfg = { settings: {} };
    const res = applyAutoDefaultAgent(cfg, { agents: [codex, claude] });
    assert.equal(res.defaultAgentId, 'claude');
    assert.equal(cfg.settings.defaultAgent, 'claude');
  });

  test('applyAutoDefaultAgent never overwrites an existing explicit default', () => {
    const cfg = { settings: { defaultAgent: 'codex' } };
    const res = applyAutoDefaultAgent(cfg, { agents: [claude] });
    assert.equal(res.changed, false);
    assert.equal(cfg.settings.defaultAgent, 'codex');
  });

  test('applyAutoDefaultAgent is a no-op when nothing is detected', () => {
    const cfg = { settings: {} };
    const res = applyAutoDefaultAgent(cfg, { agents: [] });
    assert.equal(res.changed, false);
    assert.equal(cfg.settings.defaultAgent, undefined);
  });

  test('agentLabelFromId maps ids to registry labels', () => {
    assert.equal(agentLabelFromId('claude'), 'Claude Code');
    assert.equal(agentLabelFromId('antigravity'), 'Antigravity');
    assert.equal(agentLabelFromId('codewhale'), 'CodeWhale');
    assert.equal(agentLabelFromId(null), null);
  });
});

test.describe('foundation_mcp chatSurface answer', () => {
  function foundationMcpConfig() {
    return {
      settings: {
        onboardingPath: 'guided',
        onboardingMilestones: {},
        apolloGuidedOnboarding: {
          version: 2,
          currentStep: 'foundation_mcp',
          answers: { vibe: 'Golf', object: 'a soaring eagle', chatSurface: null },
          progress: {},
        },
      },
      onboarding: { pathChosen: 'guided' },
      projects: {},
    };
  }

  test('normalizes real replies to the three canonical branches', () => {
    assert.equal(normalizeChatSurfaceAnswer('claude.ai'), 'connector');
    assert.equal(normalizeChatSurfaceAnswer('I use ChatGPT'), 'connector');
    assert.equal(normalizeChatSurfaceAnswer('Claude Code in my terminal'), 'terminal');
    assert.equal(normalizeChatSurfaceAnswer('Codex CLI'), 'terminal');
    assert.equal(normalizeChatSurfaceAnswer('right here with you'), 'apollo');
    assert.equal(normalizeChatSurfaceAnswer('somewhere else'), null);
  });

  test('persists connector without weakening MCP completion evidence', () => {
    const cfg = foundationMcpConfig();
    normalizeApolloGuidedOnboardingState(cfg);
    assert.equal(currentGuidedAnswerStep(cfg.settings.apolloGuidedOnboarding)?.answerKey, 'chatSurface');

    const result = recordGuidedOnboardingAnswer(cfg, {
      value: 'claude.ai',
      source: 'user:test',
      answerIntent: 'proceed',
    });

    assert.equal(result.ok, true);
    assert.equal(result.state.answers.chatSurface, 'connector');
    assert.equal(result.state.progress.mcpSetupComplete, false);
    const mcpEvidence = deriveGuidedOnboardingReality(cfg, result.state).evidence
      .find((item) => item.id === 'mcp_connection_configured');
    assert.equal(mcpEvidence.met, false);
  });

  test('terminal and Apollo answers do not satisfy MCP completion without an external session', () => {
    for (const [reply, expected] of [['Claude Code', 'terminal'], ['Apollo', 'apollo']]) {
      const cfg = foundationMcpConfig();
      normalizeApolloGuidedOnboardingState(cfg);
      const result = recordGuidedOnboardingAnswer(cfg, {
        value: reply,
        source: 'user:test',
        answerIntent: 'proceed',
      });

      assert.equal(result.ok, true);
      assert.equal(result.state.answers.chatSurface, expected);
      assert.equal(result.state.progress.mcpSetupComplete, false);
      const mcpEvidence = deriveGuidedOnboardingReality(cfg, result.state).evidence
        .find((item) => item.id === 'mcp_connection_configured');
      assert.equal(mcpEvidence.met, false);
    }
  });

  test('migrates the established legacy answer mirror into the canonical store', () => {
    const cfg = foundationMcpConfig();
    cfg.settings.apolloOnboardingAnswers = { chatSurface: 'terminal' };
    const { state } = normalizeApolloGuidedOnboardingState(cfg);

    assert.equal(state.answers.chatSurface, 'terminal');
    assert.equal(state.progress.mcpSetupComplete, false);
  });
});

function freshConfig() {
  return { settings: {} };
}

// #4968 — deterministic answer normalization at record time.
test.describe('normalizeGuidedAnswer', () => {
  // The exact live cases named in prompt #4968.
  test('strips framing + trailing punctuation and title-cases the live cases', () => {
    assert.equal(normalizeGuidedAnswer('how about basketball?'), 'Basketball');
    assert.equal(normalizeGuidedAnswer('how bout basketball'), 'Basketball');
    assert.equal(normalizeGuidedAnswer('roman chariot race'), 'Roman Chariot Race');
    assert.equal(normalizeGuidedAnswer('maybe under the sea?'), 'Under the Sea');
  });

  test('never normalizes away the substance — only the framing', () => {
    // A bare hedge word IS the substance and must survive.
    assert.equal(normalizeGuidedAnswer('maybe'), 'Maybe');
    // Framing mid-phrase is preserved; only leading framing is peeled.
    assert.equal(normalizeGuidedAnswer('a game about how we play'), 'A Game About How We Play');
  });

  test('collapses whitespace and keeps intentional capitalization', () => {
    assert.equal(normalizeGuidedAnswer('  lets do   space   station  '), 'Space Station');
    assert.equal(normalizeGuidedAnswer('iPhone factory'), 'iPhone Factory');
  });

  test('returns null for empty/placeholder input', () => {
    assert.equal(normalizeGuidedAnswer(''), null);
    assert.equal(normalizeGuidedAnswer('   '), null);
    assert.equal(normalizeGuidedAnswer('<answer>'), null);
  });

  test('recordGuidedOnboardingAnswer persists the normalized value, never the raw framing', () => {
    const cfg = freshConfig();
    assert.equal(transitionGuidedOnboardingState(cfg, 'path_choice', { source: 'unit-test' }).ok, true);
    assert.equal(transitionGuidedOnboardingState(cfg, 'qubic_create', { source: 'unit-test' }).ok, true);
    assert.equal(transitionGuidedOnboardingState(cfg, 'qubic_play_vanilla', { source: 'qubic-create', force: true }).ok, true);
    assert.equal(transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'qubic-vanilla-played', force: true }).ok, true);

    const result = recordGuidedOnboardingAnswer(cfg, { value: 'how about basketball?', source: 'user' });
    assert.equal(result.ok, true);
    assert.equal(result.state.answers.vibe, 'Basketball');
  });
});

test('server.js force transition sources are classified as app-driven', () => {
  // Drift tripwire for src/server.js transitionGuidedOnboardingState(..., { force: true })
  // call sites, including source-variable helpers resolved from their live callers.
  const forcedServerSources = [
    'qubic-create',
    'qubic-create-existing',
    'qubic-vanilla-played',
    'qubic-build-complete',
    'dev-resume',
    'tool:orbit_onboarding_prepare_build_prompt',
    'app:build-send',
    'app:build-phase',
    'pieces-intro',
    'app:pieces-phase',
    'post-worlds',
    'worlds-unlocked',
    'agent-already-configured',
    'app:foundation-phase',
    'foundation',
    'pieces-embed',
    'app-icon-embed',
  ];

  for (const source of forcedServerSources) {
    assert.equal(isAppDrivenTransitionSource(source), true, `missing force source: ${source}`);
    assert.equal(APP_DRIVEN_TRANSITION_SOURCES.has(source), true, `source absent from Set: ${source}`);
  }
});

test('skip-prefixed transition sources are classified as app-driven', () => {
  assert.equal(isAppDrivenTransitionSource('skip:anything'), true);
});

test('unknown forced source still transitions and records lastUnclassifiedForce', () => {
  const cfg = freshConfig();
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const result = transitionGuidedOnboardingState(cfg, 'complete', {
      source: 'future-lazy-force',
      force: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.state.currentStep, 'complete');
    assert.deepEqual(
      {
        source: result.state.lastUnclassifiedForce.source,
        from: result.state.lastUnclassifiedForce.from,
        to: result.state.lastUnclassifiedForce.to,
      },
      { source: 'future-lazy-force', from: 'opening', to: 'complete' },
    );
    assert.match(result.state.lastUnclassifiedForce.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /\[onboarding-state\] unclassified force transition: future-lazy-force opening->complete/);
  } finally {
    console.warn = originalWarn;
  }
});

test('unknown forced source warns once per unique source', () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    transitionGuidedOnboardingState(freshConfig(), 'complete', {
      source: 'repeat-lazy-force',
      force: true,
    });
    transitionGuidedOnboardingState(freshConfig(), 'complete', {
      source: 'repeat-lazy-force',
      force: true,
    });

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /repeat-lazy-force opening->complete/);
  } finally {
    console.warn = originalWarn;
  }
});

test('non-forced illegal transition is still rejected', () => {
  const result = transitionGuidedOnboardingState(freshConfig(), 'q3_theme', {
    source: 'unit-test',
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'illegal-transition');
  assert.equal(result.state.currentStep, 'opening');
});

test('non-forced legal transition still succeeds', () => {
  const result = transitionGuidedOnboardingState(freshConfig(), 'path_choice', {
    source: 'unit-test',
  });

  assert.equal(result.ok, true);
  assert.equal(result.state.currentStep, 'path_choice');
});

test('buildOnboardingPositionLine renders fresh state from progress payload labels', () => {
  assert.equal(buildOnboardingPositionLine(freshConfig()), [
    'POSITION: Step 1 of 13 — Qubic created',
    'DONE: nothing yet',
    'NOT DONE: Qubic created, First play, Q1 vibe, Q2 moving object, Build prompt approval, Qubic built / play, Game pieces (Sivants Studio), App icon (Sivants Studio), Extra worlds, Agent setup, MCP setup, First real project, Orbit basics',
    'THIS TURN: Complete Qubic created.',
  ].join('\n'));
});

test('buildOnboardingPositionLine renders mid-flow state from progress payload labels', () => {
  const cfg = freshConfig();
  cfg.settings.apolloGuidedOnboarding = {
    version: 2,
    currentStep: 'build_prompt_prepare',
    answers: { vibe: 'golf', object: 'a soaring eagle' },
    progress: {},
  };

  assert.equal(buildOnboardingPositionLine(cfg), [
    'POSITION: Step 5 of 13 — Build prompt approval',
    'DONE: Qubic created, First play, Q1 vibe, Q2 moving object',
    'NOT DONE: Build prompt approval, Qubic built / play, Game pieces (Sivants Studio), App icon (Sivants Studio), Extra worlds, Agent setup, MCP setup, First real project, Orbit basics',
    'THIS TURN: Complete Build prompt approval.',
  ].join('\n'));
});

test('buildOnboardingPositionLine renders one-step-remaining state from progress payload labels', () => {
  const cfg = freshConfig();
  cfg.settings.apolloGuidedOnboarding = {
    version: 2,
    currentStep: 'foundation_orbit_doc',
    answers: { vibe: 'golf', object: 'a soaring eagle' },
    progress: {
      qubicBuildQueued: true,
      qubicBuilt: true,
      iconsEmbedded: true,
      appIconSet: true,
      worldsUnlocked: true,
      agentSetupComplete: true,
      mcpSetupComplete: true,
      firstProjectImported: true,
    },
    buildPromptQueued: true,
    buildPrompt: { built: true },
  };

  assert.equal(buildOnboardingPositionLine(cfg), [
    'POSITION: Step 13 of 13 — Orbit basics',
    'DONE: Qubic created, First play, Q1 vibe, Q2 moving object, Build prompt queued, Qubic built / play, Game pieces (Sivants Studio), App icon (Sivants Studio), Extra worlds, Agent setup, MCP setup, First real project',
    'NOT DONE: Orbit basics',
    'THIS TURN: Complete Orbit basics.',
  ].join('\n'));
});
