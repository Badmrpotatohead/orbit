// Apollo should react to what the user actually says during guided onboarding, not
// flatly comply. Live failure (see tests/apollo-onboarding-app-icon-correction.test.mjs
// for the full transcript): with a Lunar Moon Base theme already chosen, the user asked
// for "A giant red shoe" as the app icon and Apollo replied with pure flat acceptance --
// "Perfect - I'll use that for the Qubic app icon..." -- no recognition that a giant red
// shoe has nothing to do with a lunar base.
//
// That specific acknowledgement (buildGuidedAppIconOpenText in src/server.js) is a
// deterministic hardcoded string with no model call, so it cannot react to anything --
// fixing it is out of scope for src/apollo/ and is not attempted here (see the report
// for what src/server.js would need).
//
// What IS reachable: the `acknowledge_user_reply_first` invariant in
// src/apollo/onboarding-invariants.js is spliced into EVERY guided-rail step's system
// prompt (via prependOnboardingPositionBlock in src/apollo/onboarding-milestones.js),
// including the model-generated turns that react to a user's just-given answer (Q2
// moving-object, the build-prompt-prepare acknowledgement, and pieces/app-icon side
// replies). This test asserts the wry-incongruity guidance added to that invariant:
// exists, is scoped into onboarding output, carries the required hard constraints
// (comply first, never mock the user, skip when nothing is incongruous), and is
// explicitly excluded from the degraded/failure-path copy.
//
// Source assertions strip `//` comments first (see tests/qubic-build-terminal-capture.test.mjs
// for why a naive substring search is not safe in this repo).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildGuidedOnboardingStepBlock,
  buildGuidedOnboardingBuildPromptBlock,
  buildGuidedOnboardingPiecesStepBlock,
} from '../src/apollo/onboarding-milestones.js';
import { ONBOARDING_INVARIANTS, ONBOARDING_DEGRADED_MODE_DIRECTIVE } from '../src/apollo/onboarding-invariants.js';
import { buildSystemPrompt } from '../src/apollo/system-prompt.js';

const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');

function invariantRule(id) {
  const found = ONBOARDING_INVARIANTS.find((item) => item.id === id);
  assert.ok(found, `invariant ${id} not found`);
  return typeof found.rule === 'function' ? found.rule({ vibe: 'your world' }) : found.rule;
}

const ackRule = invariantRule('acknowledge_user_reply_first');

test('the acknowledge-first invariant carries wry-incongruity guidance with the required constraints', () => {
  // Licence to notice a mismatch, framed as a single dry clause.
  assert.match(ackRule, /genuinely incongruous with something they already established/);
  assert.match(ackRule, /one dry, wry clause/);
  // Hard constraint 1: compliance is immediate and unconditional -- never a negotiation.
  assert.match(ackRule, /immediately do exactly what they asked, no argument, no hedging, no "are you sure"/);
  assert.match(ackRule, /the choice was final the moment they made it/);
  // Hard constraint 2: one beat, not a routine -- skip entirely when nothing is odd.
  assert.match(ackRule, /Skip this entirely when the choice is sensible or unremarkable/);
  assert.match(ackRule, /never do it twice in the same way in one session/);
  // Hard constraint 3: dry about the combination, never mocking the user.
  assert.match(ackRule, /never about them/);
  assert.match(ackRule, /a collaborator enjoying the choice, not a critic tolerating it/);
  // Hard constraint 5: must not leak into failure/degraded copy.
  assert.match(ackRule, /Never do this over a failed, blocked, or degraded step/);
});

test('the wry-incongruity clause reaches real guided-rail model turns, including the build-prompt-prepare acknowledgement', () => {
  // This is the beat closest to the live failure that IS model-generated and IS owned by
  // src/apollo/: the user's two locked answers (world + moving object) get one short
  // acknowledgement sentence here, right after both are captured.
  const buildPrompt = stripComments(buildGuidedOnboardingBuildPromptBlock());
  assert.ok(buildPrompt.includes(ackRule), 'build-prompt-prepare block missing the wry-incongruity guidance');

  const q1 = stripComments(buildGuidedOnboardingStepBlock());
  assert.ok(q1.includes(ackRule), 'q1_vibe block missing the wry-incongruity guidance');

  const q2 = stripComments(buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' } }));
  assert.ok(q2.includes(ackRule), 'q3_theme block missing the wry-incongruity guidance');

  const appIcon = stripComments(buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: null }));
  assert.ok(appIcon.includes(ackRule), 'app_icon_intro block missing the wry-incongruity guidance');
});

test('every guided block that carries the wry-incongruity clause also carries its own failure-path exclusion', () => {
  // The invariant is one string, so the exclusion travels with it everywhere it appears --
  // this pins that relationship so a future edit cannot split the clause from its guard.
  const blocks = [
    buildGuidedOnboardingStepBlock(),
    buildGuidedOnboardingStepBlock({ sessionAnswers: { q1_vibe_chosen: 'golf' } }),
    buildGuidedOnboardingBuildPromptBlock(),
    buildGuidedOnboardingPiecesStepBlock({ currentStep: 'app_icon_intro', piecesPath: null }),
  ].map(stripComments);
  for (const block of blocks) {
    assert.ok(block.includes(ONBOARDING_DEGRADED_MODE_DIRECTIVE), 'block missing the degraded-mode directive');
    assert.match(block, /Never do this over a failed, blocked, or degraded step/);
  }
});

test('the degraded-mode directive itself stays plain -- no wit invited into failure copy', () => {
  assert.doesNotMatch(ONBOARDING_DEGRADED_MODE_DIRECTIVE, /wry|dry clause|joke|Bold\./);
});

test('the wry-incongruity guidance is onboarding-scoped: absent from the general orchestration system prompt', () => {
  const prompt = buildSystemPrompt({
    activeProject: null,
    queueState: { pending: [], running: [], waiting: [] },
    recentCompletions: [],
    serverStatus: {},
    sandboxState: {},
    runningSessions: [],
    capturedAt: new Date().toISOString(),
  });
  assert.doesNotMatch(prompt, /genuinely incongruous with something they already established/);
});
