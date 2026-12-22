// First-party plugin seeding. Copies bundled plugin source into
// ~/.orbit/plugins/<id> only when that directory is absent.
// Never overwrites an existing installed plugin directory.
// Never deletes ~/.orbit/plugins.
//
// Seeding alone cannot ship a fix: an install created by an older build keeps
// its original code forever. refreshFirstPartyPlugins() is the upgrade half —
// it rewrites the code of an already-installed first-party plugin when the
// bundled manifest version differs from the installed one, and only then.
// It never touches plugin data (see isPluginDataFile) and never removes a file
// the bundle does not ship, so user data and user-added files survive.

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_DEFAULTS_PLUGINS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'defaults', 'plugins');

function isPluginDataFile(path) {
  return /(?:^|[\\/])data\.db(?:-wal|-shm)?$/.test(String(path));
}

export function resolveBundledPluginsDir() {
  if (process.env.ORBIT_BUNDLED_PLUGINS_DIR) return process.env.ORBIT_BUNDLED_PLUGINS_DIR;
  const defaultsBase = process.env.ORBIT_DEFAULTS_DIR
    || join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'defaults');
  const fromDefaults = join(defaultsBase, 'plugins');
  if (existsSync(fromDefaults)) return fromDefaults;
  if (process.resourcesPath) {
    const packaged = join(process.resourcesPath, 'defaults', 'plugins');
    if (existsSync(packaged)) return packaged;
  }
  return existsSync(REPO_DEFAULTS_PLUGINS) ? REPO_DEFAULTS_PLUGINS : fromDefaults;
}

export function listBundledPluginIds(bundledDir = resolveBundledPluginsDir()) {
  if (!bundledDir || !existsSync(bundledDir)) return [];
  try {
    return readdirSync(bundledDir).filter((name) => {
      try { return statSync(join(bundledDir, name)).isDirectory(); } catch { return false; }
    });
  } catch {
    return [];
  }
}

/**
 * Copy each bundled first-party plugin into pluginsDir if the destination
 * directory does not already exist. Existing destinations are left untouched.
 */
export function seedFirstPartyPlugins({
  pluginsDir,
  bundledDir = resolveBundledPluginsDir(),
  log = null,
} = {}) {
  const seeded = [];
  if (!pluginsDir) return seeded;
  if (!bundledDir || !existsSync(bundledDir)) return seeded;

  try {
    mkdirSync(pluginsDir, { recursive: true });
  } catch (err) {
    if (typeof log === 'function') log(`failed to create plugins directory '${pluginsDir}': ${err.message}`);
    return seeded;
  }

  for (const id of listBundledPluginIds(bundledDir)) {
    const src = join(bundledDir, id);
    const dest = join(pluginsDir, id);
    if (existsSync(dest)) continue;
    try {
      cpSync(src, dest, {
        recursive: true,
        force: false,
        errorOnExist: true,
        filter: (sourcePath) => !isPluginDataFile(sourcePath),
      });
      seeded.push(id);
      if (typeof log === 'function') log(`seeded first-party plugin '${id}' into ${dest}`);
    } catch (err) {
      if (existsSync(dest)) {
        // A race created the dest between the existence check and copy —
        // leave the user's directory alone.
        if (typeof log === 'function') log(`skipped seed of '${id}' — destination already exists`);
        continue;
      }
      if (typeof log === 'function') log(`failed to seed plugin '${id}': ${err.message}`);
    }
  }
  return seeded;
}

function readManifestVersion(pluginDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(pluginDir, 'manifest.json'), 'utf8'));
    const version = String(manifest?.version || '').trim();
    return version || null;
  } catch {
    // Missing or corrupt manifest — treat as "not the bundled version" so the
    // refresh restores a known-good copy.
    return null;
  }
}

/**
 * Bring already-installed first-party plugins up to the bundled version.
 *
 * Only runs when the installed manifest version differs from the bundled one,
 * so a steady-state boot rewrites nothing. Data files are excluded from the
 * copy, and files the bundle does not ship are left in place.
 *
 * @returns {Array<{id: string, from: string|null, to: string}>} refreshed plugins
 */
export function refreshFirstPartyPlugins({
  pluginsDir,
  bundledDir = resolveBundledPluginsDir(),
  log = null,
} = {}) {
  const refreshed = [];
  if (!pluginsDir || !bundledDir || !existsSync(bundledDir) || !existsSync(pluginsDir)) return refreshed;

  for (const id of listBundledPluginIds(bundledDir)) {
    const src = join(bundledDir, id);
    const dest = join(pluginsDir, id);
    if (!existsSync(dest)) continue;

    const bundledVersion = readManifestVersion(src);
    if (!bundledVersion) continue;
    const installedVersion = readManifestVersion(dest);
    if (installedVersion === bundledVersion) continue;

    try {
      cpSync(src, dest, {
        recursive: true,
        force: true,
        filter: (sourcePath) => !isPluginDataFile(sourcePath),
      });
      refreshed.push({ id, from: installedVersion, to: bundledVersion });
      if (typeof log === 'function') {
        log(`refreshed first-party plugin '${id}' ${installedVersion || 'unknown'} -> ${bundledVersion}`);
      }
    } catch (err) {
      if (typeof log === 'function') log(`failed to refresh plugin '${id}': ${err.message}`);
    }
  }
  return refreshed;
}
