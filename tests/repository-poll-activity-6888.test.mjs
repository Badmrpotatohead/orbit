import assert from 'node:assert/strict';
import test from 'node:test';

import { createRepositoryPollActivityGate } from '../src/repository-poll-activity.js';

test('idle repository pollers skip untouched repositories and poll new activity once', () => {
  let now = 10;
  const gate = createRepositoryPollActivityGate({ now: () => now });

  assert.equal(gate.shouldPoll('idle-project', 'projection-head'), false);
  gate.mark('active-project', 'watch-event');
  assert.equal(gate.shouldPoll('active-project', 'projection-head'), true);
  now += 1;
  assert.equal(gate.shouldPoll('active-project', 'projection-head'), false);

  gate.mark('active-project', 'watch-event');
  now += 1;
  assert.equal(gate.shouldPoll('active-project', 'projection-head'), true);
});

test('queue stamps and running sessions reactivate a repository without polling idle rows', () => {
  let now = 100;
  const gate = createRepositoryPollActivityGate({ now: () => now });

  assert.equal(gate.shouldPoll('orbit', 'node-sync', { activityStamp: 'row-1' }), true);
  now += 1;
  assert.equal(gate.shouldPoll('orbit', 'node-sync', { activityStamp: 'row-1' }), false);
  assert.equal(gate.shouldPoll('orbit', 'node-sync', { active: true, activityStamp: 'row-1' }), true);
  now += 1;
  assert.equal(gate.shouldPoll('orbit', 'node-sync', { activityStamp: 'row-2' }), true);
});
