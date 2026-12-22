import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PROTECTED_NAME,
  assertExactDisposableName,
  assertLifecycleCommand,
  compareProtectedState,
} from '../scripts/wsl-node/phase7e2-protected-distro-guard.mjs';

const allowed = ['Orbit-Phase7E2b-Jammy', 'Orbit-Phase7E2b-Noble'];

test('protected name and aliases cannot become lifecycle targets', () => {
  for (const name of [PROTECTED_NAME, 'ubuntu-24.04', ' Ubuntu-24.04 ', 'Ｕｂｕｎｔｕ-24.04']) {
    assert.throws(() => assertExactDisposableName(name, [...allowed, name]), /protected distribution/);
  }
});

test('only unique exact allowlisted names can receive lifecycle actions', () => {
  assert.equal(assertLifecycleCommand('import', allowed[0], allowed), allowed[0]);
  assert.equal(assertLifecycleCommand('unregister', allowed[1], allowed), allowed[1]);
  assert.throws(() => assertLifecycleCommand('stop', 'Orbit-Phase7E2b-*', allowed), /wildcard/);
  assert.throws(() => assertLifecycleCommand('start', 'Orbit-Phase7E2b-Jamm', allowed), /allowlist/);
});

test('global shutdown and unsupported lifecycle verbs are rejected', () => {
  assert.throws(() => assertLifecycleCommand('--shutdown', allowed[0], allowed), /global WSL shutdown/);
  assert.throws(() => assertLifecycleCommand('shutdown', allowed[0], allowed), /global WSL shutdown/);
  assert.throws(() => assertLifecycleCommand('clone', allowed[0], allowed), /unsupported lifecycle/);
});

test('protected comparison fails closed on every stable boundary', () => {
  const bytes = Buffer.from('same');
  const baseline = {
    name: PROTECTED_NAME,
    registryIdentity: '{protected}',
    running: true,
    default: true,
    bootId: 'boot-a',
    machineIdSha256: 'machine',
    osReleaseSha256: 'os',
    wslConfSha256: 'wsl',
    packageInventorySha256: 'packages',
    orbitAuthorityState: 'missing',
    osReleaseBytes: bytes,
    wslConfBytes: bytes,
    packageInventory: 'a\t1\tx64\n',
  };
  compareProtectedState(baseline, { ...baseline }, 'same');
  for (const [key, value] of [
    ['running', false],
    ['default', false],
    ['bootId', 'boot-b'],
    ['machineIdSha256', 'changed'],
    ['osReleaseSha256', 'changed'],
    ['wslConfSha256', 'changed'],
    ['packageInventorySha256', 'changed'],
    ['orbitAuthorityState', 'present'],
  ]) {
    assert.throws(() => compareProtectedState(baseline, { ...baseline, [key]: value }, key));
  }
  assert.throws(() => compareProtectedState(
    baseline,
    { ...baseline, packageInventory: 'b\t2\tx64\n' },
    'inventory bytes',
  ));
});
