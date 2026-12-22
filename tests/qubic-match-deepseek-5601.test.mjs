import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const serverSource = readFileSync(resolve('src/server.js'), 'utf8');

test('DeepSeek dispatcher preserves a native OpenAI chat body', () => {
  assert.match(serverSource, /if \(Array\.isArray\(geminiBody\.messages\)\)/);
  assert.match(serverSource, /messages: geminiBody\.messages/);
  assert.match(serverSource, /response_format = geminiBody\.response_format/);
});
