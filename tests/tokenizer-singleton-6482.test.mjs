import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { COMPLETION_TEXT_REPAIRS, repairCompletionText } from '../src/parser.js';
import { getSharedTokenizer, peekSharedTokenizer } from '../src/tokenizer-singleton.js';

test('parser repair lookups are a frozen shared singleton', () => {
  assert.ok(Object.isFrozen(COMPLETION_TEXT_REPAIRS));
  assert.equal(repairCompletionText('âœ… shipped'), '✅ shipped');
  assert.throws(() => { COMPLETION_TEXT_REPAIRS.push({ re: /x/, to: 'y' }); });
});

test('capture-proxy token counting uses the shared tokenizer singleton', () => {
  const source = readFileSync(new URL('../src/capture-proxy.js', import.meta.url), 'utf8');
  assert.match(source, /getSharedTokenizer/);
  assert.doesNotMatch(source, /get_encoding\(/);
  assert.equal(typeof peekSharedTokenizer, 'function');
  assert.equal(typeof getSharedTokenizer, 'function');
});

test('shared tokenizer returns the same encoding instance', async (t) => {
  let first;
  try {
    first = await getSharedTokenizer('cl100k_base');
  } catch (err) {
    t.skip(`tiktoken unavailable: ${err.message}`);
    return;
  }
  const second = await getSharedTokenizer('cl100k_base');
  assert.equal(first, second);
  assert.ok(Array.isArray(first.encode('hello')) || typeof first.encode('hello')?.length === 'number');
});
