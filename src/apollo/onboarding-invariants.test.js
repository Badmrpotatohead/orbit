import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildGuidedOnboardingStepBlock,
  buildGuidedOnboardingBuildPromptBlock,
  buildGuidedOnboardingPiecesStepBlock,
} from './onboarding-milestones.js';
import {
  ONBOARDING_DEGRADED_MODE_DIRECTIVE,
  ONBOARDING_INVARIANTS,
} from './onboarding-invariants.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, '__fixtures__', 'onboarding-blocks');

const fixtureCases = [
  ['step-qubic-create.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_create' })],
  ['step-qubic-play-vanilla.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla' })],
  ['step-qubic-play-vanilla-fresh.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla', milestones: { qubicCreatedDuringOnboarding: true } })],
  ['step-q1-fresh.txt', () => buildGuidedOnboardingStepBlock()],
  ['step-q2-object.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' } })],
  ['step-answers-complete-build-path.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf', q3_theme_chosen: 'a soaring eagle' } })],
  ['step-path-power.txt', () => buildGuidedOnboardingStepBlock({ pathChosen: 'power' })],
  ['pieces-icons-intro-null.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: null })],
  ['pieces-app-icon-intro-null.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: null })],
  ['pieces-icons-embed-null.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_embed', piecesPath: null })],
  ['pieces-icons-intro-guided.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: 'guided' })],
  ['pieces-app-icon-intro-guided.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: 'guided' })],
  ['pieces-icons-embed-guided.txt', () => buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_embed', piecesPath: 'guided' })],
  ['step-current-icons-intro-null.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'icons_intro', piecesPath: null })],
  ['step-current-app-icon-intro-guided.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'app_icon_intro', piecesPath: 'guided' })],
  ['step-current-icons-embed-guided.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'icons_embed', piecesPath: 'guided' })],
  ['step-foundation-agent.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_agent' })],
  ['step-foundation-agent-found-claude.txt', () => buildGuidedOnboardingStepBlock({
    currentStep: 'foundation_agent',
    agentDetection: { agents: [{ id: 'claude', label: 'Claude Code', path: 'x' }], foundNames: ['Claude Code'], found: true },
    agentDefaultLabel: 'Claude Code',
  })],
  ['step-foundation-agent-found-multi.txt', () => buildGuidedOnboardingStepBlock({
    currentStep: 'foundation_agent',
    agentDetection: { agents: [{ id: 'claude', label: 'Claude Code', path: 'x' }, { id: 'codex', label: 'Codex', path: 'y' }], foundNames: ['Claude Code', 'Codex'], found: true },
    agentDefaultLabel: 'Claude Code',
  })],
  ['step-foundation-orbit-doc.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_orbit_doc' })],
  ['step-foundation-import.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_import' })],
  ['step-foundation-mcp.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_mcp' })],
  ['build-prompt-direct.txt', () => buildGuidedOnboardingBuildPromptBlock()],
];

const expandedInvariantRules = () => ONBOARDING_INVARIANTS.flatMap(invariant => {
  if (typeof invariant.rule !== 'function') return [invariant.rule];
  return [
    invariant.rule({ vibe: 'your world' }),
    invariant.rule({ vibe: 'volcano arcade' }),
  ];
});

const stepOutputs = () => ({
  build_prompt_prepare: buildGuidedOnboardingBuildPromptBlock(),
  icons_intro: [
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: null }),
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: 'guided' }),
  ].join('\n'),
  app_icon_intro: [
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: null }),
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: 'guided' }),
  ].join('\n'),
  icons_embed: [
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_embed', piecesPath: null }),
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_embed', piecesPath: 'guided' }),
  ].join('\n'),
  qubic_create: buildGuidedOnboardingStepBlock({ currentStep: 'qubic_create' }),
  qubic_play_vanilla: buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla' }),
  qubic_play_themed: buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_themed', sessionAnswers: { q1_vibe_chosen: 'golf', q3_theme_chosen: 'a soaring eagle' } }),
  foundation_agent: buildGuidedOnboardingStepBlock({ currentStep: 'foundation_agent' }),
  foundation_orbit_doc: buildGuidedOnboardingStepBlock({ currentStep: 'foundation_orbit_doc' }),
  foundation_import: buildGuidedOnboardingStepBlock({ currentStep: 'foundation_import' }),
  foundation_mcp: buildGuidedOnboardingStepBlock({ currentStep: 'foundation_mcp' }),
  q1_vibe: buildGuidedOnboardingStepBlock(),
  q3_theme: [
    buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' } }),
    buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'volcano arcade' } }),
  ].join('\n'),
});

test('onboarding builder output matches golden fixtures byte-for-byte', async () => {
  for (const [fixtureName, build] of fixtureCases) {
    const expected = await readFile(path.join(fixtureDir, fixtureName), 'utf8');
    assert.equal(build(), expected, fixtureName);
  }
});

test('every guided onboarding block includes a position block', () => {
  for (const [fixtureName, build] of fixtureCases) {
    assert.match(build(), /^\nPOSITION: Step \d+ of \d+ — /, fixtureName);
  }
});

test('every guided onboarding block includes degraded-mode guidance', () => {
  for (const [fixtureName, build] of fixtureCases) {
    assert.ok(build().includes(ONBOARDING_DEGRADED_MODE_DIRECTIVE), fixtureName);
  }
});

test('onboarding invariant ids are unique', () => {
  const ids = ONBOARDING_INVARIANTS.map(invariant => invariant.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('qubic_create opening beat contains mandatory user-facing elements', () => {
  const block = buildGuidedOnboardingStepBlock({ currentStep: 'qubic_create' });
  const userFacingLine = block.split('\n').find(line => line.startsWith('"First,'));
  assert.doesNotMatch(userFacingLine, /I'm Apollo\./);
  assert.match(block, /tiny demo game called Qubic/);
  assert.match(block, /3D tic-tac-toe: four stacked 4x4 boards/);
  assert.match(block, /76 ways to win, Parker Brothers, 1964/);
  assert.match(block, /see Orbit work end to end before touching real code/);
  assert.match(block, /context files, ORBIT\.md, and a completion log already set up/);
  assert.match(block, /Ready to start\?"/);
  assert.doesNotMatch(userFacingLine, /app-driven|state|Pipeline ritual/i);
});

test('qubic_create enforces same-turn creation without stall claims', () => {
  const block = buildGuidedOnboardingStepBlock({ currentStep: 'qubic_create' });
  assert.match(block, /same turn/);
  assert.match(block, /announce the result in that same reply/);
  assert.match(block, /Projects, Tools, Qubic, and Arcade/);
  assert.match(block, /Do NOT say "I have initiated"/);
});

test('pre-existing Qubic path opens without reintroducing Apollo', () => {
  const block = buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla' });
  assert.doesNotMatch(block, /I'm Apollo\./);
  assert.match(block, /Qubic is already set up as a tiny demo project/);
  assert.match(block, /built with Orbit's conventions/);
  assert.match(block, /Open it in Arcade, play a round/);
  assert.doesNotMatch(block, /Ready to start\?/);
});

test('fresh Qubic path keeps the normal post-create play instruction', () => {
  const block = buildGuidedOnboardingStepBlock({
    currentStep: 'qubic_play_vanilla',
    milestones: { qubicCreatedDuringOnboarding: true },
  });
  assert.doesNotMatch(block, /I'm Apollo\./);
  assert.match(block, /Done - I created Qubic for you/);
  assert.match(block, /Projects list/);
  assert.match(block, /Tools/);
  assert.match(block, /default mode, Arcade/);
  assert.match(block, /existing message-reference highlights/);
  assert.match(block, /No new highlight mechanism is needed or implied/);
});

test('play and vibe blocks forbid invented future-step forks', () => {
  const blocks = [
    buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla' }),
    buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_themed', sessionAnswers: { q1_vibe_chosen: 'golf', q3_theme_chosen: 'a soaring eagle' } }),
    buildGuidedOnboardingStepBlock({ currentStep: 'q1_vibe' }),
  ];
  for (const block of blocks) {
    assert.match(block, /FORBIDDEN ACTIONS: Offer only this current/);
    assert.match(block, /Never name or offer a future step/);
    assert.match(block, /alternative or branch/);
  }
});

test('foundation_agent beat carries a detection payload and branches without guessing', () => {
  const none = buildGuidedOnboardingStepBlock({ currentStep: 'foundation_agent' });
  // Machine payload present (same family as POSITION), defaulting to none-found.
  assert.match(none, /\nDETECTED AGENTS: none detected\n/);
  assert.match(none, /\nCURRENT DEFAULT: none\n/);
  assert.match(none, /\nNONE FOUND: yes\n/);
  // Real transition beat: close Qubic, get an affirmative before branching, hand to MCP.
  assert.match(none, /CLOSING the Qubic arc/);
  assert.match(none, /until the user gives an affirmative/);
  assert.match(none, /connecting their own AI \(Claude, ChatGPT, or Cursor\) to Orbit over MCP/);
  // No tier teaching (invariant id agent_beat_no_tier_teaching).
  assert.match(none, /Do NOT explain model tiers, routing, or per-tier model choices/);
  assert.doesNotMatch(none, /fast-versus-smart routing\.[^\n]*runs when/); // sanity: single line only

  const found = buildGuidedOnboardingStepBlock({
    currentStep: 'foundation_agent',
    agentDetection: { agents: [{ id: 'claude', label: 'Claude Code', path: 'x' }], foundNames: ['Claude Code'], found: true },
    agentDefaultLabel: 'Claude Code',
  });
  assert.match(found, /\nDETECTED AGENTS: Claude Code\n/);
  assert.match(found, /\nCURRENT DEFAULT: Claude Code\n/);
  assert.match(found, /\nNONE FOUND: no\n/);
});

test('guided UI control references include spatial cues', () => {
  const piecesOffer = buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: null });
  assert.match(piecesOffer, /Approve button just below the message/);
  assert.match(piecesOffer, /Approve button just below this message/);

  const piecesLoaded = buildGuidedOnboardingPiecesStepBlock({ currentStep: 'icons_intro', piecesPath: 'guided' });
  assert.match(piecesLoaded, /Pick Winners tab and use "Send to Apollo" there/);
  assert.match(piecesLoaded, /Send to Apollo button in that Pick Winners area/);

  const anyBlock = buildGuidedOnboardingStepBlock();
  assert.match(anyBlock, /feedback flag in the top bar/);
  assert.match(anyBlock, /include where it is relative to the message or screen/);
});

test('app-icon Image Mode guidance and live composer avoid invisible asset context', async () => {
  const block = buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: null });
  assert.match(block, /prompts must carry STYLE DESCRIPTORS ONLY/);
  assert.match(block, /Do not reference other assets, game pieces, prior generated images/);

  const serverSource = await readFile(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(serverSource, /Hit \*\*Use this\*\* just below this message/);
  assert.doesNotMatch(serverSource, /Hit \*\*Use this\*\* and I'll load it into Icon Gen/);
});

test('concrete onboarding invariants appear in their emitted step blocks', () => {
  const outputs = stepOutputs();
  for (const invariant of ONBOARDING_INVARIANTS) {
    for (const step of invariant.appliesTo) {
      if (step === 'all_guided') continue;
      const rule = typeof invariant.rule === 'function'
        ? invariant.rule({ vibe: 'your world' })
        : invariant.rule;
      assert.ok(outputs[step], `missing output fixture for step ${step}`);
      assert.ok(outputs[step].includes(rule), `${invariant.id} missing from ${step}`);
    }
  }
});

test('emitted Do NOT and Never prohibition lines are registered in the invariant table', () => {
  const invariantRules = expandedInvariantRules();
  const emittedLines = fixtureCases
    .map(([, build]) => build())
    .join('\n')
    .split('\n')
    .filter(line => /\b(?:Do NOT|Never|NEVER|do NOT|do not|never)\b/.test(line));

  for (const line of new Set(emittedLines)) {
    assert.ok(
      invariantRules.includes(line),
      `unregistered onboarding prohibition line: ${line}`
    );
  }
});
