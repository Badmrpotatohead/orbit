import assert from 'node:assert/strict';
import {
  CounterContaminationError,
  chooseNextPromptNumber,
  choosePromptNumberSuffix,
  getExpectedNextPromptNumber,
  validatePromptSequence,
} from '../src/prompt-numbering.js';

const logNums = new Set([1240]);
const staleCompletedQueueNums = new Set([1597]);

assert.equal(
  chooseNextPromptNumber(logNums, new Set(), staleCompletedQueueNums),
  1241,
  'stale completed queue rows must not raise the next-number baseline',
);

assert.equal(
  chooseNextPromptNumber(logNums, new Set([1241]), staleCompletedQueueNums),
  1242,
  'active queue reservations should still prevent collisions',
);

assert.equal(
  chooseNextPromptNumber(new Set([1268]), new Set([1269]), new Set([1269])),
  1270,
  'concurrent queue reservations should advance to the next integer, not a suffix',
);

assert.equal(
  choosePromptNumberSuffix(1268, new Set([1268, '1268a'])),
  '1268b',
  'explicit collisions should still use the next available letter suffix',
);

assert.throws(
  () => choosePromptNumberSuffix(1269, new Set([1268])),
  /is not taken/,
  'suffix assignment should fail if the integer is not genuinely taken',
);

assert.equal(
  getExpectedNextPromptNumber(new Set([16]), new Set()),
  17,
  'project-local sequence should advance from the project log, not any global counter',
);

assert.doesNotThrow(
  () => validatePromptSequence({ project: 'studioanchor-store', assigned: 17, expected: 17 }),
  'sequential project-local prompt assignment should validate',
);

assert.throws(
  () => validatePromptSequence({ project: 'studioanchor-store', assigned: 2567, expected: 17 }),
  CounterContaminationError,
  'global counter bleed should throw CounterContaminationError before insert',
);

assert.doesNotThrow(
  () => validatePromptSequence({ project: 'orbit', assigned: '2709a', expected: 2710, allowSuffix: true }),
  'explicit suffix collision handling remains an allowed non-sequential scenario',
);

console.log('prompt-number stale queue-history regression passed');
