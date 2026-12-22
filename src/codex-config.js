import { normalizeOperatorToolProfile, OPERATOR_TOOL_PROFILE_HEADER_NAME } from './mcp-agent-tool-profile.js';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import toml from '@iarna/toml';
import { timeBootstrapPart } from './bootstrap-timings.js';

import { loadVault } from './vault.js';
import {
  buildSelfReferentialOrbitMcpHeaders,
  ORBIT_PROJECT_MCP_HEADER,
} from './orbit-mcp-access.js';
import { protectCredentialBearingProjectPaths, trackedCredentialWarning } from './project-credential-guard.js';
import { CODEX_MCP_MANAGED_PATH, ensureGitExcludeEntry } from './git-exclude.js';
import { resolveOrbitPort } from './orbit-port.js';
import { assertMcpTokenFreshForWrite, inspectMcpTokenForWrite } from './mcp-token-validation.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEFAULT_CODEX_DIR = join(homedir(), '.codex');
const DISABLED_ORBIT_MCP_URL = 'http://127.0.0.1:9/orbit-disabled';

let _codexSyncQueue = Promise.resolve();

function _isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function _sanitizeString(value, label, { required = false, max = 128, pattern = null } = {}) {
  const raw = String(value ?? '').trim();
  if (!raw) {
    if (required) throw new Error(`${label} is required.`);
    return '';
  }
  if (raw.length > max) throw new Error(`${label} is too long.`);
  if (/[\u0000-\u001F\u007F]/.test(raw)) {
    throw new Error(`${label} cannot contain control characters.`);
  }
  if (pattern && !pattern.test(raw)) throw new Error(`${label} is invalid.`);
  return raw;
}

function _sanitizeMcpSlug(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw)) {
    throw new Error('Name must be a lowercase slug using letters, numbers, dashes, or underscores.');
  }
  if (raw === 'orbit' || raw === 'memtrace') {
    throw new Error(`"${raw}" is managed by Orbit and cannot be configured here.`);
  }
  return raw;
}

function _parseVaultPlaceholder(value) {
  const match = String(value || '').match(/^\{vault:([^}]+)\}$/);
  return match ? match[1] : null;
}

function _vaultPlaceholder(vaultKey) {
  const key = _sanitizeString(vaultKey, 'Vault key', { required: true, max: 160, pattern: /^[^{}]+$/ });
  return `{vault:${key}}`;
}

function _resolveVaultSecret(vaultKey) {
  const key = _sanitizeString(vaultKey, 'Stored credential', { required: true, max: 160 });
  const vault = loadVault();
  const keySlug = key.toLowerCase();
  const entry = vault.secrets?.[keySlug] || Object.values(vault.secrets || {}).find((item) => (
    item && !item.disabled && String(item.service || '').toLowerCase() === keySlug
  ));
  const secret = entry && !entry.disabled ? entry.key : null;
  if (!secret) {
    throw new Error(`Stored credential "${key}" was not found in the Vault.`);
  }
  if (/[\u0000-\u001F\u007F]/.test(String(secret))) {
    throw new Error(`Stored credential "${key}" contains control characters and cannot be written to MCP config.`);
  }
  return String(secret);
}

function _normalizeEnv(env) {
  if (env === undefined || env === null || env === '') return {};
  if (!_isPlainObject(env)) throw new Error('Environment variables must be an object.');
  const normalized = {};
  for (const [rawKey, rawValue] of Object.entries(env)) {
    const key = _sanitizeString(rawKey, 'Environment variable name', {
      required: true,
      max: 120,
      pattern: /^[A-Za-z_][A-Za-z0-9_]*$/,
    });
    const vaultKey = _parseVaultPlaceholder(rawValue);
    normalized[key] = vaultKey
      ? _vaultPlaceholder(vaultKey)
      : _sanitizeString(rawValue, 'Environment variable value', { required: false, max: 2000 });
  }
  return normalized;
}

function _normalizeCommand(command) {
  const normalized = _sanitizeString(command, 'Command', {
    required: true,
    max: 120,
    pattern: /^[A-Za-z0-9._-]+$/,
  });
  if (normalized.includes('..') || /[\\/]/.test(normalized)) {
    throw new Error('Command must be a safe base binary name, not a path.');
  }
  return normalized;
}

function _normalizeArgs(args) {
  if (args === undefined || args === null || args === '') return [];
  if (!Array.isArray(args)) throw new Error('Arguments must be a JSON array of strings.');
  return args.map((arg) => _sanitizeString(arg, 'Argument', { required: false, max: 500 }));
}

function _normalizeHttpUrl(url) {
  const parsed = new URL(_sanitizeString(url, 'Server URL', { required: true, max: 2000 }));
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Server URL must use http or https.');
  }
  return parsed.href;
}

async function _readTomlObject(filePath) {
  if (!existsSync(filePath)) return {};
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw new Error(`Codex config.toml is not readable: ${err.message}`);
  }
  try {
    const parsed = raw.trim() ? toml.parse(raw) : {};
    if (!_isPlainObject(parsed)) {
      throw new Error('Codex config.toml must parse to an object.');
    }
    return parsed;
  } catch (err) {
    if (err?.message === 'Codex config.toml must parse to an object.') throw err;
    throw new Error('Codex config.toml contains invalid TOML; repair the document before retrying.');
  }
}

function _readManagedNames(filePath) {
  if (!existsSync(filePath)) return new Set();
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!_isPlainObject(raw) || !Array.isArray(raw.managedNames)) return new Set();
    return new Set(raw.managedNames.map((name) => {
      const lower = String(name || '').trim().toLowerCase();
      if (lower === 'orbit') return lower;
      try { return _sanitizeMcpSlug(name); } catch { return null; }
    }).filter(Boolean));
  } catch {
    return new Set();
  }
}

function _readManagedState(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return _isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function _canonicalize(value) {
  if (Array.isArray(value)) return value.map(_canonicalize);
  if (!_isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, _canonicalize(value[key])]),
  );
}

function _fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(_canonicalize(value))).digest('hex');
}

function _semanticallyEqual(left, right) {
  return isDeepStrictEqual(_canonicalize(left), _canonicalize(right));
}

function _managedStateClaimsOrbit(state) {
  return Array.isArray(state?.managedNames) && state.managedNames.includes('orbit');
}

function _looksLikeLegacyManagedOrbitEntry(entry) {
  return _isPlainObject(entry)
    && String(entry.url || '').includes('/mcp-v2')
    && String(entry.headers?.Authorization || '').startsWith('Bearer ');
}

function _managedStateOwnsEntry(state, entry) {
  if (!_managedStateClaimsOrbit(state) || !entry) return false;
  if (state.entryFingerprint) return state.entryFingerprint === _fingerprint(entry);
  return _looksLikeLegacyManagedOrbitEntry(entry);
}

async function _unlinkIfPresent(filePath) {
  try {
    await unlink(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function _writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `${basename(filePath)}.orbit-${process.pid}-${Date.now()}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(tmpPath, filePath);
  } catch (err) {
    try { await unlink(tmpPath); } catch { /* cleanup best effort */ }
    throw err;
  }
}

async function _writeTomlAtomic(filePath, data) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `${basename(filePath)}.orbit-${process.pid}-${Date.now()}.tmp`);
  const tomlText = `${toml.stringify(data)}\n`;
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmpPath, tomlText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(tmpPath, filePath);
  } catch (err) {
    try { await unlink(tmpPath); } catch { /* cleanup best effort */ }
    throw err;
  }
}

export function buildOrbitCodexEntry({ selfReferentialReadOnly = false, credential = null,
  orbitPort = resolveOrbitPort(), projectSlug = '', endpoint = '', remote = false, transport = 'http',
  queueRowId = null, operatorCredential = null, toolProfile = null,
} = {}) {
  const url = new URL(endpoint || `http://127.0.0.1:${orbitPort}/mcp-v2`);
  const isRemote = remote || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Invalid Orbit MCP endpoint');
  if (!isRemote) url.hostname = '127.0.0.1';
  if (operatorCredential) {
    if (isRemote || projectSlug || selfReferentialReadOnly || queueRowId) throw new Error('Operator credentials cannot be attached to project-agent entries');
    if (!/^tok_[A-Za-z0-9_-]{16,}$/.test(operatorCredential)) throw new Error('Local Orbit operator access requires a tok_ credential');
    assertMcpTokenFreshForWrite(operatorCredential);
  }
  if (isRemote) {
    if (!credential) throw new Error('Remote Codex MCP requires a minted project token');
    assertMcpTokenFreshForWrite(credential);
  }
  const http_headers = {
    ...(projectSlug ? { [ORBIT_PROJECT_MCP_HEADER]: projectSlug } : {}),
    ...(selfReferentialReadOnly ? buildSelfReferentialOrbitMcpHeaders() : {}),
    ...(isRemote ? { Authorization: `Bearer ${credential}` } : {}),
    ...(operatorCredential ? { Authorization: `Bearer ${operatorCredential}` } : {}),
    // #8634 - the operator's tool profile for this client; absent means "follow
    // the global default". Only an operator entry carries it.
    ...(operatorCredential && normalizeOperatorToolProfile(toolProfile)
      ? { [OPERATOR_TOOL_PROFILE_HEADER_NAME]: normalizeOperatorToolProfile(toolProfile) } : {}),
    ...(String(queueRowId || '').trim() ? { 'X-Orbit-Queue-Row-Id': String(queueRowId).trim() } : {}),
  };
  if (transport === 'stdio') {
    if (isRemote) throw new Error('The Codex stdio bridge requires local Orbit');
    return { command: 'node', args: [join(__dirname, 'codex-mcp-bridge.cjs').replace(/app\.asar([\\/])/, 'app.asar.unpacked$1')],
      env: { ORBIT_PORT: String(url.port), ORBIT_PROJECT: projectSlug,
        ORBIT_MCP_READ_ONLY: selfReferentialReadOnly ? '1' : '0',
        ...(operatorCredential ? {
          ORBIT_MCP_PATH: '/mcp-v2',
          ORBIT_MCP_BEARER_TOKEN: String(operatorCredential),
        } : {}),
        ...(String(queueRowId || '').trim() ? { ORBIT_QUEUE_ROW_ID: String(queueRowId).trim() } : {}) }, startup_timeout_sec: 30 };
  }
  return { url: url.href, http_headers, startup_timeout_sec: 30, trust: 'full' };
}

// Queued scope belongs to this process's -c override, never a shared CODEX_HOME.
// Keep the existing connection proof without writing config or managed sidecars.
export async function prepareCodexRunMcpConfig({ deferConnectionCheck = false, enabled = true,
  codexDir = process.env.CODEX_HOME || DEFAULT_CODEX_DIR, ...options } = {}) {
  if (!options.projectSlug || !/^[1-9]\d*$/.test(String(options.queueRowId || ''))) throw new Error('Queued Codex MCP requires a project and queue row');
  // Codex accepts MCP trust in config.toml but rejects it in a CLI override.
  const { trust: _trust, ...runEntry } = buildOrbitCodexEntry(options);
  const entry = { ...runEntry, ...(enabled ? {} : { enabled: false }) };
  // Codex deep-merges table overrides. A distinct run entry avoids inheriting
  // operator headers, OAuth or a different transport from the desktop table.
  const serverName = `orbit_run_q${options.queueRowId}`;
  const existing = (await _readTomlObject(join(codexDir, 'config.toml'))).mcp_servers?.orbit;
  // A disabled table still needs a valid transport, including when exec ignores
  // the user config. Do not mix an HTTP url into a loaded stdio table.
  const disabledOperator = existing?.command
    ? { command: existing.command, enabled: false }
    : { url: DISABLED_ORBIT_MCP_URL, enabled: false };
  const overrideArgs = ['-c', `mcp_servers.orbit=${toml.stringify.value(disabledOperator)}`,
    '-c', `mcp_servers.${serverName}=${toml.stringify.value(entry)}`];
  const configPath = null;
  if (deferConnectionCheck) return { entry, serverName, overrideArgs, configPath, connectionCheck: { entry, projectSlug: options.projectSlug, configPath } };
  const { checkCodexMcpConnection } = await import('./codex-mcp-health.js');
  const connection = await checkCodexMcpConnection({ entry, projectSlug: options.projectSlug, configPath });
  return { entry, serverName, overrideArgs, configPath, connection };
}

/**
 * Project policy writer. Local scope travels in Codex's http_headers table;
 * remote scope is backed by a hashed token issued by Orbit.
 */
export async function writeProjectOrbitCodexConfig(options = {}) {
  try {
    const result = await writeProjectOrbitCodexConfigImpl(options);
    if (!result.ok && !options.deferConnectionCheck) {
      const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
      await recordCodexMcpOutcome({ ok: false, reason: 'Project configuration conflict', projectSlug: options.projectSlug, configPath: result.configPath });
    }
    return result;
  } catch (error) {
    if (!options.deferConnectionCheck) {
      const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
      await recordCodexMcpOutcome({ ok: false, reason: 'Project configuration could not be written', projectSlug: options.projectSlug, configPath: join(options.projectRoot, '.codex/config.toml') });
    }
    throw error;
  }
}

async function writeProjectOrbitCodexConfigImpl({
  projectRoot,
  mode,
  endpoint = '',
  credential = '',
  projectSlug = '',
  protectUserEntry = true,
  deferConnectionCheck = false,
  timings = null,
} = {}) {
  if (!['enabled', 'disabled', 'inherit', 'unavailable'].includes(mode)) {
    throw new TypeError(`Unsupported Codex Orbit MCP mode: ${mode}`);
  }

  const codexDir = join(projectRoot, '.codex');
  const configPath = join(codexDir, 'config.toml');
  const managedPath = join(codexDir, 'orbit-mcp-managed.json');
  ensureGitExcludeEntry(projectRoot, CODEX_MCP_MANAGED_PATH);
  const credentialSafety = await protectCredentialBearingProjectPaths(projectRoot);
  if (credentialSafety.trackedPaths.length > 0) {
    return { ok: false, changed: credentialSafety.addedRules.length > 0, configPath, managedPath,
      reason: trackedCredentialWarning(credentialSafety.trackedPaths), conflict: true };
  }
  const configExists = existsSync(configPath);
  const existingConfig = await timeBootstrapPart(timings, '_readTomlObject', () => _readTomlObject(configPath));
  if (existingConfig.mcp_servers !== undefined && !_isPlainObject(existingConfig.mcp_servers)) {
    throw new Error('Codex config.toml mcp_servers must be a table.');
  }

  const marker = _readManagedState(managedPath);
  const managedNames = Array.isArray(marker?.managedNames) ? marker.managedNames : [];
  const otherManagedNames = managedNames.filter((name) => name !== 'orbit');
  const existingServers = _isPlainObject(existingConfig.mcp_servers)
    ? existingConfig.mcp_servers
    : {};
  const existingOrbit = existingServers.orbit;
  const claimsOrbit = _managedStateClaimsOrbit(marker);
  const ownsOrbit = _managedStateOwnsEntry(marker, existingOrbit);
  const legacyOrbit = /\/mcp-v2$/.test(existingOrbit?.url || '');
  const collision = !!existingOrbit && !ownsOrbit && !legacyOrbit;

  if (mode === 'inherit' && !claimsOrbit) {
    return {
      ok: true,
      changed: false,
      configPath,
      managedPath,
      reason: 'fresh-inherit-no-managed-state',
      conflict: false,
    };
  }
  if (protectUserEntry && collision) {
    return {
      ok: false,
      changed: false,
      configPath,
      managedPath,
      reason: claimsOrbit ? 'managed-marker-entry-mismatch' : 'user-authored-orbit-entry',
      conflict: true,
    };
  }

  const nextConfig = { ...existingConfig };
  const nextServers = { ...existingServers };
  let nextMarker = null;
  let deleteConfig = false;

  if (mode === 'inherit') {
    delete nextServers.orbit;
    if (Object.keys(nextServers).length > 0) nextConfig.mcp_servers = nextServers;
    else delete nextConfig.mcp_servers;
    deleteConfig = marker?.configCreated === true && Object.keys(nextConfig).length === 0;

    if (otherManagedNames.length > 0) {
      nextMarker = { ...marker, managedNames: [...otherManagedNames].sort() };
      delete nextMarker.managedBy;
      delete nextMarker.policyMode;
      delete nextMarker.entryFingerprint;
      delete nextMarker.configCreated;
    }
  } else {
    const wantsEnabled = mode === 'enabled';
    const url = String(endpoint || '').trim();
    const token = String(credential || '').trim();
    const slug = String(projectSlug || '').trim();
    if (wantsEnabled && (!url || !slug)) {
      throw new Error('Codex Orbit MCP enabled mode requires endpoint and project slug.');
    }

    let remoteCredential = token;
    if (wantsEnabled && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
      const { ensureCodexRemoteToken } = await import('./codex-mcp-health.js');
      remoteCredential = await timeBootstrapPart(timings, 'ensureCodexRemoteToken', () => ensureCodexRemoteToken({ projectSlug: slug, nodeName: 'project', existingEntry: existingOrbit, readonly: slug === 'orbit', timings }));
    }
    const nextOrbit = wantsEnabled
      ? buildOrbitCodexEntry({ endpoint: url, credential: remoteCredential, projectSlug: slug, selfReferentialReadOnly: slug === 'orbit' })
      : {
        // A same-name disabled project entry is the provider-local tombstone.
        // Stage 2 (or a dedicated probe) must verify effective CLI isolation;
        // this stage intentionally proves only serialization and ownership.
        url: DISABLED_ORBIT_MCP_URL,
        enabled: false,
      };
    nextServers.orbit = nextOrbit;
    nextConfig.mcp_servers = nextServers;
    nextMarker = {
      version: 1,
      managedBy: 'orbit',
      managedNames: [...new Set([...otherManagedNames, 'orbit'])].sort(),
      policyMode: mode,
      entryFingerprint: _fingerprint(nextOrbit),
      configCreated: marker?.configCreated ?? !configExists,
    };
  }

  let changed = false;
  if (deleteConfig) {
    changed = (await _unlinkIfPresent(configPath)) || changed;
  } else if (!_semanticallyEqual(existingConfig, nextConfig)) {
    await timeBootstrapPart(timings, '_writeTomlAtomic', () => _writeTomlAtomic(configPath, nextConfig));
    changed = true;
  }

  if (mode === 'inherit' && !nextMarker) {
    changed = (await _unlinkIfPresent(managedPath)) || changed;
  } else if (!isDeepStrictEqual(marker, nextMarker)) {
    await timeBootstrapPart(timings, '_writeJsonAtomic', () => _writeJsonAtomic(managedPath, nextMarker));
    changed = true;
  }

  if (mode === 'enabled' && !deferConnectionCheck) {
    const { checkCodexMcpConnection } = await import('./codex-mcp-health.js');
    await checkCodexMcpConnection({ entry: nextServers.orbit, projectSlug, configPath });
  }

  return {
    ok: true,
    changed,
    configPath,
    managedPath,
    reason: changed ? `${mode}-state-updated` : `${mode}-state-current`,
    conflict: false,
    ...(mode === 'enabled' && deferConnectionCheck ? { connectionCheck: { entry: nextServers.orbit, projectSlug, configPath } } : {}),
  };
}

function _normalizeOrbitMcpServer(server) {
  if (!_isPlainObject(server)) throw new Error('MCP server entry must be an object.');
  const name = _sanitizeMcpSlug(server.name);
  const type = String(server.type || 'http').trim().toLowerCase();
  if (!['http', 'stdio'].includes(type)) {
    throw new Error('Server type is invalid.');
  }

  if (type === 'stdio') {
    const entry = {
      command: _normalizeCommand(server.command),
      args: _normalizeArgs(server.args),
    };
    const env = _normalizeEnv(server.env);
    if (Object.keys(env).length > 0) entry.env = env;
    return { name, entry };
  }

  const entry = { url: _normalizeHttpUrl(server.url) };
  const authType = String(server.authType || 'none').trim().toLowerCase();
  if (!['none', 'bearer', 'header'].includes(authType)) {
    throw new Error('Authentication method is invalid.');
  }
  if (authType !== 'none') {
    const vaultKey = _sanitizeString(server.vaultKey, 'Stored credential', { required: true, max: 160 });
    const secret = _resolveVaultSecret(vaultKey);
    if (authType === 'bearer') {
      entry.headers = { Authorization: `Bearer ${secret}` };
    } else {
      const headerName = _sanitizeString(server.headerName, 'Header name', {
        required: true,
        max: 80,
        pattern: /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/,
      });
      entry.headers = { [headerName]: secret };
    }
  }
  return { name, entry };
}

function _normalizeOrbitMcpServers(servers) {
  const out = {};
  const names = new Set(['orbit']);
  for (const server of Array.isArray(servers) ? servers : []) {
    if (server.enabled === false) continue;
    const { name, entry } = _normalizeOrbitMcpServer(server);
    out[name] = entry;
    names.add(name);
  }
  return { servers: out, managedNames: names };
}

export async function syncCodexMcpConfig({
  mcpServers = [],
  codexDir = process.env.CODEX_HOME || DEFAULT_CODEX_DIR,
  selfReferentialReadOnly = false,
  credential = null,
  orbitPort = resolveOrbitPort(),
  projectSlug = '', endpoint = '', remote = false, transport = 'http', nodeName = 'remote',
  queueRowId = null, toolProfile = null,
  tokenConfig = null, persistTokenConfig = null, preserveManagedServers = false,
  deferConnectionCheck = false,
  timings = null,
} = {}) {
  const configPath = join(codexDir, 'config.toml');
  const managedPath = join(codexDir, 'orbit-mcp-managed.json');
  const sharedHome = [DEFAULT_CODEX_DIR, process.env.CODEX_HOME].filter(Boolean).some(home => resolve(home) === resolve(codexDir));
  if (queueRowId || (sharedHome && (projectSlug || selfReferentialReadOnly))) {
    throw new Error('Run-scoped Orbit MCP must use a launch override, not shared Codex configuration');
  }
  ensureGitExcludeEntry(dirname(codexDir), CODEX_MCP_MANAGED_PATH);
  const syncOp = _codexSyncQueue.then(async () => {
    const existingConfig = await timeBootstrapPart(timings, '_readTomlObject', () => _readTomlObject(configPath));
    if (existingConfig.mcp_servers !== undefined && !_isPlainObject(existingConfig.mcp_servers)) {
      throw new Error('Codex config.toml mcp_servers must be a table.');
    }
    const existingMcpServers = _isPlainObject(existingConfig.mcp_servers) ? { ...existingConfig.mcp_servers } : {};
    const managedNames = _readManagedNames(managedPath);
    const managedState = _readManagedState(managedPath);
    const targetUrl = new URL(endpoint || `http://127.0.0.1:${orbitPort}/mcp-v2`);
    const isRemote = remote || !['127.0.0.1', 'localhost', '[::1]'].includes(targetUrl.hostname);
    if (isRemote) {
      const { ensureCodexRemoteToken } = await import('./codex-mcp-health.js');
      credential = await timeBootstrapPart(timings, 'ensureCodexRemoteToken', () => ensureCodexRemoteToken({ config: tokenConfig, persist: persistTokenConfig,
        projectSlug, nodeName, existingEntry: existingMcpServers.orbit, readonly: selfReferentialReadOnly, timings }));
    }
    let operatorCredential = null;
    if (!isRemote && !projectSlug && !selfReferentialReadOnly) {
      // Reuse the persisted operator bearer when it is still valid. The
      // established local credential owner mints/refreshes only when needed.
      const previous = existingMcpServers.orbit;
      const existingBearer = String(previous?.http_headers?.Authorization || previous?.headers?.Authorization || '').replace(/^Bearer\s+/i, '')
        || previous?.env?.ORBIT_MCP_BEARER_TOKEN;
      if (!credential && existingBearer) {
        const { loadConfig } = await import('./config.js');
        const { validateHashedToken } = await import('./auth-token-store.js');
        const verified = await timeBootstrapPart(timings, 'loadConfigAndValidateHashedToken', () => validateHashedToken(loadConfig(), existingBearer));
        if (verified.ok && inspectMcpTokenForWrite(existingBearer, { expiresAt: verified.entry.expiresAt }).ok
          && ['local-mcp', 'full'].includes(verified.entry.scope)) credential = existingBearer;
      }
      const { resolveLocalMcpCredential } = await import('./local-mcp-auto-config.js');
      operatorCredential = credential || await timeBootstrapPart(timings, 'resolveLocalMcpCredential', () => resolveLocalMcpCredential());
      if (!operatorCredential) throw new Error('Local Orbit operator credential unavailable');
    }
    const nextOrbit = buildOrbitCodexEntry({ selfReferentialReadOnly, credential, operatorCredential, orbitPort, projectSlug, endpoint, remote, transport, queueRowId, toolProfile });
    const { servers: orbitServers, managedNames: nextManagedNames } = _normalizeOrbitMcpServers(mcpServers);

    for (const name of managedNames) {
      if (preserveManagedServers) nextManagedNames.add(name);
      else if (!nextManagedNames.has(name)) delete existingMcpServers[name];
    }

    existingMcpServers.orbit = nextOrbit;
    for (const [name, entry] of Object.entries(orbitServers)) {
      existingMcpServers[name] = entry;
    }

    const nextConfig = { ...existingConfig, mcp_servers: existingMcpServers };
    const sortedManagedNames = [...nextManagedNames].sort();
    const configChanged = !_semanticallyEqual(existingConfig, nextConfig);
    const managedNamesChanged = !isDeepStrictEqual(
      [...managedNames].sort(),
      sortedManagedNames,
    );
    const localFingerprint = !isRemote && !projectSlug && !selfReferentialReadOnly ? _fingerprint(nextOrbit) : null;
    const localFingerprintChanged = localFingerprint && managedState?.localOrbitEntryFingerprint !== localFingerprint;
    if (configChanged) await timeBootstrapPart(timings, '_writeTomlAtomic', () => _writeTomlAtomic(configPath, nextConfig));
    if (managedNamesChanged || localFingerprintChanged) {
      await timeBootstrapPart(timings, '_writeJsonAtomic', () => _writeJsonAtomic(managedPath, {
        ...(managedState || {}),
        managedNames: sortedManagedNames,
        ...(localFingerprint ? { localOrbitEntryFingerprint: localFingerprint } : {}),
        updatedAt: new Date().toISOString(),
      }));
    }
    return {
      configPath,
      managedPath,
      managedNames: sortedManagedNames,
      changed: configChanged || managedNamesChanged || Boolean(localFingerprintChanged),
      entry: nextOrbit,
    };
  });

  _codexSyncQueue = syncOp.catch(() => {}); // Outcome is persisted below, not log-only.
  try {
    const result = await syncOp;
    if (deferConnectionCheck) return { ...result, connectionCheck: { entry: result.entry, projectSlug, configPath } };
    const { checkCodexMcpConnection } = await import('./codex-mcp-health.js');
    result.connection = await checkCodexMcpConnection({ entry: result.entry, projectSlug, configPath });
    return result;
  } catch (error) {
    if (!deferConnectionCheck) {
      const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
      await recordCodexMcpOutcome({ ok: false, reason: 'Configuration could not be written', projectSlug, configPath });
    }
    throw error;
  }
}

export { syncCodexMcpConfig as syncCodexConfig };
