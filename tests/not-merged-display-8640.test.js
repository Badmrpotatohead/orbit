import test from 'node:test';
import assert from 'node:assert/strict';
import { notMergedDisplay } from '../src/not-merged-display.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import { completionDimensionProjection } from '../src/completion-dimensions.js';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

// Fields recorded for #8638 (queue row 13357).
function row8638(overrides = {}) {
  return {
    status: 'failed', verdict: 'failed', reportStatus: 'Shipped', report_status: 'Shipped',
    implementationCompleteness: 'complete', verificationStatus: 'verified',
    commitVerifiedHash: '0b0df4d1d', reviewVerdict: 'READY',
    terminalReason: { state: 'FAILED', headline: 'The run ended without a published commit',
      evidence: { publicationConfirmed: false, candidateRefs: ['refs/heads/launch/landing-rewrite'] } },
    notes: 'Pushed 0b0df4d1d to origin/launch/landing-rewrite. PR #110 https://github.com/sivants/orbit/pull/110',
    ...overrides,
  };
}

test('#8638 recorded fields give Not merged with branch and PR #110', () => {
  const nm = notMergedDisplay(row8638());
  assert.equal(nm.label, 'Not merged');
  assert.equal(nm.branch, 'launch/landing-rewrite');
  assert.equal(nm.prNumber, 110);
  assert.match(nm.prUrl, /pull\/110$/);
});

test('verdict and delivery fields are untouched by the display projection', () => {
  const item = row8638();
  const outcome = projectPipelineOutcome(item, [item]);
  assert.equal(outcome.kind, 'not_merged');
  assert.equal(item.verdict, 'failed');
  const dims = completionDimensionProjection(item);
  assert.equal(dims.deliveryStatus, 'not_shipped');
  assert.equal(dims.notMerged.branch, 'launch/landing-rewrite');
});

test('a run with no commit stays Failed', () => {
  const item = row8638({ commitVerifiedHash: null });
  assert.equal(notMergedDisplay(item), null);
  assert.equal(projectPipelineOutcome(item, [item]).kind, 'actionable_failure');
});

test('a commit on no remote branch stays Failed', () => {
  const item = row8638({ terminalReason: { state: 'FAILED', evidence: {} }, notes: 'Done.' });
  assert.equal(notMergedDisplay(item), null);
  assert.equal(projectPipelineOutcome(item, [item]).kind, 'actionable_failure');
});

test('a branch that is the canonical branch is not Not merged', () => {
  const item = row8638({ terminalReason: { state: 'FAILED', evidence: { candidateRefs: ['refs/heads/master'] } }, notes: '' });
  assert.equal(notMergedDisplay(item), null);
});

test('incomplete implementation stays Failed', () => {
  assert.equal(notMergedDisplay(row8638({ implementationCompleteness: 'incomplete' })), null);
});

test('a commit on master stays Shipped', () => {
  const item = row8638({ verdict: 'shipped', status: 'completed', integratedCommitHash: '0b0df4d1d', pushConfirmedAt: '2026-11-30T00:00:00Z' });
  assert.equal(notMergedDisplay(item), null);
  assert.equal(projectPipelineOutcome(item, [item]).kind, 'resolved');
});

test('dashboard badge is orange Not merged, kept out of the failed bucket', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules');
  const mod = { exports: {}, require: (rel) => require(path.resolve(dir, rel)) };
  vm.runInNewContext(fs.readFileSync(path.join(dir, 'pipeline-store.js'), 'utf8'), { module: mod, console });
  const store = mod.exports;
  const item = row8638({ pipelineOutcome: null });
  item.pipelineOutcome = projectPipelineOutcome(item, [item]);
  const presentation = store.derivePresentation(item);
  assert.equal(presentation.badge.label, 'Not merged');
  assert.equal(presentation.badge.className, 'rp-badge-not_merged');
  assert.equal(presentation.filterBucket, 'not_merged');
  const failed = { ...row8638({ commitVerifiedHash: null }) };
  failed.pipelineOutcome = projectPipelineOutcome(failed, [failed]);
  assert.equal(store.derivePresentation(failed).badge.label, 'Failed');
});
