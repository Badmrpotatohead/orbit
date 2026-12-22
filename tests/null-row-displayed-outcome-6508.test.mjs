import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveDisplayedOutcome, agentReportAuthority } from '../src/displayed-outcome.js';

// #6508: a completion with no queue row reaches resolveDisplayedOutcome with
// row === null (its declared default). agentReportAuthority and
// landedCommitFor must tolerate that without throwing.

test('landedCommitFor tolerates a null row via agentReportAuthority', () => {
  assert.doesNotThrow(() => agentReportAuthority({ row: null }));
  // No commit, no notes, no claim: nothing for the agent to authoritatively
  // report on, so this correctly falls through to null (same as { row: {} }).
  assert.equal(agentReportAuthority({ row: null }), null);
  assert.deepEqual(agentReportAuthority({ row: null }), agentReportAuthority({ row: {} }));
});

test('resolveDisplayedOutcome({ row: null }) does not throw', () => {
  assert.doesNotThrow(() => resolveDisplayedOutcome({ row: null }));
});

test('resolveDisplayedOutcome({ row: null }) and ({ row: {} }) resolve identically', () => {
  const withNull = resolveDisplayedOutcome({ row: null });
  const withEmpty = resolveDisplayedOutcome({ row: {} });
  assert.deepEqual(withNull, withEmpty);
});
