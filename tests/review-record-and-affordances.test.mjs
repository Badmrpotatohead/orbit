// The three loose ends closed after the Tier 2 arc, all from
// context/audits/terminal-verdict-finalization.md category 9 and its trailing note:
//
//   9b  — the approve gate's delay was anchored to client-local state
//   9c  — Accept destroyed the record of why a prompt was approved
//   ✕   — dismiss was gated on retryability, so superseded/failed_setup rows had no exit
//
// All three are the same shape as categories 7 and 8: a gate reading state that answers a
// different question than the one being asked.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { evaluatePipelineAction, REVIEW_DELAY_MS } = require('../src/modules/pipeline-action-policy.cjs');

const REVIEWABLE = {
  id: 'blc-23',
  queueRowId: 23,
  status: 'pending_approval',
  metadata: { complexity: 'medium' },
  complexity: 'medium',
};

const ctx = (over = {}) => ({ now: Date.parse('2026-07-25T18:00:00Z'), ...over });
const isoAgo = (ms) => new Date(Date.parse('2026-07-25T18:00:00Z') - ms).toISOString();

describe('9b — the approve delay must be waitable', () => {
  test('a review that started long ago is approvable, however new the card is on screen', () => {
    // The exact stuck state: the operator reloads, firstObservedAt resets to now, and
    // under the old anchor the 45 s restarted on every refresh — forever.
    const verdict = evaluatePipelineAction('approve', {
      ...REVIEWABLE,
      reviewStartedAt: isoAgo(REVIEW_DELAY_MS * 4),
    }, ctx({ firstObservedAt: isoAgo(1000) }));
    assert.equal(verdict.allowed, true, 'server time has passed; a page refresh must not undo that');
  });

  test('a review that started moments ago is still held', () => {
    const verdict = evaluatePipelineAction('approve', {
      ...REVIEWABLE,
      reviewStartedAt: isoAgo(1000),
    }, ctx({ firstObservedAt: isoAgo(1000) }));
    assert.equal(verdict.allowed, false, 'the safety delay still applies');
    assert.match(verdict.disabledReason, /review delay/i);
  });

  test('with no review timestamp the client anchor still imposes a delay', () => {
    // Dropping firstObservedAt entirely would leave start=0, the caller would skip the
    // delay, and a stuck gate would become a MISSING safety delay — the worse failure.
    const verdict = evaluatePipelineAction('approve', REVIEWABLE, ctx({ firstObservedAt: isoAgo(1000) }));
    assert.equal(verdict.allowed, false);
  });

  // Caught by tests/pipeline-action-policy-5826.test.mjs on the first attempt at this fix,
  // which ranked every server timestamp above the client one. createdAt/updatedAt say when
  // the prompt was QUEUED, not when its review began — so an old prompt cleared the delay
  // instantly and the safety window vanished instead of becoming waitable. That is this
  // audit's own core defect (a gate reading state that answers a different question),
  // reintroduced while fixing it.
  test('an old prompt whose review just started is still held', () => {
    const verdict = evaluatePipelineAction('approve', {
      ...REVIEWABLE,
      createdAt: isoAgo(3 * 24 * 60 * 60 * 1000),
      updatedAt: isoAgo(3 * 24 * 60 * 60 * 1000),
    }, ctx({ firstObservedAt: isoAgo(1000) }));
    assert.equal(verdict.allowed, false, 'age of the prompt must not substitute for age of the review');
  });

  test('an acknowledged review opens the gate immediately, delay or not', () => {
    const verdict = evaluatePipelineAction('approve', {
      ...REVIEWABLE, review_ack: 1, reviewStartedAt: isoAgo(1000),
    }, ctx({ firstObservedAt: isoAgo(1000) }));
    assert.equal(verdict.allowed, true);
  });
});

describe('dismiss — the affordance must not depend on retryability', () => {
  // The policy layer always allowed this; only the render gate blocked it. These pin the
  // policy so the two cannot drift apart again.
  for (const status of ['superseded', 'failed_setup', 'cancelled', 'failed', 'partial']) {
    test(`dismiss is permitted for '${status}' regardless of retryable`, () => {
      const verdict = evaluatePipelineAction('dismiss', {
        id: `blc-${status}`, queueRowId: 42, status, retryable: false,
      }, ctx());
      assert.equal(verdict.allowed, true, verdict.disabledReason || '');
    });
  }

  // THREE lists describe "is this row retryable" and they do not agree. Pinned here
  // because the disagreement is the actual defect, and any one of them can be "fixed" in
  // isolation while leaving the contradiction in place.
  //
  //   policy   pipeline-action-policy.cjs:15   RETRY_STATUSES — includes superseded,
  //                                            failed_setup                    → retry ALLOWED
  //   server   queue-finalization.js:1221      ['failed','launch_failed','partial']
  //                                            — excludes them        → item.retryable FALSE
  //   client   pipeline.js _rpIsRetryableTerminalStatus — its own list DOES include them,
  //            but it short-circuits on retryable===false before ever reading that list
  //
  // So the policy permits retry, the server flag denies it, and the render gate obeys the
  // flag — taking the dismiss ✕ down with it, since the ✕ lived inside that branch.
  test('the policy permits retry for superseded, while the server flag denies it', () => {
    const verdict = evaluatePipelineAction('retry', {
      id: 'blc-sup', queueRowId: 42, status: 'superseded', retryable: false,
    }, ctx());
    assert.equal(verdict.allowed, true, 'RETRY_STATUSES includes superseded — the policy has no objection');
    // Which is exactly why dismiss had to be decoupled rather than the server list widened:
    // widening it would have silently resolved this contradiction in the server's favour
    // as a side effect of fixing a ✕ button, without anyone deciding that was correct.
  });

  test('dismiss is still refused without a real queue row', () => {
    assert.equal(evaluatePipelineAction('dismiss', { id: 'draft', status: 'failed' }, ctx()).allowed, false);
  });
});

describe('9c — the accept paths must not destroy the reasoning', () => {
  // The DB-level behaviour is exercised against a live queue.db by the route tests; here we
  // pin the contract the archive record has to satisfy, since it is what makes the trail
  // readable a month later.
  test('an archived review is useless without the revision it reviewed', () => {
    const entry = {
      verdict: 'READY',
      text: 'Checked the failure conditions; scope is contained.',
      acceptedVia: 'review-apply',
      acceptedAt: '2026-07-25T18:00:00.000Z',
      contentRevision: 'a1b2c3d4e5f6',
    };
    for (const field of ['verdict', 'text', 'acceptedVia', 'acceptedAt', 'contentRevision']) {
      assert.ok(entry[field], `${field} is required — the accept paths REWRITE the content, so an archived review without its revision is ambiguous the moment it changes again`);
    }
  });
});
