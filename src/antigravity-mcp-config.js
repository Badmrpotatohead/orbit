import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { log } from './logger.js';
import {
  buildSelfReferentialOrbitMcpHeaders,
  ORBIT_PROJECT_MCP_HEADER,
  ORBIT_SELF_MCP_PROJECT,
  ORBIT_SELF_MCP_SCOPE_READ_ONLY,
  SELF_REFERENTIAL_ORBIT_MCP_LOG_MESSAGE,
} from './orbit-mcp-access.js';
import { assertMcpTokenFreshForWrite } from './mcp-token-validation.js';
import { probeLocalMcpEntry, recordLocalMcpAutoConfigResult } from './local-mcp-auto-config.js';

const POLICY_MODES = new Set(['enabled', 'disabled', 'inherit', 'unavailable']);
const MANAGED_BY = 'orbit-session-bootstrap';
const DEFAULT_BRIDGE_PATH = fileURLToPath(new URL('../scripts/mcp-http-bridge.js', import.meta.url));

function defaultConfigDir() {
  return join(homedir(), '.gemini', 'antigravity-cli');
}

function jsonBody(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

async function readJsonState(filePath, label) {
  try {
    const bytes = await readFile(filePath, 'utf8');
    const value = bytes.trim() ? JSON.parse(bytes) : {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`${label} must contain a JSON object.`);
    }
    return { exists: true, bytes, value };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, bytes: '', value: {} };
    if (error instanceof SyntaxError) throw new Error(`${label} contains invalid JSON: ${error.message}`);
    throw error;
  }
}

async function writeJsonAtomic(filePath, value) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmpPath, jsonBody(value), 'utf8');
  await rename(tmpPath, filePath);
}

async function unlinkIfPresent(filePath) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function isCloudflareTunnelMcpUrl(urlValue) {
  try {
    const url = new URL(String(urlValue || ''));
    const host = url.hostname.toLowerCase();
    return url.protocol === 'https:' && (
      host === 'trycloudflare.com'
      || host.endsWith('.trycloudflare.com')
      || host.endsWith('.orbit.sivants.com')
      || host.endsWith('.cfargotunnel.com')
    );
  } catch {
    return false;
  }
}

export function buildAntigravityMcpServerConfig(endpoint, {
  credential,
  projectSlug,
  selfReferentialReadOnly = false,
  bridgePath = DEFAULT_BRIDGE_PATH,
} = {}) {
  const url = String(endpoint || '').trim();
  const token = String(credential || '').trim();
  const slug = String(projectSlug || '').trim();
  if (!url || !token || !slug) {
    throw new Error('Antigravity Orbit MCP enabled mode requires endpoint, credential, and project slug.');
  }
  assertMcpTokenFreshForWrite(token);

  if (!isCloudflareTunnelMcpUrl(url)) {
    return {
      serverUrl: url,
      headers: {
        Authorization: `Bearer ${token}`,
        [ORBIT_PROJECT_MCP_HEADER]: slug,
        ...(selfReferentialReadOnly ? buildSelfReferentialOrbitMcpHeaders() : {}),
      },
    };
  }

  return {
    command: 'node',
    args: [bridgePath, url],
    env: {
      ORBIT_MCP_BEARER_TOKEN: token,
      ORBIT_MCP_PROJECT: slug,
      ...(selfReferentialReadOnly ? {
        ORBIT_SELF_MCP_SCOPE: ORBIT_SELF_MCP_SCOPE_READ_ONLY,
        ORBIT_SELF_MCP_PROJECT,
      } : {}),
    },
  };
}

async function removeLegacyGeminiMcpServerEntry(settingsPath) {
  const state = await readJsonState(settingsPath, 'Legacy Gemini MCP config');
  if (!state.exists || !state.value.mcpServers
      || !Object.prototype.hasOwnProperty.call(state.value.mcpServers, 'orbit')) return false;

  const next = { ...state.value, mcpServers: { ...state.value.mcpServers } };
  delete next.mcpServers.orbit;
  if (Object.keys(next.mcpServers).length === 0) delete next.mcpServers;
  await writeJsonAtomic(settingsPath, next);
  log(`[antigravity] Removed Orbit MCP server from legacy Gemini config: ${settingsPath}`);
  return true;
}

/**
 * Provider-local Antigravity writer used by the Orbit session bootstrap.
 * It owns only the `orbit` entry plus its sidecar marker and preserves all
 * unrelated servers/settings in Antigravity's global mcp_config.json.
 */
export async function ensureGoogleCliMcpConfig({
  mode,
  endpoint = '',
  credential = '',
  projectSlug = '',
  selfReferentialReadOnly = false,
  protectUserEntry = true,
  configDir = defaultConfigDir(),
  bridgePath = DEFAULT_BRIDGE_PATH,
  legacySettingsPath = join(dirname(configDir), 'settings.json'),
  fetchImpl = fetch,
} = {}) {
  if (!POLICY_MODES.has(mode)) throw new TypeError(`Unsupported Antigravity Orbit MCP mode: ${mode}`);

  const configPath = join(configDir, 'mcp_config.json');
  const managedPath = join(configDir, 'orbit-mcp-managed.json');
  const configState = await readJsonState(configPath, 'Antigravity MCP config');
  const markerState = await readJsonState(managedPath, 'Antigravity Orbit MCP managed state');
  if (configState.value.mcpServers !== undefined
      && (!configState.value.mcpServers || typeof configState.value.mcpServers !== 'object'
        || Array.isArray(configState.value.mcpServers))) {
    throw new Error('Antigravity MCP config mcpServers must be a JSON object.');
  }

  const existingServers = configState.value.mcpServers || {};
  const existingOrbit = existingServers.orbit;
  const marker = markerState.value;
  const claimsOrbit = marker.managedBy === MANAGED_BY && marker.name === 'orbit';
  const ownsOrbit = claimsOrbit && existingOrbit
    && marker.entryFingerprint === fingerprint(existingOrbit);

  if (mode === 'inherit' && !claimsOrbit) {
    return {
      ok: true,
      changed: false,
      configPath,
      managedPath,
      reason: 'fresh-inherit-no-managed-state',
    };
  }
  if (mode !== 'enabled' && !claimsOrbit && !existingOrbit) {
    return {
      ok: mode !== 'unavailable',
      changed: false,
      configPath,
      managedPath,
      reason: `antigravity-${mode}-state-unchanged`,
    };
  }
  if (protectUserEntry && existingOrbit && !ownsOrbit) {
    const result = {
      ok: false,
      changed: false,
      configPath,
      managedPath,
      reason: claimsOrbit ? 'managed-marker-entry-mismatch' : 'user-authored-orbit-entry',
      conflict: true,
    };
    const probe = await probeLocalMcpEntry(existingOrbit, { fetchImpl });
    recordLocalMcpAutoConfigResult('antigravity', result, probe);
    return { ...result, probe };
  }

  const nextConfig = { ...configState.value };
  const nextServers = { ...existingServers };
  let nextMarker = null;
  if (mode === 'enabled') {
    const nextOrbit = buildAntigravityMcpServerConfig(endpoint, {
      credential,
      projectSlug,
      selfReferentialReadOnly,
      bridgePath,
    });
    nextServers.orbit = nextOrbit;
    nextConfig.mcpServers = nextServers;
    nextMarker = {
      managedBy: MANAGED_BY,
      name: 'orbit',
      policyMode: mode,
      entryFingerprint: fingerprint(nextOrbit),
      configCreated: marker.configCreated === true || !configState.exists,
    };
  } else {
    delete nextServers.orbit;
    if (Object.keys(nextServers).length > 0) nextConfig.mcpServers = nextServers;
    else delete nextConfig.mcpServers;
    if (mode === 'disabled') {
      nextMarker = {
        managedBy: MANAGED_BY,
        name: 'orbit',
        policyMode: mode,
        configCreated: marker.configCreated === true || !configState.exists,
      };
    }
  }

  const deleteConfig = ['inherit', 'unavailable'].includes(mode)
    && marker.configCreated === true
    && Object.keys(nextConfig).length === 0;
  const nextConfigBytes = deleteConfig ? '' : jsonBody(nextConfig);
  const nextMarkerBytes = nextMarker ? jsonBody(nextMarker) : '';
  const configChanged = deleteConfig
    ? configState.exists
    : (!configState.exists || configState.bytes !== nextConfigBytes);
  const markerChanged = nextMarker
    ? (!markerState.exists || markerState.bytes !== nextMarkerBytes)
    : markerState.exists;

  if (configChanged) {
    if (deleteConfig) await unlinkIfPresent(configPath);
    else await writeJsonAtomic(configPath, nextConfig);
  }
  if (markerChanged) {
    if (nextMarker) await writeJsonAtomic(managedPath, nextMarker);
    else await unlinkIfPresent(managedPath);
  }

  let legacyChanged = false;
  if (mode === 'enabled') legacyChanged = await removeLegacyGeminiMcpServerEntry(legacySettingsPath);
  const changed = configChanged || markerChanged || legacyChanged;
  if (changed && mode === 'enabled') log(`[antigravity] Wrote MCP config to ${configPath}`);
  if (selfReferentialReadOnly && mode === 'enabled') {
    log(`[antigravity-config] ${SELF_REFERENTIAL_ORBIT_MCP_LOG_MESSAGE}`);
  }
  return {
    ok: mode !== 'unavailable',
    changed,
    configPath,
    managedPath,
    reason: mode === 'enabled'
      ? (changed ? 'antigravity-config-written' : 'antigravity-config-unchanged')
      : (changed ? `antigravity-${mode}-state-cleared` : `antigravity-${mode}-state-unchanged`),
  };
}
