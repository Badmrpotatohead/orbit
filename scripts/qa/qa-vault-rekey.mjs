#!/usr/bin/env node
// ============================================================
// QA — Vault Atomic Re-Key / Verify-on-Prime / Keycheck / Pin
// ============================================================
// Exercises src/vault.js + src/vault-key.js + src/vault-pin.js against
// a THROWAWAY temp vault. It NEVER touches the user's real
// ~/.orbit/vault.json and NEVER touches the real OS keychain — an
// in-memory fake keychain is injected via __setKeytarForTests().
//
// LIMITATION (stated explicitly): test 2 simulates a failed keychain
// write with a thrown-error path, NOT a real process kill. Real
// crash-safety between keychain-write and vault-rename is proven only
// by the user's watched live re-key. See audit-vault-key-drift.md.
//
// Run: node scripts/qa/qa-vault-rekey.mjs

import { mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// ── Isolate everything into a throwaway ~/.orbit ─────────────
// paths.js reads ORBIT_CONFIG_DIR at module-evaluation time, so this
// MUST be set before any vault module is imported.
const TMP = join(tmpdir(), 'orbit-qa-vault-' + Date.now());
mkdirSync(TMP, { recursive: true });
process.env.ORBIT_CONFIG_DIR = TMP;

const paths   = await import('../../src/paths.js');
const cipher  = await import('../../src/vault-cipher.js');
const vaultKey = await import('../../src/vault-key.js');
const vaultPin = await import('../../src/vault-pin.js');
const vault   = await import('../../src/vault.js');

const { vaultPath, vaultPinPath, vaultKeycheckPath, vaultCacheGenPath } = paths;
const KS = vaultKey.KEYCHAIN_SERVICE;
const KA = vaultKey.KEYCHAIN_ACCOUNT;

// ── In-memory fake keychain ──────────────────────────────────
function makeFakeKeytar() {
  const store = new Map();
  return {
    _store: store,
    _swallowWrites: false,
    async getPassword(s, a) { const k = s + '/' + a; return store.has(k) ? store.get(k) : null; },
    async setPassword(s, a, v) { if (!this._swallowWrites) store.set(s + '/' + a, v); },
    async deletePassword(s, a) { return store.delete(s + '/' + a); },
  };
}
let fake = makeFakeKeytar();
vaultKey.__setKeytarForTests(fake);

// ── Test harness ─────────────────────────────────────────────
let passed = 0, failed = 0;
function ok(cond, label) {
  if (cond) { passed++; console.log('  PASS  ' + label); }
  else { failed++; console.log('  FAIL  ' + label); }
}
async function expectThrow(fn, label) {
  try { await fn(); failed++; console.log('  FAIL  ' + label + ' (expected throw, none)'); }
  catch { passed++; console.log('  PASS  ' + label); }
}

// Reset all vault state + files between tests.
function reset() {
  for (const p of [vaultPath, vaultPinPath, vaultKeycheckPath, vaultCacheGenPath]) {
    try { if (existsSync(p)) unlinkSync(p); } catch { /* ignore */ }
  }
  for (const f of readdirSync(TMP)) {
    if (f.includes('.tmp') || f.includes('.bak')) {
      try { unlinkSync(join(TMP, f)); } catch { /* ignore */ }
    }
  }
  fake = makeFakeKeytar();
  vaultKey.__setKeytarForTests(fake);
  vaultKey.clearCachedMasterPassword();
  vaultKey.clearVaultLockState();
  vaultKey.markCacheGenSeen(); // re-baseline _processCacheGen to the (now 0) on-disk gen
}
const keychainValue = () => fake._store.get(KS + '/' + KA) ?? null;
const tmpArtifacts = () => readdirSync(TMP).filter(f => f.includes('.rekey-') || f.includes('.init-'));
const decryptsWith = (pw) => {
  try { cipher.decryptVault(JSON.parse(readFileSync(vaultPath, 'utf8')), pw); return true; }
  catch { return false; }
};

// ── Test 1 — atomic re-key ───────────────────────────────────
async function test1() {
  console.log('\n[1] Atomic re-key — keychain + vault + keycheck agree');
  reset();
  await vault.initVault('PW-one-1111');
  // #2182: initVault now auto-pins, so a re-key requires { repin: true }
  // (rekeyVault's own #2156 refusal to re-key a pinned vault is unchanged).
  await vault.rekeyVault('PW-two-2222', { repin: true });
  ok(keychainValue() === 'PW-two-2222', 'keychain holds the new password');
  ok(decryptsWith('PW-two-2222'), 'vault.json decrypts with the new password');
  ok(!decryptsWith('PW-one-1111'), 'vault.json no longer opens with the old password');
  ok(vaultKey.verifyVaultKeycheck('PW-two-2222') === 'match', 'keycheck verifier matches the new password');
  ok(tmpArtifacts().length === 0, 'no stranded .rekey/.init temp files');
}

// ── Test 2 — failure between keychain-write and rename ───────
async function test2() {
  console.log('\n[2] Re-key failure between keychain-write and rename — rollback');
  reset();
  await vault.initVault('PW-orig-aaaa');
  const before = readFileSync(vaultPath, 'utf8');
  fake._swallowWrites = true; // keychain setPassword silently fails to land
  // #2182: { repin: true } — initVault auto-pins; this still exercises the
  // keychain-write-failure rollback path, not the pinned-vault refusal.
  await expectThrow(() => vault.rekeyVault('PW-new-bbbb', { repin: true }), 'rekey throws when the keychain write does not land');
  fake._swallowWrites = false;
  ok(readFileSync(vaultPath, 'utf8') === before, 'live vault.json byte-identical (untouched)');
  ok(decryptsWith('PW-orig-aaaa'), 'vault.json still opens with the PRE-rekey password');
  ok(keychainValue() === 'PW-orig-aaaa', 'keychain rolled back to the pre-rekey password');
  ok(tmpArtifacts().length === 0, 'temp file cleaned up after the failed re-key');
  console.log('  NOTE  thrown-error simulation — NOT a real process kill (see file header).');
}

// ── Test 3 — verify-on-prime rejects a wrong keychain value ──
async function test3() {
  console.log('\n[3] Verify-on-prime — wrong keychain value → VAULT LOCKED');
  reset();
  await vault.initVault('PW-real-cccc');
  const before = readFileSync(vaultPath, 'utf8');
  // Simulate the keychain holding a value that does NOT decrypt the vault.
  vaultKey.clearCachedMasterPassword();
  fake._store.set(KS + '/' + KA, 'PW-WRONG-9999');
  const primed = await vaultKey.primeMasterPasswordCache();
  ok(primed === null, 'primeMasterPasswordCache did NOT cache the wrong value');
  ok(vaultKey.isVaultLocked(), 'vault entered the locked state');
  ok(vaultKey.getVaultLockState()?.code === 'key-mismatch', 'lock code is key-mismatch');
  ok(vaultKey.getCachedMasterPassword() === null, 'no password cached');
  await expectThrow(async () => vault.getMasterPassword(), 'getMasterPassword() throws while locked');
  await expectThrow(async () => (await vault.saveVault({ schemaVersion: 2, secrets: {} })), 'saveVault() throws while locked');
  ok(readFileSync(vaultPath, 'utf8') === before, 'vault.json untouched — no write occurred');
}

// ── Test 4 — pin mismatch → VAULT LOCKED, no auto-resolve ────
async function test4() {
  console.log('\n[4] Pin mismatch — pinned key ≠ saved key → VAULT LOCKED');
  reset();
  await vault.initVault('PW-init-dddd');
  await vault.setMasterPassword('PW-pinned-eeee'); // re-keys + writes the pin
  ok(vaultPin.pinExists(), 'pin file written by setMasterPassword');
  // Simulate the keychain being changed underneath the pin (a re-key by
  // something that did NOT update the pin): re-encrypt the vault + keychain
  // + keycheck to PW-third, leaving the pin on PW-pinned.
  const data = vault.loadVault();
  writeFileSync(vaultPath, JSON.stringify(cipher.encryptVault(data, 'PW-third-ffff'), null, 2), 'utf8');
  fake._store.set(KS + '/' + KA, 'PW-third-ffff');
  vaultKey.writeVaultKeycheck('PW-third-ffff');
  vaultKey.clearCachedMasterPassword();
  vaultKey.clearVaultLockState();
  await vaultKey.primeMasterPasswordCache();
  ok(vaultKey.isVaultLocked(), 'vault entered the locked state on pin mismatch');
  ok(vaultKey.getVaultLockState()?.code === 'pin-mismatch', 'lock code is pin-mismatch');
  await expectThrow(async () => vault.getMasterPassword(), 'getMasterPassword() throws while pin-locked');
  ok(vaultKey.isVaultLocked(), 'still locked — never auto-resolved');
}

// ── Test 5 — random install upgraded via set-password ────────
async function test5() {
  console.log('\n[5] Random install auto-pins (#2182); later set-password re-keys it');
  reset();
  await vault.initVault('random-7f3a9c2e-auto-generated');
  // #2182: a vault is pinned the moment it exists — even a random/auto init.
  ok(vaultPin.pinExists(), '#2182: a random init now auto-writes the pin file');
  ok(existsSync(vaultPinPath), '#2182: vault-key-pin.json present after random init');
  ok(vaultPin.verifyPin('random-7f3a9c2e-auto-generated') === 'match', '#2182: the auto-pin matches the random init key');
  const res = await vault.setMasterPassword('PW-chosen-gggg');
  ok(res.ok && res.pinned, 'set-password reported ok + pinned');
  ok(vaultPin.pinExists(), 'pin file now exists');
  ok(existsSync(vaultKeycheckPath), 'keycheck file written');
  ok(decryptsWith('PW-chosen-gggg'), 'vault.json decrypts with the chosen password');
  ok(keychainValue() === 'PW-chosen-gggg', 'keychain holds the chosen password');
  ok(vaultPin.verifyPin('PW-chosen-gggg') === 'match', 'pin verifier matches the chosen password');
  ok(vaultKey.verifyVaultKeycheck('PW-chosen-gggg') === 'match', 'keycheck verifier matches the chosen password');
}

// ── Test 6 — cache-gen coherence across processes ────────────
async function test6() {
  console.log('\n[6] Cache-gen — a stale process re-primes / blocks before its next write');
  reset();
  await vault.initVault('PW-genA-hhhh'); // this "process" primes at gen 1
  // Simulate ANOTHER process re-keying the vault to PW-genB without this
  // process noticing: re-encrypt vault + keychain + keycheck + pin, and bump
  // the cache-gen counter file directly (so _processCacheGen stays stale).
  // #2182: a complete re-key updates the pin too — without it this would
  // trip the (correct, frozen) pin-mismatch gate instead of isolating the
  // cache-gen drift this test exercises.
  const data = vault.loadVault();
  writeFileSync(vaultPath, JSON.stringify(cipher.encryptVault(data, 'PW-genB-iiii'), null, 2), 'utf8');
  fake._store.set(KS + '/' + KA, 'PW-genB-iiii');
  vaultKey.writeVaultKeycheck('PW-genB-iiii');
  vaultPin.writePin('PW-genB-iiii');
  const cur = vaultKey.readCacheGen();
  writeFileSync(vaultCacheGenPath, JSON.stringify({ gen: cur.gen + 1, uuid: 'qa-other-proc' }), 'utf8');
  // This process still has PW-genA cached + a stale _processCacheGen.
  await expectThrow(async () => vault.getMasterPassword(),
    'stale cache + advanced cache-gen → getMasterPassword() blocks the write');
  ok(vaultKey.isVaultLocked(), 'sync guard locked the vault on the detected drift');
  // The async re-prime path recovers it.
  vaultKey.clearVaultLockState();
  vaultKey.clearCachedMasterPassword();
  await vaultKey.ensurePrimedForCacheGen();
  ok(vaultKey.getCachedMasterPassword() === 'PW-genB-iiii', 'ensurePrimedForCacheGen() re-primed to the new key');
  ok(!vaultKey.isVaultLocked(), 'vault healthy again after the re-prime');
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

console.log(`\n${'='.repeat(52)}\nQA vault re-key: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
