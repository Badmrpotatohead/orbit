import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import {
  ONBOARDING_PROGRESS_STEPS,
  buildGuidedOnboardingStepBlock,
  parseOnboardingMilestone,
} from '../src/apollo/onboarding-milestones.js';

const forbiddenBeforeCustomizationComplete = [
  'orbit_create_qubic',
  'orbit_status',
  'orbit_get_completions',
  'orbit_queue_prompt',
  'project directory',
  'repository',
  'registered projects',
  'onboarding docs unavailable',
];

function assertDoesNotContain(haystack, needles, label) {
  const text = String(haystack);
  for (const needle of needles) {
    assert.equal(
      text.includes(needle),
      false,
      `${label} must not contain "${needle}"`,
    );
  }
}

function assertContains(haystack, needles, label) {
  const text = String(haystack);
  for (const needle of needles) {
    assert.equal(
      text.includes(needle),
      true,
      `${label} must contain "${needle}"`,
    );
  }
}

const q1Locked = buildGuidedOnboardingStepBlock({
  sessionAnswers: { q1_vibe_chosen: 'candyland' },
  pathChosen: 'guided',
});
assert.match(q1Locked, /Guided rail Q2 of 2/);
assert.match(q1Locked, /Light mode or dark mode/);
assertDoesNotContain(q1Locked, forbiddenBeforeCustomizationComplete, 'Q1 locked next block');

const beforeBuildBlocks = [
  [{}, 'Q1 block'],
  [{ q1_vibe_chosen: 'candyland' }, 'Q2 block'],
];

for (const [sessionAnswers, label] of beforeBuildBlocks) {
  const block = buildGuidedOnboardingStepBlock({ sessionAnswers, pathChosen: 'guided' });
  assertDoesNotContain(block, forbiddenBeforeCustomizationComplete, label);
  assert.equal(block.includes('<answer>'), false, `${label} must not contain marker placeholders`);
  assert.equal(block.includes('[MILESTONE:vibe|'), false, `${label} must not suggest generic vibe markers`);
}

assert.equal(parseOnboardingMilestone('q1_vibe_chosen', 'candyland'), null);
assert.equal(parseOnboardingMilestone('vibe', 'candyland'), null);
assert.equal(parseOnboardingMilestone('marks', 'stars'), null);
assert.equal(parseOnboardingMilestone('theme', 'dark'), null);
assert.equal(parseOnboardingMilestone('icon', 'cube'), null);
assert.equal(parseOnboardingMilestone('', 'candyland'), null);
assert.equal(parseOnboardingMilestone('q1_vibe_chosen', ''), null);
assert.equal(parseOnboardingMilestone('q1_vibe_chosen', '<answer>'), null);
assert.equal(parseOnboardingMilestone('unknown_milestone', 'value'), null);

const afterCustomization = buildGuidedOnboardingStepBlock({
  sessionAnswers: {
    q1_vibe_chosen: 'candyland',
    q3_theme_chosen: 'dark toggle',
  },
  pathChosen: 'guided',
});
assertContains(afterCustomization, [
  'Orbit itself creates the project, drafts the prompt, and queues the build',
], 'After customization build block');

assert.equal(ONBOARDING_PROGRESS_STEPS.length, 13);
assert.deepEqual(ONBOARDING_PROGRESS_STEPS.map(step => step.id), [
  'qubic_create',
  'qubic_play_vanilla',
  'q1_vibe_chosen',
  'q3_theme_chosen',
  'qubicBuildQueued',
  'qubicBuilt',
  'iconsEmbedded',
  'appIconSet',
  'worldsUnlocked',
  'agentSetupComplete',
  'orbitBasicsRead',
  'firstProjectImported',
  'mcpSetupComplete',
]);

const chatJs = readFileSync(new URL('../src/chat.js', import.meta.url), 'utf8');
assertContains(chatJs, [
  'apolloGuidedQuestionRail',
  'const tools         = apolloGuidedQuestionRail',
  '!apolloGuidedQuestionRail',
], 'Guided rail /chat guard');

const serverJs = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
assertContains(serverJs, [
  'guidedQuestionRail: isGuidedQuestionRail',
  'const toolGuidance = isGuidedQuestionRail ? []',
  'const dedupedTools = tools.filter',
  'const actionMarkerBlock = isOnboarding && !isGuidedQuestionRail',
  'apolloGuidedOnboarding',
  'apolloOnboardingAnswers',
], 'Guided rail assembled Apollo payload guard');
assert.equal(
  serverJs.includes('MILESTONE:${nextKey}|<answer>'),
  false,
  'Server must not keep the old placeholder milestone instruction',
);

console.log('apollo onboarding rail regression checks passed');
