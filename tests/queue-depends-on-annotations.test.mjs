import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { normalizeQueueDependsOnInput } from '../src/routes/queue.js';

test('normalizeQueueDependsOnInput canonicalizes annotated dependency tokens', () => {
  assert.equal(
    normalizeQueueDependsOnInput('#430 (trim detection + manifest trim fields)'),
    '430',
  );
  assert.equal(
    normalizeQueueDependsOnInput('#430 (trim detection + manifest trim fields), #433 (same ffmpeg settings)'),
    '430, 433',
  );
  assert.equal(
    normalizeQueueDependsOnInput('#430 (trim detection, manifest trim fields), #433 (same ffmpeg settings)'),
    '430, 433',
  );
});

test('normalizeQueueDependsOnInput preserves existing bare dependency behavior', () => {
  assert.equal(normalizeQueueDependsOnInput('2025, 2026'), '2025, 2026');
  assert.equal(normalizeQueueDependsOnInput('430, #431, 432a, #433a'), '430, 431, 432a, 433a');
});

test('normalizeQueueDependsOnInput rejects invalid tokens for write paths', () => {
  assert.throws(
    () => normalizeQueueDependsOnInput('430, nope'),
    /Invalid depends_on token "nope"/,
  );
});

test('normalizeQueueDependsOnInput is lenient for read paths', () => {
  assert.equal(normalizeQueueDependsOnInput('430, nope', { strict: false }), '430');
  assert.equal(normalizeQueueDependsOnInput('nope', { strict: false }), null);
});

test('dependency route resolves retry-suffixed rows as part of the original prompt lineage', () => {
  const source = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.match(source, /lower\(prompt_number\) LIKE \?/);
  assert.match(source, /queueRows: depRows/);
  assert.doesNotMatch(source, /queueRows: depRow \? \[depRow\] : \[\]/);
});
