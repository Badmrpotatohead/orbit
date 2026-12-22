import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateMemtraceLedger, buildMemtraceSavingsSnapshot } from '../src/memtrace-savings.js';

const daemonStart = Date.parse('2026-07-15T17:00:00.000Z');

test('ledger entries before daemon start are excluded from session savings but included all-time', () => {
  const result = aggregateMemtraceLedger([
    { timestamp: '2026-07-15T16:59:59.999Z', context_tokens_avoided_est: 10000 },
    { timestamp: '2026-07-15T17:00:00.000Z', context_tokens_avoided_est: 5000 },
    { timestamp: '2026-07-15T17:05:00.000Z', context_tokens_avoided_est: 7000 },
  ], daemonStart);

  assert.deepEqual(result.allTime, { costSavedUsd: 0.066, queriesServed: 3 });
  assert.deepEqual(result.session, { costSavedUsd: 0.036, queriesServed: 2 });
  assert.equal(result.sessionScopeAvailable, true);
  assert.ok(result.allTime.costSavedUsd > 0);
  assert.ok(result.session.costSavedUsd > 0);
});

test('empty session remains $0.00 / 0 queries without hiding all-time savings', () => {
  const result = aggregateMemtraceLedger([
    { timestamp: '2026-07-15T16:59:59.999Z', context_tokens_avoided_est: 4000000 },
  ], daemonStart);

  assert.deepEqual(result.allTime, { costSavedUsd: 12, queriesServed: 1 });
  assert.deepEqual(result.session, { costSavedUsd: 0, queriesServed: 0 });
});

test('JSONL parsing skips malformed rows while preserving aggregate scopes', () => {
  const result = buildMemtraceSavingsSnapshot([
    JSON.stringify({ timestamp: '2026-07-15T17:01:00.000Z', context_tokens_avoided_est: 1250000 }),
    '{not-json}',
    JSON.stringify({ timestamp: '2026-07-15T16:00:00.000Z', context_tokens_avoided_est: 2000000 }),
  ].join('\n'), daemonStart);

  assert.deepEqual(result.allTime, { costSavedUsd: 9.75, queriesServed: 2 });
  assert.deepEqual(result.session, { costSavedUsd: 3.75, queriesServed: 1 });
});
