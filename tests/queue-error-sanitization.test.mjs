import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizeQueueErrorText } from '../src/queue.js';

test('queue error text strips leaked fallback template syntax', () => {
  const broken = "Codex CLI error: models; using stable Gemini fallback.${keysMissing.length > 0 ? ` foo: key not found in vault.` : ''}";
  assert.equal(
    normalizeQueueErrorText(broken),
    'Codex CLI error: model discovery fell back to Gemini because required keys were missing.',
  );
});

test('queue error text preserves ordinary messages', () => {
  const plain = 'Spawn failed: command not found';
  assert.equal(normalizeQueueErrorText(plain), plain);
});
