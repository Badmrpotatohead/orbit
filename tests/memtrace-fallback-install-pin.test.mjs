import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { MEMTRACE_BUNDLE_SPEC, memtraceFallbackInstallArgs } from '../src/memtrace-pin.js';
import * as bundleScript from '../scripts/bundle-memtrace.mjs';

test('fallback install uses the pinned spec and registry, never latest', () => {
  const args = memtraceFallbackInstallArgs('/x/dir', {});
  assert.equal(args[0], 'install');
  assert.equal(args.at(-1), MEMTRACE_BUNDLE_SPEC);
  assert.ok(!args.some(a => /latest/.test(a)));
  assert.deepEqual(args.slice(args.indexOf('--registry'), args.indexOf('--registry') + 2), ['--registry', 'https://registry.npmjs.org/']);
  assert.equal(bundleScript.MEMTRACE_BUNDLE_SPEC, MEMTRACE_BUNDLE_SPEC, 'bundle script and fallback share one pin');
});

test('ORBIT_MEMTRACE_PACKAGE_VERSION override still applies to the fallback', () => {
  assert.equal(memtraceFallbackInstallArgs('/x', { ORBIT_MEMTRACE_PACKAGE_VERSION: '1.0.0' }).at(-1), 'memtrace@1.0.0');
});

test('electron/main.js background install is wired to the shared pin', () => {
  const src = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.ok(!src.includes('memtrace@latest'));
  assert.ok(src.includes('memtraceFallbackInstallArgs(installDir)'));
});
