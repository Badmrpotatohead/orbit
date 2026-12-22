import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const vaultKeyModuleUrl = new URL('../src/vault-key.js', import.meta.url).href;

function accountFor(configDir) {
  const env = { ...process.env };
  if (configDir === undefined) delete env.ORBIT_CONFIG_DIR;
  else env.ORBIT_CONFIG_DIR = configDir;

  const result = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', `import { KEYCHAIN_ACCOUNT } from ${JSON.stringify(vaultKeyModuleUrl)}; console.log(KEYCHAIN_ACCOUNT);`],
    { encoding: 'utf8', env },
  );

  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('master-password keychain account preserves legacy default and scopes explicit config directories', () => {
  const firstDir = mkdtempSync(join(tmpdir(), 'orbit-keychain-account-first-'));
  const secondDir = mkdtempSync(join(tmpdir(), 'orbit-keychain-account-second-'));
  try {
    const defaultAccount = accountFor(undefined);
    const firstAccount = accountFor(firstDir);
    const secondAccount = accountFor(secondDir);

    assert.equal(defaultAccount, 'vault-master-password');
    assert.match(firstAccount, /^vault-master-password:[a-f0-9]{12}$/);
    assert.notEqual(firstAccount, defaultAccount);
    assert.notEqual(secondAccount, defaultAccount);
    assert.notEqual(firstAccount, secondAccount);
    assert.equal(firstAccount, accountFor(join(firstDir, '..', basename(firstDir))));
  } finally {
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  }
});
