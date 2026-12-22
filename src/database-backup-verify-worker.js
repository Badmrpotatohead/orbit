// Worker-thread entry point for queue database backup verification (#7474).
// verifyDatabaseBackup opens the backup with the synchronous better-sqlite3
// driver and runs quick_check + integrity_check. On the main thread that froze
// every request: measured 2026-09-13, one 880 MB backup took 23,217 ms, and two
// backups produced a 44,812 ms startup freeze (69,573 ms on the prior boot).
// Same off-thread pattern as queue-diagnostics-retention-worker.js.
import { parentPort } from 'node:worker_threads';
import { verifyDatabaseBackup } from './database-backup-retention.js';
import { getDatabase } from './db-driver.js';

parentPort?.on('message', async ({ id, path, operation = 'verify', backupDir }) => {
  if (operation === 'completion-backup') {
    let database;
    try {
      // Same VACUUM, integrity checks and verified-only retention as before,
      // but none of the database-sized work runs on the HTTP request thread.
      const { ensureCompletionMutationBackup } = await import('./completion-registration.js');
      database = getDatabase(path, { readonly: true, fileMustExist: true, queueHistory: false });
      const backupPath = ensureCompletionMutationBackup(database, { backupDir });
      database.close();
      database = null;
      parentPort.postMessage({ id, ok: true, backupPath });
    } catch {
      try { database?.close(); } catch { /* preserve the backup failure */ }
      parentPort.postMessage({ id, ok: false });
    }
    return;
  }
  let ok = false;
  try {
    ok = verifyDatabaseBackup(path) === true;
  } catch {
    ok = false;
  }
  parentPort.postMessage({ id, ok });
});
