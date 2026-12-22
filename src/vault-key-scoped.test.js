import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const configDir = mkdtempSync(join(tmpdir(), 'orbit-vault-key-scoped-'));
process.env.ORBIT_CONFIG_DIR = configDir;
const vaultKey = await import('./vault-key.js');

test.after(() => rmSync(configDir, { recursive: true, force: true }));

test('scoped vaults use their config file and never mint a hash-suffixed OS account', async () => {
  const calls = [];
  vaultKey.__setKeytarForTests({
    async setPassword(...args) { calls.push(args); },
    async getPassword() { return null; },
  });
  assert.equal(vaultKey.USES_SCOPED_VAULT_KEY_FILE, true);
  assert.equal(vaultKey.KEYCHAIN_ACCOUNT, 'vault-master-password');
  await vaultKey.setVaultMasterPasswordInKeychain('scoped-test-password');
  assert.equal(readFileSync(join(configDir, 'vault-key'), 'utf8'), 'scoped-test-password');
  assert.equal(await vaultKey.getVaultMasterPassword(), 'scoped-test-password');
  assert.deepEqual(calls, []);
  const deleted = await vaultKey.deleteVaultMasterPasswordFromKeychain();
  assert.equal(deleted.verifiedAbsent, true);
  assert.equal(existsSync(join(configDir, 'vault-key')), false);
  vaultKey.__setKeytarForTests(null);
});
