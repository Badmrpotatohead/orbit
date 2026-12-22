import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';

test('mixed finalization fixture counts only canonical actionable failures', () => {
  const fixture = [
    { queueRowId: 1, finalState: 'SHIPPED', retryable: true }, // formerly failed, reconciled shipped
    { queueRowId: 2, finalState: 'COMPLETED_ELSEWHERE', retryable: true },
    { queueRowId: 3, finalState: 'EVIDENCE_INCOMPLETE' },
    { queueRowId: 4, finalState: 'FAILED', retryable: false }, // dismissed/resolved server-side
    { queueRowId: 5, finalState: 'FAILED', retryable: true },
  ].map(item => ({ ...item, pipelineOutcome: projectPipelineOutcome(item) }));

  assert.equal(fixture.filter(item => item.pipelineOutcome.kind === 'actionable_failure').length, 1);
  assert.equal(fixture.filter(item => item.pipelineOutcome.kind === 'review').length, 1);
  assert.deepEqual(
    fixture.filter(item => item.pipelineOutcome.kind === 'actionable_failure').map(item => item.queueRowId),
    [5],
  );
});

test('legacy status or a missing final state never manufactures a red error', () => {
  assert.equal(projectPipelineOutcome({ status: 'failed', verdict: 'failed' }).kind, 'neutral');
  assert.equal(projectPipelineOutcome({ status: 'partial', verdict: 'partial' }).kind, 'neutral');
});

test('the server projects outcomes after reconciliation and the client shares that exact set', async () => {
  const [route, pipeline] = await Promise.all([
    readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8'),
  ]);
  assert.match(route, /for \(const item of items\) applyPipelineOutcome\(item\);/);
  assert.match(pipeline, /pipelineOutcome\?\.kind === 'actionable_failure'/);
  assert.doesNotMatch(pipeline, /item\.verdict === 'partial'/);
});
