import test from 'node:test';
import assert from 'node:assert/strict';
import { createPtyMeaningfulOutputTracker, contextExhaustionEvidence, integratedLiveRunEvidence } from '../src/live-run-settlement.js';

test('#6101 an integrated, attributed live run has settlement evidence without process exit', () => {
  const evidence = integratedLiveRunEvidence({
    integration_method: 'cherry_pick',
    integrated_commit_hash: 'a'.repeat(40),
    run_commit_hash: 'b'.repeat(40),
  });
  assert.deepEqual(evidence, { integrationMethod: 'cherry_pick', integratedCommit: 'a'.repeat(40), attributedCommit: 'b'.repeat(40) });
});

test('new tool output counts once; repeating it is a repaint', () => {
  const tracker = createPtyMeaningfulOutputTracker();
  assert.equal(tracker.observe('Running tool: read_file'), true);
  assert.equal(tracker.observe('Running tool: read_file'), false);
});

test('#6101 context exhaustion has a distinct readable terminal reason', () => {
  const reason = contextExhaustionEvidence('100% context used');
  assert.equal(reason.state, 'CONTEXT_EXHAUSTED');
  assert.match(reason.headline, /context limit/i);
});
