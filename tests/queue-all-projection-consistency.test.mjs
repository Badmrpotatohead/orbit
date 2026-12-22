import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyQueueRowDisplayOrder,
  compareQueueAllItemsForDisplay,
  mergeQueueAllProjectionTerminals,
} from '../src/routes/queue.js';

test('/queue/all merge includes recent completed and superseded projection terminals', () => {
  const cutoff = new Date('2026-07-10T00:00:00.000Z').getTime();
  const items = [{ project: 'orbit', promptNumber: '5076', status: 'completed', commit: null }];
  const projectionEntriesByProject = new Map([
    ['orbit', [
      { number: '5076', status: 'completed', commit: 'aaaa', date: '2026-07-12T10:00:00.000Z' },
      { number: '5075', status: 'completed', commit: 'bbbb', date: '2026-07-12T09:00:00.000Z', description: 'recent ship' },
      { number: '5074', status: 'superseded', date: '2026-07-12T08:00:00.000Z' },
      { number: '5073', status: 'failed', date: '2026-07-12T07:00:00.000Z' },
      { number: '5000', status: 'completed', date: '2026-06-01T00:00:00.000Z' },
    ]],
  ]);

  mergeQueueAllProjectionTerminals({
    items,
    projects: { orbit: { display_name: 'Orbit' } },
    projectionEntriesByProject,
    cutoff,
    showAll: false,
  });

  assert.deepEqual(items.map(item => String(item.promptNumber)), ['5076', '5075', '5074']);
  assert.equal(items[0].commit, 'aaaa', 'existing list item is enriched rather than duplicated');
  assert.equal(items[1].source, 'projection-cache');
});

test('/queue/all global terminal ordering uses queue row ID across projects', () => {
  const crossProject = [
    { id: 'done-orbit-q10261', project: 'orbit', status: 'completed', promptNumber: 6007, queueRowId: 10261, __st: 20 },
    { id: 'done-image-q10262', project: 'image-studio', status: 'completed', promptNumber: 757, queueRowId: 10262, __st: 10 },
  ];
  applyQueueRowDisplayOrder(crossProject);
  crossProject.sort(compareQueueAllItemsForDisplay);
  assert.equal(crossProject[0].project, 'image-studio', 'the higher global queue ID wins even when its project prompt number is much lower');

  const externalBetweenNeighbours = [
    { id: 'done-orbit-q100', project: 'orbit', status: 'completed', promptNumber: 500, queueRowId: 100, __st: 30 },
    { id: 'external-orbit-501', project: 'orbit', status: 'completed', promptNumber: 501, __st: 40 },
    { id: 'done-orbit-q102', project: 'orbit', status: 'completed', promptNumber: 502, queueRowId: 102, __st: 10 },
    { id: 'done-image-q101', project: 'image-studio', status: 'completed', promptNumber: 7, queueRowId: 101, __st: 50 },
  ];
  applyQueueRowDisplayOrder(externalBetweenNeighbours);
  externalBetweenNeighbours.sort(compareQueueAllItemsForDisplay);
  assert.deepEqual(externalBetweenNeighbours.map(item => item.id), [
    'done-orbit-q102', 'done-image-q101', 'external-orbit-501', 'done-orbit-q100',
  ], 'an external prompt is slotted only between same-project neighbours and cannot reorder another project by prompt number');
});
