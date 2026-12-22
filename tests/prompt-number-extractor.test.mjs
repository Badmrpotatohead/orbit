import test from 'node:test';
import assert from 'node:assert/strict';

import { extractSubmittedPromptLabel } from '../src/prompt-numbering.js';

test('#5318 regression: a title using NEXT wins over a quoted #5077 in the body', () => {
  const content = [
    '[Orbit] Prompt #NEXT — X',
    'The observed commit subject quoted Prompt #5077.',
  ].join('\n');

  assert.equal(extractSubmittedPromptLabel(content), 'NEXT');
});

test('#5310 regression: an unrecognized bare-number title does not adopt body Prompt #564', () => {
  const content = [
    '[Orbit] #5300 - X',
    'The quoted commit subject was Prompt #564.',
  ].join('\n');

  assert.equal(extractSubmittedPromptLabel(content), null);
});

test('#5256 regression: the title #5296 wins over the quoted body Prompt #5250', () => {
  const content = [
    '[Orbit] Prompt #5296 - X',
    'A quoted commit subject mentions Prompt #5250.',
  ].join('\n');

  assert.equal(extractSubmittedPromptLabel(content), '5296');
});

test('preserves a title suffix', () => {
  assert.equal(extractSubmittedPromptLabel('[Orbit] Prompt #565a — X'), '565a');
});

test('body-only prompt number is not submitted metadata', () => {
  const submittedAs = extractSubmittedPromptLabel([
    'Title without a prompt number',
    'Body mentions Prompt #123.',
  ].join('\n'));

  assert.equal(submittedAs, null);
  assert.deepEqual(submittedAs ? { collisionSource: 'existing', originalNumber: submittedAs } : {}, {});
});

test('no prompt number anywhere returns null', () => {
  assert.equal(extractSubmittedPromptLabel('A title\nNo prompt label here.'), null);
});

test('several body mentions never override the title label', () => {
  const content = [
    '[Orbit] Prompt #7001 — X',
    'Prompt #7002 appears here.',
    'So does Prompt #7003.',
  ].join('\n');

  assert.equal(extractSubmittedPromptLabel(content), '7001');
});
