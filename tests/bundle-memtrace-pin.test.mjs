import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  MEMTRACE_BUNDLE_SPEC,
  MEMTRACE_BUNDLE_VERSION,
  resolveMemtraceBundleSpec,
  verifyStagedMemtrace,
} from '../scripts/bundle-memtrace.mjs';

test('committed memtrace bundle pin is the exact registry nightly Orbit runs', () => {
  assert.equal(MEMTRACE_BUNDLE_VERSION, '1.2.9-nightly.20261001.5048949');
  assert.equal(MEMTRACE_BUNDLE_SPEC, 'memtrace@1.2.9-nightly.20261001.5048949');
  assert.deepEqual(resolveMemtraceBundleSpec({}), { spec: MEMTRACE_BUNDLE_SPEC, version: MEMTRACE_BUNDLE_VERSION, overridden: false });
});

test('env override is possible and flagged as overridden', () => {
  assert.equal(resolveMemtraceBundleSpec({ ORBIT_MEMTRACE_PACKAGE_VERSION: 'memtrace@1.0.0' }).spec, 'memtrace@1.0.0');
  assert.equal(resolveMemtraceBundleSpec({ ORBIT_MEMTRACE_PACKAGE_VERSION: 'latest' }).overridden, true);
  assert.equal(resolveMemtraceBundleSpec({ ORBIT_MEMTRACE_PACKAGE_VERSION: MEMTRACE_BUNDLE_VERSION }).overridden, false);
});

function stage(root, versions) {
  for (const [name, v] of Object.entries(versions)) {
    const dir = join(root, 'node_modules', ...name.split('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: v }));
  }
}

test('verifyStagedMemtrace requires package and platform versions to agree', () => {
  const root = mkdtempSync(join(tmpdir(), 'mt-pin-'));
  try {
    stage(root, { memtrace: MEMTRACE_BUNDLE_VERSION, '@memtrace/win32-x64': MEMTRACE_BUNDLE_VERSION });
    assert.equal(verifyStagedMemtrace(root, MEMTRACE_BUNDLE_VERSION).memtrace, MEMTRACE_BUNDLE_VERSION);
    stage(root, { '@memtrace/win32-x64': '0.8.63' });
    assert.throws(() => verifyStagedMemtrace(root, MEMTRACE_BUNDLE_VERSION), /mismatch/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
