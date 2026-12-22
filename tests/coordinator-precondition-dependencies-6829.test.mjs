import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolvePromptPreconditionDependencies } from '../src/coordinator-advisor.js';

test('explicit phase gates become dependencies on every subtask in that phase', () => {
  const subtasks = [
    { title: 'Measure acoustic baseline', prompt: 'Measure the acoustic baseline.', phase: 1, depends_on: [] },
    { title: 'Verify acoustic gates', prompt: 'Verify each acoustic gate.', phase: 1, depends_on: [] },
    { title: 'Run phase two', prompt: 'Proceed only after Phase 1 passes every acoustic gate.', phase: 2, depends_on: [] },
  ];

  const resolved = resolvePromptPreconditionDependencies(subtasks);

  assert.deepEqual(subtasks.map(subtask => subtask.depends_on), [[], [], [0, 1]]);
  assert.deepEqual(resolved, [{
    subtaskIndex: 2,
    dependencyIndices: [0, 1],
    sentence: 'Proceed only after Phase 1 passes every acoustic gate.',
  }]);
});

test('explicit subtask gates become dependencies without title or ordering inference', () => {
  const subtasks = [
    { title: 'Foundation', prompt: 'Create the foundation.', phase: 1, depends_on: [] },
    { title: 'Consumer', prompt: 'Start only after Subtask 1 completes.', phase: 1, depends_on: [] },
    { title: 'Unrelated Phase 2', prompt: 'Implement an unrelated follow-up.', phase: 2, depends_on: [] },
  ];

  resolvePromptPreconditionDependencies(subtasks);

  assert.deepEqual(subtasks.map(subtask => subtask.depends_on), [[], [0], []]);
});

test('unresolvable preconditions fail loudly with the exact offending sentence', () => {
  const subtasks = [
    { title: 'Later work', prompt: 'Proceed only after Phase 9 passes every acoustic gate.', phase: 2, depends_on: [] },
  ];

  assert.throws(
    () => resolvePromptPreconditionDependencies(subtasks),
    (error) => error.code === 'UNRESOLVABLE_SUBTASK_PRECONDITION'
      && error.message.includes('"Proceed only after Phase 9 passes every acoustic gate."'),
  );
  assert.deepEqual(subtasks[0].depends_on, []);
});

test('unresolvable preconditions fail decomposition before the coordinator is finalized', async () => {
  const source = await readFile(new URL('../src/coordinator-decompose-submit.js', import.meta.url), 'utf8');
  const resolveAt = source.indexOf('resolvePromptPreconditionDependencies(planSubtasks)');
  const finalizeAt = source.indexOf('finalizeDecomposingCoordinator(jobId');

  assert.ok(resolveAt >= 0, 'decomposition resolves prose preconditions');
  assert.ok(finalizeAt > resolveAt, 'preconditions are resolved before coordinator finalization');
  // #8578: the submitting agent is still connected, so the rejection is returned
  // to it and the coordinator stays in 'decomposing' for a corrected resubmit.
  assert.match(source.slice(resolveAt, finalizeAt), /return fail\(/);
});

test('plans without precondition language retain their declared dependencies', () => {
  const subtasks = [
    { title: 'First', prompt: 'Implement the first independent task.', phase: 1, depends_on: [] },
    { title: 'Second', prompt: 'Implement Phase 1 reporting with no execution gate.', phase: 1, depends_on: [0] },
  ];

  const resolved = resolvePromptPreconditionDependencies(subtasks);

  assert.deepEqual(resolved, []);
  assert.deepEqual(subtasks.map(subtask => subtask.depends_on), [[], [0]]);
});
