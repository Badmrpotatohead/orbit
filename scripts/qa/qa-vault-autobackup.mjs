#!/usr/bin/env node
// ============================================================
// QA — Vault Autobackup Scheduler (#2184)
// ============================================================
// Exercises src/vault-backup-scheduler.js against a THROWAWAY temp
// ~/.orbit and an in-memory fake keychain. Never touches the real
// ~/.orbit vault or the OS keychain.
//
// Covers the prompt's required scenarios:
//   • scheduled trigger with NO recovery phrase loaded → runs + flags
//     (owner-confirmed option b), and the unsealed run is SURFACED via
//     the status file — never a silent recovery:null
//   • scheduled trigger WITH a recovery phrase → sealed, restorable
//   • retention prunes to config.vaultBackupLimit (the unified key)
//
// Run: node scripts/qa/qa-vault-autobackup.mjs

import { mkdirSync, rmSync, existsSync, writeFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// paths.js reads ORBIT_CONFIG_DIR at module-eval time — set before imports.
const TMP = join(tmpdir(), 'orbit-qa-autobackup-' + Date.now());
mkdirSync(TMP, { recursive: true });
process.env.ORBIT_CONFIG_DIR = TMP;
// Write config up front (one stable state — avoids loadConfig caching ambiguity).
writeFileSync(join(TMP, 'config.json'),
  JSON.stringify({ port: 4853, projects: {}, vaultBackupLimit: 3, vaultBackupSchedule: 'weekly' }));

const vaultKey  = await import('../../src/vault-key.js');
const vault     = await import('../../src/vault.js');
const recovery  = await import('../../src/vault-recovery.js');
const backup    = await import('../../src/vault-backup.js');
const scheduler = await import('../../src/vault-backup-scheduler.js');

let pass = 0, fail = 0;
const ok = (c, l) => { if (c) { pass++; console.log('  PASS  ' + l); } else { fail++; console.log('  FAIL  ' + l); } };

// In-memory fake keychain — never the real OS keychain.
const store = new Map();
vaultKey.__setKeytarForTests({
  async getPassword(s, a) { const k = s + '/' + a; return store.has(k) ? store.get(k) : null; },
  async setPassword(s, a, v) { store.set(s + '/' + a, v); },
  async deletePassword(s, a) { return store.delete(s + '/' + a); },
});
vaultKey.clearCachedMasterPassword();
vaultKey.clearVaultLockState();

try {
  await vault.initVault('PW-autobackup-2184');

  // ── Test 1 — scheduled backup, NO recovery phrase loaded ─────
  console.log('\n[1] Scheduled backup, no recovery phrase — runs + flags, never silent');
  const r1 = await scheduler.runScheduledBackup(TMP);
  ok(r1.sealed === false, 'scheduled backup ran but reports sealed:false (option b — runs, never skipped)');
  ok(r1.file && existsSync(join(TMP, 'vault-backups', r1.file)), 'a backup file was actually produced');
  const statusPath = join(TMP, 'vault-autobackup-status.json');
  ok(existsSync(statusPath), 'status file written — the unsealed run is SURFACED, not silent');
  const st1 = scheduler.getAutobackupStatus(TMP);
  ok(st1.lastRunSealed === false && !!st1.lastRun,
     'getAutobackupStatus reports lastRunSealed:false with a timestamp (UI surfaces the warning)');

  // ── Test 2 — scheduled backup WITH a recovery phrase ─────────
  console.log('\n[2] Scheduled backup with a recovery phrase — sealed, restorable');
  recovery.setRecoveryPassphrase('my-recovery-phrase-2184');
  const r2 = await scheduler.runScheduledBackup(TMP);
  ok(r2.sealed === true, 'scheduled backup reports sealed:true');
  ok(scheduler.getAutobackupStatus(TMP).lastRunSealed === true, 'getAutobackupStatus reports lastRunSealed:true');

  // ── Test 3 — retention prunes to config.vaultBackupLimit ─────
  console.log('\n[3] Retention — _pruneBackups honors config.vaultBackupLimit (the unified key)');
  const backupDir = join(TMP, 'vault-backups');
  for (let i = 1; i <= 8; i++) {
    writeFileSync(join(backupDir, `vault-backup-2026-01-0${i}T00-00-00-000Z.json`),
      JSON.stringify({ version: 2, createdAt: `2026-01-0${i}`, vault: 'x', recovery: null }));
  }
  await backup._pruneBackups(backupDir);
  const remaining = readdirSync(backupDir).filter(f => f.startsWith('vault-backup-') && f.endsWith('.json'));
  ok(remaining.length === 3, `pruned to config.vaultBackupLimit=3 (kept ${remaining.length})`);

  // ── Test 4 — schedule cadence read from config ───────────────
  console.log('\n[4] getBackupSchedule reads config.vaultBackupSchedule');
  ok(scheduler.getBackupSchedule() === 'weekly', 'getBackupSchedule() returns the configured cadence (weekly)');
} catch (e) {
  fail++;
  console.log('UNCAUGHT: ' + (e && e.stack ? e.stack : e));
} finally {
  try { rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
}

console.log(`\n${'='.repeat(52)}\nQA vault autobackup: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
