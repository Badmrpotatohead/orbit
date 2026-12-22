// Plugin data backups live under ~/.orbit/backups/plugins/<id>/ so a wipe of
// ~/.orbit/plugins does not take the only copy of each plugin's data.db.

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const PLUGIN_DATA_BACKUP_KEEP = 7;

function isoStamp(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function pluginDataBackupDir(backupsRoot, pluginId) {
  return join(backupsRoot, 'plugins', String(pluginId));
}

function listDataBackups(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith('data.db.') && name.endsWith('.bak'))
      .map((name) => {
        const path = join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = statSync(path).mtimeMs; } catch { mtimeMs = 0; }
        return { name, path, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  } catch {
    return [];
  }
}

function pruneBackups(dir, keep = PLUGIN_DATA_BACKUP_KEEP) {
  const backups = listDataBackups(dir);
  let deleted = 0;
  for (const entry of backups.slice(keep)) {
    try {
      unlinkSync(entry.path);
      deleted += 1;
    } catch {
      /* ignore individual backup cleanup failures */
    }
  }
  return deleted;
}

export function findLatestPluginDataBackup(backupsRoot, pluginId) {
  const backups = listDataBackups(pluginDataBackupDir(backupsRoot, pluginId));
  return backups[0]?.path || null;
}

/**
 * Snapshot every installed plugin's data.db into ~/.orbit/backups/plugins/<id>/.
 * Never deletes the live plugin directory or the live data.db.
 */
export function backupPluginData({
  pluginsDir,
  backupsRoot,
  now = new Date(),
  keep = PLUGIN_DATA_BACKUP_KEEP,
  log = null,
} = {}) {
  const results = [];
  if (!pluginsDir || !backupsRoot || !existsSync(pluginsDir)) return results;

  let names = [];
  try { names = readdirSync(pluginsDir); } catch { return results; }

  const stamp = isoStamp(now);
  for (const id of names) {
    const pluginDir = join(pluginsDir, id);
    try { if (!statSync(pluginDir).isDirectory()) continue; } catch { continue; }
    const source = join(pluginDir, 'data.db');
    if (!existsSync(source)) continue;
    const destDir = pluginDataBackupDir(backupsRoot, id);
    const dest = join(destDir, `data.db.${stamp}.bak`);
    try {
      mkdirSync(destDir, { recursive: true });
      copyFileSync(source, dest);
      pruneBackups(destDir, keep);
      results.push({ id, path: dest });
      if (typeof log === 'function') log(`backed up ${id} data.db → ${dest}`);
    } catch (err) {
      if (typeof log === 'function') log(`failed to back up ${id} data.db: ${err.message}`);
    }
  }
  return results;
}

/**
 * Restore the newest data.db backup into destDir only when destDir/data.db
 * does not already exist. Never overwrites live plugin state.
 */
export function restoreLatestPluginData({
  pluginId,
  destDir,
  backupsRoot,
  log = null,
} = {}) {
  if (!pluginId || !destDir || !backupsRoot) return null;
  const destDb = join(destDir, 'data.db');
  if (existsSync(destDb)) return null;
  const latest = findLatestPluginDataBackup(backupsRoot, pluginId);
  if (!latest || !existsSync(latest)) return null;
  try {
    mkdirSync(destDir, { recursive: true });
    copyFileSync(latest, destDb);
    if (typeof log === 'function') log(`restored ${pluginId} data.db from ${latest}`);
    return latest;
  } catch (err) {
    if (typeof log === 'function') log(`failed to restore ${pluginId} data.db: ${err.message}`);
    return null;
  }
}
