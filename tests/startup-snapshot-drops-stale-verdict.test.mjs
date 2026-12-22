// Run: node --test --test-force-exit tests/startup-snapshot-drops-stale-verdict.test.mjs
//
// After Clear All Failed and a server restart, a cleared HereForIt row still
// painted as a red error. The server said resolved; the dashboard said failure.
//
// The startup snapshot keeps whole items in localStorage for up to 7 days and
// repaints them before the first live poll — including pipelineOutcome, which is
// the SERVER's disposition. So a verdict computed by the OLD server outlived the
// upgrade that fixed it, and the operator saw an error that no longer existed
// and could not be cleared because there was nothing left to clear.
//
// A restored row is provisional. It may carry layout; it may not carry a verdict.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const g = globalThis;
g.window = g;
new Function(readFileSync(join(root, 'src/modules/pipeline-startup-snapshot.js'), 'utf8'))();
const Snapshot = g.OrbitPipelineStartupSnapshot;

const row = {
  id: 'done-hereforit-q9984', queueRowId: 9984, project: 'hereforit',
  promptNumber: 9984, status: 'cleared_error', finalState: 'FAILED',
  pipelineOutcome: { kind: 'actionable_failure', finalState: 'FAILED', actionAvailable: true },
};

test('a restored row carries no server-computed verdict', () => {
  const restored = Snapshot.decode(Snapshot.encode([row]));
  assert.equal(restored.length, 1, 'the row itself still restores');
  assert.equal(restored[0].pipelineOutcome, undefined, 'the stale verdict must not survive');
});

test('everything else about the row survives, so layout still paints instantly', () => {
  const [restored] = Snapshot.decode(Snapshot.encode([row]));
  assert.equal(restored.queueRowId, 9984);
  assert.equal(restored.project, 'hereforit');
  assert.equal(restored.status, 'cleared_error');
  assert.equal(restored.finalState, 'FAILED');
});

test('a row that never had a verdict is passed through untouched', () => {
  const plain = { queueRowId: 1, project: 'p', status: 'completed' };
  const [restored] = Snapshot.decode(Snapshot.encode([plain]));
  assert.deepEqual(restored, plain);
});

test('an expired or malformed snapshot still restores nothing', () => {
  const stale = JSON.stringify({ version: 1, savedAt: Date.now() - (8 * 24 * 60 * 60 * 1000), items: [row] });
  assert.deepEqual(Snapshot.decode(stale), []);
  assert.deepEqual(Snapshot.decode('not json'), []);
});
