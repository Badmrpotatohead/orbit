import assert from 'node:assert/strict';
import test from 'node:test';

import { reachableCommitOutcome } from '../src/finalization-outcome-policy.js';
import { statusForTerminalState, TERMINAL_STATES } from '../src/terminal-reason.js';

// #6531 — completes the decision recorded in 4a5cd1c7e ("Commit-only local
// integration remains shipped"). A project whose git-publish policy does not
// require an upstream push must settle SHIPPED on a reachable canonical commit;
// only a push-upstream project may be held at INTEGRATED_NOT_PUBLISHED.
const COMMIT = 'b'.repeat(40);
const REACHABLE_COMMIT = {
  hash: COMMIT,
  attributed: true,
  reachable: true,
  authoritativeRef: 'registered-primary-checkout:HEAD',
};

function outcomeFor(publishState, publishRequired, extraPublish = {}) {
  return reachableCommitOutcome({
    candidateReason: {
      state: TERMINAL_STATES.SHIPPED,
      headline: 'Agent reported shipped',
      evidence: { source: 'agent-report' },
    },
    reachability: REACHABLE_COMMIT,
    bootIntegrity: { ok: true },
    published: { state: publishState, ...extraPublish },
    publishRequired,
  });
}

for (const publishState of ['COMMITTED_NO_UPSTREAM', 'COMMITTED_NOT_PUSHED', 'LOCAL_ONLY_COMPLETE']) {
  test(`a commit-only project ships on a reachable canonical commit despite publish state ${publishState}`, () => {
    const outcome = outcomeFor(publishState, false);

    assert.equal(outcome.state, TERMINAL_STATES.SHIPPED);
    assert.equal(outcome.canonicalStatus, statusForTerminalState(TERMINAL_STATES.SHIPPED));
    assert.equal(outcome.canonicalStatus, 'completed');
    assert.equal(outcome.reason.state, TERMINAL_STATES.SHIPPED);
    assert.doesNotMatch(outcome.reason.headline, /not published/i);
    assert.equal(outcome.reason.evidence.canonicalVerdict.terminalState, TERMINAL_STATES.SHIPPED);
    assert.equal(outcome.reason.evidence.commit, COMMIT);
  });
}

test('a push-upstream project is still held at integrated-not-published without remote containment', () => {
  const outcome = outcomeFor('COMMITTED_NOT_PUSHED', true, { upstream: { ref: 'origin/master', containsCommit: false } });

  assert.equal(outcome.state, TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED);
  assert.equal(outcome.canonicalStatus, 'integrated_not_published');
  assert.match(outcome.reason.headline, /^Integrated, not published/);
  assert.equal(outcome.reason.evidence.canonicalVerdict.terminalState, TERMINAL_STATES.INTEGRATED_NOT_PUBLISHED);
});

test('a push-upstream project ships once the commit is proven on the upstream', () => {
  const outcome = outcomeFor('SHIPPED', true, { upstream: { ref: 'origin/master', containsCommit: true } });

  assert.equal(outcome.state, TERMINAL_STATES.SHIPPED);
  assert.equal(outcome.canonicalStatus, 'completed');
  assert.equal(outcome.reason.evidence.canonicalVerdict.terminalState, TERMINAL_STATES.SHIPPED);
});
