import assert from 'node:assert/strict';
import test from 'node:test';

import { _assertNoOtherProjectPaths } from '../src/project-rule-files.js';

const productionPath = 'C:\\Sivants Projects\\Orbit';
const canaryPath = 'C:\\Sivants Projects\\Orbit Worktree Canary 5910b';
const projects = {
  orbit: { path: productionPath },
  'orbit-worktree-canary-5910': { path: canaryPath },
};

test('the full active path is not mistaken for a shorter project-path prefix', () => {
  const content = [
    `Path: ${canaryPath}`,
    `Do not read, list, or modify files outside ${canaryPath}.`,
    `All tool calls must use paths under ${canaryPath}.`,
  ].join('\n');

  assert.doesNotThrow(() => _assertNoOtherProjectPaths(
    content,
    canaryPath,
    'orbit-worktree-canary-5910',
    projects,
  ));
});

test('a separate cross-project path is still rejected after removing the active path', () => {
  const content = [
    `Path: ${canaryPath}`,
    `Do not read, list, or modify files outside ${canaryPath}.`,
    `Legacy checkout: ${productionPath}`,
  ].join('\n');

  assert.throws(
    () => _assertNoOtherProjectPaths(
      content,
      canaryPath,
      'orbit-worktree-canary-5910',
      projects,
    ),
    /includes another project path: orbit/,
  );
});

test('forward-slash active paths receive the same prefix-safe treatment', () => {
  const content = `Path: ${canaryPath.replaceAll('\\', '/')}`;

  assert.doesNotThrow(() => _assertNoOtherProjectPaths(
    content,
    canaryPath,
    'orbit-worktree-canary-5910',
    projects,
  ));
});
