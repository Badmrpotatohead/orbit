import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { resolveShipBuildNumber } from '../src/ship-build-numbers.js';
import { formatShipIntegrationRequired } from '../src/ship-group-git.js';

function fixture(t, versionCode = 21) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-ship-build-number-'));
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), `android { defaultConfig { versionCode ${versionCode} } }`);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a native Android versionCode ahead of Orbit is reconciled upward and never selected for overwrite', (t) => {
  const reconciled = [];
  const root = fixture(t);
  const result = resolveShipBuildNumber({
    platform: 'android', projectRoot: root, storeValue: 2,
    reconcileStore: value => reconciled.push(value),
  });
  assert.equal(result.buildNumber, 22);
  assert.deepEqual(reconciled, [21]);
  assert.equal(result.nativeBuildNumber, 21);
  assert.match(readFileSync(join(root, 'android', 'app', 'build.gradle'), 'utf8'), /versionCode 21/);
});

test('a number at or below the last uploaded build is refused before any write', (t) => {
  assert.throws(() => resolveShipBuildNumber({
    platform: 'android', projectRoot: fixture(t, 10), storeValue: 2,
    lastUploadedValue: 21, requestedBuildNumber: 21,
  }), /must be greater than 21/);
});

test('the safe default is one above the greatest store, native, built, or uploaded value', (t) => {
  const result = resolveShipBuildNumber({
    platform: 'android', projectRoot: fixture(t, 21), storeValue: 7,
    lastBuiltValue: 24, lastUploadedValue: 23,
  });
  assert.equal(result.defaultBuildNumber, 25);
  assert.equal(result.buildNumber, 25);
  assert.match(result.provenance, /store 7, native 21, recorded build 24, published\/uploaded 23/);
});

test('a user-entered lower build number is refused with its safety reason', (t) => {
  assert.throws(() => resolveShipBuildNumber({
    platform: 'android', projectRoot: fixture(t, 21), storeValue: 22,
    lastBuiltValue: 24, requestedBuildNumber: 20,
  }), /Requested android build number 20 is unsafe/);
});

test('an unmerged ship bump is reported as pending integration with its branch name', () => {
  const result = formatShipIntegrationRequired({
    shipBranch: 'orbit/ship-1.2.41', version: '1.2.41', error: new Error('canonical ref is attached'),
  });
  assert.match(result, /Integration is still required: orbit\/ship-1\.2\.41 is not integrated into the configured default branch/);
  assert.match(result, /version 1\.2\.41 is not fully shipped/);
});

test('the Ship dialog defaults the field from the safe plan and exposes provenance', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /ship-build-number-plan/);
  assert.match(dashboard, /Auto-selected from \$\{plan\.provenance\}/);
  assert.match(dashboard, /Current published\/uploaded/);
});
