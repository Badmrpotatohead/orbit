import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_BLOCKLIST, isBlocked } from './blocklist.js';

test('project-root substring false-positive does not affect relative paths', () => {
  assert.deepEqual(isBlocked('src/foo.js'), { blocked: false });
});

test('.env* matches default env filenames', () => {
  assert.deepEqual(isBlocked('.env'), { blocked: true, pattern: '.env*' });
  assert.deepEqual(isBlocked('.env.local'), { blocked: true, pattern: '.env*' });
  assert.deepEqual(isBlocked('.env.production.local'), { blocked: true, pattern: '.env*' });
});

test('*.key matches key basenames only', () => {
  assert.deepEqual(isBlocked('private.key'), { blocked: true, pattern: '*.key' });
  assert.deepEqual(isBlocked('key.txt'), { blocked: false });
});

test('id_rsa exact and extension patterns are distinct', () => {
  assert.deepEqual(isBlocked('id_rsa'), { blocked: true, pattern: 'id_rsa' });
  assert.deepEqual(isBlocked('id_rsa.pub'), { blocked: true, pattern: 'id_rsa.*' });
});

test('node_modules matches exact directory segment only', () => {
  assert.deepEqual(isBlocked('node_modules/foo/bar.js'), { blocked: true, pattern: 'node_modules/' });
  assert.deepEqual(isBlocked('my_node_modules/foo/bar.js'), { blocked: false });
});

test('.git directory is blocked but git directory is not', () => {
  assert.deepEqual(isBlocked('.git/HEAD'), { blocked: true, pattern: '.git/' });
  assert.deepEqual(isBlocked('git/HEAD'), { blocked: false });
});

test('unlocked patterns override block result while preserving pattern', () => {
  assert.deepEqual(isBlocked('.env.local', ['.env*']), { blocked: false, pattern: '.env*' });
  assert.deepEqual(isBlocked('node_modules/foo.js', ['node_modules/']), {
    blocked: false,
    pattern: 'node_modules/',
  });
});

test('backslashes are normalized before segment matching', () => {
  assert.deepEqual(isBlocked('node_modules\\foo.js'), { blocked: true, pattern: 'node_modules/' });
});

test('malformed inputs are not blocked', () => {
  assert.deepEqual(isBlocked(null), { blocked: false });
  assert.deepEqual(isBlocked(undefined), { blocked: false });
  assert.deepEqual(isBlocked(42), { blocked: false });
  assert.deepEqual(isBlocked(''), { blocked: false });
});

test('exports the default file and directory blocklist arrays', () => {
  assert.equal(Array.isArray(DEFAULT_BLOCKLIST.files), true);
  assert.equal(Array.isArray(DEFAULT_BLOCKLIST.directories), true);
});
