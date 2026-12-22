import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import {
  buildSelfReferentialOrbitMcpHeaders,
  ORBIT_PROJECT_MCP_HEADER,
} from './orbit-mcp-access.js';
import { protectCredentialBearingProjectPaths, trackedCredentialWarning } from './project-credential-guard.js';
import { assertMcpTokenFreshForWrite } from './mcp-token-validation.js';

export { ORBIT_PROJECT_MCP_HEADER };
export const CLAUDE_PROJECT_MCP_FILENAME = '.mcp.json';
export const CLAUDE_PROJECT_MCP_MANAGED_FILENAME = join('.orbit', 'claude-code-mcp-managed.json');
export const CLAUDE_PROJECT_SETTINGS_FILENAME = join('.claude', 'settings.local.json');

const DISABLED_ORBIT_MCP_URL = 'http://127.0.0.1:9/orbit-disabled';
const POLICY_MODES = new Set(['enabled', 'disabled', 'inherit', 'unavailable']);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]),
  );
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

async function readJsonState(filePath, label) {
  if (!existsSync(filePath)) return { exists: false, raw: '', value: {} };
  const raw = await readFile(filePath, 'utf8');
  try {
    const value = raw.trim() ? JSON.parse(raw) : {};
    if (!isPlainObject(value)) throw new Error(`${label} must contain a JSON object.`);
    return { exists: true, raw, value };
  } catch (error) {
    if (error?.message === `${label} must contain a JSON object.`) throw error;
    throw new Error(`${label} contains invalid JSON: ${error.message}`);
  }
}

async function readManagedState(managedPath) {
  try {
    const state = await readJsonState(managedPath, 'Claude Orbit MCP managed-state file');
    return state.exists ? state.value : null;
  } catch {
    // A corrupt marker is not proof of ownership. Fail safe by treating any
    // existing orbit entry as user-authored rather than overwriting it.
    return null;
  }
}

async function writeTextAtomic(filePath, body) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `${basename(filePath)}.orbit-${process.pid}-${Date.now()}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmpPath, body, { encoding: 'utf8', flag: 'wx' });
    await rename(tmpPath, filePath);
  } catch (error) {
    try { await unlink(tmpPath); } catch { /* cleanup best effort */ }
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function unlinkIfPresent(filePath) {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function markerClaimsOrbit(marker) {
  return marker?.managedBy === 'orbit'
    && Array.isArray(marker?.names)
    && marker.names.includes('orbit');
}

function looksLikeLegacyManagedOrbitEntry(entry) {
  return isPlainObject(entry)
    && String(entry.url || '').includes('/mcp-v2')
    && String(entry.headers?.Authorization || '').startsWith('Bearer ');
}

function markerOwnsEntry(marker, entry) {
  if (!markerClaimsOrbit(marker) || !entry) return false;
  if (marker.entryFingerprint) return marker.entryFingerprint === fingerprint(entry);
  return looksLikeLegacyManagedOrbitEntry(entry);
}

/**
 * #8333 — the .mcp.json servers a Claude run started in `runPath` will be asked
 * about, and what Orbit may decide for its own `orbit` entry. Each .mcp.json
 * from the run folder up to the filesystem root is read; the nearest definition
 * of a name wins. `orbit` is Orbit's only when the managed marker beside the
 * .mcp.json that supplies the effective entry fingerprints that exact entry —
 * never by name alone, so a user-authored `orbit` server stays the user's.
 *
 * @returns {Promise<{ names: string[], orbit: 'approve'|'disable'|null }>}
 */
export async function resolveClaudeRunMcpServers(runPath) {
  const servers = new Map();
  for (let dir = resolve(runPath); ; dir = dirname(dir)) {
    const config = await readJsonState(join(dir, CLAUDE_PROJECT_MCP_FILENAME), 'Claude Code project MCP config');
    const entries = isPlainObject(config.value.mcpServers) ? config.value.mcpServers : {};
    for (const [name, entry] of Object.entries(entries)) {
      if (servers.has(name)) continue;
      let policy = null;
      if (name === 'orbit') {
        const marker = await readManagedState(join(dir, CLAUDE_PROJECT_MCP_MANAGED_FILENAME));
        if (markerOwnsEntry(marker, entry)) policy = marker.policyMode;
      }
      servers.set(name, policy);
    }
    if (dirname(dir) === dir) break;
  }
  const orbitPolicy = servers.get('orbit');
  return {
    names: [...servers.keys()],
    orbit: orbitPolicy === 'enabled' ? 'approve' : orbitPolicy === 'disabled' ? 'disable' : null,
  };
}

function enabledEntry({ endpoint, credential, projectSlug, includeProjectHeader, selfReferentialReadOnly }) {
  return {
    type: 'http',
    transport: 'http',
    enabled: true,
    url: endpoint,
    headers: {
      Authorization: `Bearer ${credential}`,
      ...(includeProjectHeader ? { [ORBIT_PROJECT_MCP_HEADER]: projectSlug } : {}),
      ...(selfReferentialReadOnly ? buildSelfReferentialOrbitMcpHeaders() : {}),
    },
  };
}

function disabledEntry() {
  // Claude's documented disabledMcpjsonServers setting rejects this project
  // entry. Keeping a same-name project tombstone also gives project scope
  // precedence over a user-scoped `orbit` entry. A live CLI probe is deferred;
  // this stage guarantees only the provider-local serialization contract.
  return {
    type: 'http',
    transport: 'http',
    enabled: false,
    url: DISABLED_ORBIT_MCP_URL,
  };
}

function result({ ok, changed, configPath, managedPath, settingsPath, reason, conflict = false }) {
  return { ok, changed, configPath, managedPath, settingsPath, reason, conflict };
}

/**
 * Small Claude project-config writer primitive. It owns only the `orbit` MCP
 * entry and the suppression value it records in its sidecar. It does not claim
 * that the project header is an enforced security boundary; it is configuration
 * context for the current general Orbit credential until Stage 1.5.
 */
export async function writeClaudeProjectMcpConfig({
  projectRoot,
  mode,
  endpoint = '',
  credential = '',
  projectSlug = '',
  includeProjectHeader = true,
  selfReferentialReadOnly = false,
  protectUserEntry = true,
} = {}) {
  if (!POLICY_MODES.has(mode)) throw new TypeError(`Unsupported Claude Orbit MCP mode: ${mode}`);

  const resolvedRoot = resolve(projectRoot || '');
  const configPath = join(resolvedRoot, CLAUDE_PROJECT_MCP_FILENAME);
  const managedPath = join(resolvedRoot, CLAUDE_PROJECT_MCP_MANAGED_FILENAME);
  const settingsPath = join(resolvedRoot, CLAUDE_PROJECT_SETTINGS_FILENAME);
  const credentialSafety = await protectCredentialBearingProjectPaths(resolvedRoot);
  if (credentialSafety.trackedPaths.length > 0) {
    return result({ ok: false, changed: credentialSafety.addedRules.length > 0, configPath, managedPath, settingsPath,
      reason: trackedCredentialWarning(credentialSafety.trackedPaths), conflict: true });
  }
  const configState = await readJsonState(configPath, 'Claude Code project MCP config');
  const settingsState = await readJsonState(settingsPath, 'Claude Code project settings');
  const marker = await readManagedState(managedPath);

  if (configState.value.mcpServers !== undefined && !isPlainObject(configState.value.mcpServers)) {
    throw new Error('Claude Code project MCP config mcpServers must be a JSON object.');
  }
  if (settingsState.value.disabledMcpjsonServers !== undefined
      && !Array.isArray(settingsState.value.disabledMcpjsonServers)) {
    throw new Error('Claude Code project settings disabledMcpjsonServers must be an array.');
  }

  const existingServers = isPlainObject(configState.value.mcpServers)
    ? configState.value.mcpServers
    : {};
  const existingOrbit = existingServers.orbit;
  const claimsOrbit = markerClaimsOrbit(marker);
  const markerNames = Array.isArray(marker?.names) ? marker.names : [];
  const otherManagedNames = markerNames.filter((name) => name !== 'orbit');
  const ownsOrbit = markerOwnsEntry(marker, existingOrbit);
  const collision = !!existingOrbit && !ownsOrbit;
  const disabledNames = Array.isArray(settingsState.value.disabledMcpjsonServers)
    ? settingsState.value.disabledMcpjsonServers
    : [];
  const suppressionPresent = disabledNames.includes('orbit');
  const suppressionOwned = marker?.suppressionAdded === true;

  if (mode === 'inherit' && !claimsOrbit) {
    return result({
      ok: true,
      changed: false,
      configPath,
      managedPath,
      settingsPath,
      reason: 'fresh-inherit-no-managed-state',
    });
  }

  if (protectUserEntry && collision && mode !== 'inherit') {
    return result({
      ok: false,
      changed: false,
      configPath,
      managedPath,
      settingsPath,
      reason: 'user-authored-orbit-entry',
      conflict: true,
    });
  }
  if (protectUserEntry && collision && mode === 'inherit' && claimsOrbit) {
    return result({
      ok: false,
      changed: false,
      configPath,
      managedPath,
      settingsPath,
      reason: 'managed-marker-entry-mismatch',
      conflict: true,
    });
  }
  if (protectUserEntry && mode === 'enabled' && suppressionPresent && !suppressionOwned) {
    return result({
      ok: false,
      changed: false,
      configPath,
      managedPath,
      settingsPath,
      reason: 'user-authored-orbit-suppression',
      conflict: true,
    });
  }

  const nextConfig = { ...configState.value };
  const nextServers = { ...existingServers };
  const nextSettings = { ...settingsState.value };
  let nextMarker = null;
  let deleteConfig = false;
  let deleteSettings = false;

  if (mode === 'inherit') {
    delete nextServers.orbit;
    if (Object.keys(nextServers).length > 0) nextConfig.mcpServers = nextServers;
    else delete nextConfig.mcpServers;

    if (suppressionOwned) {
      const nextDisabled = disabledNames.filter((name) => name !== 'orbit');
      if (nextDisabled.length > 0) nextSettings.disabledMcpjsonServers = nextDisabled;
      else delete nextSettings.disabledMcpjsonServers;
    }
    deleteConfig = marker?.configCreated === true && Object.keys(nextConfig).length === 0;
    deleteSettings = marker?.settingsCreated === true && Object.keys(nextSettings).length === 0;
    if (otherManagedNames.length > 0) {
      nextMarker = { ...marker, names: [...otherManagedNames].sort() };
      delete nextMarker.policyMode;
      delete nextMarker.entryFingerprint;
      delete nextMarker.configCreated;
      delete nextMarker.suppressionAdded;
      delete nextMarker.settingsCreated;
    }
  } else {
    const wantsEnabled = mode === 'enabled';
    const url = String(endpoint || '').trim();
    const token = String(credential || '').trim();
    const slug = String(projectSlug || '').trim();
    if (wantsEnabled && (!url || !token || (includeProjectHeader && !slug))) {
      throw new Error('Claude Orbit MCP enabled mode requires endpoint, credential, and project slug.');
    }
    if (wantsEnabled) assertMcpTokenFreshForWrite(token);

    const nextOrbit = wantsEnabled
      ? enabledEntry({
        endpoint: url,
        credential: token,
        projectSlug: slug,
        includeProjectHeader,
        selfReferentialReadOnly,
      })
      : disabledEntry();
    nextServers.orbit = nextOrbit;
    nextConfig.mcpServers = nextServers;

    let suppressionAdded = suppressionOwned;
    if (wantsEnabled) {
      if (suppressionOwned) {
        const nextDisabled = disabledNames.filter((name) => name !== 'orbit');
        if (nextDisabled.length > 0) nextSettings.disabledMcpjsonServers = nextDisabled;
        else delete nextSettings.disabledMcpjsonServers;
      }
      suppressionAdded = false;
    } else if (!suppressionPresent) {
      nextSettings.disabledMcpjsonServers = [...disabledNames, 'orbit'];
      suppressionAdded = true;
    }

    nextMarker = {
      version: 1,
      managedBy: 'orbit',
      target: CLAUDE_PROJECT_MCP_FILENAME,
      names: [...new Set([...otherManagedNames, 'orbit'])].sort(),
      policyMode: mode,
      entryFingerprint: fingerprint(nextOrbit),
      configCreated: marker?.configCreated ?? !configState.exists,
      suppressionAdded,
      settingsCreated: marker?.settingsCreated ?? (!settingsState.exists && !wantsEnabled),
    };
  }

  let changed = false;
  if (deleteConfig) {
    changed = (await unlinkIfPresent(configPath)) || changed;
  } else if (!isDeepStrictEqual(configState.value, nextConfig)) {
    await writeJsonAtomic(configPath, nextConfig);
    changed = true;
  }

  if (deleteSettings) {
    changed = (await unlinkIfPresent(settingsPath)) || changed;
  } else if (!isDeepStrictEqual(settingsState.value, nextSettings)) {
    await writeJsonAtomic(settingsPath, nextSettings);
    changed = true;
  }

  if (mode === 'inherit' && !nextMarker) {
    changed = (await unlinkIfPresent(managedPath)) || changed;
  } else if (!isDeepStrictEqual(marker, nextMarker)) {
    await writeJsonAtomic(managedPath, nextMarker);
    changed = true;
  }

  return result({
    ok: true,
    changed,
    configPath,
    managedPath,
    settingsPath,
    reason: changed ? `${mode}-state-updated` : `${mode}-state-current`,
  });
}
