// ============================================================
// Orbit — Vault Autobackup Scheduler (#2184)
// ============================================================
// Adds a Daily/Weekly cadence on top of #2167's backup writer. It does
// NOT change what a backup is or how it is sealed — it only decides WHEN
// _runBackup() (vault-backup.js) is invoked, and records a runtime status
// the Vault panel surfaces. The on-vault-write backup trigger in
// vault.js saveVault() is untouched and remains the always-on safety net.
//
// Scheduled-backup safety (#2184, owner-confirmed option (b)): a scheduled
// backup ALWAYS runs, but if no recovery phrase is loaded in memory the
// produced backup carries recovery:null — restorable only while the OS
// keychain is intact, NOT on a new machine. That is recorded as
// lastRunSealed:false and surfaced prominently on the Vault panel; it is
// never a silent unrestorable backup.
//
// This module does not touch vault-backup.js / vault-recovery.js /
// vault-restore.js — it only calls their exported functions.

import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { _runBackup } from './vault-backup.js';
import { listVaultBackups } from './vault-restore.js';
import { log } from './logger.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS  = 24 * HOUR_MS;
const INTERVALS = { daily: DAY_MS, weekly: 7 * DAY_MS };
const TICK_MS = HOUR_MS; // daily/weekly cadence needs no finer granularity

let _tickTimer = null;

function _statusPath(orbitDir) {
  return join(orbitDir, 'vault-autobackup-status.json');
}

/** Read the runtime autobackup status, or a safe default when absent/malformed. */
export function readAutobackupStatus(orbitDir) {
  try {
    const s = JSON.parse(readFileSync(_statusPath(orbitDir), 'utf8'));
    return {
      lastRun: s.lastRun || null,
      lastRunSealed: s.lastRunSealed === true,
      lastRunPhraseLoaded: s.lastRunPhraseLoaded === true,
      lastRunFile: s.lastRunFile || null,
    };
  } catch {
    return { lastRun: null, lastRunSealed: false, lastRunPhraseLoaded: false, lastRunFile: null };
  }
}

function _writeAutobackupStatus(orbitDir, status) {
  try {
    writeFileSync(_statusPath(orbitDir), JSON.stringify(status, null, 2), 'utf8');
  } catch (e) {
    log('[autobackup] WARNING: could not write status: ' + e.message);
  }
}

/** The configured cadence, normalized to one of off|daily|weekly. */
export function getBackupSchedule() {
  try {
    const cfg = loadConfig();
    const v = cfg.vaultBackupSchedule ?? cfg.settings?.vaultBackupSchedule;
    return (v === 'daily' || v === 'weekly') ? v : 'off';
  } catch {
    return 'off';
  }
}

/**
 * Autobackup status snapshot for the Vault panel: the configured schedule,
 * the last scheduled run, and whether that run was recovery-phrase-sealed.
 */
export function getAutobackupStatus(orbitDir) {
  return { schedule: getBackupSchedule(), ...readAutobackupStatus(orbitDir) };
}

/**
 * Run one scheduled backup now. ALWAYS runs (owner-confirmed option (b)) and
 * records whether the produced file was recovery-phrase-sealed. Reuses
 * #2167's _runBackup unchanged — there is no backup crypto in this module.
 *
 * @returns {Promise<{sealed:boolean, file:string|null}>}
 */
export async function runScheduledBackup(orbitDir) {
  const backup = await _runBackup(orbitDir, { kind: 'auto' });
  let sealed = false, phraseLoaded = false, file = null;
  try {
    const newest = backup || listVaultBackups(orbitDir)[0];
    if (newest) {
      sealed = !!newest.hasRecovery;
      phraseLoaded = newest.phraseLoadedAtBackup === true;
      file = newest.file;
    }
  } catch { /* status is best-effort */ }
  _writeAutobackupStatus(orbitDir, {
    lastRun: new Date().toISOString(),
    lastRunSealed: sealed,
    lastRunPhraseLoaded: phraseLoaded,
    lastRunFile: file,
  });
  if (sealed) {
    log('[autobackup] scheduled backup written (recovery-phrase-sealed): ' + file);
  } else {
    log('[autobackup] WARNING: scheduled backup written WITHOUT a recovery phrase — '
      + 'recovery:null, restorable only while the OS keychain is intact. '
      + 'Flagged on the Vault panel (lastRunSealed:false).');
  }
  return { sealed, file };
}

/** True when a scheduled backup is overdue per the configured cadence. */
function _isDue(orbitDir) {
  const schedule = getBackupSchedule();
  if (schedule === 'off') return false;
  const intervalMs = INTERVALS[schedule];
  const { lastRun } = readAutobackupStatus(orbitDir);
  if (!lastRun) return true; // never run on this schedule — run once now
  const elapsed = Date.now() - new Date(lastRun).getTime();
  return !Number.isFinite(elapsed) || elapsed >= intervalMs;
}

async function _tick(orbitDir) {
  try {
    if (_isDue(orbitDir)) {
      log('[autobackup] scheduled backup is due — running');
      await runScheduledBackup(orbitDir);
    }
  } catch (e) {
    log('[autobackup] tick error: ' + e.message);
  }
}

/**
 * Start the autobackup scheduler. Call once at server startup. An hourly
 * tick checks whether a daily/weekly backup is overdue using elapsed time
 * since the last run — so it survives Orbit restarts, unlike a bare
 * setInterval(24h). Idempotent.
 */
export function startBackupScheduler(orbitDir) {
  if (_tickTimer) return;
  // First check a minute after boot so an overdue backup is not delayed a
  // full hour — but not synchronously during startup.
  setTimeout(() => { _tick(orbitDir); }, 60 * 1000);
  _tickTimer = setInterval(() => { _tick(orbitDir); }, TICK_MS);
  if (typeof _tickTimer.unref === 'function') _tickTimer.unref();
  log('[autobackup] scheduler started (hourly tick; cadence from config.vaultBackupSchedule)');
}

/** Stop the scheduler. Exported for tests / clean shutdown. */
export function stopBackupScheduler() {
  if (_tickTimer) { clearInterval(_tickTimer); _tickTimer = null; }
}
