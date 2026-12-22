import test from 'node:test';
import assert from 'node:assert/strict';

import { getAuditCreatedTime } from '../src/queue.js';

test('audit timestamp prefers completed_at over created_at', () => {
  assert.equal(
    getAuditCreatedTime({
      completed_at: '2026-05-16T14:00:00.000Z',
      created_at: '2026-05-16 13:59:59',
    }),
    new Date('2026-05-16T14:00:00.000Z').getTime(),
  );
});

test('audit timestamp falls back to created_at when completed_at is missing', () => {
  assert.equal(
    getAuditCreatedTime({
      created_at: '2026-05-15 11:48:00',
    }),
    new Date('2026-05-15 11:48:00').getTime(),
  );
});

test('audit timestamp returns null when no persisted timestamp is available', () => {
  assert.equal(getAuditCreatedTime({}), null);
});
