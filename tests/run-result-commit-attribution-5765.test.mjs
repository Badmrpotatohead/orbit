import test from 'node:test';
import assert from 'node:assert/strict';

import { buildResult } from '../src/run-result.js';

test('result commit attribution keeps foreign and orbit-auto range commits in windowCommits', () => {
  // This fixture is the metadata returned from a three-commit rev-list window.
  const owned = 'a'.repeat(40);
  const foreign = 'b'.repeat(40);
  const auto = 'c'.repeat(40);
  const result = buildResult({
    queueRowId: 5765,
    promptNumber: '5765',
    headBefore: 'd'.repeat(40),
    headAfter: auto,
    commits: [
      { hash: owned, message: '[Orbit] Prompt #5765 — owned change', committedAt: null },
      { hash: foreign, message: '[Orbit] Prompt #9999 — foreign change', committedAt: null },
      { hash: auto, message: '[orbit-auto] chore: completion bookkeeping #5765', committedAt: null },
    ],
    timestamp: '2026-07-23T00:00:00.000Z',
  });

  assert.deepEqual(result.commits.map(commit => commit.hash), [owned]);
  assert.deepEqual(result.windowCommits.map(commit => commit.hash), [foreign, auto]);
});

test('durable commit evidence credits an otherwise untagged commit but preserves auto chores as window-only', () => {
  const result = buildResult({
    promptNumber: '5765',
    commits: [
      { hash: 'a'.repeat(40), message: 'implementation without conventional tag', committedAt: null },
      { hash: 'b'.repeat(40), message: '[orbit-auto] chore: #5765', committedAt: null },
    ],
    commitEvidenceHashes: ['a'.repeat(40), 'b'.repeat(40)],
    timestamp: '2026-07-23T00:00:00.000Z',
  });

  assert.deepEqual(result.commits.map(commit => commit.hash), ['a'.repeat(40)]);
  assert.deepEqual(result.windowCommits.map(commit => commit.hash), ['b'.repeat(40)]);
});
