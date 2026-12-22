import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import {
  getExistingMemtraceLicenseCandidate,
  getMemtraceCredentialsPath,
  readMemtraceCredentialsLicense,
  resolveMemtraceLicenseSource,
  selectUserMemtraceLicense,
} from '../src/modules/memtrace-user-license-import.js';

test('vault key makes import a no-op', () => {
  assert.deepEqual(selectUserMemtraceLicense({ existingVaultKey: 'vault-key', envCandidate: { key: 'user-key' } }), { imported: false, reason: 'vault-present' });
});

test('imports a non-OEM environment key before OEM seeding', () => {
  const result = selectUserMemtraceLicense({ bakedKey: 'oem-key', envCandidate: getExistingMemtraceLicenseCandidate({ env: { MEMTRACE_LICENSE_KEY: ' user-key ' } }) });
  assert.equal(result.imported, true);
  assert.equal(result.key, 'user-key');
  assert.equal(resolveMemtraceLicenseSource({ vaultKey: result.key, vaultSource: 'user-imported', bakedKey: 'oem-key' }), 'user-imported');
});

test('imports license_key from read-only credentials data', () => {
  const candidate = readMemtraceCredentialsLicense({ credentialsPath: '/home/test/.config/memtrace/credentials.json', readFile: () => JSON.stringify({ license_key: 'credentials-key' }) });
  assert.deepEqual(candidate, { key: 'credentials-key', source: 'credentials-file' });
  assert.equal(selectUserMemtraceLicense({ bakedKey: 'oem-key', credentialsCandidate: candidate }).imported, true);
});

test('does not re-import baked OEM key found in credentials', () => {
  const candidate = { key: ' oem-key ', source: 'credentials-file' };
  assert.deepEqual(selectUserMemtraceLicense({ bakedKey: 'oem-key', credentialsCandidate: candidate }), { imported: false, reason: 'matches-baked-key' });
});

test('missing or malformed credentials safely falls through without writes', () => {
  for (const readFile of [() => { throw new Error('missing'); }, () => '{bad json}', () => JSON.stringify({})]) {
    assert.equal(readMemtraceCredentialsLicense({ credentialsPath: '/test/credentials.json', readFile }), null);
  }
  assert.deepEqual(selectUserMemtraceLicense({ bakedKey: 'oem-key' }), { imported: false, reason: 'not-found' });
});

test('uses XDG_CONFIG_HOME when set', () => {
  assert.equal(getMemtraceCredentialsPath({ env: { XDG_CONFIG_HOME: '/custom/config' }, homeDir: '/home/test' }), join('/custom/config', 'memtrace', 'credentials.json'));
});

test('Windows user and machine environment scopes are checked after process env', () => {
  const calls = [];
  const result = getExistingMemtraceLicenseCandidate({ platform: 'win32', env: {}, readWindowsEnv: (_name, scope) => { calls.push(scope); return scope === 'Machine' ? 'machine-key' : ''; } });
  assert.deepEqual(calls, ['User', 'Machine']);
  assert.deepEqual(result, { key: 'machine-key', source: 'windows-machine-environment' });
});
