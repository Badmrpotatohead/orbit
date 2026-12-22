import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundQueueRowWorkingMemory,
  isSettledQueueRowStatus,
  prepareLegacyQueueAllRows,
} from '../src/queue-all-builder.js';
import {
  _resetQueueAllRowItemCacheForTests,
  _setQueueAllCachedRowItem,
  releaseIdleQueueWorkingMemory,
} from '../src/routes/queue.js';

test('settled queue rows drop large metadata payloads after deserialization', () => {
  assert.equal(isSettledQueueRowStatus('completed'), true);
  assert.equal(isSettledQueueRowStatus('running'), false);
  const prepared = prepareLegacyQueueAllRows({
    queueRows: [{
      id: 1,
      status: 'completed',
      content: 'x'.repeat(2000),
      metadata: { title: 'Done', preflightBlob: 'y'.repeat(5000), secrets: 'nope' },
      preflight_json: '{"huge":true}',
      report_summary: 'z'.repeat(1000),
    }],
  });
  const row = prepared.queueRows[0];
  assert.ok(row.__queueAllBuildToken);
  assert.equal(row.preflight_json, null);
  assert.ok(row.content.length <= 160);
  assert.equal(row.metadata.title, 'Done');
  assert.equal(row.metadata.preflightBlob, undefined);
  assert.ok(row.report_summary.length <= 280);
});

test('idle release evicts settled row templates from the in-memory cache', () => {
  _resetQueueAllRowItemCacheForTests();
  _setQueueAllCachedRowItem(9, 'token', { id: 'queued-orbit-9', status: 'completed' });
  _setQueueAllCachedRowItem(10, 'token', { id: 'queued-orbit-10', status: 'running' });
  const before = boundQueueRowWorkingMemory({
    status: 'failed',
    preflight_json: '{}',
    metadata: { title: 'Fail', extra: 1 },
  }, { idle: true });
  assert.equal(before.preflight_json, null);
  const stats = releaseIdleQueueWorkingMemory({ shrinkSqlite: false });
  assert.equal(stats.rowItemCache, 1);
});
