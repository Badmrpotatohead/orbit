import test from 'node:test';
import assert from 'node:assert/strict';

import {
  completionIdentityForRow,
  coordinatorChildLabel,
  isCoordinatorChildRow,
  safeCoordinatorPromptLabel,
} from '../src/coordinator-child-identity.js';

test('coordinator child queue row id is not a safe prompt label', () => {
  const row = {
    id: 7724,
    coordinator_id: 46,
    content: '[Orbit] Prompt #7724 — Onboarding state machine contracts',
  };
  const subtask = { id: 159, coordinator_id: 46 };

  assert.equal(isCoordinatorChildRow(row), true);
  assert.equal(safeCoordinatorPromptLabel(row, '7724'), null);
  assert.deepEqual(completionIdentityForRow(row, '7724', subtask), {
    kind: 'coordinator-child',
    label: 'coord-46-sub-159',
  });
  assert.equal(coordinatorChildLabel(row, subtask), 'coord-46-sub-159');
});

test('normal prompt numbers are preserved for non-coordinator rows', () => {
  const row = {
    id: 7724,
    prompt_number: '4286',
    content: '[Orbit] Prompt #4286 — Recover coordinator child commits',
  };

  assert.equal(safeCoordinatorPromptLabel(row, '4286'), '4286');
  assert.deepEqual(completionIdentityForRow(row, '4286'), {
    kind: 'prompt',
    label: '4286',
  });
});

test('coordinator execution parent prompt is not treated as a child', () => {
  const row = {
    id: 46,
    coordinator_id: 46,
    prompt_number: '4282',
    content: 'COORDINATOR EXECUTION:\nRun the approved plan.',
  };

  assert.equal(isCoordinatorChildRow(row), false);
  assert.deepEqual(completionIdentityForRow(row, '4282'), {
    kind: 'prompt',
    label: '4282',
  });
});
