import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  writeFileSync as realWriteFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

import {
  findNewestUsableVaultBackup,
  parseVaultEnvelopeText,
  writeVaultFileAtomic,
} from '../src/vault-file-integrity.js';
import { evaluateStartupAuthState } from '../src/startup-auth.js';
import { encryptVault } from '../src/vault-cipher.js';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function envelope(data = 'aa') {
  return JSON.stringify({ v: 1, salt: '11', iv: '22', tag: '33', data }, null, 2);
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-vault-7377-'));
  return { dir, vaultPath: join(dir, 'vault.json') };
}

function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

test('normal save atomically replaces the vault and leaves no temporary file', async () => {
  const { dir, vaultPath } = fixture();
  try {
    writeFileSync(vaultPath, envelope('aa'.repeat(100)), 'utf8');
    const next = envelope('bb'.repeat(105));
    const result = await writeVaultFileAtomic(vaultPath, next);
    assert.equal(result.ok, true);
    assert.equal(readFileSync(vaultPath, 'utf8'), next);
    assert.deepEqual(readdirSync(dir).sort(), ['vault.json']);
  } finally { cleanup(dir); }
});

test('an injected ENOSPC cannot truncate or change the live vault', async () => {
  const { dir, vaultPath } = fixture();
  try {
    const previous = envelope('ab'.repeat(4096));
    writeFileSync(vaultPath, previous, 'utf8');
    const before = Buffer.from(readFileSync(vaultPath));
    await assert.rejects(async () => (await writeVaultFileAtomic(vaultPath, envelope('cd'.repeat(4096)), {
      fsOps: {
        writeFileSync(target, data, encoding) {
          if (typeof target === 'number') {
            const error = new Error('no space left on device, write');
            error.code = 'ENOSPC';
            throw error;
          }
          return realWriteFileSync(target, data, encoding);
        },
      },
    })), (error) => error?.code === 'ENOSPC');
    assert.deepEqual(readFileSync(vaultPath), before);
    assert.deepEqual(readdirSync(dir).sort(), ['vault.json']);
  } finally { cleanup(dir); }
});

test('free-space preflight refuses before opening any output file', async () => {
  const { dir, vaultPath } = fixture();
  try {
    const previous = envelope('31'.repeat(1024));
    writeFileSync(vaultPath, previous, 'utf8');
    let opened = false;
    await assert.rejects(async () => (await writeVaultFileAtomic(vaultPath, envelope('32'.repeat(1024)), {
      fsOps: {
        statfsSync: () => ({ bavail: 0, bsize: 4096 }),
        openSync: () => { opened = true; throw new Error('must not open'); },
      },
    })), (error) => error?.code === 'ENOSPC' && error?.vaultWriteRefused === true);
    assert.equal(opened, false);
    assert.equal(readFileSync(vaultPath, 'utf8'), previous);
  } finally { cleanup(dir); }
});

test('a process killed after temp-file fsync cannot change the live vault', async () => {
  const { dir, vaultPath } = fixture();
  try {
    const previous = envelope('ef'.repeat(4096));
    const next = envelope('12'.repeat(4096));
    const marker = join(dir, 'fsynced.marker');
    writeFileSync(vaultPath, previous, 'utf8');
    const before = Buffer.from(readFileSync(vaultPath));
    const moduleUrl = new URL('../src/vault-file-integrity.js', import.meta.url).href;
    const source = `import { writeFileSync } from 'node:fs'; import { writeVaultFileAtomic } from ${JSON.stringify(moduleUrl)}; writeVaultFileAtomic(${JSON.stringify(vaultPath)}, ${JSON.stringify(next)}, { beforePublish() { writeFileSync(${JSON.stringify(marker)}, 'ready'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } });`;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source], { stdio: 'ignore' });
    for (let attempt = 0; attempt < 100 && !existsSync(marker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(existsSync(marker), true, 'child reached the post-fsync, pre-rename interruption point');
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    assert.deepEqual(readFileSync(vaultPath), before);
    assert.ok(readdirSync(dir).some((name) => name.includes('.vault.json.tmp-')), 'interrupted temp file is harmless evidence of the pre-publish kill');
  } finally { cleanup(dir); }
});

test('zero-byte and truncated vaults are damage, preserve auth state, and offer the newest usable backup', async () => {
  const { dir, vaultPath } = fixture();
  try {
    const backupDir = join(dir, 'vault-backups');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(backupDir);
    const older = 'vault-backup-2026-09-08T10-00-00-000Z.json';
    const newer = 'vault-backup-2026-09-09T10-00-00-000Z.json';
    const password = 'vault-damage-test-password';
    writeFileSync(join(dir, 'vault-key'), password, 'utf8');
    const olderEnvelope = JSON.stringify(encryptVault({ schemaVersion: 2, secrets: { older: { key: 'old' } } }, password), null, 2);
    const newerEnvelope = JSON.stringify(encryptVault({ schemaVersion: 2, secrets: { newer: { key: 'new' } } }, password), null, 2);
    writeFileSync(join(backupDir, older), JSON.stringify({ version: 2, createdAt: '2026-09-08T10:00:00.000Z', vault: olderEnvelope, recovery: null }), 'utf8');
    writeFileSync(join(backupDir, newer), JSON.stringify({ version: 2, createdAt: '2026-09-09T10:00:00.000Z', vault: newerEnvelope, recovery: null }), 'utf8');
    const offered = findNewestUsableVaultBackup(dir, { canUseEnvelope: (candidate) => candidate.data === JSON.parse(newerEnvelope).data });
    assert.equal(offered.file, newer);

    for (const [contents, kind] of [['', 'zero-byte'], ['{"v":1,"salt":"11"', 'invalid-json']]) {
      writeFileSync(vaultPath, contents, 'utf8');
      let damage;
      assert.throws(() => parseVaultEnvelopeText(readFileSync(vaultPath, 'utf8'), vaultPath), (error) => {
        damage = error;
        return error?.code === 'VAULT_DAMAGED' && error?.damageKind === kind;
      });
      const auth = await evaluateStartupAuthState({
        isVaultInitialized: () => true,
        getSecret: () => { throw damage; },
      });
      assert.equal(auth.showLoginScreen, false);
      assert.equal(auth.vaultDamaged, true);
      assert.equal(auth.reason, 'vault-damaged');

      const vaultModuleUrl = new URL('../src/vault.js', import.meta.url).href;
      const probe = spawnSync(process.execPath, ['--input-type=module', '--eval', `const v = await import(${JSON.stringify(vaultModuleUrl)}); let loadError = null; try { v.loadVault(); } catch (error) { loadError = { code: error.code, damageKind: error.damageKind }; } process.stdout.write(JSON.stringify({ initialized: v.isVaultInitialized(), status: v.getVaultDamageStatus(), loadError }));`], {
        encoding: 'utf8',
        env: { ...process.env, ORBIT_CONFIG_DIR: dir },
      });
      assert.equal(probe.status, 0, probe.stderr);
      const observed = JSON.parse(probe.stdout);
      assert.equal(observed.initialized, true, 'damage remains initialized and cannot become a fresh sign-in state');
      assert.equal(observed.loadError.code, 'VAULT_DAMAGED');
      const status = observed.status;
      assert.equal(status.damaged, true);
      assert.equal(status.damageKind, kind);
      assert.equal(status.backup.file, newer);
    }

    const restoreModuleUrl = new URL('../src/vault-restore.js', import.meta.url).href;
    const restoreProbe = spawnSync(process.execPath, ['--input-type=module', '--eval', `const r = await import(${JSON.stringify(restoreModuleUrl)}); const result = await r.restoreVaultFromBackup(${JSON.stringify(join(backupDir, newer))}); process.stdout.write(JSON.stringify(result));`], {
      encoding: 'utf8',
      env: { ...process.env, ORBIT_CONFIG_DIR: dir },
    });
    assert.equal(restoreProbe.status, 0, restoreProbe.stderr);
    assert.equal(JSON.parse(restoreProbe.stdout).restored, true);
    const restoredEnvelope = parseVaultEnvelopeText(readFileSync(vaultPath, 'utf8'), vaultPath);
    assert.equal(restoredEnvelope.v, 1);

    const dashboard = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
    assert.match(dashboard, /Vault damage detected/);
    assert.match(dashboard, /Restore newest backup/);
    assert.match(dashboard, /Orbit did not sign you out/);
    const electronMain = readFileSync(join(repoRoot, 'electron', 'main.js'), 'utf8');
    assert.match(electronMain, /Startup vault damage detected/);
    assert.match(electronMain, /signed-in state preserved for recovery/);
  } finally { cleanup(dir); }
});

test('missing expected envelope keys are classified as vault damage and large shrink writes are refused', async () => {
  const { dir, vaultPath } = fixture();
  try {
    assert.throws(() => parseVaultEnvelopeText('{"secrets":{}}', vaultPath), (error) => error?.code === 'VAULT_DAMAGED' && error?.damageKind === 'missing-envelope-keys');
    const previous = envelope('99'.repeat(20_000));
    writeFileSync(vaultPath, previous, 'utf8');
    await assert.rejects(async () => (await writeVaultFileAtomic(vaultPath, envelope('aa'), { log: () => {} })), (error) => error?.code === 'VAULT_WRITE_SHRINK_REFUSED');
    assert.equal(readFileSync(vaultPath, 'utf8'), previous);
  } finally { cleanup(dir); }
});
