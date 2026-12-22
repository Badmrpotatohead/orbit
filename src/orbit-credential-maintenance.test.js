import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyOrbitCredentials,
  removeLegacyScopedCredentialsForConfigDir,
  scopedConfigDirHash,
  sweepScopedOrbitCredentials,
  warnIfScopedCredentialCountHigh,
} from './orbit-credential-maintenance.js';
import { getContentKey, _resetContentCryptoForTests } from './agent-sessions/content-crypto.js';
import { usesFileBackedScopedVaultKey } from './vault-key.js';

test('an explicit config directory uses a file-backed vault key', () => {
  assert.equal(usesFileBackedScopedVaultKey(true), true);
  assert.equal(usesFileBackedScopedVaultKey(false), false);
});

test('scoped credential sweep classifies live directories without exposing values', () => {
  const liveDir = 'C:/orbit/live-config';
  const live = `vault-master-password:${scopedConfigDirHash(liveDir)}`;
  const orphan = 'vault-master-password:abcdef123456';
  const classification = classifyOrbitCredentials([
    { account: live }, { account: orphan }, { account: 'vault-master-password' },
  ], { configDirs: [liveDir], pathExists: (path) => path === liveDir });
  assert.deepEqual(classification.live, [live]);
  assert.deepEqual(classification.orphaned, [orphan]);
  assert.deepEqual(classification.protected, ['vault-master-password']);
  assert.deepEqual(classification.unknown, []);
});

test('sweep refuses unknown Orbit accounts and deletes no credentials', async () => {
  const calls = [];
  const keytar = {
    async findCredentials() { return [{ account: 'vault-master-password:abcdef123456', password: 'never-returned' }, { account: 'unexpected-account', password: 'never-returned' }]; },
    async deletePassword(_service, account) { calls.push(account); },
  };
  const result = await sweepScopedOrbitCredentials({ keytar, deleteOrphans: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unrecognised-orbit-credential-account');
  assert.deepEqual(calls, []);
});

test('startup count check warns before credential-store exhaustion', async () => {
  const warnings = [];
  const keytar = { async findCredentials() { return Array.from({ length: 3 }, (_, index) => ({ account: `vault-master-password:abcdef12345${index}`, password: 'not-observed' })); } };
  const result = await warnIfScopedCredentialCountHigh({ keytar, threshold: 2, platform: 'win32', logger: (message) => warnings.push(message) });
  assert.equal(result.warned, true);
  assert.match(warnings[0], /scoped accounts/i);
});

test('startup count check never enumerates the macOS Keychain', async () => {
  // findCredentials decrypts every item and raises a consent dialog per foreign
  // ACL; a pending dialog blocks every keytar call in the process (see module).
  let enumerated = 0;
  const keytar = { async findCredentials() { enumerated += 1; return []; } };
  const result = await warnIfScopedCredentialCountHigh({ keytar, platform: 'darwin', logger: () => {} });
  assert.equal(enumerated, 0);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'credential-enumeration-skipped-on-darwin');
  assert.equal(result.warned, false);
  const onWindows = await warnIfScopedCredentialCountHigh({ keytar, platform: 'win32', logger: () => {} });
  assert.equal(enumerated, 1);
  assert.equal(onWindows.ok, true);
});

test('teardown removes only the matching legacy scoped accounts', async () => {
  const configDir = 'C:/orbit/disposable-config';
  const removed = [];
  await removeLegacyScopedCredentialsForConfigDir({
    configDir,
    keytar: { async deletePassword(_service, account) { removed.push(account); } },
  });
  const hash = scopedConfigDirHash(configDir);
  assert.deepEqual(removed, [`vault-master-password:${hash}`, `vault-recovery-passphrase:${hash}`]);
});

test('secure-store failures retain the OS message instead of unknown', async () => {
  _resetContentCryptoForTests();
  const readFailure = await getContentKey({
    keytarImpl: { async getPassword() { throw new Error('Not enough memory resources are available to process this command.'); } },
  });
  assert.match(readFailure.reason, /os-credential-read-failed:Not enough memory resources/i);
  _resetContentCryptoForTests();
  const writeFailure = await getContentKey({
    keytarImpl: {
      async getPassword() { return null; },
      async setPassword() { throw new Error('Not enough memory resources are available to process this command.'); },
    },
  });
  assert.match(writeFailure.reason, /os-credential-write-failed:Not enough memory resources/i);
});
