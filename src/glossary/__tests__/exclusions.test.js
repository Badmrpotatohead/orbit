// ============================================================
// Orbit Glossary — exclusion tests
// ============================================================
// Run via: node --test src/glossary/__tests__/exclusions.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isExcludedElement,
  EXCLUDED_ELEMENT_TAGS,
  looksLikeFilePath,
  looksLikeGitRef,
  looksLikeShortGitRef,
  isExcludedTokenRange,
} from '../exclusions.js';

test('isExcludedElement: each excluded element type is recognized', () => {
  for (const tag of ['code', 'pre', 'a', 'input', 'textarea']) {
    assert.equal(isExcludedElement(tag), true, `expected ${tag} to be excluded`);
    assert.equal(isExcludedElement(tag.toUpperCase()), true, `expected ${tag.toUpperCase()} to be excluded`);
  }
  assert.equal(EXCLUDED_ELEMENT_TAGS.length, 5);
});

test('isExcludedElement: regular elements are NOT excluded', () => {
  for (const tag of ['p', 'span', 'div', 'h1', 'li', 'em', 'strong', 'article']) {
    assert.equal(isExcludedElement(tag), false, `expected ${tag} to be allowed`);
  }
});

test('isExcludedElement: handles non-string and empty', () => {
  assert.equal(isExcludedElement(null), false);
  assert.equal(isExcludedElement(undefined), false);
  assert.equal(isExcludedElement(42), false);
  assert.equal(isExcludedElement(''), false);
});

test('looksLikeFilePath: recognizes common path forms', () => {
  assert.equal(looksLikeFilePath('src/components/Foo.tsx'), true);
  assert.equal(looksLikeFilePath('./src/index.js'), true);
  assert.equal(looksLikeFilePath('C:\\Users\\chris\\.orbit\\config.json'), true);
  assert.equal(looksLikeFilePath('/home/chris/.orbit/vault-key'), true);
  assert.equal(looksLikeFilePath('/Users/chris/.orbit/vault-key'), true);
  assert.equal(looksLikeFilePath('package.json'), false); // no separator
  assert.equal(looksLikeFilePath('foo'), false);
  assert.equal(looksLikeFilePath('branch'), false);
});

test('looksLikeGitRef: recognizes 40-char hex SHAs', () => {
  assert.equal(looksLikeGitRef('aabbccddeeff00112233445566778899aabbccdd'), true);
  assert.equal(looksLikeGitRef('AABBCCDDEEFF00112233445566778899AABBCCDD'), true);
  assert.equal(looksLikeGitRef('aabb'), false);
  assert.equal(looksLikeGitRef('not-a-sha'), false);
  assert.equal(looksLikeGitRef(''), false);
});

test('looksLikeShortGitRef: 7-12 hex chars', () => {
  assert.equal(looksLikeShortGitRef('abc1234'), true);
  assert.equal(looksLikeShortGitRef('abc12'), false);
  assert.equal(looksLikeShortGitRef('abc1234567890123'), false);
});

test('isExcludedTokenRange: matches inside file paths are excluded', () => {
  // "branch" appears inside path token "feat/branch-name.ts"
  const text = 'See feat/branch-name.ts for the change.';
  const start = text.indexOf('branch');
  const end = start + 'branch'.length;
  assert.equal(isExcludedTokenRange(text, start, end), true);
});

test('isExcludedTokenRange: matches inside git SHAs are excluded', () => {
  // "feed" appears inside a hex SHA
  const sha = 'aabbccddeeff00112233445566778899aabbfeed';
  const text = `Commit ${sha} fixed the bug.`;
  const start = text.indexOf('feed');
  const end = start + 'feed'.length;
  assert.equal(isExcludedTokenRange(text, start, end), true);
});

test('isExcludedTokenRange: bare 40-char hex is excluded even when match equals token', () => {
  const sha = 'aabbccddeeff00112233445566778899aabbccdd';
  // Match the entire SHA as the candidate range.
  assert.equal(isExcludedTokenRange(sha, 0, sha.length), true);
});

test('isExcludedTokenRange: clean prose words are NOT excluded', () => {
  const text = 'Create a new branch before pushing.';
  const start = text.indexOf('branch');
  const end = start + 'branch'.length;
  assert.equal(isExcludedTokenRange(text, start, end), false);
});

test('isExcludedTokenRange: defensive on malformed input', () => {
  assert.equal(isExcludedTokenRange(null, 0, 5), false);
  assert.equal(isExcludedTokenRange('hi', -1, 2), false);
  assert.equal(isExcludedTokenRange('hi', 0, 100), false);
  assert.equal(isExcludedTokenRange('hi', 5, 3), false);
});
