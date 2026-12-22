import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveSweepDevCheckout } from '../src/sweep-process.js';

test('Mac dev builds resolve the sibling Sweep checkout from the Orbit app path', () => {
  const expected = '/Users/sivants/Sweep';
  const existing = new Set([`${expected}/viewer/serve.js`]);
  assert.equal(resolveSweepDevCheckout({
    appPath: '/Users/sivants/code-orbit',
    cwd: '/tmp/unrelated',
    exists: candidate => existing.has(candidate),
  }), expected);
});

test('dev checkout resolution falls back to cwd and requires the viewer entrypoint', () => {
  const expected = '/work/Sweep';
  const existing = new Set([`${expected}/viewer/serve.js`]);
  assert.equal(resolveSweepDevCheckout({
    appPath: '/missing/code-orbit',
    cwd: '/work/code-orbit',
    exists: candidate => existing.has(candidate),
  }), expected);
  assert.equal(resolveSweepDevCheckout({
    appPath: '/missing/code-orbit',
    cwd: '/also-missing/code-orbit',
    exists: () => false,
  }), '');
});
