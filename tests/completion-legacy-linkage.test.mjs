import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createLegacyCompletionLinkageGate,
  legacyCompletionLinkageKey,
} from '../src/completion-legacy-linkage.js';

test('legacy linkage gate deduplicates only an exact prompt and queue-row pair', () => {
  const gate = createLegacyCompletionLinkageGate();
  assert.equal(legacyCompletionLinkageKey('5321a', 42), '5321a\u000042');
  assert.equal(gate.shouldAttempt('5321a', 42), true);
  gate.recordResolved('5321a', 42);
  assert.equal(gate.shouldAttempt('5321a', 42), false);
  assert.equal(gate.shouldAttempt('5321a', 43), true);
  assert.equal(gate.shouldAttempt('5321b', 42), true);
});

test('legacy linkage gate does not suppress malformed identities', () => {
  const gate = createLegacyCompletionLinkageGate();
  assert.equal(legacyCompletionLinkageKey('5321', 'unknown'), null);
  assert.equal(gate.shouldAttempt('5321', 'unknown'), false);
});
