import assert from 'node:assert/strict';
import test from 'node:test';

import { renameProjectionSnapshot } from '../src/completion-projection-delta-worker.js';

test('#6237 retries transient Windows projection snapshot locks and preserves the atomic rename', async () => {
  let attempts = 0;
  await renameProjectionSnapshot('fixture.tmp', 'fixture.json', {
    renameFn: async () => {
      attempts += 1;
      if (attempts < 4) {
        const error = new Error('target temporarily locked');
        error.code = 'EPERM';
        throw error;
      }
    },
    delayFn: async () => {},
  });
  assert.equal(attempts, 4);
});

test('#6237 bounds a persistent projection snapshot lock', async () => {
  let attempts = 0;
  await assert.rejects(
    renameProjectionSnapshot('fixture.tmp', 'fixture.json', {
      maxAttempts: 5,
      renameFn: async () => {
        attempts += 1;
        const error = new Error('target remains locked');
        error.code = 'EBUSY';
        throw error;
      },
      delayFn: async () => {},
    }),
    error => error.code === 'EBUSY' && /remained locked/.test(error.message),
  );
  assert.equal(attempts, 5);
});
