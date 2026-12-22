import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { excludeArchivedPipelineItems } from '../src/pipeline-feed-visibility.js';

test('normal pipeline visibility excludes archived rows even when their stored date is recent', () => {
  const items = [
    { queueRowId: 1, status: 'archived', title: 'old archive with refreshed date' },
    { queueRowId: 2, status: 'completed', title: 'real recent completion' },
    { queueRowId: 3, status: 'stalled', title: 'actionable stale row' },
  ];
  assert.deepEqual(
    excludeArchivedPipelineItems(items).map(item => item.queueRowId),
    [2, 3],
  );
});

test('canonical queue status vetoes a stale non-archived projection', () => {
  const items = [{ queueRowId: 7, status: 'completed' }];
  assert.deepEqual(excludeArchivedPipelineItems(items, new Map([[7, 'archived']])), []);
});

test('production queue/all worker applies the archive veto before selection', async () => {
  const builder = await readFile(new URL('../src/queue-all-builder.js', import.meta.url), 'utf8');
  const veto = builder.indexOf('excludeArchivedPipelineItems(');
  const totals = builder.indexOf('const totalCount = items.length');
  assert.ok(veto >= 0 && veto < totals, 'archive veto must run before totals and limits are calculated');
});

test('stalled cards expose the existing cancel endpoint as a visible stale-row removal action', async () => {
  const pipeline = await readFile(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const stalledStart = pipeline.indexOf("item.status === 'stalled'");
  const stalledBranch = pipeline.slice(
    stalledStart,
    pipeline.indexOf("item.status === 'stuck'", stalledStart),
  );
  assert.match(stalledBranch, /rpPipelineCancelPrompt/);
  assert.match(stalledBranch, /Remove stale prompt/);
});
