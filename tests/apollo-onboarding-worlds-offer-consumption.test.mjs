// The extra-worlds offer asked the same question twice and threw away the answer in
// between. Live, from ~/.orbit-sandbox/orbit.log and the config it left behind:
//
//   21:14:22 [apollo:onboarding] guided intent ... kind=proceed reason=explicit-skip
//            -> _advanceGuidedOnboardingPastStep('app_icon_intro') emits the offer
//   21:14:27 [apollo:onboarding] guided intent ... kind=proceed reason=explicit-proceed
//            -> the user's "yes" ... re-emits the offer, in a different wording
//   21:16:51 [apollo:onboarding] guided intent ... kind=proceed reason=explicit-proceed
//   21:16:54 [apollo:onboarding] queued onboarding-action prompt 'unlock-worlds' (row 3)
//
// Only the SECOND yes did anything. The classifier was right both times; the first
// answer was dropped. Cause: the skip path set worldsOfferPending on a guided-state
// object that recordOnboardingStepAttempt had already replaced (normalize builds a
// fresh object and reassigns cfg.settings.apolloGuidedOnboarding), so the flag was
// never saved. The config on disk proves it - appIconStepDeclined, written BEFORE that
// call, is true; worldsOfferPending, written AFTER it, is false. With no outstanding
// offer the driver took its "make an offer" path and asked again, in the third of the
// three independently written copies of the question.
//
// src/server.js is ~75k lines and boots a server on import, so the pure copy builder
// and turn resolver are extracted verbatim from an anchored region and exercised in
// isolation (same technique as tests/apollo-onboarding-build-settlement-gate.test.mjs).
// Against the pre-change server the anchor does not exist and extraction fails, which
// is itself the regression signal. The wiring that cannot be extracted is asserted
// against the source text with // comments stripped first - a naive substring search
// matches the explanatory prose and reports a passing test over broken code
// (tests/qubic-build-terminal-capture.test.mjs makes the same point).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  normalizeApolloGuidedOnboardingState,
  recordOnboardingStepAttempt,
} from '../src/apollo/onboarding-state.js';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const BEGIN = '// [orbit-test-anchor: guided-worlds-offer]';
const END = '// [/orbit-test-anchor: guided-worlds-offer]';

const serverSource = readFileSync(SERVER_PATH, 'utf8');
const stripComments = (s) => s.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
const code = stripComments(serverSource);

function extractAnchoredModule() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(
    start !== -1 && end > start,
    'src/server.js must expose the guided-worlds-offer anchored region (GUIDED_WORLDS_OFFER + buildGuidedWorldsOfferText + guidedWorldsOfferOutstanding + resolveGuidedWorldsOfferTurn)',
  );
  const body = serverSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-guided-worlds-offer-'));
  const file = join(dir, 'guided-worlds-offer.mjs');
  writeFileSync(
    file,
    `${body}\nexport { GUIDED_WORLDS_OFFER, buildGuidedWorldsOfferText, guidedWorldsOfferOutstanding, resolveGuidedWorldsOfferTurn };\n`,
    'utf8',
  );
  return import(pathToFileURL(file).href);
}

const {
  GUIDED_WORLDS_OFFER,
  buildGuidedWorldsOfferText,
  guidedWorldsOfferOutstanding,
  resolveGuidedWorldsOfferTurn,
} = await extractAnchoredModule();

const outstanding = { offerOutstanding: true, worldsUnlocked: false, worldsUnlockDeclined: false };

// ── The answer is consumed ────────────────────────────────────────────────────
test('an affirmative answer to an outstanding offer proceeds to the send gate', () => {
  assert.equal(
    resolveGuidedWorldsOfferTurn({ ...outstanding, stepAction: 'advance' }),
    'send',
    'a "yes" while the offer is on screen must reach the send/queue path',
  );
});

test('an affirmative answer is never spent re-asking the question', () => {
  // The observed bug, stated as an invariant: 'offer' means "emit the question", and
  // no answer to an outstanding offer may resolve to it.
  for (const stepAction of ['advance', 'decline', 'hold', 'capture-content', 'recapture-content']) {
    assert.notEqual(
      resolveGuidedWorldsOfferTurn({ ...outstanding, stepAction }),
      'offer',
      `stepAction=${stepAction} re-asked a question that is already outstanding`,
    );
  }
});

test('an affirmative answer is never dropped into the next phase either', () => {
  // The obvious "just add !worldsOfferPending to the guard" fix produces this instead:
  // the yes falls through to the foundation transition and the worlds are silently lost.
  assert.notEqual(
    resolveGuidedWorldsOfferTurn({ ...outstanding, stepAction: 'advance' }),
    'move-on',
    'a "yes" must not fall through to the foundation phase - that drops the worlds',
  );
});

test('a negative answer declines and moves on', () => {
  assert.equal(resolveGuidedWorldsOfferTurn({ ...outstanding, stepAction: 'decline' }), 'decline');
});

test('the older worldsUnlockApprovalPending flag still counts as outstanding', () => {
  // A session already mid-offer when this change lands must not be stranded.
  assert.equal(guidedWorldsOfferOutstanding({ worldsUnlockApprovalPending: true }), true);
  assert.equal(guidedWorldsOfferOutstanding({ worldsOfferPending: true }), true);
  assert.equal(guidedWorldsOfferOutstanding({ worldsOfferPending: true, worldsUnlocked: true }), false);
  assert.equal(guidedWorldsOfferOutstanding({}), false);
});

test('a non-answer holds rather than guessing', () => {
  assert.equal(resolveGuidedWorldsOfferTurn({ ...outstanding, stepAction: 'hold' }), 'hold');
});

// ── The offer is made exactly when nothing is outstanding ─────────────────────
test('the offer is made only when none is outstanding', () => {
  assert.equal(
    resolveGuidedWorldsOfferTurn({ offerOutstanding: false, stepAction: 'advance' }),
    'offer',
    'a fresh arrival at icons_embed with no offer on screen must be offered the worlds',
  );
});

test('an already-answered step moves on instead of re-offering', () => {
  assert.equal(resolveGuidedWorldsOfferTurn({ worldsUnlocked: true, stepAction: 'advance' }), 'move-on');
  assert.equal(resolveGuidedWorldsOfferTurn({ worldsUnlockDeclined: true, stepAction: 'advance' }), 'move-on');
  // Even a stale outstanding flag cannot resurrect a decided offer.
  assert.equal(
    resolveGuidedWorldsOfferTurn({ ...outstanding, worldsUnlockDeclined: true, stepAction: 'advance' }),
    'move-on',
  );
});

// ── One definition of the copy ────────────────────────────────────────────────
test('the offer copy has a single definition', () => {
  const question = GUIDED_WORLDS_OFFER.question;
  for (const world of GUIDED_WORLDS_OFFER.worlds) {
    assert.ok(question.includes(world), `the offer must name ${world}`);
  }
  // Three call sites used to write this question out in three wordings; the shared
  // opening clause is the fingerprint of all three. Exactly one may survive.
  const copies = code.split('You already have Arcade').length - 1;
  assert.equal(copies, 1, `the offer copy is written out ${copies} times; it must be defined once`);
});

test('a lead-in is prepended, not a second wording of the question', () => {
  assert.equal(buildGuidedWorldsOfferText(), GUIDED_WORLDS_OFFER.question);
  assert.equal(buildGuidedWorldsOfferText('  '), GUIDED_WORLDS_OFFER.question);
  const withLead = buildGuidedWorldsOfferText(`Done — that's your app icon.`);
  assert.ok(withLead.startsWith(`Done — that's your app icon.`));
  assert.ok(withLead.endsWith(GUIDED_WORLDS_OFFER.question), 'the question itself must be reused verbatim');
});

// ── One owner of the pending flag ─────────────────────────────────────────────
test('only the emitter raises worldsOfferPending', () => {
  const raises = code.split(/worldsOfferPending\s*=\s*true/).length - 1;
  assert.equal(raises, 1, `worldsOfferPending is raised in ${raises} places; the emitter must own it`);
});

test('the emitter re-reads the guided state after normalizing', () => {
  // The whole bug: normalize (and recordOnboardingStepAttempt / transitionGuidedOnboardingState,
  // which call it) REPLACE cfg.settings.apolloGuidedOnboarding, so a reference captured
  // earlier is an orphan and its writes are never saved.
  const start = code.indexOf('function _emitGuidedWorldsOffer');
  assert.notEqual(start, -1, '_emitGuidedWorldsOffer not found');
  const body = code.slice(start, code.indexOf('\n  }', start));
  const normalizeAt = body.indexOf('normalizeApolloGuidedOnboardingState(diskConfig)');
  const readAt = body.indexOf('diskConfig.settings.apolloGuidedOnboarding');
  const raiseAt = body.search(/worldsOfferPending\s*=\s*true/);
  const saveAt = body.indexOf('saveConfig(diskConfig)');
  assert.ok(normalizeAt !== -1 && readAt > normalizeAt, 'the state must be read back AFTER normalizing');
  assert.ok(raiseAt > readAt, 'the flag must be raised on the re-read state');
  assert.ok(saveAt > raiseAt, 'the flag must be persisted after it is raised');
});

test('every path that asks the question goes through the emitter', () => {
  // app-icon embed tail, app-icon skip tail, and the icons_embed driver.
  const calls = code.split('_emitGuidedWorldsOffer(').length - 1;
  assert.ok(calls >= 4, `expected the emitter definition plus its three call sites, saw ${calls}`);
  const embedTail = code.slice(code.indexOf('async function _embedGuidedAppIcon'));
  assert.match(
    embedTail.slice(0, embedTail.indexOf('\n  }')),
    /_emitGuidedWorldsOffer\(diskConfig, \{[\s\S]*event: 'app_icon_embedded'/,
    'the app-icon embed tail must emit the offer through the emitter',
  );
  const skipTail = code.slice(code.indexOf(`if (step === 'app_icon_intro') {`, code.indexOf('_advanceGuidedOnboardingPastStep')));
  assert.match(
    skipTail.slice(0, skipTail.indexOf('return { ok: true, skipped:')),
    /_emitGuidedWorldsOffer\(diskConfig\)/,
    'the app-icon skip tail must emit the offer through the emitter',
  );
});

test('the icons_embed driver routes its turn through the resolver', () => {
  const start = code.indexOf(`if (step === 'icons_embed') {`);
  assert.notEqual(start, -1, 'the icons_embed driver branch not found');
  const branch = code.slice(start, start + 4000);
  assert.match(branch, /const worldsTurn = resolveGuidedWorldsOfferTurn\(/, 'the branch must ask the resolver');
  // The bare re-offer guard this replaced is what let an answered offer be re-asked.
  assert.doesNotMatch(
    branch.slice(0, branch.indexOf('_offerQueueApproval')),
    /if \(!guidedState\.worldsUnlocked && !guidedState\.worldsUnlockDeclined\) \{/,
    'the old offer guard, which ignored the pending flag it set, must be gone',
  );
});

// ── The hazard that dropped the flag, against the real state module ──────────
// This test used to assert the OPPOSITE: that a flag written after
// recordOnboardingStepAttempt was silently discarded, with a note to retire it if the
// hazard ever went away. It has. normalizeApolloGuidedOnboardingState now normalizes the
// guided state IN PLACE rather than swapping a fresh object onto the config, so the
// reference a caller took before the call is still the live object afterwards - and so
// are the references held by recordOnboardingStepAttempt / transitionGuidedOnboardingState
// / recordGuidedOnboardingAnswer / recordBuildInputFingerprint / goBack / revise, all of
// which normalize first. The test now guards the fix instead of the bug.
test('a flag written after recordOnboardingStepAttempt still reaches the live state', () => {
  const cfg = {
    settings: { onboardingPath: 'guided', apolloGuidedOnboarding: {} },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  const held = cfg.settings.apolloGuidedOnboarding;
  held.currentStep = 'app_icon_intro';
  held.appIconStepDeclined = true; // before the call
  recordOnboardingStepAttempt(cfg, { step: 'app_icon_intro', action: 'skip_app_icon', outcome: 'declined' });
  held.worldsOfferPending = true; // after the call - and no longer an orphan

  assert.equal(held, cfg.settings.apolloGuidedOnboarding,
    'the state object must be normalized in place, so a held reference never goes stale');
  assert.equal(cfg.settings.apolloGuidedOnboarding.appIconStepDeclined, true);
  assert.equal(cfg.settings.apolloGuidedOnboarding.worldsOfferPending, true,
    'a write after the call must survive - this is the hazard class the in-place normalize retires');
  // The attempt itself still landed, so the fix did not cost the call its own effect.
  assert.ok(Array.isArray(cfg.settings.apolloGuidedOnboarding.stepAttempts));
  assert.equal(cfg.settings.apolloGuidedOnboarding.stepAttempts.at(-1)?.action, 'skip_app_icon');
});

test('the v2 reset still clears stale v1 fields from the in-place object', () => {
  // The one case where in-place normalization must DROP keys rather than merge them:
  // a v1 state is reset wholesale, and none of its ordering-dependent fields may survive
  // just because the object they live on is now reused.
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      apolloGuidedOnboarding: { version: 1, currentStep: 'foundation_import', legacyOnlyField: 'v1' },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  const held = cfg.settings.apolloGuidedOnboarding;
  normalizeApolloGuidedOnboardingState(cfg);
  assert.equal(held, cfg.settings.apolloGuidedOnboarding, 'identity is stable across the reset too');
  assert.equal(held.legacyOnlyField, undefined, 'a v1-only field must not survive the v2 reset');
  assert.notEqual(held.currentStep, 'foundation_import', 'the v1 pointer must not survive the v2 reset');
});

test('the app-icon skip tail no longer raises the flag on its own reference', () => {
  const start = code.indexOf(`if (step === 'app_icon_intro') {`, code.indexOf('_advanceGuidedOnboardingPastStep'));
  assert.notEqual(start, -1, 'the app-icon skip tail not found');
  const tail = code.slice(start, code.indexOf('return { ok: true, skipped:', start));
  assert.doesNotMatch(tail, /gs\.worldsOfferPending/, 'the tail must not touch worldsOfferPending on its own (stale) reference');
  const recordAt = tail.indexOf('recordOnboardingStepAttempt');
  const emitAt = tail.indexOf('_emitGuidedWorldsOffer');
  assert.ok(recordAt !== -1 && emitAt > recordAt, 'the emitter runs after the state object has been replaced, and re-reads it');
});

test('"skip it" at an outstanding offer is consumed as a decline, not held', () => {
  const start = code.indexOf(`turnIntent?.reason === 'explicit-skip'`, code.indexOf('_advanceGuidedQubicPiecesPhase'));
  assert.notEqual(start, -1, 'the explicit-skip override not found in the pieces driver');
  const override = code.slice(start, start + 400);
  assert.match(
    override,
    /step === 'icons_embed' && guidedWorldsOfferOutstanding\(guidedState\)[\s\S]*'decline'/,
    'icons_embed is not a skippable step, so "skip it" used to hold - leaving the offer outstanding and the turn unconsumed',
  );
});
