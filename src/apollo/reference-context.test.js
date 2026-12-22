import test from 'node:test';
import assert from 'node:assert/strict';

import {
  APOLLO_CONTEXT_ALLOW_LIST,
  apolloBuildContextCacheKey,
  apolloContextEntryAppliesToProject,
} from './reference-context.js';

function selectNames(slug) {
  return APOLLO_CONTEXT_ALLOW_LIST
    .filter(entry => apolloContextEntryAppliesToProject(entry, slug))
    .map(entry => entry.name);
}

test('Apollo reference allow-list is scoped to the active project', () => {
  assert.deepEqual(selectNames('orbit'), [
    'orbit-apollo-reference',
    '{slug}-reference',
  ]);

  assert.deepEqual(selectNames('imagestudio'), [
    'orbit-apollo-reference',
    'imagestudio-apollo-reference',
    '{slug}-reference',
  ]);
});

test('Apollo project context excludes unconditional user-profile memory', () => {
  assert.equal(
    APOLLO_CONTEXT_ALLOW_LIST.some(entry => entry.name === 'user-profile'),
    false,
  );
});

test('Apollo reference cache key includes final resolved file set', () => {
  const orbitKey = apolloBuildContextCacheKey('orbit', [
    { key: 'orbit-apollo-reference', path: 'C:/Orbit/context/orbit-reference.md' },
    { key: 'orbit-reference', path: 'C:/Orbit/context/orbit-reference.md' },
  ]);
  const imageStudioKey = apolloBuildContextCacheKey('imagestudio', [
    { key: 'imagestudio-apollo-reference', path: 'C:/Image Studio/context/imagestudio-reference.md' },
    { key: 'imagestudio-reference', path: 'C:/Image Studio/context/imagestudio-reference.md' },
  ]);

  assert.notEqual(orbitKey, imageStudioKey);
  assert.match(orbitKey, /orbit-apollo-reference/);
  assert.match(imageStudioKey, /imagestudio-apollo-reference/);
});
