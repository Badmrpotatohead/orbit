import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { DatabaseSync as Database } from 'node:sqlite';

import {
  PUBLICATION_SHADOW_DECISIONS,
  PUBLICATION_SHADOW_EVENTS,
  PublicationShadowStore,
  createPublicationIntent,
  createPublicationShadowRuntime,
  ensurePublicationShadowSchema,
  evaluatePublicationShadow,
  mapLegacyPublicationEvidence,
  resolveRepositorySerializationIdentity,
} from '../src/publication-shadow.js';
import {
  configurePublicationShadowRuntime,
  observeAutoPush,
  observeBoundedPublisher,
  observeDeadOwnerRecovery,
  observeNormalPublication,
  observeOperatorRecovery,
  observeStalledFinalizingSweep,
  observeTerminalProjection,
  resetPublicationShadowRuntimeForTests,
  withPublicationShadowObservation,
} from '../src/publication-shadow-adapters.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);
const REPOSITORY_IDENTITY = 'git-common-dir:unit-repository';

function intent(overrides = {}) {
  return createPublicationIntent({
    repositoryIdentity: REPOSITORY_IDENTITY,
    project: 'orbit',
    queueRowId: 10912,
    attemptId: 'attempt-1',
    candidateCommit: A,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    baselineCommit: B,
    ...overrides,
  });
}

function fact(eventType, observationKey, payload = {}) {
  return {
    eventType,
    observationKey,
    factKind: 'observed',
    sourceSite: 'test:publication-boundary',
    provenance: { queueRowId: 10912, attemptId: 'attempt-1' },
    payload,
  };
}

function memoryStore() {
  const db = new Database(':memory:');
  ensurePublicationShadowSchema(db);
  return { db, store: new PublicationShadowStore(db) };
}

test.afterEach(() => resetPublicationShadowRuntimeForTests());

test('normal publication produces one intent and one confirmed terminal recommendation', () => {
  const { db, store } = memoryStore();
  const created = store.recordIntent(intent());
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED, 'normal:requested'));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.PREPARED_CANDIDATE, 'normal:prepared', { preparedCommit: C }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.PUSH_ATTEMPTED, 'normal:push-attempt'));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.PUSH_CONFIRMED, 'normal:push-confirmed', { upstreamCommit: C }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM, 'normal:contained', { upstreamCommit: C }));
  const evaluation = store.evaluate(created.intentId);
  assert.equal(evaluation.decision, PUBLICATION_SHADOW_DECISIONS.RECOMMEND_TERMINAL_RECEIPT);
  assert.equal(store.snapshot().intents.length, 1);
  assert.equal(store.snapshot().receipts.length, 1);
  db.close();
});

test('q10912-shaped evidence explains containment without changing the current running verdict', () => {
  const { db, store } = memoryStore();
  const created = store.recordIntent(intent());
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED, 'q10912:request'));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED, 'q10912:dirty-refusal', { writer: 'canonical-ref-publisher', result: 'dirty-checkout-refusal' }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.RECOVERY_OBSERVED, 'q10912:owner-loss', { ownerGone: true }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM, 'q10912:patch-contained', { identityKind: 'stable-patch', exactCommitContained: false }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.TERMINAL_VERDICT_OBSERVED, 'q10912:still-running', { status: 'running', verdict: null }));
  const evaluation = store.evaluate(created.intentId);
  assert.equal(evaluation.decision, PUBLICATION_SHADOW_DECISIONS.RECOMMEND_TERMINAL_RECEIPT);
  assert.equal(evaluation.divergence, 'contained-without-current-terminal-receipt');
  assert.equal(evaluation.diagnosticOnly, true);
  db.close();
});

test('upstream movement after preparation requests re-prepare in the same intent', () => {
  const model = intent();
  const evaluation = evaluatePublicationShadow({
    intent: model,
    events: [
      fact(PUBLICATION_SHADOW_EVENTS.PREPARED_CANDIDATE, 'race:prepared', { baselineCommit: B }),
      fact(PUBLICATION_SHADOW_EVENTS.UPSTREAM_MOVED, 'race:moved', { from: B, to: C }),
    ],
  });
  assert.equal(evaluation.decision, PUBLICATION_SHADOW_DECISIONS.REPREPARE);
  assert.equal(evaluation.intentId, model.intentId);
});

test('genuine conflict preserves exact paths and stops without retry', () => {
  const evaluation = evaluatePublicationShadow({
    intent: intent(),
    events: [fact(PUBLICATION_SHADOW_EVENTS.CONFLICT_DETECTED, 'conflict:one', { conflictingPaths: ['shared.txt', 'src/server.js'], candidatePreserved: true })],
  });
  assert.equal(evaluation.decision, PUBLICATION_SHADOW_DECISIONS.STOP_CONFLICT);
  assert.deepEqual(evaluation.conflictingPaths, ['shared.txt', 'src/server.js']);
  assert.equal(evaluation.retry, false);
});

test('duplicate delivery and complete restart replay are deterministic and idempotent', () => {
  const first = memoryStore();
  const created = first.store.recordIntent(intent());
  const observations = [
    fact(PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED, 'replay:requested'),
    fact(PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM, 'replay:contained'),
  ];
  for (const observation of [...observations, ...observations]) first.store.appendObservation(created.intentId, observation);
  const envelope = first.store.exportReplay();
  const second = memoryStore();
  second.store.replay(envelope);
  second.store.replay(envelope);
  assert.deepEqual(second.store.snapshot(), first.store.snapshot());
  assert.equal(second.store.snapshot().events.length, 2);
  assert.equal(second.store.snapshot().receipts.length, 1);
  first.db.close();
  second.db.close();
});

test('two candidates for one row and attempt remain distinct and contradictory', () => {
  const { db, store } = memoryStore();
  const one = store.recordIntent(intent({ candidateCommit: A }));
  const two = store.recordIntent(intent({ candidateCommit: C }));
  assert.notEqual(one.intentId, two.intentId);
  assert.equal(store.snapshot().intents.length, 2);
  assert.equal(store.diagnostics().intentCounts.contradictory, 2);
  db.close();
});

test('same logical event is idempotent but target and baseline are identity-bearing', () => {
  assert.equal(intent().intentId, intent().intentId);
  assert.notEqual(intent().intentId, intent({ targetRef: 'refs/heads/release' }).intentId);
  assert.notEqual(intent().intentId, intent({ baselineCommit: C }).intentId);
  assert.throws(() => intent({ candidateCommit: 'abc1234' }), /full 40-character/i);
});

test('repository identity reports missing path, missing .git, permission failure, and bare repository explicitly', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-shadow-identity-'));
  const ordinary = join(root, 'ordinary');
  mkdirSync(ordinary);
  const missingPath = resolveRepositorySerializationIdentity({ repositoryPath: join(root, 'absent') });
  const missingGit = resolveRepositorySerializationIdentity({
    repositoryPath: ordinary,
    runGit: () => ({ ok: false, status: 1, stdout: '', stderr: 'not a Git repository' }),
  });
  const permission = resolveRepositorySerializationIdentity({
    repositoryPath: ordinary,
    runGit: () => ({ ok: false, status: 1, stderr: 'Permission denied', error: { code: 'EACCES' } }),
  });
  const bare = resolveRepositorySerializationIdentity({
    repositoryPath: ordinary,
    runGit: (_cwd, args) => args.includes('--is-bare-repository')
      ? ({ ok: true, status: 0, stdout: 'true\n', stderr: '' })
      : ({ ok: true, status: 0, stdout: '.\n', stderr: '' }),
  });
  assert.equal(missingPath.status, 'missing-path');
  assert.equal(missingGit.status, 'missing-dot-git');
  assert.equal(permission.status, 'permission-denied');
  assert.equal(bare.status, 'bare-repository');
  for (const result of [missingPath, missingGit, permission, bare]) {
    assert.equal(result.ok, false);
    assert.equal(result.repositoryIdentity, null);
  }
  rmSync(root, { recursive: true, force: true });
});

test('partial and contradictory legacy fields preserve authority and ambiguity classifications', () => {
  const mapped = mapLegacyPublicationEvidence({
    reported_commit_hash: A,
    commit_verified_hash: B,
    integrated_commit_hash: null,
    integration_method: 'merge',
    integration_push_state: 'pushed',
    push_confirmed_at: null,
    push_ref: 'master',
    verdict: 'shipped',
    terminal_reason: JSON.stringify({ state: 'COMMITTED' }),
    report_status: 'Shipped',
    metadata: JSON.stringify({ worktreeOwnership: { runBranch: 'run/q10912' } }),
  });
  assert.equal(mapped.byField.reported_commit_hash.classification, 'ambiguous_legacy_evidence');
  assert.equal(mapped.byField.commit_verified_hash.classification, 'authoritative_observation');
  assert.equal(mapped.byField.integrated_commit_hash.classification, 'unavailable');
  assert.equal(mapped.byField.verdict.classification, 'downstream_projection');
  assert.ok(mapped.contradictions.some(item => item.kind === 'reported-verified-commit-mismatch'));
  assert.ok(mapped.contradictions.some(item => item.kind === 'push-state-without-confirmation'));
});

test('two current writer attempts for one intent are diagnosed without creating another shadow attempt', () => {
  const { db, store } = memoryStore();
  const created = store.recordIntent(intent());
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED, 'writers:one', { writer: 'finalization-publish' }));
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.WRITER_ATTEMPTED, 'writers:two', { writer: 'run-branch-reconciler' }));
  const diagnostics = store.diagnostics();
  assert.equal(diagnostics.multipleWriterIntents, 1);
  assert.equal(store.snapshot().intents.length, 1);
  db.close();
});

test('adapter storage failure never changes or retries the production action', async () => {
  configurePublicationShadowRuntime({
    enabled: true,
    observe() { throw new Error('shadow storage unavailable'); },
  });
  let calls = 0;
  const result = await withPublicationShadowObservation({
    adapter: 'normal-publication',
    evidence: { queueRowId: 1 },
    productionAction: async () => {
      calls += 1;
      return { decision: 'existing-production-result', nested: { stable: true } };
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, { decision: 'existing-production-result', nested: { stable: true } });
});

test('disabled shadow is a zero-call semantic no-op at every attributed adapter', async () => {
  let calls = 0;
  configurePublicationShadowRuntime({ enabled: false, observe() { calls += 1; } });
  const evidence = Object.freeze({ queueRowId: 1, productionResult: Object.freeze({ ok: true }) });
  for (const adapter of [
    observeNormalPublication,
    observeBoundedPublisher,
    observeDeadOwnerRecovery,
    observeStalledFinalizingSweep,
    observeAutoPush,
    observeOperatorRecovery,
    observeTerminalProjection,
  ]) {
    assert.equal(adapter(evidence), evidence.productionResult);
  }
  const result = await withPublicationShadowObservation({
    adapter: 'normal-publication', evidence, productionAction: async () => evidence.productionResult,
  });
  assert.equal(result, evidence.productionResult);
  assert.equal(calls, 0);
});

test('receipt uniqueness refuses a conflicting second terminal recommendation', () => {
  const { db, store } = memoryStore();
  const created = store.recordIntent(intent());
  store.appendObservation(created.intentId, fact(PUBLICATION_SHADOW_EVENTS.CANDIDATE_CONTAINED_UPSTREAM, 'receipt:contained'));
  store.evaluate(created.intentId);
  const conflict = store.recommendReceipt(created.intentId, { terminalState: 'CONFLICT', reason: 'late contradictory recommendation' });
  assert.equal(conflict.accepted, false);
  assert.equal(conflict.contradiction, true);
  assert.equal(store.snapshot().receipts.length, 1);
  db.close();
});

test('runtime records a cold identity as unavailable and never falls back to slug or path', () => {
  const { db } = memoryStore();
  const runtime = createPublicationShadowRuntime({
    db,
    enabled: true,
    hydrateIdentity: async ({ repositoryPath }) => ({
      ok: false,
      status: 'missing-path',
      repositoryPath,
      repositoryIdentity: null,
      gitCommonDir: null,
    }),
  });
  const result = runtime.observe({
    adapter: 'normal-publication',
    sourceSite: 'finalization-publish:publication-requested',
    repositoryPath: join(tmpdir(), 'definitely-missing-orbit-shadow-repo'),
    project: 'orbit',
    queueRowId: 10,
    attemptId: 'attempt-1',
    candidateCommit: A,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    baselineCommit: B,
    eventType: PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED,
    observationKey: 'unresolved:one',
  });
  assert.equal(result.observed, false);
  assert.equal(result.reason, 'identity-unavailable');
  const diagnostics = runtime.diagnostics();
  assert.equal(diagnostics.unresolvedRepositoryObservations, 1);
  assert.ok(!JSON.stringify(runtime.snapshot()).includes('git-common-dir:orbit'));
  db.close();
});
