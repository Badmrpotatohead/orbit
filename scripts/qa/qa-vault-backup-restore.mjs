#!/usr/bin/env node
// ============================================================
// QA — Vault Recovery-Passphrase Backups + Restore + .tmp sweep
// ============================================================
// Exercises src/vault-backup.js + src/vault-recovery.js +
// src/vault-restore.js against a THROWAWAY temp vault and temp
// backup fixtures. NEVER touches the user's real ~/.orbit/vault.json
// and NEVER touches the real OS keychain (in-memory fake keychain).
//
// LIMITATION: the fixture round-trip exercises restore logic end to
// end, but it is NOT proof of a live restore against the real vault —
// that is the user's WATCH POINT action. See audit-vault-key-drift.md.
//
// Run: node scripts/qa/qa-vault-backup-restore.mjs

import {
  mkdirSync, rmSync, existsSync, writeFileSync, readFileSync,
  readdirSync, unlinkSync, utimesSync,
} from 'node:fs';
import { promises as nodeFsPromises } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const TMP = join(tmpdir(), 'orbit-qa-backup-' + Date.now());
mkdirSync(TMP, { recursive: true });
process.env.ORBIT_CONFIG_DIR = TMP;

const paths    = await import('../../src/paths.js');
const cipher   = await import('../../src/vault-cipher.js');
const vaultKey = await import('../../src/vault-key.js');
const vault    = await import('../../src/vault.js');
const recovery = await import('../../src/vault-recovery.js');
const backup   = await import('../../src/vault-backup.js');
const restore  = await import('../../src/vault-restore.js');

const { vaultPath, vaultRecoveryNudgePath } = paths;
const KS = vaultKey.KEYCHAIN_SERVICE;
const KA = vaultKey.KEYCHAIN_ACCOUNT;
const BDIR = join(TMP, 'vault-backups');

// ── In-memory fake keychain ──────────────────────────────────
function makeFakeKeytar() {
  const store = new Map();
  return {
    _store: store,
    async getPassword(s, a) { const k = s + '/' + a; return store.has(k) ? store.get(k) : null; },
    async setPassword(s, a, v) { store.set(s + '/' + a, v); },
    async deletePassword(s, a) { return store.delete(s + '/' + a); },
  };
}
let fake = makeFakeKeytar();
vaultKey.__setKeytarForTests(fake);

// ── Harness ──────────────────────────────────────────────────
let passed = 0, failed = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label); }
}
async function expectThrow(fn, label) {
  try { await fn(); failed++; console.log('  FAIL  ' + label + ' (expected throw, none)'); }
  catch { passed++; console.log('  PASS  ' + label); }
}
const keychainValue = () => fake._store.get(KS + '/' + KA) ?? null;

function reset() {
  for (const p of [vaultPath, vaultRecoveryNudgePath,
                    join(TMP, 'vault-keycheck.json'),
                    join(TMP, 'vault-key-pin.json'),
                    join(TMP, 'vault-cache-gen')]) {
    try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
  }
  try {
    if (existsSync(BDIR)) for (const f of readdirSync(BDIR)) unlinkSync(join(BDIR, f));
  } catch { /* ignore */ }
  for (const f of readdirSync(TMP)) {
    if (f.includes('.tmp') || f.includes('.bak')) {
      try { unlinkSync(join(TMP, f)); } catch { /* ignore */ }
    }
  }
  fake = makeFakeKeytar();
  vaultKey.__setKeytarForTests(fake);
  vaultKey.clearCachedMasterPassword();
  vaultKey.clearVaultLockState();
  vaultKey.markCacheGenSeen();
  recovery.clearRecoveryPassphrase();
}
const newestBackup = () => restore.listVaultBackups(TMP)[0];

// ── Test 1 — version-2 sealed backup write ───────────────────
async function test1() {
  console.log('\n[1] Backup with a recovery passphrase set → version-2 sealed');
  reset();
  await vault.initVault('PW-master-1111');
  recovery.setRecoveryPassphrase('recovery-pass-aaaa');
  await backup._runBackup(TMP);
  const b = JSON.parse(readFileSync(newestBackup().path, 'utf8'));
  ok(b.version === 2, 'backup is version 2');
  ok(b.recovery && b.recovery.salt && b.recovery.iv && b.recovery.tag && b.recovery.wrappedKey,
    'recovery block present with salt/iv/tag/wrappedKey');
  ok(!JSON.stringify(b).includes('PW-master-1111'), 'plaintext master password absent from the backup');
  ok(!JSON.stringify(b).includes('recovery-pass-aaaa'), 'plaintext recovery passphrase absent from the backup');
}

// ── Test 2 — no passphrase → recovery:null + nudge ───────────
async function test2() {
  console.log('\n[2] Backup with NO recovery passphrase → recovery:null + nudge');
  reset();
  await vault.initVault('PW-master-2222');
  await backup._runBackup(TMP);
  const b = JSON.parse(readFileSync(newestBackup().path, 'utf8'));
  ok(b.version === 2, 'backup still version 2');
  ok(b.recovery === null, 'recovery is null when no passphrase is set');
  const nudge = recovery.readRecoveryNudge();
  ok(nudge && nudge.status === 'needs-recovery-passphrase', 'recovery nudge fired');
  ok(nudge && nudge.dismissed === false, 'nudge is non-dismissed (user-visible)');
}

// ── Test 3 — wrap/unwrap round-trip + restore (wrong + right) ─
async function test3() {
  console.log('\n[3] Round-trip: wrap→unwrap, wrong-passphrase no-rekey, full restore');
  reset();
  await vault.initVault('PW-master-3333');
  recovery.setRecoveryPassphrase('recovery-pass-bbbb');
  await backup._runBackup(TMP);
  const file = newestBackup().path;
  const b = JSON.parse(readFileSync(file, 'utf8'));
  const unwrapped = recovery.unwrapMasterPassword(b.recovery, 'recovery-pass-bbbb');
  ok(unwrapped === 'PW-master-3333', 'unwrap with correct passphrase yields the master password');
  ok(cipher.tryDecryptVault(JSON.parse(b.vault), unwrapped),
    'unwrapped key decrypts the embedded vault snapshot');
  // wrong passphrase → clean failure, NO rekey
  const kcBefore = keychainValue();
  const vaultBefore = readFileSync(vaultPath, 'utf8');
  await expectThrow(() => restore.restoreVaultFromBackup(file, 'WRONG-passphrase'),
    'restore with wrong passphrase throws cleanly');
  ok(keychainValue() === kcBefore, 'keychain unchanged after the failed restore');
  ok(readFileSync(vaultPath, 'utf8') === vaultBefore, 'vault.json unchanged after the failed restore');
  // correct passphrase → full restore round-trip on the fixture
  const res = await restore.restoreVaultFromBackup(file, 'recovery-pass-bbbb');
  ok(res.ok && res.restored, 'restore with the correct passphrase succeeded');
  ok(keychainValue() === 'PW-master-3333', 'keychain holds the restored key');
  ok(cipher.tryDecryptVault(JSON.parse(readFileSync(vaultPath, 'utf8')), 'PW-master-3333'),
    'live vault decrypts with the restored key');
  console.log('  NOTE  fixture round-trip — NOT proof of a live restore (user WATCH POINT action).');
}

// ── Test 4 — version-1 backup stays readable, no crash ───────
async function test4() {
  console.log('\n[4] Legacy version-1 backup → restore reads it, no crash, legacy message');
  reset();
  await vault.initVault('PW-master-4444');
  mkdirSync(BDIR, { recursive: true });
  const v1 = {
    version: 1,
    createdAt: new Date().toISOString(),
    hasVaultKey: false,
    vault: readFileSync(vaultPath, 'utf8'),
    vaultKey: null,
  };
  const v1path = join(BDIR, 'vault-backup-2026-01-01T00-00-00-000Z.json');
  writeFileSync(v1path, JSON.stringify(v1, null, 2), 'utf8');
  const res = await restore.restoreVaultFromBackup(v1path);
  ok(res.ok && res.restored === false, 'v1 backup: ok, nothing restored');
  ok(/legacy/i.test(res.message), 'v1 backup: legacy messaging surfaced');
}

// ── Test 5 — stranded .tmp swept, fresh .tmp kept ────────────
async function test5() {
  console.log('\n[5] _pruneBackups sweeps stranded .tmp, keeps a fresh in-flight .tmp');
  reset();
  mkdirSync(BDIR, { recursive: true });
  const oldTmp = join(BDIR, 'vault-backup-2026-01-01T00-00-00-000Z.json.tmp');
  const freshTmp = join(BDIR, 'vault-backup-2026-12-31T23-59-59-000Z.json.tmp');
  writeFileSync(oldTmp, 'stale', 'utf8');
  writeFileSync(freshTmp, 'inflight', 'utf8');
  const tenMinAgo = Date.now() / 1000 - 600;
  utimesSync(oldTmp, tenMinAgo, tenMinAgo);
  await backup._pruneBackups(BDIR);
  ok(!existsSync(oldTmp), 'stranded .tmp older than 5 min was swept');
  ok(existsSync(freshTmp), 'fresh in-flight .tmp was NOT swept');
}

// ── Test 6 — rename failure → retry path still writes ────────
async function test6() {
  console.log('\n[6] Simulated crash point: rename fails once → retry path completes');
  reset();
  await vault.initVault('PW-master-6666');
  const realRename = nodeFsPromises.rename;
  let renameFailedOnce = false;
  nodeFsPromises.rename = async (...args) => {
    if (!renameFailedOnce) { renameFailedOnce = true; throw new Error('simulated rename failure'); }
    return realRename(...args);
  };
  try {
    await backup._runBackup(TMP);
  } finally {
    nodeFsPromises.rename = realRename;
  }
  ok(renameFailedOnce, 'rename failed once (simulated crash between write and rename)');
  ok(restore.listVaultBackups(TMP).length === 1, 'backup completed via the rename-retry path');
  ok(readdirSync(BDIR).filter(f => f.endsWith('.tmp')).length === 0, 'no stranded .tmp left behind');
}

// ── Run ──────────────────────────────────────────────────────
try {
  await test1();
  await test2();
  await test3();
  await test4();
  await test5();
  await test6();
} catch (err) {
  failed++;
  console.log('\nUNCAUGHT: ' + (err && err.stack ? err.stack : err));
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${'='.repeat(54)}\nQA vault backup/restore: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
