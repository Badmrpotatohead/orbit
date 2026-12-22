import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  decideInitialDependencyPlacement,
  resolveDependencySatisfaction,
} from '../src/dependency-satisfaction.js';
import { analyzeWaitingDependencyResolution } from '../src/queue.js';
import { performQueuedPromptReview } from '../src/prompt-review-flow.js';

const shipped7039Projection = {
  number: '7039',
  status: 'completed',
  finalState: 'SHIPPED',
  commit: '6611d3ca4',
  hasImplementationCommit: true,
  flags: ['db-completed-git-shipped'],
};

test('#7044 stays dispatchable when durable projection proves pruned dependency #7039 landed', () => {
  const dependency = resolveDependencySatisfaction({
    dependency: '7039',
    queueRows: [],
    projectionEntry: shipped7039Projection,
  });
  const placement = decideInitialDependencyPlacement([dependency], {
    intendedStatus: 'pending_approval',
  });

  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.commit, '6611d3ca4');
  assert.deepEqual(placement, {
    status: 'pending_approval',
    dependencyBlocked: false,
    waitingFor: [],
  });
});

test('unapproved dependency remains in Launchpad with a manual-review note', () => {
  const dependency = resolveDependencySatisfaction({ dependency: '7999' });
  const placement = decideInitialDependencyPlacement([dependency], {
    intendedStatus: 'pending_approval',
  });

  assert.equal(dependency.satisfied, false);
  assert.equal(dependency.resolvedState, 'MISSING');
  assert.equal(placement.status, 'pending_approval');
  assert.equal(placement.dependencyBlocked, false);
  assert.match(placement.waitingFor[0], /Dependency #7999 unconfirmable - manual review required/);

  const approvedPlacement = decideInitialDependencyPlacement([dependency], {
    intendedStatus: 'pending_approval',
    approved: true,
  });
  assert.equal(approvedPlacement.status, 'waiting');
  assert.equal(approvedPlacement.dependencyBlocked, true);
  assert.deepEqual(approvedPlacement.waitingFor, placement.waitingFor);

  const incomplete = resolveDependencySatisfaction({
    dependency: '7998',
    queueRows: [{ prompt_number: '7998', status: 'pending' }],
  });
  const incompletePlacement = decideInitialDependencyPlacement([incomplete], {
    intendedStatus: 'pending',
  });
  assert.equal(incompletePlacement.status, 'waiting');
  assert.match(incompletePlacement.waitingFor[0], /Dependency #7998 is pending - manual review required/);
});

test('waiting analyzer refuses projection-only evidence after the queue row is pruned', () => {
  const waitingRows = [{
    id: 7044,
    project: 'orbit',
    prompt_number: '7044',
    status: 'waiting',
    depends_on: '7039',
    content: '[Orbit] Prompt #7044 — dependent\ncomplexity: high\ndepends_on: #7039',
  }];

  const released = analyzeWaitingDependencyResolution(waitingRows, dependency => ({
    projectionEntry: dependency === '7039' ? shipped7039Projection : null,
    queueRows: [],
    logShipped: false,
  }));
  assert.deepEqual(released.releaseIds, []);
  assert.match(released.noteUpdates[0].note, /Dependency #7039 unconfirmable - manual review required/);

  const held = analyzeWaitingDependencyResolution(waitingRows, () => ({
    projectionEntry: null,
    queueRows: [],
    logShipped: false,
  }));
  assert.deepEqual(held.releaseIds, []);
  assert.match(held.noteUpdates[0].note, /Dependency #7039 unconfirmable - manual review required/);
});

test('review completion keeps a dependent row pending approval until approval moves it to Waiting', async () => {
  const row = { status: 'pending_review', pre_approved: 0 };
  const evaluation = {
    dependency: '7187',
    satisfied: false,
    message: 'Dependency #7187 is pending',
  };
  const placements = [];
  const events = [];
  const result = await performQueuedPromptReview({
    promptId: 7209,
    promptContent: '[Orbit] Prompt #7209 — dependent\ncomplexity: high\ndepends_on: #7187',
    project: 'orbit',
    callGeminiReview: async () => ({ verdict: 'READY', fullText: 'Ready.' }),
    updatePromptReview: () => {},
    broadcastDeployEvent: event => events.push(event.type),
    queueUpdateStatus: (_id, status) => { row.status = status; },
    getQueueEntry: () => ({ ...row, content: '[Orbit] Prompt #7209 — dependent\ncomplexity: high\ndepends_on: #7187' }),
    resolvePostReviewPlacement: ({ intendedStatus }) => {
      const placement = decideInitialDependencyPlacement([evaluation], {
        intendedStatus,
        approved: row.pre_approved === 1,
      });
      placements.push(placement);
      row.status = placement.status;
      return { ...placement, handled: true };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(row.status, 'pending_approval');
  assert.equal(result.placement.status, 'pending_approval');
  assert.equal(result.placement.dependencyBlocked, false);
  assert.deepEqual(result.placement.waitingFor, ['Dependency #7187 is pending - manual review required']);

  row.pre_approved = 1;
  const approvalPlacement = decideInitialDependencyPlacement([evaluation], {
    intendedStatus: row.status,
    approved: true,
  });
  row.status = approvalPlacement.status;
  assert.equal(row.status, 'waiting');
  assert.equal(approvalPlacement.dependencyBlocked, true);
  assert.deepEqual(approvalPlacement.waitingFor, result.placement.waitingFor);
  assert.equal(placements.length, 1);
  assert.deepEqual(events, ['queue-updated', 'queue:approval']);
});

test('production intake, review completion, and waiting sweep are wired to the durable resolver', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const reviewSource = readFileSync(new URL('../src/prompt-review-flow.js', import.meta.url), 'utf8');
  const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

  assert.match(queueSource, /setInitialDependencyPlacementListener/);
  assert.match(queueSource, /completionVerdictForRow\(depRow\)/);
  assert.match(serverSource, /setInitialDependencyPlacementListener\(_placeQueuedDependencyRow\)/);
  assert.match(serverSource, /queueResolveDispatchApproval/);
  assert.match(reviewSource, /resolvePostReviewPlacement/);
  assert.match(pipelineSource, /Will wait for \$\{esc\(_rpDependsOnDisplay/);
  assert.doesNotMatch(pipelineSource, /const label = approved \? 'Undo' : 'Pre-approve'/);
  assert.match(pipelineSource, /dispatchEligibility\?\.eligible === true/);
  assert.match(pipelineSource, /Move back to Launchpad/);
});
