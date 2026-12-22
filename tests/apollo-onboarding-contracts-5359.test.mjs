import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  GUIDED_ONBOARDING_STATE_ORDER,
  GUIDED_ONBOARDING_STEP_CONTRACTS,
  ONBOARDING_ANTI_FORK_FORBIDDEN,
  getMachineContract,
  getModelContractBlock,
} from '../src/apollo/onboarding-milestones.js';
import {
  GUIDED_STATE_NEXT,
  canonicalizeBuildInputFingerprintValues,
  deriveEvidenceSnapshot,
  evaluateEvidencePredicate,
  evaluateGuidedOnboardingStepContract,
  normalizeApolloGuidedOnboardingState,
  recordBuildInputFingerprint,
  recordOnboardingEvidence,
  recordOnboardingStepAttempt,
  reviseGuidedOnboardingAnswer,
  transitionGuidedOnboardingState,
} from '../src/apollo/onboarding-state.js';

function config(currentStep = 'opening') {
  const cfg = {
    settings: {
      onboardingPath: 'guided',
      onboardingMilestones: {},
      apolloGuidedOnboarding: {
        version: 2,
        currentStep,
        answers: { vibe: null, object: null, marks: null, icon: null, chatSurface: null },
      },
    },
    onboarding: { pathChosen: 'guided' },
    projects: {},
  };
  normalizeApolloGuidedOnboardingState(cfg);
  return cfg;
}

test('every state-order step has the complete executable contract shape', () => {
  assert.deepEqual(Object.keys(GUIDED_ONBOARDING_STEP_CONTRACTS), GUIDED_ONBOARDING_STATE_ORDER);
  for (const step of GUIDED_ONBOARDING_STATE_ORDER) {
    const contract = getMachineContract(step);
    assert.ok(contract, step);
    assert.deepEqual(Object.keys(contract).sort(), [
      'donePredicate', 'entryCondition', 'forbidden', 'next', 'requiredAction', 'retryMechanism', 'skippable', 'teaching',
    ]);
    assert.equal(typeof contract.entryCondition, 'object', `${step} entry predicate`);
    assert.equal(typeof contract.donePredicate, 'object', `${step} done predicate`);
    assert.equal(typeof contract.requiredAction, 'string', step);
    assert.equal(typeof contract.retryMechanism, 'string', step);
    assert.equal(typeof contract.skippable, 'boolean', step);
    assert.deepEqual(contract.next, GUIDED_STATE_NEXT[step], `${step} topology`);
    assert.equal(contract.forbidden.includes(ONBOARDING_ANTI_FORK_FORBIDDEN), true, step);
  }
  assert.equal(getMachineContract('icons_embed').skippable, false);
  assert.equal(getMachineContract('icons_intro').skippable, true);
  assert.equal(getMachineContract('app_icon_intro').skippable, true);
  assert.equal(getMachineContract('foundation_orbit_doc').skippable, true);
});

test('model projection is present for every step and excludes every machine-only field', () => {
  for (const step of GUIDED_ONBOARDING_STATE_ORDER) {
    const projection = getModelContractBlock(step);
    assert.deepEqual(Object.keys(projection).sort(), ['forbidden', 'requiredAction', 'retryMechanism', 'teaching']);
    assert.equal(projection.forbidden.includes(ONBOARDING_ANTI_FORK_FORBIDDEN), true, step);
    assert.equal('entryCondition' in projection, false, step);
    assert.equal('donePredicate' in projection, false, step);
    assert.equal('next' in projection, false, step);
    assert.equal('skippable' in projection, false, step);
  }
});

test('predicate evaluator fails closed for malformed, empty, unknown, throwing, and duplicate evidence', () => {
  const cfg = config();
  const state = cfg.settings.apolloGuidedOnboarding;
  const snapshot = deriveEvidenceSnapshot(cfg, state);
  assert.throws(() => evaluateEvidencePredicate({ evidence: 'not_registered' }, snapshot), /unknown-evidence-id/);
  assert.throws(() => evaluateEvidencePredicate({ evidence: 'guided_path_selected', constant: true }, snapshot), /malformed-predicate/);
  assert.throws(() => evaluateEvidencePredicate({ allOf: [] }, snapshot), /empty-allOf/);
  assert.throws(() => evaluateEvidencePredicate({ anyOf: [] }, snapshot), /empty-anyOf/);
  assert.throws(() => deriveEvidenceSnapshot(cfg, state, {
    registry: [{ id: 'throws', step: 'opening', observe: () => { throw new Error('boom'); } }],
  }), /throwing-evidence-observer/);
  assert.throws(() => deriveEvidenceSnapshot(cfg, state, {
    registry: [
      { id: 'duplicate', step: 'opening', observe: () => ({ met: true }) },
      { id: 'duplicate', step: 'opening', observe: () => ({ met: true }) },
    ],
  }), /duplicate-evidence-id/);
});

test('production predicate violations emit structured identifiers and remain unmet', () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const cfg = config();
    const traces = [];
    const snapshot = deriveEvidenceSnapshot(cfg, cfg.settings.apolloGuidedOnboarding, { trace: (event) => traces.push(event) });
    const result = evaluateEvidencePredicate({ evidence: 'not_registered' }, snapshot);
    assert.equal(result.met, false);
    assert.deepEqual(result.unmetEvidenceIds, ['not_registered']);
    assert.deepEqual(traces, [{ type: 'onboarding-contract-violation', code: 'unknown-evidence-id', evidenceId: 'not_registered' }]);
    assert.equal(JSON.stringify(traces).includes('user'), false);
  } finally {
    if (before === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = before;
  }
});

test('attempt-ring eviction never removes durable success evidence and non-success outcomes satisfy nothing', () => {
  const cfg = config('qubic_create');
  assert.equal(recordOnboardingStepAttempt(cfg, {
    step: 'qubic_create', action: 'create_qubic', outcome: 'succeeded', at: '2026-01-01T00:00:00.000Z',
  }).ok, true);
  for (let index = 0; index < 50; index += 1) {
    recordOnboardingStepAttempt(cfg, {
      step: 'qubic_create', action: 'create_qubic', outcome: 'failed', at: `2026-01-02T00:00:${String(index).padStart(2, '0')}.000Z`,
    });
  }
  const state = cfg.settings.apolloGuidedOnboarding;
  assert.equal(state.stepAttempts.length, 50);
  assert.equal(state.stepAttempts.some((attempt) => attempt.outcome === 'succeeded'), false);
  assert.equal(state.stepEvidence.qubic_project_scaffold_valid.met, true);
  assert.equal(evaluateEvidencePredicate(
    { evidence: 'qubic_project_scaffold_valid' },
    deriveEvidenceSnapshot(cfg, state),
  ).met, true);

  const fresh = config('foundation_mcp');
  recordOnboardingStepAttempt(fresh, { step: 'foundation_mcp', action: 'generate_mcp_guide', outcome: 'started' });
  recordOnboardingStepAttempt(fresh, { step: 'foundation_mcp', action: 'generate_mcp_guide', outcome: 'failed' });
  assert.equal(evaluateGuidedOnboardingStepContract(
    fresh,
    fresh.settings.apolloGuidedOnboarding,
    'foundation_mcp',
  ).donePredicate.met, false);
  assert.equal(recordOnboardingStepAttempt(fresh, {
    step: 'foundation_mcp', action: 'embed_qubic_pieces', outcome: 'succeeded',
  }).reason, 'unknown-step-action-pair');
});

test('optional confirmation and terminal predicates do not stall a valid guided walk', () => {
  const cfg = config('q1_vibe_confirm');
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Golf';
  assert.equal(evaluateGuidedOnboardingStepContract(cfg, cfg.settings.apolloGuidedOnboarding, 'opening').donePredicate.met, true);
  assert.equal(evaluateGuidedOnboardingStepContract(cfg, cfg.settings.apolloGuidedOnboarding, 'q1_vibe_confirm').donePredicate.met, true);

  recordOnboardingEvidence(cfg, { id: 'onboarding_complete', source: 'test' });
  assert.equal(evaluateGuidedOnboardingStepContract(cfg, cfg.settings.apolloGuidedOnboarding, 'complete').entryCondition.met, true);
  assert.equal(evaluateGuidedOnboardingStepContract(cfg, cfg.settings.apolloGuidedOnboarding, 'complete').donePredicate.met, true);
});

test('entry-condition rejection is typed and holds the current pointer', () => {
  const cfg = config('opening');
  const result = transitionGuidedOnboardingState(cfg, 'q1_vibe', { source: 'app', force: true });
  assert.deepEqual({
    ok: result.ok,
    reason: result.reason,
    currentStep: result.currentStep,
    requestedStep: result.requestedStep,
    unmetEvidenceIds: result.unmetEvidenceIds,
  }, {
    ok: false,
    reason: 'entry-condition-unmet',
    currentStep: 'opening',
    requestedStep: 'q1_vibe',
    unmetEvidenceIds: ['vanilla_play_return_recorded'],
  });
  assert.equal(cfg.settings.apolloGuidedOnboarding.currentStep, 'opening');
});

test('fingerprints are canonical, immutable per stage, and preserve stage history', () => {
  const cfg = config('build_prompt_prepare');
  const state = cfg.settings.apolloGuidedOnboarding;
  state.answers.vibe = '  ocean   world  ';
  state.answers.object = 'a soaring eagle';
  state.pieces = { selected: { x: 'C:\\tmp\\x.png', o: 'C:\\tmp\\o.png' }, appIcon: 'C:\\tmp\\app.png' };

  const canonical = canonicalizeBuildInputFingerprintValues(cfg, state);
  assert.equal(canonical.vibe, 'Ocean World');
  assert.equal(canonical.object, 'A Soaring Eagle');
  assert.match(canonical.marks, /^x:asset:[0-9a-f]{8}\|o:asset:[0-9a-f]{8}$/);
  assert.match(canonical.icon, /^asset:[0-9a-f]{8}$/);
  assert.doesNotMatch(JSON.stringify(canonical), /C:\\\\tmp/);

  const prepared = recordBuildInputFingerprint(cfg, 'prepared', { at: '2026-01-01T00:00:00.000Z' }).fingerprint;
  cfg.settings.apolloGuidedOnboarding.answers.vibe = 'Tavern';
  const preparedAgain = recordBuildInputFingerprint(cfg, 'prepared', { at: '2026-02-01T00:00:00.000Z' });
  assert.equal(preparedAgain.written, false);
  assert.deepEqual(preparedAgain.fingerprint, prepared);
  const queued = recordBuildInputFingerprint(cfg, 'queued', { at: '2026-03-01T00:00:00.000Z' }).fingerprint;
  cfg.settings.apolloGuidedOnboarding.answers.object = 'a racing comet';
  const built = recordBuildInputFingerprint(cfg, 'built', { at: '2026-04-01T00:00:00.000Z' }).fingerprint;
  assert.notDeepEqual(prepared.values, queued.values);
  assert.notDeepEqual(queued.values, built.values);
  assert.deepEqual(cfg.settings.apolloGuidedOnboarding.buildInputFingerprints.prepared, prepared);
  assert.deepEqual(cfg.settings.apolloGuidedOnboarding.buildInputFingerprints.queued, queued);
});

test('revision after queue preserves evidence and marks mismatch; prepared revision clears only the draft', () => {
  const queuedCfg = config('build_prompt_queued');
  const queuedState = queuedCfg.settings.apolloGuidedOnboarding;
  queuedState.answers.vibe = 'Golf';
  queuedState.answers.object = 'A Soaring Eagle';
  queuedState.buildPromptQueued = true;
  queuedState.buildPrompt = { ...queuedState.buildPrompt, status: 'queued', prepared: true, queued: true, promptId: 42 };
  recordOnboardingEvidence(queuedCfg, { id: 'qubic_build_completed', source: 'test-build' });
  recordBuildInputFingerprint(queuedCfg, 'queued');
  const beforeEvidence = structuredClone(queuedCfg.settings.apolloGuidedOnboarding.stepEvidence);
  const revision = reviseGuidedOnboardingAnswer(queuedCfg, { answerKey: 'vibe', value: 'Ocean', source: 'test' });
  assert.equal(revision.ok, true);
  assert.equal(revision.buildInputMismatch, true);
  assert.equal(revision.state.currentStep, 'build_prompt_queued');
  assert.equal(revision.state.buildPrompt.promptId, 42);
  assert.deepEqual(revision.state.stepEvidence, beforeEvidence);
  assert.equal(reviseGuidedOnboardingAnswer(queuedCfg, { answerKey: 'marks', value: 'stars' }).reason, 'unknown-answer-key');
  assert.equal(reviseGuidedOnboardingAnswer(queuedCfg, { answerKey: 'icon', value: 'ship' }).reason, 'unknown-answer-key');

  const preparedCfg = config('build_prompt_approval');
  const preparedState = preparedCfg.settings.apolloGuidedOnboarding;
  preparedState.answers.vibe = 'Golf';
  preparedState.answers.object = 'A Soaring Eagle';
  preparedState.buildPromptPrepared = true;
  preparedState.buildPrompt = {
    ...preparedState.buildPrompt,
    status: 'ready_for_approval', prepared: true, draftBody: 'old', approvalId: 'a1', approvalCard: { title: 'old' },
  };
  recordBuildInputFingerprint(preparedCfg, 'prepared');
  const preparedFingerprint = structuredClone(preparedCfg.settings.apolloGuidedOnboarding.buildInputFingerprints.prepared);
  const preparedRevision = reviseGuidedOnboardingAnswer(preparedCfg, { answerKey: 'object', value: 'a racing comet', source: 'test' });
  assert.equal(preparedRevision.ok, true);
  assert.equal(preparedRevision.buildStage, 'prepared-not-queued');
  assert.equal(preparedRevision.state.currentStep, 'build_prompt_approval');
  assert.equal(preparedRevision.state.buildPrompt.status, 'idle');
  assert.equal(preparedRevision.state.buildPrompt.approvalCard, null);
  assert.equal(preparedRevision.state.revisionRequiresRebuild, undefined);
  assert.deepEqual(preparedRevision.state.buildInputFingerprints.prepared, preparedFingerprint);
});

test('source guards cover direct pointer writes, foundation predicates, and icons_embed non-skippability', () => {
  const stateSource = readFileSync(resolve('src/apollo/onboarding-state.js'), 'utf8');
  const directAssignments = [...stateSource.matchAll(/state\.currentStep\s*=(?!=)\s*/g)];
  assert.equal(directAssignments.length, 1);
  const helperStart = stateSource.indexOf('function applyGuidedStepPointer');
  assert.ok(directAssignments[0].index > helperStart && directAssignments[0].index < stateSource.indexOf('}', helperStart));

  const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
  const foundationStart = serverSource.indexOf('function _firstGuidedFoundationStep');
  const foundationEnd = serverSource.indexOf('// ── Auto-path piece generation', foundationStart);
  const foundationBlock = serverSource.slice(foundationStart, foundationEnd);
  assert.match(foundationBlock, /evaluateGuidedOnboardingStepContract/);
  assert.doesNotMatch(foundationBlock, /progress\.mcpSetupComplete|progress\.agentSetupComplete|progress\.firstProjectImported/);
  assert.match(foundationBlock, /chatSurface === 'connector'/);
  assert.match(foundationBlock, /_emitMcpGuideCardIf\('foundation_mcp', chatSurface\)/);
  assert.match(serverSource, /machineContract\?\.skippable !== true/);
  assert.doesNotMatch(serverSource.match(/const registeredSkippableSteps = new Set\(\[[\s\S]*?\]\);/)?.[0] || '', /icons_embed/);
});
