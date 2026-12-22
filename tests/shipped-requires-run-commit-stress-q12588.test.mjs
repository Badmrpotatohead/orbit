// Stress companion to shipped-requires-run-commit-q12588.test.mjs (#7961).
//
// Deterministic finalization orders over shared queue/Git state: owned
// publication survives and launch/foreign windows are never credited. Split
// out of the main file only because together they overran the 240s per-file
// budget on a loaded machine; the assertions are unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  git, checkout, queue, db, exitPublicationObservation, observeRemoteContainment, foreignCommitDuringRun, launchRun, rowNow, processExit, assertNoCommitCredited, publishedOwnedRun, assertOwnedPublication,
} from './helpers/shipped-requires-run-commit-q12588-fixture.mjs';

test('repeated mixed-order attribution keeps owned publication and rejects launch/foreign windows', async () => {
  // Deterministic permutations exercise shared queue/Git state across repeated
  // finalization orders; this is a stress count, not a production threshold.
  const orders = [[0, 1, 2, 3], [3, 2, 0, 1], [1, 3, 2, 0]];
  for (const order of orders) {
    const owned = publishedOwnedRun();
    const partial = publishedOwnedRun({ status: 'Partial', implementation: 'incomplete' });
    const foreignRun = launchRun({ dirty: true, base: git(checkout, ['rev-parse', 'master']) });
    const foreign = foreignCommitDuringRun(`stress-${foreignRun.id}`, { logOnly: order[0] !== 3 });
    db.prepare('UPDATE prompts SET integration_base_hash = ? WHERE id = ?').run(foreign, foreignRun.id);
    const baselineRun = launchRun({ base: git(checkout, ['rev-parse', 'master']) });
    const baseline = rowNow(baselineRun.id).initial_head;
    db.prepare('UPDATE prompts SET integration_base_hash = ? WHERE id = ?')
      .run(baseline, baselineRun.id);
    const actions = [
      async () => {
        // A stale launch-head publication candidate does not erase the owned hash.
        const candidates = order[0] === 3 ? [owned.base, owned.commit] : [owned.commit, owned.base];
        await processExit(owned.id, { candidates, completionCommit: owned.commit, integrationCommit: owned.commit });
        assertOwnedPublication(owned, 'shipped', order[0] !== 3);
        assert.equal(rowNow(owned.id).verification_status, 'pending');
      },
      async () => {
        await processExit(partial.id, { candidates: [partial.commit], completionCommit: partial.commit, integrationCommit: partial.commit });
        assertOwnedPublication(partial, 'partial');
        assert.equal(rowNow(partial.id).missing_scope, 'restore flow');
      },
      async () => {
        const window = exitPublicationObservation([foreign], await observeRemoteContainment([foreign]));
        assert.equal(window.publicationConfirmed, true, 'foreign Git containment alone is insufficient');
        await processExit(foreignRun.id, { candidates: [] });
        assertNoCommitCredited(foreignRun.id, 'unrelated/log-only foreign window');
      },
      async () => {
        await processExit(baselineRun.id, { candidates: [baseline], completionCommit: baseline });
        assertNoCommitCredited(baselineRun.id, 'launch-only');
      },
    ];
    for (const index of order) await actions[index]();
    assertOwnedPublication(owned, 'shipped', order[0] !== 3);
    assertOwnedPublication(partial, 'partial');
  }
});
