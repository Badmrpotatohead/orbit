import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildExecutionSlotStatus,
  executionLaneRefusalMessage,
} from '../src/queue-live-slot-accounting.js';

test('monitoring-only global capacity never blocks a project with a free lane', () => {
  const snapshot = buildExecutionSlotStatus({
    projectOccupied: 1,
    globalOccupied: 99,
    limits: { project: 3, global: null },
    occupants: [{ kind: 'queue run', project: 'orbit', promptNumber: '#7189', pid: 4211, age: 4000 }],
  });

  assert.equal(snapshot.available, true);
  assert.equal(snapshot.constraint, null);
  assert.equal(snapshot.global.limit, null);
  assert.equal(snapshot.global.remaining, null);
  assert.equal(snapshot.global.monitoringOnly, true);
  assert.deepEqual(snapshot.occupants, [{
    kind: 'queue run', project: 'orbit', promptNumber: '7189', pid: 4211, age: 4000,
  }]);
});

test('full project capacity reports the project lane and its occupants', () => {
  const snapshot = buildExecutionSlotStatus({
    projectOccupied: 3,
    globalOccupied: 3,
    limits: { project: 3, global: null },
    occupants: [
      { kind: 'queue run', project: 'orbit', promptNumber: '7189', pid: 4211, age: 4000 },
      { kind: 'probe', project: 'orbit', promptNumber: '7190', pid: 4212, age: 2000 },
      { kind: 'canary', project: 'orbit', promptNumber: '7191', pid: 4213, age: 1000 },
    ],
  });

  assert.equal(snapshot.available, false);
  assert.equal(snapshot.constraint, 'project');
  assert.equal(executionLaneRefusalMessage('orbit', snapshot), 'No execution lane for orbit: 1 queue run (#7189), 1 probe (#7190), 1 canary (#7191) hold all 3 project lanes.');
});

test('an empty snapshot preserves the legacy status shape', () => {
  const snapshot = buildExecutionSlotStatus({ projectOccupied: 0, limits: { project: 3 } });
  assert.equal(Object.hasOwn(snapshot, 'occupants'), false);
});
