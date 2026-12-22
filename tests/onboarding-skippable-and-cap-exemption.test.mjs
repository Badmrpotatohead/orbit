// Two regressions from one guided-onboarding run that dead-ended at 10/13.
//
// 1. SKIPPABLE DRIFT. "Which steps can be skipped" lives in two places: the machine contract
//    (GUIDED_ONBOARDING_STEP_CONTRACTS) and a hardcoded Set in the skip handler in server.js.
//    foundation_mcp was skippable:true in the contract, and its skip handler was fully written,
//    but it was missing from the Set — so "skip mcp setup" classified as explicit-skip, fell out
//    at the skip-intent-required guard, and onboarding could never pass the MCP step.
//
// 2. CAP EXEMPTION SCOPE. The apollo_chat rolling spend cap exempted only the Q1/Q2 question
//    rail, not the rest of onboarding, so a first run was hard-blocked mid-flow and told
//    "no action needed". Onboarding is bounded and one-time, and a user inside it cannot reach
//    Apollo chat for anything else, so the whole flow is exempt — but ONLY while it is live.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GUIDED_ONBOARDING_STEP_CONTRACTS } from '../src/apollo/onboarding-milestones.js';
import { isGuidedOnboardingEngaged } from '../src/apollo/onboarding-state.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every hardcoded skippable Set in server.js matches the machine contract', () => {
  const src = readFileSync(join(repoRoot, 'src/server.js'), 'utf8');
  // There are THREE sources of truth for "which steps can be skipped": the contract, the Set in
  // _advanceGuidedOnboardingPastStep, and registeredSkippableSteps at the turn dispatch. Two of
  // the three were missing foundation_mcp. Check every copy, not a named one.
  const sets = [...src.matchAll(/(?:const\s+(?:skippable|registeredSkippableSteps)\s*=\s*new Set\(\[)([\s\S]*?)\]\)/g)];
  assert.ok(sets.length >= 2, `expected at least 2 skippable Sets in server.js, found ${sets.length}`);

  const inContract = Object.entries(GUIDED_ONBOARDING_STEP_CONTRACTS)
    .filter(([, v]) => v?.skippable === true)
    .map(([k]) => k)
    .sort();

  sets.forEach((m, i) => {
    const inCode = [...m[1].matchAll(/'([a-z0-9_]+)'/g)].map((x) => x[1]).sort();
    assert.deepEqual(inCode, inContract,
      `skippable Set #${i + 1} drifted from the contract — a step marked skippable in the contract `
      + 'but absent from a Set is silently unskippable, which dead-ends onboarding');
  });
});

test('foundation_mcp is skippable, since a terminal-only user must be able to finish', () => {
  assert.equal(GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_mcp.skippable, true);
});

test('the spend-cap exemption applies only while guided onboarding is live', () => {
  assert.equal(isGuidedOnboardingEngaged({ settings: { onboardingPath: 'guided' } }), true,
    'mid-onboarding must be exempt');

  // Each of these ends onboarding, so the cap must re-engage — no permanent bypass.
  for (const [label, cfg] of [
    ['onboardingComplete', { settings: { onboardingPath: 'guided', onboardingComplete: true } }],
    ['completedOnboarding milestone', { settings: { onboardingPath: 'guided', onboardingMilestones: { completedOnboarding: true } } }],
    ['firstLaunchCompleted', { settings: { onboardingPath: 'guided' }, firstLaunchCompleted: true }],
    ['power path', { settings: { onboardingPath: 'power' } }],
    ['no onboarding', { settings: {} }],
  ]) {
    assert.equal(isGuidedOnboardingEngaged(cfg), false, `${label} must NOT be exempt`);
  }
});

test('the first-project step forbids inventing a tour', () => {
  const forbidden = GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_import.forbidden.join(' ').toLowerCase();
  assert.match(forbidden, /sidebar tour/, 'a live run had Apollo offer a "quick sidebar tour" that does not exist');
  assert.match(GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_import.requiredAction, /New Project/);
  // Apollo cannot create projects — its tool surface is read-only. Only an MCP-connected AI can.
  assert.match(GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_import.requiredAction, /Only when the user connected an external AI over MCP/);
  assert.match(GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_import.requiredAction, /Import/);
  assert.match(GUIDED_ONBOARDING_STEP_CONTRACTS.foundation_import.requiredAction, /top left/i);
});
