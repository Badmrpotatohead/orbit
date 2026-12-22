import { join } from 'node:path';
import { orbitDir, logsDir, promptLogsDir, queueDb } from './paths.js';
import { createCachedDatabaseBackupVerifier, pruneVerifiedDatabaseBackupsAsync } from './database-backup-retention.js';

// #7474 — backup integrity checks run in a worker and are remembered per file
// identity, so neither the first nor a repeat maintenance pass blocks the event
// loop re-verifying unchanged multi-hundred-MB backups.
let defaultBackupVerifier = null;
function defaultDatabaseBackupVerifier() {
  if (!defaultBackupVerifier) {
    defaultBackupVerifier = createCachedDatabaseBackupVerifier({ cachePath: join(orbitDir, 'database-backup-verification.json') });
  }
  return defaultBackupVerifier;
}
import { pruneSuccessfulStagedReleaseBuilds, RELEASE_BUILDS_ROOT } from './modules/artifact-staging.js';
import { pruneHeapSnapshots } from './server-memory-guard.js';
import { prunePromptLogArtifacts } from './prompt-log.js';

/**
 * One best-effort, asynchronous storage sweep for artifacts that are not part
 * of the active queue/configuration state. Each category is isolated so a
 * locked file cannot prevent the remaining caps from being enforced.
 */
export async function runStorageHygieneSweep({
  db,
  releaseBuildsRoot = RELEASE_BUILDS_ROOT,
  snapshotDir = join(logsDir, 'heap-snapshots'),
  promptLogsRoot = promptLogsDir,
  backupDir = join(orbitDir, 'backups'),
  legacyBackupDir = orbitDir,
  verifyDatabaseBackupFile = null,
  runningPromptIds = null,
  releaseKeep = 2,
  heapKeep = 2,
  databaseBackupLimit = 3,
  promptNow = Date.now(),
  promptMaxAgeMs = undefined,
  promptMaxTotalBytes = undefined,
  log = () => {},
} = {}) {
  const result = {};
  try {
    result.releaseBuilds = await pruneSuccessfulStagedReleaseBuilds({ db, releaseBuildsRoot, keep: releaseKeep, log });
  } catch (error) {
    result.releaseBuilds = { error: error?.message || String(error) };
    log(`[storage-retention] staged release sweep failed: ${result.releaseBuilds.error}`);
  }
  try {
    result.heapSnapshots = await pruneHeapSnapshots(snapshotDir, { keep: heapKeep });
  } catch (error) {
    result.heapSnapshots = { error: error?.message || String(error) };
    log(`[storage-retention] heap snapshot sweep failed: ${result.heapSnapshots.error}`);
  }
  try {
    const backupOptions = { legacyDir: legacyBackupDir };
    backupOptions.limit = databaseBackupLimit;
    backupOptions.verify = typeof verifyDatabaseBackupFile === 'function'
      ? verifyDatabaseBackupFile
      : defaultDatabaseBackupVerifier();
    result.databaseBackups = await pruneVerifiedDatabaseBackupsAsync(backupDir, backupOptions);
  } catch (error) {
    result.databaseBackups = { error: error?.message || String(error) };
    log(`[storage-retention] database backup sweep failed: ${result.databaseBackups.error}`);
  }
  try {
    const promptOptions = { logsRoot: promptLogsRoot, runningPromptIds, now: promptNow };
    if (promptMaxAgeMs !== undefined) promptOptions.maxAgeMs = promptMaxAgeMs;
    if (promptMaxTotalBytes !== undefined) promptOptions.maxTotalBytes = promptMaxTotalBytes;
    result.promptLogArtifacts = await prunePromptLogArtifacts(promptOptions);
  } catch (error) {
    result.promptLogArtifacts = { error: error?.message || String(error) };
    log(`[storage-retention] prompt-log artifact sweep failed: ${result.promptLogArtifacts.error}`);
  }
  return result;
}

export function storageRetentionPaths() {
  return {
    releaseBuildsRoot: RELEASE_BUILDS_ROOT,
    snapshotDir: join(logsDir, 'heap-snapshots'),
    promptLogsRoot: promptLogsDir,
    backupDir: join(orbitDir, 'backups'),
    queueDb,
  };
}
