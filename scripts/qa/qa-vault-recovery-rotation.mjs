#!/usr/bin/env node
// ============================================================
// QA — Vault Recovery-Phrase Rotation (#2185, Option A)
// ============================================================
// Proves Option A (future-backups-only): rotating the recovery phrase
// changes the phrase used for FUTURE seals and NEVER touches an existing
// vault-backup-*.json. Exercised hermetically against a throwaway temp
// ~/.orbit + in-memory fake keychain — never the real vault/keychain.
//
//   • set phrase P1, write backup B1
//   • rotate to P2 (the server mechanism: setRecoveryPassphrase again),
//     write backup B2
//   • assert B1 is BYTE-UNCHANGED on disk (no re-seal — FAILURE COND.)
//   • assert B2 exists and unseals with P2
//   • assert B1 still unseals with P1 (old phrase still opens the old file)
//   • assert B1 does NOT unseal with P2 (it was never re-sealed)
// Plus a static check that the new phrase is modal-gated in the UI.
//
// Run: node scripts/qa/qa-vault-recovery-rotation.mjs

import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const projectRoot = join(__dirname, '..', '..');

const TMP = join(tmpdir(), 'orbit-qa-rotation-' + Date.now());
mkdirSync(TMP, { recursive: true });
process.env.ORBIT_CONFIG_DIR = TMP;
writeFileSync(join(TMP, 'config.json'), JSON.stringify({ port: 4853, projects: {} }));

const vaultKey  = await import('../../src/vault-key.js');
const vault     = await import('../../src/vault.js');
const recovery  = await import('../../src/vault-recovery.js');
const backup    = await import('../../src/vault-backup.js');
const restore   = await import('../../src/vault-restore.js');

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) { pass++; console.log('  PASS  ' + l); } else { fail++; console.log('  FAIL  ' + l); } };
async function expectThrow(fn, l) {
  try { await fn(); fail++; console.log('  FAIL  ' + l + ' (expected throw, none)'); }
  catch { pass++; console.log('  PASS  ' + l); }
}

const store = new Map();
vaultKey.__setKeytarForTests({
  async getPassword(s, a) { const k = s + '/' + a; return store.has(k) ? store.get(k) : null; },
  async setPassword(s, a, v) { store.set(s + '/' + a, v); },
  async deletePassword(s, a) { return store.delete(s + '/' + a); },
});
vaultKey.clearCachedMasterPassword();
vaultKey.clearVaultLockState();

try {
  await vault.initVault('PW-master-2185');

  // ── Phase 1 — phrase P1, backup B1 ───────────────────────────
  console.log('\n[1] Phrase P1 → backup B1');
  recovery.setRecoveryPassphrase('phrase-one-1111');
  await backup._runBackup(TMP);
  const b1 = restore.listVaultBackups(TMP)[0];
  ok(b1 && b1.hasRecovery, 'B1 written, recovery-sealed');
  const b1Bytes = readFileSync(b1.path);

  // ── Phase 2 — rotate to P2, backup B2 ────────────────────────
  console.log('\n[2] Rotate to P2 → backup B2 (Option A — future-only)');
  await new Promise(r => setTimeout(r, 1100)); // distinct ISO-second filename
  recovery.setRecoveryPassphrase('phrase-two-2222'); // the rotation mechanism
  await backup._runBackup(TMP);
  const all = restore.listVaultBackups(TMP);
  const b2 = all.find(b => b.file !== b1.file);
  ok(!!b2, 'B2 written as a separate file');

  // ── Phase 3 — B1 is byte-unchanged (no re-seal) ──────────────
  console.log('\n[3] B1 untouched by the rotation (the core Option-A guarantee)');
  ok(existsSync(b1.path), 'B1 still exists on disk');
  ok(Buffer.compare(readFileSync(b1.path), b1Bytes) === 0,
     'B1 is BYTE-IDENTICAL after rotation — not read, rewritten, re-sealed, moved, or deleted');

  // ── Phase 4 — each backup opens with its own phrase ──────────
  console.log('\n[4] Each backup opens only with the phrase it was sealed under');
  const r2 = await restore.restoreVaultFromBackup(b2.path, 'phrase-two-2222');
  ok(r2.ok && r2.restored, 'B2 unseals + restores with the NEW phrase P2');
  const r1 = await restore.restoreVaultFromBackup(b1.path, 'phrase-one-1111');
  ok(r1.ok && r1.restored, 'B1 still unseals + restores with the OLD phrase P1');
  await expectThrow(() => restore.restoreVaultFromBackup(b1.path, 'phrase-two-2222'),
    'B1 does NOT open with P2 — it was never re-sealed (Option A confirmed)');

  // ── Phase 5 — static: the new phrase is modal-gated in the UI ─
  console.log('\n[5] Static — the rotation is gated behind the blocking modal');
  const html = readFileSync(join(projectRoot, 'src', 'dashboard.html'), 'utf8');
  const fnBody = (name) => {
    const i = html.indexOf('function ' + name + '(');
    return i < 0 ? '' : html.slice(i, i + 1400);
  };
  ok(!fnBody('vaultChangeRecoverySubmit').includes('set-recovery-passphrase'),
     'vaultChangeRecoverySubmit does NOT hit set-recovery-passphrase — it only validates + opens the modal');
  ok(fnBody('_vaultShowRotationAckModal').includes('openModal('),
     'the acknowledgment modal uses the modals.js component (openModal), not a native dialog');
  ok(fnBody('_vaultDoRotate').includes('set-recovery-passphrase'),
     'the phrase change happens only in _vaultDoRotate — reached solely from the modal buttons');
} catch (e) {
  fail++;
  console.log('UNCAUGHT: ' + (e && e.stack ? e.stack : e));
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${'='.repeat(56)}\nQA vault recovery rotation: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
