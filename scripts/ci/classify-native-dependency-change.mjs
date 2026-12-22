#!/usr/bin/env node

import { execFileSync } from '../../src/managed-child-process.js';
import { isDeepStrictEqual } from 'node:util';

const [baseRef, headRef] = process.argv.slice(2);

const packageFiles = new Set([
  'package.json',
  'package-lock.json',
]);

const watchedPaths = [
  'src/modules/native-dependency-bootstrap.js',
  'src/native-module-profiles.js',
  'scripts/verify-native-dependencies.cjs',
  'scripts/rebuild-declared-native-modules.mjs',
  'tests/native-dependency-bootstrap-5513.test.mjs',
  ...packageFiles,
  'scripts/ci/classify-native-dependency-change.mjs',
  '.github/workflows/mac-native.yml',
];

function git(args) {
  return execFileSync('git', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function readJson(ref, path) {
  return JSON.parse(git(['show', `${ref}:${path}`]));
}

function withoutReleaseVersion(path, value) {
  const normalized = structuredClone(value);
  delete normalized.version;

  if (path === 'package-lock.json' && normalized.packages?.['']) {
    delete normalized.packages[''].version;
  }

  return normalized;
}

function requireNativeCheck(reason) {
  console.error(`Native check required: ${reason}`);
  console.log('true');
  process.exit(0);
}

if (!baseRef || !headRef) {
  requireNativeCheck('missing comparison ref');
}

try {
  const changedPaths = git([
    'diff',
    '--name-only',
    baseRef,
    headRef,
    '--',
    ...watchedPaths,
  ])
    .trim()
    .split('\n')
    .filter(Boolean);

  const nativeSourceChange = changedPaths.find((path) => !packageFiles.has(path));
  if (nativeSourceChange) {
    requireNativeCheck(nativeSourceChange);
  }

  for (const path of changedPaths) {
    const before = withoutReleaseVersion(path, readJson(baseRef, path));
    const after = withoutReleaseVersion(path, readJson(headRef, path));
    if (!isDeepStrictEqual(before, after)) {
      requireNativeCheck(`${path} changed beyond release-version fields`);
    }
  }

  console.error('Skipping macOS: package files changed only in release-version fields.');
  console.log('false');
} catch (error) {
  requireNativeCheck(`comparison failed safely (${error.message})`);
}
