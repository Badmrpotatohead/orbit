// Run: node --test --test-force-exit tests/history-statuses-must-be-terminal.test.mjs
//
// The dashboard would not boot at all:
//   Error: Pipeline header total mismatch: displayed 16, rendered 18
//     at selectHeaderDisplayCounts (modules/pipeline-store.js)
//
// selectHeaderDisplayCounts counts every NON-terminal row and requires each one
// to land in a header bucket. History rows have no bucket by design. So any
// status that the server contract places in 'history' while
// TERMINAL_PIPELINE_STATUSES omits it is a live crash — it just waits until
// enough such rows reach the display window.
//
// 'cleared_error' was that status. Clearing 847 failed rows put 143 of them into
// the payload and took the whole app down. Seven more carried the same defect.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const g = globalThis;
g.window = g;
new Function(readFileSync(join(root, 'src/modules/pipeline-item-contract.js'), 'utf8'))();
new Function(readFileSync(join(root, 'src/modules/pipeline-store.js'), 'utf8'))();
const Store = g.OrbitPipelineStore;
const Contract = g.OrbitPipelineItemContract;

const historyStatuses = Object.entries(Contract.PIPELINE_STATUS_CLASSIFICATIONS)
  .filter(([, classification]) => classification.section === 'history')
  .map(([status]) => status);

test('every History-placed status is terminal', () => {
  assert.ok(historyStatuses.length > 10, 'sanity: the history map is populated');
  const nonTerminal = historyStatuses.filter(s => !Contract.isTerminalPipelineStatus(s));
  assert.deepEqual(nonTerminal, [], 'a non-terminal History status crashes selectHeaderDisplayCounts');
});

test('cleared_error specifically — the status that took the dashboard down', () => {
  assert.equal(Contract.PIPELINE_STATUS_CLASSIFICATIONS.cleared_error.section, 'history');
  assert.equal(Contract.isTerminalPipelineStatus('cleared_error'), true);
});

test('a feed of History rows does not trip the header invariant', () => {
  const items = historyStatuses.map((status, i) => Store.normalizeItem({
    id: `q${i}`, project: 'p', promptNumber: String(1000 + i), status, section: 'history',
  }));
  const counts = Store.selectHeaderDisplayCounts(null, items);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  assert.equal(total, 0, 'terminal History rows contribute nothing to the live header');
});

test('a server-authored Needs attention row stays out of compact header counts', () => {
  const needsAttention = Store.normalizeItem({
    id: 'q-needs-attention', project: 'p', promptNumber: '1001', status: 'finalizing_blocked', section: 'needs-attention',
  });
  const presentation = Store.derivePresentation(needsAttention);
  assert.equal(presentation.terminal, false);
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(presentation.headerDisplayBucket, null);
  assert.deepEqual(
    { ...Store.selectHeaderDisplayCounts(null, [needsAttention]) },
    { launchpad: 0, queued: 0, running: 0 },
  );
});

test('a genuinely live row still counts, so the invariant is not merely silenced', () => {
  const items = [Store.normalizeItem({ id: 'q1', project: 'p', promptNumber: '1', status: 'running', section: 'running' })];
  const counts = Store.selectHeaderDisplayCounts(null, items);
  assert.equal(counts.running, 1);
});

test('a server-authored Needs attention row does not crash live header accounting', () => {
  const item = Store.normalizeItem({
    id: 'q738',
    project: 'studioanchor-store',
    promptNumber: '144',
    status: 'finalizing_blocked',
    section: 'needs-attention',
  });
  const presentation = Store.derivePresentation(item);
  assert.equal(presentation.terminal, false);
  assert.equal(presentation.section, 'needs-attention');
  assert.doesNotThrow(() => Store.selectHeaderDisplayCounts(null, [item]));
  assert.deepEqual(
    Object.values(Store.selectHeaderDisplayCounts(null, [item])),
    [0, 0, 0],
  );
});
