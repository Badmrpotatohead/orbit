import test from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync as realCopyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const disposableVaultDir = mkdtempSync(join(tmpdir(), 'orbit-vault-restore-7686-'));
process.env.ORBIT_CONFIG_DIR = disposableVaultDir;

const { encryptVault, tryDecryptVault } = await import('../src/vault-cipher.js');
const {
  clearRecoveryPassphrase,
  setRecoveryPassphrase,
  wrapMasterPassword,
  __resetRecoveryStateForTests,
  __setRecoveryKeytarForTests,
} = await import('../src/vault-recovery.js');
const {
  clearCachedMasterPassword,
  __setKeytarForTests,
} = await import('../src/vault-key.js');
const { clearVaultRuntimeCache } = await import('../src/vault.js');
const { vaultKeyPath, vaultPath } = await import('../src/paths.js');
const { writeVaultFileAtomic } = await import('../src/vault-file-integrity.js');
const { restoreVaultFromBackup } = await import('../src/vault-restore.js');

const recoveryPassphrase = 'restore-rollback-passphrase-7686';
const oldPassword = 'old-vault-password-7686';
const restoredPassword = 'restored-vault-password-7686';
let osKeychainCalls = 0;

function forbiddenOsKeychain() {
  return {
    async getPassword() { osKeychainCalls += 1; throw new Error('real OS keychain access forbidden'); },
    async setPassword() { osKeychainCalls += 1; throw new Error('real OS keychain access forbidden'); },
    async deletePassword() { osKeychainCalls += 1; throw new Error('real OS keychain access forbidden'); },
  };
}

function assertDisposablePath(path) {
  const child = relative(disposableVaultDir, path);
  assert.equal(child.startsWith('..'), false, `${path} must stay inside the disposable Vault directory`);
}

function resetDisposableVault() {
  assertDisposablePath(vaultPath);
  assertDisposablePath(vaultKeyPath);
  for (const entry of readdirSync(disposableVaultDir)) {
    rmSync(join(disposableVaultDir, entry), { recursive: true, force: true });
  }
  clearCachedMasterPassword();
  clearVaultRuntimeCache();
  __resetRecoveryStateForTests();
  osKeychainCalls = 0;
  const keytar = forbiddenOsKeychain();
  __setKeytarForTests(keytar);
  __setRecoveryKeytarForTests(keytar, { platform: 'win32' });
}

function serializedVault(password, marker) {
  return JSON.stringify(encryptVault({
    schemaVersion: 2,
    secretIndex: { fields: ['service'] },
    secrets: { [marker]: { service: marker, key: `${marker}-secret` } },
  }, password), null, 2);
}

function writeSealedBackup(marker = 'restored') {
  setRecoveryPassphrase(recoveryPassphrase);
  const recovery = wrapMasterPassword(restoredPassword);
  clearRecoveryPassphrase();
  const path = join(disposableVaultDir, `vault-backup-${marker}.json`);
  const vault = serializedVault(restoredPassword, marker);
  writeFileSync(path, JSON.stringify({ version: 2, vault, recovery }), 'utf8');
  return { path, vault };
}

function writeLiveVault(marker = 'original') {
  const vault = serializedVault(oldPassword, marker);
  writeFileSync(vaultPath, vault, 'utf8');
  writeFileSync(vaultKeyPath, oldPassword, 'utf8');
  return vault;
}

async function captureFailure(operation) {
  try {
    await operation();
  } catch (error) {
    return error;
  }
  assert.fail('restore was expected to fail');
}

function assertNoOsKeychainAccess() {
  assert.equal(osKeychainCalls, 0, 'the test keychain seam must prevent every real OS keychain operation');
}

test.beforeEach(resetDisposableVault);
test.afterEach(assertNoOsKeychainAccess);
test.after(() => {
  assertDisposablePath(disposableVaultDir);
  rmSync(disposableVaultDir, { recursive: true, force: true });
});

test('safety-copy failure refuses before any Vault write or re-key', async () => {
  const oldVault = writeLiveVault();
  const backup = writeSealedBackup('copy-failure');
  let writes = 0;
  let rekeys = 0;

  const failure = await captureFailure(() => restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    fsOps: {
      copyFileSync(source, destination, flags) {
        if (destination.includes('.pre-restore-')) throw new Error('injected safety-copy failure');
        return realCopyFileSync(source, destination, flags);
      },
    },
    async writeVaultFileAtomicFn(...args) {
      writes += 1;
      return await writeVaultFileAtomic(...args);
    },
    async rekeyVaultFn() { rekeys += 1; },
  }));

  assert.equal(failure.code, 'VAULT_RESTORE_ROLLBACK_UNAVAILABLE');
  assert.equal(failure.vaultState, 'old-bytes-intact');
  assert.match(failure.message, /nothing was changed/);
  assert.equal(writes, 0);
  assert.equal(rekeys, 0);
  assert.equal(readFileSync(vaultPath, 'utf8'), oldVault);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), oldPassword);
});

test('re-key failure restores the exact old Vault bytes and preserves the original failure', async () => {
  const oldVault = writeLiveVault();
  const backup = writeSealedBackup('rekey-failure');
  const originalFailure = new Error('injected re-key authority failure');
  let rekeys = 0;

  const failure = await captureFailure(() => restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    async rekeyVaultFn(newPassword, options) {
      rekeys += 1;
      assert.equal(newPassword, restoredPassword);
      assert.deepEqual(options, { repin: true, currentPassword: restoredPassword });
      writeFileSync(vaultKeyPath, restoredPassword, 'utf8');
      writeFileSync(vaultKeyPath, oldPassword, 'utf8');
      throw originalFailure;
    },
  }));

  assert.equal(rekeys, 1);
  assert.equal(failure.cause, originalFailure);
  assert.equal(failure.vaultState, 'old-bytes-restored');
  assert.equal(failure.oldBytesRestored, true);
  assert.match(failure.message, /old vault bytes were restored/);
  assert.match(failure.message, /injected re-key authority failure/);
  assert.equal(readFileSync(vaultPath, 'utf8'), oldVault);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), oldPassword);
  const artifacts = readdirSync(disposableVaultDir).filter(name => name.includes('.pre-restore-'));
  assert.equal(artifacts.length, 1);
  assert.equal(readFileSync(join(disposableVaultDir, artifacts[0]), 'utf8'), oldVault);
});

test('rollback-write failure reports that the new bytes remain published', async () => {
  writeLiveVault();
  const backup = writeSealedBackup('rollback-write-failure');
  const originalFailure = new Error('injected re-key failure');

  const failure = await captureFailure(() => restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    fsOps: {
      renameSync(source) {
        if (source.includes('.restore-rollback-')) throw new Error('injected rollback rename failure');
        throw new Error(`unexpected rename through restore fs seam: ${source}`);
      },
    },
    async rekeyVaultFn() {
      writeFileSync(vaultKeyPath, restoredPassword, 'utf8');
      throw originalFailure;
    },
  }));

  assert.equal(failure.cause, originalFailure);
  assert.equal(failure.rollbackError.message, 'injected rollback rename failure');
  assert.equal(failure.vaultState, 'new-bytes-published');
  assert.equal(failure.newBytesPublished, true);
  assert.match(failure.message, /new vault bytes remain published/);
  assert.equal(readFileSync(vaultPath, 'utf8'), backup.vault);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), restoredPassword);
});

test('rollback-write damage reports an unknown final state without hiding the re-key failure', async () => {
  writeLiveVault();
  const backup = writeSealedBackup('rollback-unknown');
  const originalFailure = new Error('primary re-key failure');

  const failure = await captureFailure(() => restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    fsOps: {
      renameSync(source) {
        if (source.includes('.restore-rollback-')) {
          writeFileSync(vaultPath, 'indeterminate rollback bytes', 'utf8');
          throw new Error('rollback write became indeterminate');
        }
        throw new Error(`unexpected rename through restore fs seam: ${source}`);
      },
    },
    async rekeyVaultFn() { throw originalFailure; },
  }));

  assert.equal(failure.cause, originalFailure);
  assert.equal(failure.vaultState, 'final-state-unknown');
  assert.equal(failure.finalStateUnknown, true);
  assert.match(failure.message, /final vault\.json state is unknown/);
  assert.match(failure.message, /primary re-key failure/);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), oldPassword);
});

test('a failed restore with no prior live Vault restores absence and key state', async () => {
  writeFileSync(vaultKeyPath, oldPassword, 'utf8');
  const backup = writeSealedBackup('prior-absence');
  const originalFailure = new Error('re-key failed after first publication');

  const failure = await captureFailure(() => restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    async rekeyVaultFn() {
      writeFileSync(vaultKeyPath, restoredPassword, 'utf8');
      writeFileSync(vaultKeyPath, oldPassword, 'utf8');
      throw originalFailure;
    },
  }));

  assert.equal(failure.cause, originalFailure);
  assert.equal(failure.vaultState, 'prior-absence-restored');
  assert.equal(failure.priorAbsenceRestored, true);
  assert.match(failure.message, /prior absence of vault\.json was restored/);
  assert.equal(existsSync(vaultPath), false);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), oldPassword);
});

test('successful restore keeps its rollback artifact and uses the real re-key authority', async () => {
  const oldVault = writeLiveVault();
  const backup = writeSealedBackup('success');
  let publications = 0;

  const result = await restoreVaultFromBackup(backup.path, recoveryPassphrase, {
    async writeVaultFileAtomicFn(...args) {
      publications += 1;
      return await writeVaultFileAtomic(...args);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.restored, true);
  assert.equal(publications, 1, 'restore publication must go through writeVaultFileAtomic');
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), restoredPassword);
  const restoredEnvelope = JSON.parse(readFileSync(vaultPath, 'utf8'));
  assert.equal(tryDecryptVault(restoredEnvelope, restoredPassword), true);
  assert.equal(tryDecryptVault(restoredEnvelope, oldPassword), false);
  const artifacts = readdirSync(disposableVaultDir).filter(name => name.includes('.pre-restore-'));
  assert.equal(artifacts.length, 1);
  assert.equal(readFileSync(join(disposableVaultDir, artifacts[0]), 'utf8'), oldVault);
});

test('valid legacy backup remains a no-op with unchanged bytes and key', async () => {
  const liveVault = writeLiveVault('legacy-live');
  const backupPath = join(disposableVaultDir, 'vault-backup-legacy.json');
  writeFileSync(backupPath, JSON.stringify({
    version: 1,
    vault: serializedVault(oldPassword, 'legacy-backup'),
  }), 'utf8');

  const result = await restoreVaultFromBackup(backupPath);

  assert.equal(result.ok, true);
  assert.equal(result.restored, false);
  assert.match(result.message, /Nothing needs to be restored/);
  assert.equal(readFileSync(vaultPath, 'utf8'), liveVault);
  assert.equal(readFileSync(vaultKeyPath, 'utf8'), oldPassword);
  assert.equal(readdirSync(disposableVaultDir).some(name => name.includes('.pre-restore-')), false);
});
