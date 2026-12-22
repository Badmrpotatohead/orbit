import assert from 'node:assert/strict';
import test from 'node:test';

import { canonicalLocalOrigin, normalizeLocalUrl } from '../src/local-origin.js';

test('desktop local origin canonicalizes to 127.0.0.1 while preserving dynamic port', () => {
  assert.equal(canonicalLocalOrigin(4931), 'http://127.0.0.1:4931');
  assert.equal(
    normalizeLocalUrl('http://localhost:4931/completions/orbit?count=100'),
    'http://127.0.0.1:4931/completions/orbit?count=100'
  );
  assert.equal(normalizeLocalUrl('http://localhost:4931'), 'http://127.0.0.1:4931');
});

test('public web origins are not rewritten to loopback', () => {
  assert.equal(
    normalizeLocalUrl('https://orbit.sivants.com/completions/orbit?count=100'),
    'https://orbit.sivants.com/completions/orbit?count=100'
  );
});
