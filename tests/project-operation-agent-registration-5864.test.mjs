import assert from 'node:assert/strict';
import test from 'node:test';

import {
  waitForProjectOperationAgentRegistration,
} from '../src/project-operation-agent-registration.js';

test('PROMPT #5864: an already-registered authority process is returned immediately', async () => {
  const processes = new Map([
    ['session-a', { queueRowId: 7, slug: 'fixture' }],
  ]);
  const found = await waitForProjectOperationAgentRegistration(processes, {
    queueRowId: 7,
    slug: 'fixture',
    timeoutMilliseconds: 20,
  });
  assert.equal(found?.[0], 'session-a');
});

test('PROMPT #5864: a concurrent auto-runner may register after agent.start begins', async () => {
  const processes = new Map();
  setTimeout(() => {
    processes.set('session-b', { queueRowId: 8, slug: 'fixture' });
  }, 15);
  const found = await waitForProjectOperationAgentRegistration(processes, {
    queueRowId: 8,
    slug: 'fixture',
    timeoutMilliseconds: 200,
    pollMilliseconds: 5,
  });
  assert.equal(found?.[0], 'session-b');
});

test('PROMPT #5864: unrelated processes never satisfy registration', async () => {
  const processes = new Map([
    ['wrong-row', { queueRowId: 9, slug: 'fixture' }],
    ['wrong-project', { queueRowId: 10, slug: 'other' }],
  ]);
  const found = await waitForProjectOperationAgentRegistration(processes, {
    queueRowId: 10,
    slug: 'fixture',
    timeoutMilliseconds: 20,
    pollMilliseconds: 5,
  });
  assert.equal(found, null);
});
