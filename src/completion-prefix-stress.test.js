import test from 'node:test';
import assert from 'node:assert/strict';
import * as completionLog from './completion-log.js';
import * as parser from './parser.js';

test('completion prefix stress cases stay aligned across sanitizer and parser', () => {
  const STRIP_CASES = [
    ['\u2014 \u20ac" #2518 - desc', '#2518 - desc'],
    ['\u00e2\u20ac" #2518 - desc', '#2518 - desc'],
    ['ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ #2518 - desc', '#2518 - desc'],
    ['\u00e2\u20ac" [Orbit] #2518', '[Orbit] #2518'],
    ['\u2014 \u20ac" [Orbit]', '[Orbit]'],
    ['\u2014 \u20ac\u201d #2518 - desc', '#2518 - desc'],
  ];
  const NO_STRIP_CASES = [
    '[Orbit] #2518 - desc',
    '#2518 - desc',
    '\u2705 #2518 - desc',
    '\u26a0 #2518 - desc',
    'Normal description here',
    'Fix: something \u2014 with dash',
  ];

  for (const [input, expected] of STRIP_CASES) {
    assert.equal(completionLog.cleanDescription(input), expected, `cleanDescription failed on: ${input}`);
    assert.equal(parser.repairCompletionText(input), expected, `repairCompletionText failed on: ${input}`);
    assert.match(completionLog.cleanDescription(input), /^[#[]/);
    assert.match(parser.repairCompletionText(input), /^[#[]/);
  }

  for (const input of NO_STRIP_CASES) {
    assert.equal(completionLog.cleanDescription(input), input, `cleanDescription changed: ${input}`);
    assert.equal(parser.repairCompletionText(input), input, `repairCompletionText changed: ${input}`);
  }
});
