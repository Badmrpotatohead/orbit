import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('queue/all reuses a quiet snapshot across successive PWA polls', () => {
  const source = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.match(source, /export const QUEUE_ALL_TTL_MS = 15_000/);
  assert.match(source, /setQueueMutationListener\(invalidateQueueAllDataCaches\)/);
  assert.match(source, /_queueAllResponseCache\.getOrLoad\(requestKey/);
});
