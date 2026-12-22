import test from 'node:test';
import assert from 'node:assert/strict';

import { buildProjection } from '../src/completion-projection.js';

function commit(number, { hash = String(number).padStart(40, '0'), date = '2026-07-10T12:00:00Z' } = {}) {
  return {
    hash,
    shortHash: hash.slice(0, 8),
    message: `[Orbit] Prompt #${number} — projection test`,
    committedAt: date,
    author: 'tester',
    files: ['src/projection-test.js'],
  };
}

function row(number, id) {
  return {
    id,
    prompt_number: String(number),
    status: 'completed',
    content: `[Orbit] Prompt #${number} — projection test`,
    metadata: '{}',
  };
}

function projectedNumbers({ commits, promptRows = [] }) {
  return buildProjection({ commits, promptRows, slug: 'orbit' }).map(entry => entry.number);
}

test('drops a high git-only outlier outside the real DB-backed run', () => {
  const promptRows = [96, 97, 98].map(number => row(number, 1000 + number));
  const commits = [96, 97, 98, 4620].map(number => commit(number));

  assert.deepEqual(new Set(projectedNumbers({ commits, promptRows })), new Set(['96', '97', '98']));
});

test('keeps a clean dense git-only sequence unchanged', () => {
  const commits = Array.from({ length: 60 }, (_, index) => commit(index + 1));

  assert.deepEqual(
    projectedNumbers({ commits }),
    Array.from({ length: 60 }, (_, index) => String(60 - index)),
  );
});

test('chooses the densest run and drops a low git-only stray', () => {
  const realNumbers = Array.from({ length: 9 }, (_, index) => 752 + index);
  const commits = [1, ...realNumbers].map(number => commit(number));

  assert.deepEqual(new Set(projectedNumbers({ commits })), new Set(realNumbers.map(String)));
});

test('keeps a git-only entry inside the dense run', () => {
  const promptRows = [96, 98].map(number => row(number, 2000 + number));
  const commits = [96, 97, 98, 4620].map(number => commit(number));

  assert.deepEqual(new Set(projectedNumbers({ commits, promptRows })), new Set(['96', '97', '98']));
});

test('keeps an authoritative DB-backed entry outside the dense run', () => {
  const promptRows = [96, 97, 98, 4620].map(number => row(number, 3000 + number));
  const commits = [96, 97, 98, 4620].map(number => commit(number));

  assert.deepEqual(new Set(projectedNumbers({ commits, promptRows })), new Set(['96', '97', '98', '4620']));
});
