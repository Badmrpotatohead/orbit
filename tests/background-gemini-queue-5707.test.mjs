import test from 'node:test';
import assert from 'node:assert/strict';
import { createSerialBackgroundQueue } from '../src/background-task-queue.js';

test('#5707 logs a rejected task with context and continues to the next task', async () => {
  const messages = [];
  const calls = [];
  const queue = createSerialBackgroundQueue({
    name: 'background-gemini',
    minIntervalMs: 0,
    log: message => messages.push(message),
  });

  queue.enqueue(async () => {
    calls.push('failed');
    throw new Error('deliberate verification failure');
  }, {
    taskType: 'audit-completion',
    project: 'orbit',
    promptNumber: 5699,
    queueRowId: 9962,
  });
  queue.enqueue(async () => {
    calls.push('continued');
  }, {
    taskType: 'prompt-review-retry',
    project: 'orbit',
    promptNumber: 5707,
    queueRowId: 9972,
  });
  queue.enqueue(async () => {
    calls.push('auto-validation');
  }, {
    taskType: 'auto-validation',
    project: 'orbit',
    promptNumber: 5707,
    queueRowId: 9972,
  });

  await queue.waitForIdle();

  assert.deepEqual(calls, ['failed', 'continued', 'auto-validation']);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /type=audit-completion/);
  assert.match(messages[0], /project=orbit/);
  assert.match(messages[0], /prompt=#5699/);
  assert.match(messages[0], /queueRow=q9962/);
  assert.match(messages[0], /deliberate verification failure/);
  assert.deepEqual(queue.snapshot(), {
    depth: 0,
    running: false,
    inFlight: null,
    pendingByType: {},
    oldestAgeMs: 0,
    completed: 2,
    failed: 1,
    minIntervalMs: 0,
  });
});
