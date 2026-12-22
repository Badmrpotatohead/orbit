// Phase 0, Level 1 — deterministic full-path state-machine e2e (no LLM, CI-fast).
//
// This is the completion tripwire the intent-seam redesign (v2 §6/§9) calls the single
// highest-value item: nothing else drives path_choice → create → play → Q1 → Q2 → build →
// themed play → icons → foundation → complete to the end, so every regression in the
// redesign's §1 evidence list shipped green. We test at the INTENT SEAM — feeding intents
// (recorded step attempts / durable evidence) through the REAL machine
// (transitionGuidedOnboardingState in onboarding-state.js, the live control the plan names),
// never puppeteering an LLM or the UI.
//
// It asserts three things the redesign hangs on:
//   1. The whole rail is walkable to `complete`, one legal transition at a time.
//   2. Illegal jumps (skipping the rail) are rejected — the leash holds.
//   3. §5a: a reconciliation pass after an advance never regresses the rail WHEN the
//      advance laid durable evidence, and DOES regress when a pointer move skipped it.
//      That property is the whole point of the §5a "fail-open must write evidence" rule:
//      it turns the reconciliation oscillator into a compile-time-style invariant.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GUIDED_ONBOARDING_STATE_ORDER,
  GUIDED_STATE_NEXT,
} from '../src/apollo/onboarding-milestones.js';
import {
  normalizeApolloGuidedOnboardingState,
  transitionGuidedOnboardingState,
  recordOnboardingEvidence,
  recordOnboardingStepAttempt,
  recordGuidedOnboardingAnswer,
  reconcileGuidedOnboardingAtTurnStart,
  deriveGuidedOnboardingReality,
} from '../src/apollo/onboarding-state.js';

function guidedConfig() {
  const cfg = {
    settings: { onboardingPath: 'guided', onboardingMilestones: {} },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  return cfg;
}

function currentStep(cfg) {
  return cfg.settings.apolloGuidedOnboarding.currentStep;
}

// One rung of the ladder: how to make `from`'s donePredicate true (the same evidence is
// `to`'s entryCondition), then the legal transition to `to`. Where a step has a canonical
// attempt→evidence mapping (SUCCESS_EVIDENCE_BY_ATTEMPT) we drive the real attempt recorder;
// where it doesn't (foundation_mcp, and the constant-gated opening) we record evidence
// directly. This is the intent-seam: an "attempt succeeded" is the recorded outcome of a
// user/app action at a step.
const LADDER = [
  { from: 'opening', to: 'path_choice', evidence: null, source: 'app' },
  { from: 'path_choice', to: 'qubic_create', attempt: ['choose_path', 'succeeded'], source: 'app' },
  { from: 'qubic_create', to: 'qubic_play_vanilla', attempt: ['create_qubic', 'succeeded'], source: 'qubic-create' },
  { from: 'qubic_play_vanilla', to: 'q1_vibe', attempt: ['play_vanilla', 'succeeded'], source: 'app' },
  // vibe/object are recorded as real answers (not just an attempt flag), the way production
  // does — so q1_vibe_confirm auto-satisfies via vibe_answer_did_not_require_confirmation.
  { from: 'q1_vibe', to: 'q3_theme', answer: 'a bouncing basketball', source: 'app' },
  { from: 'q3_theme', to: 'build_prompt_prepare', answer: 'a racing comet', source: 'app' },
  { from: 'build_prompt_prepare', to: 'build_prompt_approval', attempt: ['prepare_build_prompt', 'succeeded'], source: 'app' },
  { from: 'build_prompt_approval', to: 'build_prompt_queued', attempt: ['approve_build_prompt', 'succeeded'], source: 'app' },
  { from: 'build_prompt_queued', to: 'qubic_play_themed', attempt: ['build_qubic', 'succeeded'], source: 'qubic-build-complete' },
  { from: 'qubic_play_themed', to: 'icons_intro', attempt: ['play_themed', 'succeeded'], source: 'app' },
  { from: 'icons_intro', to: 'app_icon_intro', attempt: ['generate_game_pieces', 'succeeded'], source: 'app' },
  { from: 'app_icon_intro', to: 'icons_embed', attempt: ['generate_app_icon', 'succeeded'], source: 'app' },
  { from: 'icons_embed', to: 'foundation_agent', attempt: ['embed_qubic_pieces', 'succeeded'], source: 'app' },
  { from: 'foundation_agent', to: 'foundation_mcp', attempt: ['configure_coding_agent', 'succeeded'], source: 'app' },
  { from: 'foundation_mcp', to: 'foundation_import', evidence: 'mcp_connection_configured', source: 'app' },
  { from: 'foundation_import', to: 'foundation_orbit_doc', attempt: ['import_first_project', 'succeeded'], source: 'app' },
  { from: 'foundation_orbit_doc', to: 'complete', attempt: ['review_orbit_guide', 'succeeded'], source: 'app' },
];

function layEvidence(cfg, rung) {
  if (rung.answer) {
    const res = recordGuidedOnboardingAnswer(cfg, { value: rung.answer });
    assert.equal(res.ok, true, `record answer at ${rung.from} → ${res.reason || 'ok'}`);
  } else if (rung.attempt) {
    const [action, outcome] = rung.attempt;
    const res = recordOnboardingStepAttempt(cfg, { step: rung.from, action, outcome });
    assert.equal(res.ok, true, `record attempt ${rung.from}:${action}:${outcome} → ${res.reason || 'ok'}`);
  } else if (rung.evidence) {
    const res = recordOnboardingEvidence(cfg, { id: rung.evidence });
    assert.equal(res.ok, true, `record evidence ${rung.evidence} → ${res.reason || 'ok'}`);
  }
}

test('the full guided rail is walkable to complete, one legal transition at a time', () => {
  const cfg = guidedConfig();
  assert.equal(currentStep(cfg), 'opening');

  for (const rung of LADDER) {
    assert.equal(currentStep(cfg), rung.from, `expected to be sitting on ${rung.from}`);
    layEvidence(cfg, rung);
    const res = transitionGuidedOnboardingState(cfg, rung.to, { source: rung.source });
    assert.equal(res.ok, true, `transition ${rung.from} → ${rung.to} rejected: ${res.reason || ''}`);
    assert.equal(currentStep(cfg), rung.to, `pointer did not land on ${rung.to}`);
  }

  assert.equal(currentStep(cfg), 'complete');
  assert.equal(cfg.settings.apolloGuidedOnboarding.completedOnboarding, true, 'completion milestone did not fire');
});

test('reconciliation after every legal advance never regresses the rail (§5a)', () => {
  const cfg = guidedConfig();
  for (const rung of LADDER) {
    // Lay the durable evidence for this rung, then advance — but only if the evidence-pure
    // reconciler hasn't already carried us here or past (it legitimately runs AHEAD when a
    // step's evidence is observable, e.g. guided_path_selected from settings). Advancing is
    // fine; the property under test is that it never REGRESSES.
    layEvidence(cfg, rung);
    if (currentStep(cfg) === rung.from) {
      const res = transitionGuidedOnboardingState(cfg, rung.to, { source: rung.source });
      assert.equal(res.ok, true, `transition ${rung.from} → ${rung.to} rejected: ${res.reason || ''}`);
    }
    // The load-bearing §5a property: because each advance laid the durable evidence for the
    // step it left, the reconciler (#5148) finds no hole to yank us back through. A fail-open
    // guard that moved the pointer WITHOUT evidence would trip this into a regression.
    const recon = reconcileGuidedOnboardingAtTurnStart(cfg);
    assert.notEqual(recon.direction, 'regression',
      `reconciliation regressed after advancing to ${rung.to} (from ${recon.from} to ${recon.to})`);
  }
  assert.equal(currentStep(cfg), 'complete');
});

test('illegal rail-skipping jumps are rejected — the advancement leash holds', () => {
  // opening cannot leap to a build step
  const a = guidedConfig();
  assert.equal(transitionGuidedOnboardingState(a, 'build_prompt_queued', { source: 'app' }).ok, false);
  assert.equal(currentStep(a), 'opening');

  // q1_vibe cannot skip straight to build_prompt_prepare (not in its next[])
  const b = guidedConfig();
  recordOnboardingStepAttempt(b, { step: 'path_choice', action: 'choose_path', outcome: 'succeeded' });
  transitionGuidedOnboardingState(b, 'path_choice', { source: 'app' });
  recordOnboardingStepAttempt(b, { step: 'qubic_create', action: 'create_qubic', outcome: 'succeeded' });
  transitionGuidedOnboardingState(b, 'qubic_create', { source: 'app' });
  recordOnboardingStepAttempt(b, { step: 'qubic_play_vanilla', action: 'play_vanilla', outcome: 'succeeded' });
  transitionGuidedOnboardingState(b, 'qubic_play_vanilla', { source: 'qubic-create' });
  recordOnboardingStepAttempt(b, { step: 'q1_vibe', action: 'record_vibe', outcome: 'succeeded' });
  transitionGuidedOnboardingState(b, 'q1_vibe', { source: 'app' });
  assert.equal(currentStep(b), 'q1_vibe');
  const jump = transitionGuidedOnboardingState(b, 'build_prompt_prepare', { source: 'app' });
  assert.equal(jump.ok, false, 'q1_vibe was allowed to skip the rail to build_prompt_prepare');
  assert.equal(currentStep(b), 'q1_vibe');
});

test('a pointer moved past missing evidence oscillates; the same move WITH evidence is stable (§5a)', () => {
  // Get legitimately to qubic_create (path selected), but do NOT lay the scaffold evidence.
  function atQubicCreateWithoutScaffold() {
    const cfg = guidedConfig();
    recordOnboardingStepAttempt(cfg, { step: 'path_choice', action: 'choose_path', outcome: 'succeeded' });
    transitionGuidedOnboardingState(cfg, 'path_choice', { source: 'app' });
    transitionGuidedOnboardingState(cfg, 'qubic_create', { source: 'app' });
    assert.equal(currentStep(cfg), 'qubic_create');
    return cfg;
  }

  // ANTI-PATTERN: a fail-open guard advances the POINTER past qubic_create without laying
  // qubic_project_scaffold_valid. The evidence-pure reconciler sees the hole and yanks the
  // rail back — the subtle oscillation §5a warns about. We pin it so a future guard that
  // does this is caught, not shipped.
  const bad = atQubicCreateWithoutScaffold();
  bad.settings.apolloGuidedOnboarding.currentStep = 'qubic_play_vanilla'; // raw pointer move, no evidence
  const reality = deriveGuidedOnboardingReality(bad, bad.settings.apolloGuidedOnboarding);
  assert.equal(reality.currentStep, 'qubic_create', 'evidence-derived reality should still be qubic_create');
  const badRecon = reconcileGuidedOnboardingAtTurnStart(bad);
  assert.equal(badRecon.direction, 'regression', 'pointer-past-missing-evidence should reconcile as a regression');
  assert.equal(badRecon.to, 'qubic_create');

  // THE RULE: the same advance, but the guard lays durable evidence in the same breath, is
  // reconciliation-stable. This is what every Phase 1 fail-open flip must do.
  const good = atQubicCreateWithoutScaffold();
  recordOnboardingEvidence(good, { id: 'qubic_project_scaffold_valid' });
  const move = transitionGuidedOnboardingState(good, 'qubic_play_vanilla', { source: 'qubic-create' });
  assert.equal(move.ok, true);
  const goodRecon = reconcileGuidedOnboardingAtTurnStart(good);
  assert.notEqual(goodRecon.direction, 'regression', 'evidence-backed advance must not oscillate');
  assert.equal(currentStep(good), 'qubic_play_vanilla');
});

test('the ladder is a legal connected chain opening → complete (no silent gap)', () => {
  // Guards against the ladder drifting out of sync with the real topology. We don't require
  // covering the OPTIONAL q1_vibe_confirm branch (the walk legally shortcuts q1_vibe→q3_theme),
  // but we DO require: start at opening, end at complete, each rung hands off to the next, and
  // every edge is legal per the contract topology. If a future edit reorders the rail, this
  // trips instead of silently walking a stale path.
  assert.equal(LADDER[0].from, 'opening', 'ladder must start at opening');
  assert.equal(LADDER[LADDER.length - 1].to, 'complete', 'ladder must end at complete');
  for (let i = 0; i < LADDER.length; i++) {
    const rung = LADDER[i];
    assert.ok(GUIDED_ONBOARDING_STATE_ORDER.includes(rung.from), `unknown step ${rung.from}`);
    assert.ok((GUIDED_STATE_NEXT[rung.from] || []).includes(rung.to),
      `illegal ladder edge ${rung.from} → ${rung.to} (not in next[])`);
    if (i + 1 < LADDER.length) {
      assert.equal(LADDER[i + 1].from, rung.to, `ladder chain broken after ${rung.from}`);
    }
  }
});

test('saying done with only Qubic keeps Qubic as the first project and reaches the Guide step', () => {
  // 2026-09-13: "done" at the import step with only Qubic registered was rejected on entry to
  // foundation_orbit_doc (first_real_project_imported unmet), but the Guide beat was narrated
  // anyway. The pointer stayed on import, the Guide never pulsed, and opening it did nothing.
  const cfg = guidedConfig();
  for (const rung of LADDER) {
    if (rung.from === 'foundation_import') break;
    layEvidence(cfg, rung);
    const res = transitionGuidedOnboardingState(cfg, rung.to, { source: rung.source });
    assert.equal(res.ok, true, `setup transition ${rung.from} -> ${rung.to}: ${res.reason || ''}`);
  }
  assert.equal(currentStep(cfg), 'foundation_import');

  const blocked = transitionGuidedOnboardingState(cfg, 'foundation_orbit_doc', { source: 'foundation', force: true });
  assert.equal(blocked.ok, false, 'with no real project and no choice recorded, the final step stays closed');
  assert.equal(currentStep(cfg), 'foundation_import');

  cfg.settings.apolloGuidedOnboarding.firstProjectKeptQubic = true;
  const moved = transitionGuidedOnboardingState(cfg, 'foundation_orbit_doc', { source: 'foundation', force: true });
  assert.equal(moved.ok, true, `keeping Qubic must open the final step: ${moved.reason || ''}`);
  assert.equal(currentStep(cfg), 'foundation_orbit_doc');
});
