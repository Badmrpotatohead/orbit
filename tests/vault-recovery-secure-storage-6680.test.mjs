import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import * as recovery from '../src/vault-recovery.js';

function fakeKeytar(initialValue = null) {
  let value = initialValue;
  const calls = [];
  return {
    calls,
    async getPassword(service, account) {
      calls.push({ operation: 'get', service, account });
      return value;
    },
    async setPassword(service, account, secret) {
      calls.push({ operation: 'set', service, account, secret });
      value = secret;
    },
  };
}

afterEach(() => {
  recovery.__resetRecoveryStateForTests();
});

test('set flow preserves minimum length validation', async () => {
  recovery.__setRecoveryKeytarForTests(fakeKeytar());

  await assert.rejects(
    recovery.setAndPersistRecoveryPassphrase('short'),
    /at least 8 characters/,
  );
  assert.equal(recovery.hasRecoveryPassphrase(), false);
});

test('set flow stores and verifies the phrase under the dedicated OS credential identity', async () => {
  const keytar = fakeKeytar();
  recovery.__setRecoveryKeytarForTests(keytar, { platform: 'win32' });

  const result = await recovery.setAndPersistRecoveryPassphrase('recovery-phrase-6680');

  assert.equal(result.ok, true);
  assert.equal(result.secureStorage.persisted, true);
  assert.equal(result.secureStorage.provider, 'Windows Credential Manager');
  assert.deepEqual(keytar.calls.map(call => call.operation), ['set', 'get']);
  assert.equal(keytar.calls[0].service, recovery.RECOVERY_KEYCHAIN_SERVICE);
  assert.equal(keytar.calls[0].account, recovery.RECOVERY_KEYCHAIN_ACCOUNT);
  assert.equal(JSON.stringify(recovery.getRecoveryStatus()).includes('recovery-phrase-6680'), false);
});

test('startup priming reloads the saved phrase and seals backup material without re-entry', async () => {
  const keytar = fakeKeytar('recovery-phrase-from-keychain');
  recovery.__setRecoveryKeytarForTests(keytar, { platform: 'darwin' });

  const result = await recovery.primeRecoveryPassphrase();
  const wrapped = recovery.wrapMasterPassword('master-password-for-test');

  assert.equal(result.ok, true);
  assert.equal(result.loaded, true);
  assert.equal(result.secureStorage.loadedOnStartup, true);
  assert.equal(result.secureStorage.provider, 'macOS Keychain');
  assert.equal(recovery.hasRecoveryPassphrase(), true);
  assert.ok(wrapped?.salt);
  assert.ok(wrapped?.wrappedKey);
  assert.equal(
    recovery.unwrapMasterPassword(wrapped, 'recovery-phrase-from-keychain'),
    'master-password-for-test',
  );
});

test('secure-store failure degrades to memory-only with actionable retry messaging', async () => {
  let available = false;
  let value = null;
  const keytar = {
    async getPassword() {
      if (!available) throw new Error('credential store locked');
      return value;
    },
    async setPassword(_service, _account, secret) {
      if (!available) throw new Error('credential store locked');
      value = secret;
    },
  };
  recovery.__setRecoveryKeytarForTests(keytar, { platform: 'win32' });

  const fallback = await recovery.setAndPersistRecoveryPassphrase('fallback-phrase-6680');

  assert.equal(fallback.ok, true);
  assert.equal(fallback.secureStorage.persisted, false);
  assert.equal(fallback.secureStorage.available, false);
  assert.equal(fallback.secureStorage.retryable, true);
  assert.match(fallback.secureStorage.message, /memory only.*re-entered after restart/i);
  assert.match(fallback.secureStorage.action, /Retry secure storage/i);
  assert.equal(recovery.hasRecoveryPassphrase(), true);

  available = true;
  const retried = await recovery.retryRecoveryPassphraseSecureStorage();
  assert.equal(retried.ok, true);
  assert.equal(retried.secureStorage.persisted, true);
  assert.equal(value, 'fallback-phrase-6680');
});
