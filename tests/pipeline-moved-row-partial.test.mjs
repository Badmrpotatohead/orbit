// A row moved to another node and graded Partial there.
//
// studioanchor-reach #598 (q12581) was moved from the PC to the Mac mini, ran
// there, and the Mac reported Partial with commit 27cfd7e1f on a relay branch.
// The PC's history card said "This job didn't produce any work." — the moved
// row has no local commit evidence, so partialOutcome fell through to 'no-work'.
// The relay record below is that row's, copied from the queue database.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const policySource = fs.readFileSync(path.join(root, 'src/modules/pipeline-action-policy.cjs'), 'utf8');
const feed = require('../src/modules/pipeline-action-policy.cjs');

// The page loads the policy as a classic script with no `module` binding.
function loadPagePolicy() {
  const context = vm.createContext({ console });
  context.globalThis = context;
  context.window = context;
  vm.runInContext(policySource, context, { filename: 'pipeline-action-policy.cjs' });
  return context.OrbitPipelineActionPolicy;
}

const relayMove = {
  relayPromptId: 'move-1790828237979-05441d38',
  state: 'partial',
  targetNodeId: '337968c1-0a1a-4477-bf58-9dd8845fd147',
  targetNodeLabel: 'Orbit-Chriss-Mac-mini.local — as danceos',
  promptNumber: '598',
  exitCode: 0,
  verdict: 'partial',
  commit: '27cfd7e1fedee06e604088b9e343b01629ff05fd',
  branch: 'orbit/relay/move-1790828237979-05441d38-20261001-002718',
  relayBranch: 'orbit/relay/move-1790828237979-05441d38-20261001-002718',
};

const movedRow = {
  id: 'done-studioanchor-reach-q12581',
  queueRowId: 12581,
  project: 'studioanchor-reach',
  status: 'partial',
  displayStatus: 'partial',
  verdict: 'partial',
  finalState: 'MOVED',
  relayMoveOrigin: true,
  relayMove,
  notes: 'Resolved from queue-row.',
};

for (const [label, surface] of [['feed', feed], ['page', loadPagePolicy()]]) {
  test(`${label}: a moved Partial row names the node instead of claiming no work`, () => {
    const outcome = surface.partialOutcome(movedRow);
    assert.equal(outcome.situation, 'moved-to-node');
    assert.match(outcome.sentence, /^Moved to Orbit-Chriss-Mac-mini\.local/);
    assert.match(outcome.sentence, /commit 27cfd7e1fe on branch orbit\/relay\/move-1790828237979-05441d38/);
    assert.doesNotMatch(outcome.sentence, /didn't produce any work/);
    assert.ok(!outcome.actionOrder.includes('retry'), 'retry would re-run work the other node already did');
  });

  test(`${label}: a moved row with no commit still says where it went`, () => {
    const outcome = surface.partialOutcome({ ...movedRow, relayMove: { ...relayMove, commit: null, branch: null, relayBranch: null } });
    assert.equal(outcome.sentence, 'Moved to Orbit-Chriss-Mac-mini.local — as danceos. It ran there and reported a partial result.');
  });

  test(`${label}: a local commitless Partial is unchanged`, () => {
    const { relayMoveOrigin, relayMove: _move, ...local } = movedRow;
    assert.equal(surface.partialOutcome(local).situation, 'no-work');
  });
}
