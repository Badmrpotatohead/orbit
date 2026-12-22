import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _completionLedgerCardFields,
  _completionLedgerClassifierCacheEntryForTests,
  _completionLedgerVerdictForRow,
  _getCompletionLedgerClassifierMap,
  _resetCompletionLedgerClassifierForTests,
} from '../src/routes/queue.js';

const completedRow = { id: 42, project: 'ledger-test', status: 'completed' };

function waitForRefresh() {
  return new Promise(resolve => setTimeout(resolve, 20));
}

test.afterEach(() => _resetCompletionLedgerClassifierForTests());

test('cold ledger cache reports an undetermined verdict rather than no verdict', () => {
  _resetCompletionLedgerClassifierForTests();

  const result = _completionLedgerVerdictForRow(completedRow, '5304');

  assert.deepEqual(result, { verdict: null, undetermined: true, reason: 'cold' });
  assert.deepEqual(_completionLedgerCardFields(result), {
    completionVerdictUndetermined: true,
    completionVerdictUndeterminedReason: 'cold',
  });
});

test('warm ledger cache keeps no verdict distinct from an undetermined ledger', () => {
  _resetCompletionLedgerClassifierForTests({
    classify: () => ({ shipped: [], logGap: [], ghost: [] }),
  });
  const cache = _completionLedgerClassifierCacheEntryForTests('ledger-test');
  assert.equal(cache, null);

  // Seed the normal warm path through the background classifier, never from a request.
  _completionLedgerVerdictForRow(completedRow, '5304');
  return waitForRefresh().then(() => {
    const result = _completionLedgerVerdictForRow(completedRow, '5304');
    assert.deepEqual(result, { verdict: null, undetermined: false, reason: null });
    assert.deepEqual(_completionLedgerCardFields(result), {});
  });
});

test('warm ledger cache returns verdicts by row id and prompt number unchanged', async () => {
  _resetCompletionLedgerClassifierForTests({
    classify: () => ({
      shipped: [{ queueRowId: 42, promptNumber: '5304', classification: 'shipped', evidence: 'commit' }],
      logGap: [],
      ghost: [],
    }),
  });

  _getCompletionLedgerClassifierMap('ledger-test');
  await waitForRefresh();

  assert.equal(_completionLedgerVerdictForRow(completedRow, 'other').verdict.completionVerdict, 'shipped');
  assert.equal(_completionLedgerVerdictForRow({ ...completedRow, id: 99 }, '5304').verdict.completionVerdict, 'shipped');
});

test('classifier failure is marked failed and retried instead of cached as a warm empty map', async () => {
  let calls = 0;
  _resetCompletionLedgerClassifierForTests({
    classify: () => {
      calls += 1;
      throw new Error('classifier unavailable');
    },
  });

  assert.equal(_completionLedgerVerdictForRow(completedRow, '5304').reason, 'cold');
  await waitForRefresh();
  const failed = _completionLedgerClassifierCacheEntryForTests('ledger-test');
  assert.equal(failed.state, 'failed');
  assert.equal(failed.at, undefined, 'failure must not receive a normal warm TTL timestamp');
  assert.equal(calls, 1);

  assert.equal(_completionLedgerVerdictForRow(completedRow, '5304').reason, 'failed');
  await waitForRefresh();
  assert.equal(calls, 2, 'the next request retries the failed classification');
});
