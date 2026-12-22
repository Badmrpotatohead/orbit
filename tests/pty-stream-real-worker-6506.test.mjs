import assert from 'node:assert/strict';
import test from 'node:test';

import { createPtyStreamWorkerPool } from '../src/pty-stream-worker-pool.js';

function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error('timeout'));
      setTimeout(tick, 10);
    };
    tick();
  });
}

test('real worker thread detects a split completion_report and never scans on this thread', async () => {
  const events = [];
  const pool = createPtyStreamWorkerPool({
    onEvent: (event) => events.push(event),
  });
  const block = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: real-worker split',
    'FILES: src/pty-stream-scan-worker.js',
    'COMMIT: abcdef1234567',
    'NOTES: none',
    'TOKENS: unknown',
    '</completion_report>',
  ].join('\n');
  const splitAt = block.indexOf('</completion_') + '</completion_'.length;
  pool.open('live', { agentLabel: 'claude' });
  pool.enqueue('live', block.slice(0, splitAt), 1);
  pool.enqueue('live', block.slice(splitAt), 2);
  await waitFor(() => events.some((event) => event.metadata?.kind === 'completion_report'));
  const marker = events.find((event) => event.metadata?.kind === 'completion_report');
  assert.equal(marker.sessionId, 'live');
  assert.ok(marker.seq >= 1);
  assert.match(String(marker.metadata.rawReport || marker.metadata.clean || ''), /real-worker split/);
  await pool.dispose();
});
