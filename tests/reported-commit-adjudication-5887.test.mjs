import assert from 'node:assert/strict';
import test from 'node:test';

import {
  REPORTED_COMMIT_REFLECTION_RETRY_MS,
  adjudicateReportedCommitObject,
} from '../src/reported-commit-adjudication.js';
import { reportedCommitNotFoundOutcome } from '../src/queue-finalization.js';

const hash = '8a4b2c1d123456789012345678901234567890';

test('a syntactically valid missing reported hash becomes an explicit false claim after one reflection retry', async () => {
  let checks = 0;
  const waits = [];
  const result = await adjudicateReportedCommitObject({
    reportedCommit: hash,
    objectExists: async () => { checks += 1; return false; },
    delay: async ms => { waits.push(ms); },
  });

  assert.deepEqual(result, {
    ok: false,
    reason: 'reported-commit-not-found',
    hash,
    attempts: 2,
    retryMs: REPORTED_COMMIT_REFLECTION_RETRY_MS,
  });
  assert.equal(checks, 2);
  assert.deepEqual(waits, [500]);
});

test('a real reported hash proceeds without a reflection wait', async () => {
  let checks = 0;
  const result = await adjudicateReportedCommitObject({
    reportedCommit: hash,
    objectExists: async () => { checks += 1; return true; },
    delay: async () => assert.fail('a present object must not wait'),
  });

  assert.deepEqual(result, { ok: true, hash, attempts: 1, retryMs: 0 });
  assert.equal(checks, 1);
});

test('an object that appears on the retry remains eligible for normal clean shipping', async () => {
  let checks = 0;
  const result = await adjudicateReportedCommitObject({
    reportedCommit: hash,
    objectExists: async () => (++checks === 2),
    delay: async () => {},
  });

  assert.deepEqual(result, { ok: true, hash, attempts: 2, retryMs: 500 });
});

test('false reported commits have a distinct failed finalization outcome and select no replacement', () => {
  const outcome = reportedCommitNotFoundOutcome({
    reportedCommit: hash,
    retryMs: REPORTED_COMMIT_REFLECTION_RETRY_MS,
  });

  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.finalState, 'REPORTED_COMMIT_NOT_FOUND');
  assert.match(outcome.headline, new RegExp(hash));
  assert.equal(outcome.terminalReason.evidence.selectedCommit, null);
});
