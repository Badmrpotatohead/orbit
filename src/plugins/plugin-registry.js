// Persist which plugins have ever been active on this machine.
// Lives in ~/.orbit/plugin-history.json — OUTSIDE ~/.orbit/plugins — so a
// wipe of the plugins directory cannot erase the record of what was installed.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PLUGIN_HISTORY_VERSION = 1;
export const PLUGIN_HISTORY_FILENAME = 'plugin-history.json';

export function pluginHistoryPath(orbitHome) {
  return join(orbitHome, PLUGIN_HISTORY_FILENAME);
}

export function emptyPluginHistory() {
  return { version: PLUGIN_HISTORY_VERSION, plugins: {} };
}

export function loadPluginHistory(orbitHome) {
  const path = pluginHistoryPath(orbitHome);
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyPluginHistory();
    const plugins = raw.plugins && typeof raw.plugins === 'object' && !Array.isArray(raw.plugins)
      ? raw.plugins
      : {};
    return { version: PLUGIN_HISTORY_VERSION, plugins };
  } catch {
    return emptyPluginHistory();
  }
}

function writePluginHistory(orbitHome, history) {
  const path = pluginHistoryPath(orbitHome);
  mkdirSync(dirname(path), { recursive: true });
  const payload = {
    version: PLUGIN_HISTORY_VERSION,
    plugins: history?.plugins && typeof history.plugins === 'object' ? history.plugins : {},
  };
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

export function recordActivePlugin(orbitHome, plugin, { now = new Date() } = {}) {
  if (!plugin || !plugin.id) return loadPluginHistory(orbitHome);
  const history = loadPluginHistory(orbitHome);
  const prev = history.plugins[plugin.id] || {};
  const stamp = now.toISOString();
  history.plugins[plugin.id] = {
    id: String(plugin.id),
    name: String(plugin.name || prev.name || plugin.id),
    version: plugin.version != null ? String(plugin.version) : (prev.version || null),
    firstSeenAt: prev.firstSeenAt || stamp,
    lastActiveAt: stamp,
  };
  return writePluginHistory(orbitHome, history);
}

export function listPreviouslyActivePlugins(orbitHome) {
  const history = loadPluginHistory(orbitHome);
  return Object.values(history.plugins).filter((entry) => entry && entry.id);
}

export function findMissingPreviouslyActivePlugins(orbitHome, presentIds) {
  const present = new Set((presentIds || []).map((id) => String(id)));
  return listPreviouslyActivePlugins(orbitHome).filter((entry) => !present.has(String(entry.id)));
}
