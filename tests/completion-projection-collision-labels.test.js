import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assignCollisionLabels,
  buildProjection,
} from '../src/completion-projection.js';

function commit(hash, message, committedAt) {
  return {
    hash,
    shortHash: hash.slice(0, 8),
    message,
    committedAt,
    author: 'tester',
  };
}

function labelsObject(map) {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

test('assignCollisionLabels is deterministic across input order', () => {
  const commits = [
    commit('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '#9000 - later', '2026-07-04T10:00:02Z'),
    commit('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '#9000 - earliest', '2026-07-04T10:00:01Z'),
    commit('cccccccccccccccccccccccccccccccccccccccc', '#9000 - latest', '2026-07-04T10:00:03Z'),
  ];

  assert.deepEqual(
    labelsObject(assignCollisionLabels(commits)),
    labelsObject(assignCollisionLabels([...commits].reverse())),
  );
});

test('assignCollisionLabels breaks timestamp ties by hash', () => {
  const at = '2026-07-04T10:00:00Z';
  const labels = assignCollisionLabels([
    commit('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', '#9001 - same time b', at),
    commit('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', '#9001 - same time a', at),
  ]);

  assert.equal(labels.get('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), '9001');
  assert.equal(labels.get('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'), '9001a');
});

test('assignCollisionLabels gives a single commit the bare number', () => {
  const hash = 'dddddddddddddddddddddddddddddddddddddddd';
  const labels = assignCollisionLabels([
    commit(hash, '[Orbit] Prompt #9002 - single', '2026-07-04T10:00:00Z'),
  ]);

  assert.equal(labels.size, 1);
  assert.equal(labels.get(hash), '9002');
});

test('assignCollisionLabels assigns multi-collision labels oldest first', () => {
  const labels = assignCollisionLabels([
    commit('3333333333333333333333333333333333333333', '#9003 - third', '2026-07-04T10:00:03Z'),
    commit('1111111111111111111111111111111111111111', '#9003 - first', '2026-07-04T10:00:01Z'),
    commit('2222222222222222222222222222222222222222', '#9003 - second', '2026-07-04T10:00:02Z'),
  ]);

  assert.equal(labels.get('1111111111111111111111111111111111111111'), '9003');
  assert.equal(labels.get('2222222222222222222222222222222222222222'), '9003a');
  assert.equal(labels.get('3333333333333333333333333333333333333333'), '9003b');
});

test('buildProjection keeps the newest hashed row canonical and suppresses the older collision', () => {
  const ownHash = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  const otherHash = 'ffffffffffffffffffffffffffffffffffffffff';
  const entries = buildProjection({
    slug: 'orbit',
    commits: [
      commit(ownHash, '#9004 - this queue row work', '2026-07-04T10:00:02Z'),
      commit(otherHash, '#9004 - unrelated earlier work', '2026-07-04T10:00:01Z'),
    ],
    promptRows: [
      {
        id: 4601,
        prompt_number: '9004',
        status: 'completed',
        reported_commit_hash: ownHash,
        content: '#9004 - queue row work',
        metadata: '{}',
      },
    ],
  });

  const ownEntry = entries.find(entry => entry.commit === ownHash);

  assert.ok(ownEntry, 'own commit entry exists');
  assert.equal(ownEntry.queueRowId, 4601, 'row binds by hash to its own commit');
  assert.equal(entries.filter(entry => entry.number === '9004').length, 1);
  assert.equal(ownEntry.secondary.some(entry => entry.commit === otherHash), true, 'older commit remains as secondary evidence');
  assert.equal(ownEntry.suppressedDuplicateCount, 1);
});
