import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';

import {
  getCurrentGitBranch,
  resolveIosProjectPath,
  resolveIosUploadLane,
  shouldAutoUpload,
} from '../src/mobile-build-helpers.js';

test('resolveIosProjectPath resolves relative paths and preserves absolute paths', () => {
  const projectRoot = join(tmpdir(), 'orbit-mobile-build-helpers');
  const relativePath = 'ios/App/App.xcworkspace';
  const absolutePath = join(projectRoot, 'custom/App.xcworkspace');

  assert.equal(isAbsolute(projectRoot), true);
  assert.equal(resolveIosProjectPath(projectRoot, relativePath), join(projectRoot, relativePath));
  assert.equal(resolveIosProjectPath(projectRoot, absolutePath), absolutePath);
});

test('resolveIosUploadLane maps the legacy TestFlight lane and preserves other lanes', () => {
  assert.equal(resolveIosUploadLane('testflight'), 'orbit_testflight');
  assert.equal(resolveIosUploadLane('orbit_testflight'), 'orbit_testflight');
  assert.equal(resolveIosUploadLane('build_only'), 'build_only');
});

test('getCurrentGitBranch handles detached and missing HEAD files', () => {
  const projectRoot = mkdtempSync(join(tmpdir(), 'orbit-mobile-build-helpers-'));
  try {
    mkdirSync(join(projectRoot, '.git'));
    assert.equal(getCurrentGitBranch(projectRoot), null);

    writeFileSync(join(projectRoot, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
    assert.equal(getCurrentGitBranch(projectRoot), '01234567');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});

test('shouldAutoUpload blocks branch mismatch, skip requests, and disabled config', () => {
  const strategy = { autoUpload: true, uploadBranch: 'main' };

  assert.deepEqual(
    shouldAutoUpload(strategy, {}, 'feature/mobile', {}),
    {
      allowed: false,
      reason: "Not on upload branch (current: 'feature/mobile', expected: 'main')",
    },
  );
  assert.deepEqual(
    shouldAutoUpload(strategy, { skipUpload: true }, 'main', {}),
    { allowed: false, reason: 'skipUpload flag set on build request' },
  );
  assert.deepEqual(
    shouldAutoUpload(strategy, {}, 'main', { autoUploadDisabled: true }),
    { allowed: false, reason: 'Auto-upload disabled in project config' },
  );
  assert.deepEqual(
    shouldAutoUpload(strategy, {}, 'main', {}),
    { allowed: true, reason: null },
  );
});
