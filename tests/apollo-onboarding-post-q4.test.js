import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildGuidedOnboardingStepBlock,
  buildGuidedOnboardingBuildPromptBlock,
} from '../src/apollo/onboarding-milestones.js';
import {
  ONBOARDING_WORKFLOW_TOOL_NAMES,
} from '../src/apollo/onboarding-workflow-tools.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverSrc = readFileSync(resolve(root, 'src/server.js'), 'utf8');
const dashboardSrc = readFileSync(resolve(root, 'src/dashboard.html'), 'utf8');
const mobileApolloSrc = readFileSync(resolve(root, 'src/modules/mobile-apollo.js'), 'utf8');

test('Q2 question payload does not include future build instructions', () => {
  const block = buildGuidedOnboardingStepBlock({
    sessionAnswers: {
      q1_vibe_chosen: 'candyland',
    },
  });

  assert.match(block, /What one object should move through your world/i);
  assert.doesNotMatch(block, /setup is complete/i);
  assert.doesNotMatch(block, /Call orbit_status/);
  assert.doesNotMatch(block, /orbit_create_qubic/);
  assert.doesNotMatch(block, /orbit_get_completions with project qubic and count 1/);
  assert.doesNotMatch(block, /queue_prompt for project qubic/);
  assert.doesNotMatch(block, /Your setup is complete!/);
});

test('completed Q1-Q2 answers keep onboarding in build prompt phase', () => {
  const block = buildGuidedOnboardingStepBlock({
    sessionAnswers: {
      q1_vibe_chosen: 'candyland',
      q3_theme_chosen: 'a racing comet',
    },
  });

  assert.equal(block, buildGuidedOnboardingBuildPromptBlock());
  assert.match(block, /Orbit owns the approval\/build handoff/);
  assert.match(block, /Do NOT mention Pipeline, approval, a card, a button, a queue/);
  assert.doesNotMatch(block, /ACTION:queue_prompt/);
  assert.doesNotMatch(block, /calling queue_prompt/);
});

test('build tools are exposed only after app state has all customization answers', () => {
  assert.match(serverSrc, /isBuildPromptPhase:\s*answersComplete/);
  assert.match(serverSrc, /isGuidedQuestionRail:\s*!answersComplete/);
  assert.match(serverSrc, /isGuidedQuestionRail\s*=\s*railState\.isGuidedQuestionRail/);
  assert.match(serverSrc, /if \(isGuidedQuestionRail && !ONBOARDING_WORKFLOW_TOOL_NAMES\.has\(t\.name\)\) return false/);
  assert.match(serverSrc, /ONBOARDING_WORKFLOW_TOOL_DEFS/);
  assert.match(serverSrc, /_createGuidedQubicProjectStep/);
  assert.match(serverSrc, /await _installQubicProjectShared\?\.\(\{[\s\S]*hiddenUntilBuilt: false,[\s\S]*allowDuringGuidedCreate: true,[\s\S]*PROJECT_REGISTRATION_SOURCES\.GUIDED_QUBIC/);
  assert.match(serverSrc, /_prepareGuidedQubicBuildPrompt/);
  assert.match(serverSrc, /api\/onboarding\/qubic-build\/approve/);
});

test('Apollo onboarding prompt builder normalizes pseudo and not-yet-registered slugs before guard', () => {
  assert.deepEqual([...ONBOARDING_WORKFLOW_TOOL_NAMES].sort(), [
    'orbit_onboarding_answer',
    'orbit_onboarding_continue',
    'orbit_onboarding_prepare_build_prompt',
    'orbit_onboarding_status',
  ]);

  const wrapperStart = serverSrc.indexOf('function apolloContextChatHandler');
  const wrapperEnd = serverSrc.indexOf('await withApolloContext', wrapperStart);
  const wrapperBlock = serverSrc.slice(wrapperStart, wrapperEnd);
  const fnStart = serverSrc.indexOf('async function buildApolloSystemPrompt');
  assert.ok(fnStart > 0, 'buildApolloSystemPrompt not found');
  assert.match(wrapperBlock, /const normalizedProject = normalizeApolloContextSlug\(req\.body\?\.project, config\)/);
  assert.match(wrapperBlock, /if \(normalizedProject\) req\.body\.project = normalizedProject;\s*else delete req\.body\.project;/);
  assert.match(serverSrc, /const APOLLO_PSEUDO_SLUGS = new Set\(\['global'\]\)/);
  assert.match(serverSrc, /if \(slug && !config\.projects\[slug\]\) \{\s*const err = new Error\('Project not found'\)/);
});

test('Apollo prompt builder skips hardcoded orbit context when orbit project is absent', () => {
  const fnStart = serverSrc.indexOf('async function buildApolloSystemPrompt');
  const recentOrbitStart = serverSrc.indexOf('// -- Recent Orbit completions', fnStart);
  assert.ok(fnStart > 0 && recentOrbitStart > fnStart, 'buildApolloSystemPrompt context block not found');
  const contextBlock = serverSrc.slice(fnStart, recentOrbitStart);

  assert.match(contextBlock, /const hasOrbitProject = Boolean\(config\.projects\?\.orbit\);/);
  assert.match(contextBlock, /const unavailableOrbitStateContext = \{ recentCompletions: \{ unavailable: true, entries: \[\] \} \};/);
  assert.match(contextBlock, /const orbitState = slug === 'orbit'\s*\?\s*activeState\s*:\s*\(hasOrbitProject\s*\?\s*await assembleContext\(config, \{\s*activeProjectSlug: 'orbit'/);
  assert.match(contextBlock, /:\s*unavailableOrbitStateContext\);/);
});




test('mobile Apollo chat uses the shared authenticated route and Luna contract', () => {
  assert.match(mobileApolloSrc, /_apollo:\s*true/);
  assert.match(mobileApolloSrc, /\/api\/apollo\/chat/);
  assert.match(serverSrc, /requireApolloMobileToken:\s*requireMobileToken/);
  assert.doesNotMatch(serverSrc, new RegExp('mountMobile' + 'ChatRoutes'));
});


