// One-off regeneration of the onboarding golden fixtures (#4961 voice pass).
// Mirrors fixtureCases in src/apollo/onboarding-invariants.test.js exactly.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildGuidedOnboardingStepBlock,
  buildGuidedOnboardingBuildPromptBlock,
  buildGuidedOnboardingPiecesStepBlock,
  buildGuidedCustomElementsStepBlock,
} from '../src/apollo/onboarding-milestones.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(__dirname, '..', 'src', 'apollo', '__fixtures__', 'onboarding-blocks');

const fixtureCases = [
  ['step-qubic-create.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_create' })],
  ['step-qubic-play-vanilla.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla' })],
  ['step-qubic-play-vanilla-fresh.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'qubic_play_vanilla', milestones: { qubicCreatedDuringOnboarding: true } })],
  ['step-q1-fresh.txt', () => buildGuidedOnboardingStepBlock()],
  ['step-q1-with-prior-answer.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' } })],
  ['step-q2-theme-custom-vibe.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'volcano arcade' }, isCustomVibe: true, customElements: 'lava bubbles' })],
  ['step-q2-theme-default-vibe.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' }, isCustomVibe: false })],
  ['step-answers-complete-build-path.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf', q3_theme_chosen: 'dark mode' } })],
  ['step-custom-elements-interjection.txt', () => buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'volcano arcade' }, isCustomVibe: true, customElements: '', vibe: 'volcano arcade' })],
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
  ['step-foundation-orbit-doc.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_orbit_doc' })],
  ['step-foundation-import.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_import' })],
  ['step-foundation-mcp.txt', () => buildGuidedOnboardingStepBlock({ currentStep: 'foundation_mcp' })],
  ['custom-elements-default-vibe.txt', () => buildGuidedCustomElementsStepBlock()],
  ['custom-elements-custom-vibe.txt', () => buildGuidedCustomElementsStepBlock({ vibe: 'volcano arcade' })],
  ['build-prompt-direct.txt', () => buildGuidedOnboardingBuildPromptBlock()],
];

for (const [name, build] of fixtureCases) {
  await writeFile(path.join(fixtureDir, name), build(), 'utf8');
  console.log('wrote', name);
}
