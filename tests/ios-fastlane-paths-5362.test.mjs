import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { BuildRunner } from '../src/build-runner.js';
import {
  resolveIosProjectPath,
  resolveIosUploadLane,
} from '../src/mobile-build-helpers.js';
import { generateIosFastfile } from '../src/fastfile-gen.js';

test('iOS project paths resolve relative to the project root and preserve absolute overrides', () => {
  const projectRoot = join(process.cwd(), 'fixture-project');
  const relativeWorkspace = 'ios/App/App.xcworkspace';
  const absoluteWorkspace = join(projectRoot, 'custom/App.xcworkspace');

  assert.equal(
    resolveIosProjectPath(projectRoot, relativeWorkspace),
    join(projectRoot, relativeWorkspace),
  );
  assert.equal(resolveIosProjectPath(projectRoot, absoluteWorkspace), absoluteWorkspace);

  const relativeRunner = new BuildRunner('fixture', projectRoot, 'ios-debug', {
    projectConfig: { mobile: { ios: { workspace: relativeWorkspace } } },
  });
  const absoluteRunner = new BuildRunner('fixture', projectRoot, 'ios-debug', {
    projectConfig: { mobile: { ios: { workspace: absoluteWorkspace } } },
  });

  assert.equal(
    resolveIosProjectPath(projectRoot, relativeRunner._getIosMobileConfig().workspace),
    join(projectRoot, relativeWorkspace),
  );
  assert.equal(
    resolveIosProjectPath(projectRoot, absoluteRunner._getIosMobileConfig().workspace),
    absoluteWorkspace,
  );
});

test('legacy iOS testflight config maps to the collision-free generated lane', () => {
  assert.equal(resolveIosUploadLane('testflight'), 'orbit_testflight');
  assert.equal(resolveIosUploadLane('orbit_testflight'), 'orbit_testflight');

  const projectRoot = mkdtempSync(join(process.cwd(), '.tmp-ios-fastlane-'));
  try {
    const fastfilePath = generateIosFastfile(projectRoot);
    const fastfile = readFileSync(fastfilePath, 'utf8');
    assert.match(fastfile, /lane :orbit_testflight do/);
    assert.doesNotMatch(fastfile, /lane :testflight do/);
  } finally {
    rmSync(projectRoot, { recursive: true, force: true });
  }
});
