import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { resolveCanonicalCompletionEvidence } from '../src/canonical-completion-resolver.js';
import { resolveDependencySatisfaction } from '../src/dependency-satisfaction.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import { legacyVerdictFromCanonicalResult } from '../src/local-commit-verdict.js';
import { importErasableTs } from './helpers/load-ts.mjs';

// verdict.ts is erasable-syntax TypeScript. A bare `import ... from '.../verdict.ts'`
// only resolves where Node strips types, which the Electron runner (Node 20.18.3)
// does not. See tests/helpers/load-ts.mjs.
const { resolveMobileVerdict } = await importErasableTs(
  new URL('../orbit-mobile/src/components/mobile/verdict.ts', import.meta.url),
);

const COMMIT = 'a'.repeat(40);

function recorded6305Shape(overrides = {}) {
  return {
    identity: {
      project: 'orbit',
      queueRowId: 10496,
      promptNumber: '6305',
      canonicalRef: 'refs/heads/master',
      baselineCommit: 'b'.repeat(40),
      sourceNode: 'ChrisPC',
      startedAt: '2026-08-13T16:00:00.000Z',
      completedAt: '2026-08-13T16:30:00.000Z',
    },
    candidate: {
      hash: COMMIT,
      exists: true,
      committedAt: '2026-08-13T16:20:00.000Z',
      reachableFromCanonicalRef: true,
      ownedPatchPresentOnCanonicalRef: true,
      attribution: {
        promptNumber: '6305',
        durableQueueRowAttribution: true,
        timeWindowMatches: true,
        sourceNode: 'ChrisPC',
        ownedPatchMatches: true,
      },
    },
    upstream: { required: true, fetchOk: true, containsCommit: false },
    rawEvidence: {
      queueRowId: 10496,
      promptNumber: '6305',
      integration_push_state: 'integrated-awaiting-push',
      push_confirmed_at: null,
    },
    ...overrides,
  };
}

test('q10496 / #6305 integrated-awaiting-push resolves successful but not shipped', () => {
  const result = resolveCanonicalCompletionEvidence(recorded6305Shape());
  assert.equal(result.verdict, 'integrated_not_published');
  assert.equal(result.status, 'integrated_not_published');
  assert.equal(result.finalState, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(result.reason, 'INTEGRATED_NOT_PUBLISHED');
  assert.equal(result.publishState, 'COMMITTED_NOT_PUSHED');
  assert.equal(result.lifecycle.integrated, true);
  assert.equal(result.lifecycle.pushed, false);
  assert.notEqual(result.verdict, 'shipped');
});

test('the same canonical commit becomes shipped only after remote containment', () => {
  const result = resolveCanonicalCompletionEvidence(recorded6305Shape({
    upstream: { required: true, fetchOk: true, containsCommit: true },
  }));
  assert.equal(result.verdict, 'shipped');
  assert.equal(result.status, 'completed');
  assert.equal(result.finalState, 'SHIPPED');
  assert.equal(result.publishState, 'PUSHED');
  assert.equal(result.lifecycle.pushed, true);
});

test('unknown reachability degrades a prior shipped verdict to explicit unproven evidence', () => {
  const input = recorded6305Shape({ existingVerdict: 'shipped', existingTerminalState: 'SHIPPED', existingHeadline: 'Shipped' });
  input.candidate = { ...input.candidate, reachableFromCanonicalRef: 'unknown' };
  const result = resolveCanonicalCompletionEvidence(input);
  assert.equal(result.verdict, 'evidence_incomplete');
  assert.equal(result.status, 'evidence_incomplete');
  assert.equal(result.finalState, 'LOCAL_REACHABILITY_UNKNOWN');
  assert.equal(result.reason, 'LOCAL_REACHABILITY_UNKNOWN');
  assert.doesNotMatch(result.terminalReason.headline, /shipped/i);
});

test('unknown reachability preserves an existing partial verdict', () => {
  const input = recorded6305Shape({ existingVerdict: 'partial', existingTerminalState: 'WORK_NOT_COMMITTED', existingHeadline: 'Partial' });
  input.candidate = { ...input.candidate, reachableFromCanonicalRef: 'unknown' };
  const result = resolveCanonicalCompletionEvidence(input);
  assert.equal(result.verdict, 'partial');
  assert.equal(result.finalState, 'WORK_NOT_COMMITTED');
  assert.equal(result.reason, 'LOCAL_REACHABILITY_UNKNOWN');
});

test('canonical SHIPPED is fail-closed unless its publish state is PUSHED', () => {
  assert.equal(legacyVerdictFromCanonicalResult({ terminalState: 'SHIPPED', publishState: 'COMMITTED_NOT_PUSHED' }), 'integrated_not_published');
  assert.equal(legacyVerdictFromCanonicalResult({ terminalState: 'SHIPPED', publishState: 'PUSH_UNKNOWN' }), 'integrated_not_published');
  assert.equal(legacyVerdictFromCanonicalResult({ terminalState: 'SHIPPED', publishState: 'PUSHED' }), 'shipped');
});

test('integrated-not-published is resolved history, releases dependents, and is not a failure or partial count', () => {
  const pipelineOutcome = projectPipelineOutcome({ finalState: 'INTEGRATED_NOT_PUBLISHED', retryable: false });
  assert.deepEqual(pipelineOutcome, { kind: 'resolved', finalState: 'INTEGRATED_NOT_PUBLISHED', actionAvailable: false });

  const dependency = resolveDependencySatisfaction({
    dependency: '6305',
    queueRows: [{ status: 'integrated_not_published', terminal_reason: JSON.stringify({ state: 'INTEGRATED_NOT_PUBLISHED' }) }],
  });
  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.resolvedState, 'INTEGRATED_NOT_PUBLISHED');

  const mobile = resolveMobileVerdict({ status: 'integrated_not_published', verdict: 'integrated_not_published' });
  assert.equal(mobile.status, 'integrated_not_published');
  assert.equal(mobile.label, 'Integrated, not published');
  assert.notEqual(mobile.status, 'partial');
  assert.notEqual(mobile.status, 'failed');

  const root = join(import.meta.dirname, '..');
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(readFileSync(join(root, 'src/modules/pipeline-item-contract.js'), 'utf8'), context);
  vm.runInContext(readFileSync(join(root, 'src/modules/pipeline-store.js'), 'utf8'), context);
  const presentation = context.OrbitPipelineStore.derivePresentation({ queueRowId: 10496, status: 'integrated_not_published' });
  assert.equal(presentation.section, 'history');
  assert.equal(presentation.badge.label, 'Integrated · awaiting publish');
});

test('queue vocabulary accepts the new verdict while error counting remains limited to partial and failed', () => {
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.match(source, /integrated_not_published: Object\.freeze\(\{ status: 'integrated_not_published'/);
  assert.match(source, /verdict IN \('shipped', 'integrated_not_published', 'partial', 'failed'/);
  assert.match(source, /return verdict === 'partial' \|\| verdict === 'failed'/);
  assert.doesNotMatch(source, /return verdict === 'partial' \|\| verdict === 'failed' \|\| verdict === 'integrated_not_published'/);
});
