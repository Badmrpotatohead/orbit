import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile, chmod } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import toml from '@iarna/toml';

import {
  issueLocalMcpToken,
  LOCAL_MCP_TOKEN_SCOPE,
} from './auth-token-store.js';
import { loadConfig as loadOrbitConfig, saveConfig as saveOrbitConfig } from './config.js';
import { resolveProjectOrbitMcpEndpoint } from './orbit-session-bootstrap.js';
import { buildOrbitCodexEntry, syncCodexMcpConfig } from './codex-config.js';
import {
  normalizeOperatorToolProfile,
  OPERATOR_TOOL_PROFILE_HEADER_NAME,
} from './mcp-agent-tool-profile.js';
import { resolveClaudeCli } from './agent-detection.js';
import { DEFAULT_ORBIT_PORT, resolveOrbitPort } from './orbit-port.js';
import {
  assertMcpTokenFreshForWrite,
  inspectMcpTokenForWrite,
  MCP_TOKEN_NEAR_EXPIRY_SKEW_MS,
} from './mcp-token-validation.js';

export { LOCAL_MCP_TOKEN_SCOPE };
export const LOCAL_MCP_MANAGED_BY = 'orbit-local-mcp';
export const CLAUDE_LOCAL_MCP_SERVER_NAME = 'claude_ai_orbit';
export const CODEX_LOCAL_MCP_SERVER_NAME = 'orbit';
export const GEMINI_LOCAL_MCP_SERVER_NAME = 'orbit';
export const BROKEN_ORBIT_AUTO_MCP_URL = `http://localhost:${DEFAULT_ORBIT_PORT}/mcp-v2`;
export const CLAUDE_LOCAL_MCP_MANAGED_FILENAME = 'orbit-local-mcp-managed.json';
export const CODEX_LOCAL_MCP_MANAGED_FILENAME = 'orbit-mcp-managed.json';
export const GEMINI_LOCAL_MCP_MANAGED_FILENAME = 'orbit-local-mcp-managed.json';
export { MCP_TOKEN_NEAR_EXPIRY_SKEW_MS };

const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const TOK_SHAPE = /^tok_[A-Za-z0-9_-]{16,}$/;

const LOCAL_MCP_CLIENTS = Object.freeze({
  claude: {
    label: 'Claude Code',
    configHint: '~/.claude.json',
    entryName: CLAUDE_LOCAL_MCP_SERVER_NAME,
  },
  codex: {
    label: 'Codex CLI',
    configHint: '~/.codex/config.toml',
    entryName: CODEX_LOCAL_MCP_SERVER_NAME,
  },
  gemini: {
    label: 'Gemini / Antigravity CLI',
    configHint: '~/.gemini/antigravity-cli/mcp_config.json',
    entryName: GEMINI_LOCAL_MCP_SERVER_NAME,
  },
  antigravity: {
    label: 'Antigravity CLI',
    configHint: '~/.gemini/antigravity-cli/mcp_config.json',
    entryName: GEMINI_LOCAL_MCP_SERVER_NAME,
  },
});

let _localMcpAutoConfigStatus = { clients: {}, alerts: [] };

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

export function isJwtShapedToken(token) {
  return JWT_SHAPE.test(String(token || '').trim());
}

export function isValidOrbitMcpToken(token) {
  return TOK_SHAPE.test(String(token || '').trim());
}

function extractBearer(authorization) {
  return String(authorization || '').replace(/^Bearer\s+/i, '').trim();
}

function safeProbeResult(probe) {
  if (!probe || typeof probe !== 'object') {
    return { status: 0, ok: false, skipped: true, reason: 'not-run' };
  }
  return {
    status: Number(probe.status) || 0,
    ok: probe.ok === true,
    ...(probe.skipped ? { skipped: true } : {}),
    ...(probe.reason ? { reason: String(probe.reason) } : {}),
  };
}

function localMcpClientStatus(cli, result, probe) {
  const metadata = LOCAL_MCP_CLIENTS[cli] || {
    label: cli,
    configHint: 'the CLI MCP configuration',
    entryName: 'orbit',
  };
  const probeResult = safeProbeResult(probe);
  const probed = !!result?.conflict && !probeResult.skipped && probeResult.status > 0;
  const state = result?.conflict
    ? (probed ? (probeResult.ok ? 'working' : 'rejected') : 'unverified')
    : (result?.ok === false ? 'error' : 'managed');
  return {
    cli,
    label: metadata.label,
    config_hint: metadata.configHint,
    entry_name: metadata.entryName,
    state,
    conflict: result?.conflict === true,
    conflict_reason: result?.conflict ? String(result.reason || 'configuration-conflict') : null,
    probe: probeResult,
  };
}

function cloneLocalMcpStatus(status) {
  return {
    clients: Object.fromEntries(Object.entries(status?.clients || {}).map(([cli, value]) => [cli, {
      ...value,
      probe: value?.probe ? { ...value.probe } : value?.probe,
    }])),
    alerts: Array.isArray(status?.alerts) ? status.alerts.map((alert) => ({
      ...alert,
      probe: alert?.probe ? { ...alert.probe } : alert?.probe,
    })) : [],
  };
}

function rebuildLocalMcpAlerts() {
  _localMcpAutoConfigStatus.alerts = Object.values(_localMcpAutoConfigStatus.clients)
    .filter((client) => client?.state === 'rejected' && client?.probe?.ok !== true)
    .map((client) => ({ ...client, probe: client.probe ? { ...client.probe } : client.probe }));
}

export function getLocalMcpAutoConfigStatus() {
  return cloneLocalMcpStatus(_localMcpAutoConfigStatus);
}

export function recordLocalMcpAutoConfigResult(cli, result, probe = null) {
  _localMcpAutoConfigStatus.clients[cli] = localMcpClientStatus(cli, result, probe);
  rebuildLocalMcpAlerts();
  return getLocalMcpAutoConfigStatus();
}

// #8634 - the tool profile rides as a header so the endpoint URL stays the one
// every writer, probe and ownership check already knows. No profile, no header:
// an entry written without a choice is byte-identical to what it was before.
function localMcpHeaders(credential, toolProfile = null) {
  const profile = normalizeOperatorToolProfile(toolProfile);
  return {
    Authorization: `Bearer ${String(credential || '').trim()}`,
    ...(profile ? { [OPERATOR_TOOL_PROFILE_HEADER_NAME]: profile } : {}),
  };
}

// #8642 - Claude Code reads user-scope MCP servers from ~/.claude.json and only
// knows the transports "stdio", "sse" and "http". The entry this used to write
// to ~/.claude/settings.json with type "url" was ignored (`claude mcp list`
// reported "No MCP servers configured"). This is the shape
// `claude mcp add --transport http --scope user` produces.
export function buildClaudeLocalMcpEntry({ endpoint, credential, toolProfile = null }) {
  return {
    type: 'http',
    url: String(endpoint || '').trim(),
    headers: localMcpHeaders(credential, toolProfile),
  };
}

export function buildCodexLocalMcpEntry({ orbitPort = resolveOrbitPort(), credential, toolProfile = null } = {}) {
  return buildOrbitCodexEntry({ orbitPort, operatorCredential: credential, toolProfile });
}

export function buildGeminiLocalMcpEntry({ endpoint, credential, toolProfile = null }) {
  return {
    url: String(endpoint || '').trim(),
    headers: localMcpHeaders(credential, toolProfile),
  };
}

// The profile each client was last given, kept in settings so a later
// sign-in refresh rewrites the same choice instead of dropping it.
export const CLIENT_TOOL_PROFILES_SETTING = 'mcpClientToolProfiles';

function clientToolProfile(config, cli) {
  return normalizeOperatorToolProfile(config?.settings?.[CLIENT_TOOL_PROFILES_SETTING]?.[cli]);
}

function isBrokenOrbitAutoEntry(entry, { requireTypeUrl = false } = {}) {
  if (!isPlainObject(entry)) return false;
  // Orbit wrote type "url" before #8642 and "http" after; both are its own.
  if (requireTypeUrl && entry.type !== 'url' && entry.type !== 'http') return false;
  if (String(entry.url || '') !== BROKEN_ORBIT_AUTO_MCP_URL) return false;
  if (!isPlainObject(entry.headers)) return false;
  const keys = Object.keys(entry.headers);
  if (keys.length !== 1 || keys[0] !== 'Authorization') return false;
  return isJwtShapedToken(extractBearer(entry.headers.Authorization));
}

function markerClaimsServer(marker, serverName) {
  return marker?.managedBy === LOCAL_MCP_MANAGED_BY
    && Array.isArray(marker?.names)
    && marker.names.includes(serverName);
}

function markerOwnsEntry(marker, entry, serverName) {
  if (!markerClaimsServer(marker, serverName) || !entry) return false;
  if (marker.entryFingerprint) return marker.entryFingerprint === fingerprint(entry);
  return false;
}

function markerOwnsCodexLocalEntry(marker, entry) {
  if (!entry || !marker?.managedNames?.includes(CODEX_LOCAL_MCP_SERVER_NAME)) return false;
  if (marker.localOrbitEntryFingerprint) return marker.localOrbitEntryFingerprint === fingerprint(entry);
  // Before fingerprints, the shared marker listed managed names only. Accept
  // that legacy entry only when it is exactly the established local generator
  // shape. Custom endpoints, headers, project hints or extra fields stay owned
  // by the user. Issuance still validates the bearer against the node store.
  try {
    const url = new URL(entry.url);
    if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.pathname !== '/mcp-v2') return false;
    const credential = extractBearer(entry.http_headers?.Authorization);
    return isDeepStrictEqual(entry, buildOrbitCodexEntry({ endpoint: entry.url, operatorCredential: credential }));
  } catch {
    return false;
  }
}

function canReplaceManagedEntry(marker, entry, serverName, { requireTypeUrl = false } = {}) {
  if (!entry) return true;
  if (markerOwnsEntry(marker, entry, serverName)) return true;
  if (!markerClaimsServer(marker, serverName) && isBrokenOrbitAutoEntry(entry, { requireTypeUrl })) {
    return true;
  }
  return false;
}

async function readJsonObject(filePath, label) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const value = raw.trim() ? JSON.parse(raw) : {};
    if (!isPlainObject(value)) throw new Error(`${label} must contain a JSON object.`);
    return { exists: true, raw, value };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, raw: '', value: {} };
    if (error instanceof SyntaxError) {
      throw new Error(`${label} contains invalid JSON: ${error.message}`);
    }
    throw error;
  }
}

async function readManagedState(filePath) {
  try {
    const state = await readJsonObject(filePath, 'Orbit local MCP managed-state file');
    return state.exists ? state.value : null;
  } catch {
    // A corrupt marker is not proof of ownership. Fail safe.
    return null;
  }
}

async function writeTextAtomic(filePath, body) {
  const dir = dirname(filePath);
  const tmpPath = join(dir, `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await mkdir(dir, { recursive: true });
  try {
    await writeFile(tmpPath, body, { encoding: 'utf8', flag: 'wx' });
    await rename(tmpPath, filePath);
  } catch (error) {
    try { await unlink(tmpPath); } catch { /* cleanup best effort */ }
    throw error;
  }
  try { await chmod(filePath, 0o600); } catch { /* Windows / non-posix best effort */ }
}

async function writeJsonAtomic(filePath, value) {
  await writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function writerResult({
  ok,
  changed,
  configPath,
  managedPath,
  reason,
  conflict = false,
} = {}) {
  return { ok, changed, configPath, managedPath, reason, conflict };
}

const execFileAsync = promisify(execFile);

// The CLI is the one writer that knows how to share ~/.claude.json with running
// Claude Code sessions, so it is preferred. On Windows an extensionless or .cmd
// shim cannot be exec'd directly; there the direct file write is used instead.
export async function runClaudeMcpCli(args, { cliPath = resolveClaudeCli(), timeoutMs = 20000 } = {}) {
  if (!cliPath) throw new Error('claude CLI not found');
  if (process.platform === 'win32' && !/\.exe$/i.test(cliPath)) throw new Error('claude CLI is not directly executable');
  return execFileAsync(cliPath, args, { timeout: timeoutMs, windowsHide: true });
}

async function writeClaudeEntryViaCli(runClaudeCli, configPath, nextOrbit) {
  try {
    await runClaudeCli(['mcp', 'remove', '--scope', 'user', CLAUDE_LOCAL_MCP_SERVER_NAME]);
  } catch { /* not present yet */ }
  const headerArgs = Object.entries(nextOrbit.headers).flatMap(([key, value]) => ['--header', `${key}: ${value}`]);
  await runClaudeCli(['mcp', 'add', '--transport', 'http', '--scope', 'user', ...headerArgs, '--', CLAUDE_LOCAL_MCP_SERVER_NAME, nextOrbit.url]);
  const after = await readJsonObject(configPath, 'Claude config');
  return isDeepStrictEqual(after.value.mcpServers?.[CLAUDE_LOCAL_MCP_SERVER_NAME], nextOrbit);
}

// Remove the pre-#8642 entry from ~/.claude/settings.json, and only that entry:
// it must be one Orbit wrote (marker fingerprint, or the known broken auto-entry).
async function removeLegacyClaudeSettingsEntry(legacyPath, marker) {
  if (!legacyPath) return false;
  let state;
  try { state = await readJsonObject(legacyPath, 'Claude settings.json'); } catch { return false; }
  const servers = state.value.mcpServers;
  const entry = isPlainObject(servers) ? servers[CLAUDE_LOCAL_MCP_SERVER_NAME] : undefined;
  if (!entry) return false;
  const owned = markerOwnsEntry(marker, entry, CLAUDE_LOCAL_MCP_SERVER_NAME)
    || (!markerClaimsServer(marker, CLAUDE_LOCAL_MCP_SERVER_NAME) && isBrokenOrbitAutoEntry(entry, { requireTypeUrl: true }));
  if (!owned) return false;
  const { [CLAUDE_LOCAL_MCP_SERVER_NAME]: _removed, ...rest } = servers;
  await writeJsonAtomic(legacyPath, { ...state.value, mcpServers: rest });
  return true;
}

export async function writeClaudeLocalMcpConfig({
  settingsPath,
  managedPath,
  endpoint,
  credential,
  protectUserEntry = true,
  toolProfile = null,
  legacySettingsPath = null,
  runClaudeCli = null,
} = {}) {
  const url = String(endpoint || '').trim();
  const token = String(credential || '').trim();
  if (!url || !isValidOrbitMcpToken(token)) {
    throw new Error('Claude local MCP write requires an endpoint and a tok_ credential.');
  }
  assertMcpTokenFreshForWrite(token);

  // settingsPath is the file Claude Code reads user-scope servers from (~/.claude.json).
  const configState = await readJsonObject(settingsPath, 'Claude config');
  const marker = await readManagedState(managedPath);
  if (configState.value.mcpServers !== undefined && !isPlainObject(configState.value.mcpServers)) {
    throw new Error('Claude config mcpServers must be a JSON object.');
  }

  const existingServers = isPlainObject(configState.value.mcpServers)
    ? configState.value.mcpServers
    : {};
  const existingOrbit = existingServers[CLAUDE_LOCAL_MCP_SERVER_NAME];
  if (protectUserEntry && !canReplaceManagedEntry(marker, existingOrbit, CLAUDE_LOCAL_MCP_SERVER_NAME, {
    requireTypeUrl: true,
  })) {
    return writerResult({
      ok: false,
      changed: false,
      configPath: settingsPath,
      managedPath,
      reason: markerClaimsServer(marker, CLAUDE_LOCAL_MCP_SERVER_NAME)
        ? 'managed-marker-entry-mismatch'
        : 'user-authored-orbit-entry',
      conflict: true,
    });
  }

  const nextOrbit = buildClaudeLocalMcpEntry({ endpoint: url, credential: token, toolProfile });
  const current = existingOrbit && isDeepStrictEqual(existingOrbit, nextOrbit)
    && markerOwnsEntry(marker, existingOrbit, CLAUDE_LOCAL_MCP_SERVER_NAME);
  if (current) {
    const migratedLegacy = await removeLegacyClaudeSettingsEntry(legacySettingsPath, marker);
    return writerResult({
      ok: true,
      changed: migratedLegacy,
      configPath: settingsPath,
      managedPath,
      reason: migratedLegacy ? 'claude-state-updated' : 'claude-state-current',
    });
  }

  const nextMarker = {
    version: 1,
    managedBy: LOCAL_MCP_MANAGED_BY,
    target: basename(settingsPath),
    names: [CLAUDE_LOCAL_MCP_SERVER_NAME],
    entryFingerprint: fingerprint(nextOrbit),
  };

  let viaCli = false;
  if (typeof runClaudeCli === 'function') {
    try { viaCli = await writeClaudeEntryViaCli(runClaudeCli, settingsPath, nextOrbit); } catch { viaCli = false; }
  }
  if (!viaCli) {
    // Re-read: the CLI attempt (or a running Claude Code) may have rewritten the file.
    const latest = await readJsonObject(settingsPath, 'Claude config');
    const latestServers = isPlainObject(latest.value.mcpServers) ? latest.value.mcpServers : {};
    await writeJsonAtomic(settingsPath, {
      ...latest.value,
      mcpServers: { ...latestServers, [CLAUDE_LOCAL_MCP_SERVER_NAME]: nextOrbit },
    });
  }
  // The old marker proves ownership of the legacy entry, so remove it first.
  await removeLegacyClaudeSettingsEntry(legacySettingsPath, marker);
  await writeJsonAtomic(managedPath, nextMarker);
  return writerResult({
    ok: true,
    changed: true,
    configPath: settingsPath,
    managedPath,
    reason: 'claude-state-updated',
  });
}

export async function writeCodexLocalMcpConfig(options = {}) {
  try { return await writeCodexLocalMcpConfigImpl(options); }
  catch (error) {
    const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
    await recordCodexMcpOutcome({ ok: false, reason: 'Configuration could not be written', configPath: options.configPath });
    throw error;
  }
}

async function writeCodexLocalMcpConfigImpl({ configPath, orbitPort = resolveOrbitPort(), credential, protectUserEntry = true, toolProfile = null } = {}) {
  let existing;
  try { existing = toml.parse(await readFile(configPath, 'utf8')).mcp_servers?.orbit; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const marker = await readManagedState(join(dirname(configPath), 'orbit-mcp-managed.json'));
  const owned = markerOwnsCodexLocalEntry(marker, existing);
  if (protectUserEntry && existing && !owned && !isBrokenOrbitAutoEntry(existing)) {
    const { recordCodexMcpOutcome } = await import('./codex-mcp-health.js');
    await recordCodexMcpOutcome({ ok: false, reason: 'Existing custom Orbit server conflicts with managed connection', configPath });
    return { ok: false, changed: false, conflict: true, configPath, reason: 'user-authored-orbit-entry' };
  }
  const result = await syncCodexMcpConfig({ codexDir: dirname(configPath), orbitPort, credential, preserveManagedServers: true, toolProfile });
  return { ...result, ok: true, reason: result.connection.ok ? 'codex-state-updated' : 'connection-unavailable' };
}

export async function writeGeminiLocalMcpConfig({
  configPath,
  managedPath,
  endpoint,
  credential,
  protectUserEntry = true,
  toolProfile = null,
} = {}) {
  const url = String(endpoint || '').trim();
  const token = String(credential || '').trim();
  if (!url || !isValidOrbitMcpToken(token)) {
    throw new Error('Gemini local MCP write requires an endpoint and a tok_ credential.');
  }
  assertMcpTokenFreshForWrite(token);
  if (!existsSync(configPath)) {
    return writerResult({
      ok: true,
      changed: false,
      configPath,
      managedPath,
      reason: 'gemini-config-missing',
    });
  }

  const configState = await readJsonObject(configPath, 'AGY MCP config');
  if (configState.value.mcpServers !== undefined && !isPlainObject(configState.value.mcpServers)) {
    throw new Error('AGY MCP config mcpServers must be a JSON object.');
  }
  const marker = await readManagedState(managedPath);
  const existingServers = isPlainObject(configState.value.mcpServers)
    ? configState.value.mcpServers
    : {};
  const existingOrbit = existingServers[GEMINI_LOCAL_MCP_SERVER_NAME];
  if (protectUserEntry && !canReplaceManagedEntry(marker, existingOrbit, GEMINI_LOCAL_MCP_SERVER_NAME)) {
    return writerResult({
      ok: false,
      changed: false,
      configPath,
      managedPath,
      reason: markerClaimsServer(marker, GEMINI_LOCAL_MCP_SERVER_NAME)
        ? 'managed-marker-entry-mismatch'
        : 'user-authored-orbit-entry',
      conflict: true,
    });
  }

  const nextOrbit = buildGeminiLocalMcpEntry({ endpoint: url, credential: token, toolProfile });
  if (existingOrbit && isDeepStrictEqual(existingOrbit, nextOrbit)
      && markerOwnsEntry(marker, existingOrbit, GEMINI_LOCAL_MCP_SERVER_NAME)) {
    return writerResult({
      ok: true,
      changed: false,
      configPath,
      managedPath,
      reason: 'gemini-state-current',
    });
  }

  const nextConfig = {
    ...configState.value,
    mcpServers: {
      ...existingServers,
      [GEMINI_LOCAL_MCP_SERVER_NAME]: nextOrbit,
    },
  };
  await writeJsonAtomic(configPath, nextConfig);
  await writeJsonAtomic(managedPath, {
    version: 1,
    managedBy: LOCAL_MCP_MANAGED_BY,
    target: basename(configPath),
    names: [GEMINI_LOCAL_MCP_SERVER_NAME],
    entryFingerprint: fingerprint(nextOrbit),
  });
  return writerResult({
    ok: true,
    changed: true,
    configPath,
    managedPath,
    reason: 'gemini-state-updated',
  });
}

export async function resolveLocalMcpCredential({
  loadConfig = loadOrbitConfig,
  saveConfig = saveOrbitConfig,
  rotate = false,
  homedir = osHomedir(),
  issuanceOwner = loadConfig,
} = {}) {
  try {
    const credentialCandidates = rotate ? [] : await readManagedLocalMcpCredentials(defaultPaths(homedir));
    const config = typeof loadConfig === 'function' ? loadConfig() : loadConfig;
    const issued = await issueLocalMcpToken(config, { rotate, saveConfig, credentialCandidates, issuanceOwner });
    if (isValidOrbitMcpToken(issued.token)
        && inspectMcpTokenForWrite(issued.token, { expiresAt: issued.metadata?.expiresAt }).ok) {
      return issued.token;
    }
    if (!rotate) {
      const reissued = await issueLocalMcpToken(config, { rotate: true, saveConfig, issuanceOwner });
      if (isValidOrbitMcpToken(reissued.token)
          && inspectMcpTokenForWrite(reissued.token, { expiresAt: reissued.metadata?.expiresAt }).ok) {
        return reissued.token;
      }
    }
  } catch {
    // Fail closed. Never include credential material in diagnostics.
  }
  return null;
}

export async function probeOrbitMcpBearer(endpoint, credential, {
  fetchImpl = fetch,
  timeoutMs = 4000,
} = {}) {
  const url = String(endpoint || '').trim();
  const token = String(credential || '').trim();
  if (!url || !token) return { status: 0, ok: false, skipped: true, reason: 'missing-input' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'orbit-local-mcp', version: '1.0.0' },
        },
      }),
      signal: controller.signal,
    });
    return {
      status: Number(response?.status) || 0,
      ok: response?.ok === true,
    };
  } catch {
    return { status: 0, ok: false, skipped: true, reason: 'probe-failed' };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeLocalMcpEntry(entry, { fetchImpl = fetch } = {}) {
  const headers = entry?.headers || entry?.http_headers || {};
  const endpoint = String(
    entry?.url
      || entry?.serverUrl
      || (Array.isArray(entry?.args) ? entry.args.find((arg) => /^https?:\/\//i.test(String(arg))) : '')
      || '',
  ).trim();
  const credential = extractBearer(
    headers.Authorization
      || headers.authorization
      || entry?.env?.ORBIT_MCP_BEARER_TOKEN,
  );
  return probeOrbitMcpBearer(endpoint, credential, { fetchImpl });
}

function defaultPaths(home) {
  const claudeDir = join(home, '.claude');
  const codexDir = home === osHomedir() && process.env.CODEX_HOME ? process.env.CODEX_HOME : join(home, '.codex');
  const geminiDir = join(home, '.gemini', 'antigravity-cli');
  return {
    // Claude Code's user-scope MCP servers live in ~/.claude.json (#8642).
    claudeConfigPath: join(home, '.claude.json'),
    claudeLegacySettingsPath: join(claudeDir, 'settings.json'),
    claudeManagedPath: join(claudeDir, CLAUDE_LOCAL_MCP_MANAGED_FILENAME),
    codexConfigPath: join(codexDir, 'config.toml'),
    codexManagedPath: join(codexDir, CODEX_LOCAL_MCP_MANAGED_FILENAME),
    geminiConfigPath: join(geminiDir, 'mcp_config.json'),
    geminiManagedPath: join(geminiDir, GEMINI_LOCAL_MCP_MANAGED_FILENAME),
  };
}

// The config files `orbit connect` writes, for read-only callers such as
// `orbit doctor` / orbit_setup_status (#8509). One path source for both.
export function resolveLocalMcpConfigPaths(home = osHomedir()) {
  return defaultPaths(home);
}

// Read only entries whose existing ownership fingerprint still matches. A
// user-authored entry is neither a credential source nor permission to write.
async function readManagedLocalMcpCredentials(paths) {
  const candidates = [];
  for (const [configPath, managedPath, serverName, format] of [
    [paths.codexConfigPath, paths.codexManagedPath, CODEX_LOCAL_MCP_SERVER_NAME, 'toml'],
    [paths.claudeConfigPath, paths.claudeManagedPath, CLAUDE_LOCAL_MCP_SERVER_NAME, 'json'],
    [paths.geminiConfigPath, paths.geminiManagedPath, GEMINI_LOCAL_MCP_SERVER_NAME, 'json'],
  ]) {
    try {
      const raw = await readFile(configPath, 'utf8');
      const entry = format === 'toml' ? toml.parse(raw).mcp_servers?.[serverName] : JSON.parse(raw).mcpServers?.[serverName];
      const marker = await readManagedState(managedPath);
      // Codex's writer uses the established shared orbit marker format.
      const owned = format === 'toml'
        ? markerOwnsCodexLocalEntry(marker, entry)
        : markerOwnsEntry(marker, entry, serverName);
      if (!owned) continue;
      const headers = entry?.headers || entry?.http_headers || {};
      const token = extractBearer(headers.Authorization || headers.authorization || entry?.env?.ORBIT_MCP_BEARER_TOKEN);
      if (isValidOrbitMcpToken(token)) candidates.push(token);
    } catch {
      // Missing/corrupt configuration is not evidence of credential ownership.
    }
  }
  return [...new Set(candidates)];
}

function logWriter(logger, target, result) {
  if (typeof logger !== 'function' || !result) return;
  if (result.conflict) {
    logger(`[local-mcp] ${target}: left user-authored entry untouched (${result.reason})`);
    return;
  }
  if (result.changed) {
    logger(`[local-mcp] updated ${target} MCP server`);
    return;
  }
  if (result.reason && result.reason !== `${target}-state-current`) {
    logger(`[local-mcp] ${target}: ${result.reason}`);
  }
}

async function probeLocalMcpConflict(cli, result, {
  configPath,
  serverName,
  format = 'json',
  fetchImpl = fetch,
  enabled = true,
} = {}) {
  if (!result?.conflict) {
    recordLocalMcpAutoConfigResult(cli, result);
    return result;
  }

  let entry = null;
  try {
    if (format === 'toml') {
      entry = toml.parse(await readFile(configPath, 'utf8')).mcp_servers?.[serverName];
    } else {
      entry = (await readJsonObject(configPath, `${cli} MCP config`)).value?.mcpServers?.[serverName];
    }
  } catch {
    // The writer already made the ownership decision. A failed read means the
    // health probe is unavailable, not that the user's entry is unhealthy.
  }
  const probe = enabled
    ? await probeLocalMcpEntry(entry, { fetchImpl })
    : { status: 0, ok: false, skipped: true, reason: 'probe-disabled' };
  recordLocalMcpAutoConfigResult(cli, result, probe);
  return { ...result, probe: safeProbeResult(probe) };
}

/**
 * Sign-in / returning-user refresh entry point.
 * The Sivants JWT is a trigger only — it is never written as an MCP bearer.
 */
export async function syncLocalMcpAutoConfig({
  loadConfig = loadOrbitConfig,
  saveConfig = saveOrbitConfig,
  homedir = osHomedir(),
  logger = null,
  fetchImpl = fetch,
  includeGemini = true,
  onlyAgent = null,
  probe = true,
  orbitPort = null,
  resolveCredential = resolveLocalMcpCredential,
  toolProfile = null,
  runClaudeCli = runClaudeMcpCli,
} = {}) {
  if (onlyAgent !== null && !['codex', 'claude', 'gemini'].includes(onlyAgent)) {
    throw new Error('Unknown agent for local MCP setup.');
  }
  if (onlyAgent === null) _localMcpAutoConfigStatus = { clients: {}, alerts: [] };
  const log = typeof logger === 'function' ? logger : () => {};
  const config = typeof loadConfig === 'function' ? loadConfig() : loadConfig;
  // #8634 - an explicit profile applies to all three clients at once and is
  // remembered; otherwise each client keeps the profile it was last given.
  const requestedProfile = normalizeOperatorToolProfile(toolProfile);
  if (requestedProfile) {
    config.settings = {
      ...(config.settings || {}),
      [CLIENT_TOOL_PROFILES_SETTING]: { claude: requestedProfile, codex: requestedProfile, gemini: requestedProfile },
    };
    try { await saveConfig(config); } catch (error) { log(`[local-mcp] tool profile not saved: ${error.message}`); }
  }
  const endpoint = resolveProjectOrbitMcpEndpoint(
    orbitPort ? { ...config, _port: orbitPort } : config,
  );
  if (!endpoint) {
    log('[local-mcp] skipped: no resolvable Orbit MCP endpoint');
    return { ok: false, reason: 'endpoint-unavailable', results: {} };
  }

  const results = {};
  const paths = defaultPaths(homedir);
  const resolveFreshCredential = async (rotate = false) => {
    const candidate = await resolveCredential({
      loadConfig,
      saveConfig,
      rotate,
      homedir,
      issuanceOwner: loadConfig,
    });
    if (!isValidOrbitMcpToken(candidate)) return null;
    return inspectMcpTokenForWrite(candidate).ok ? candidate : null;
  };

  let credential = await resolveFreshCredential(false);
  if (!credential) {
    log('[local-mcp] ERROR: no fresh Orbit MCP credential is available; skipped all config writes');
    credential = await resolveFreshCredential(true);
  }
  if (!credential) {
    log('[local-mcp] MCP connection is unauthenticated: token mint/refresh failed; sign in again before retrying');
    return { ok: false, reason: 'credential-unavailable', results };
  }

  if (probe) {
    const firstProbe = await probeOrbitMcpBearer(endpoint, credential, { fetchImpl });
    if (firstProbe.status === 401) {
      log('[local-mcp] MCP connection is unauthenticated (HTTP 401); refreshing Orbit MCP credential');
      credential = await resolveFreshCredential(true);
      if (!credential) {
        log('[local-mcp] ERROR: token refresh failed after HTTP 401; skipped all config writes');
        return { ok: false, reason: 'mcp-unauthenticated', results };
      }
      const refreshedProbe = await probeOrbitMcpBearer(endpoint, credential, { fetchImpl });
      if (refreshedProbe.status === 401) {
        log('[local-mcp] ERROR: Orbit MCP endpoint still reports unauthenticated (HTTP 401); skipped all config writes');
        return { ok: false, reason: 'mcp-unauthenticated', results };
      }
    }
  }

  if (!onlyAgent || onlyAgent === 'codex') {
    try {
      results.codex = await writeCodexLocalMcpConfig({
        configPath: paths.codexConfigPath,
        managedPath: paths.codexManagedPath,
        orbitPort: orbitPort || resolveOrbitPort(),
        credential,
        toolProfile: clientToolProfile(config, 'codex'),
      });
      results.codex = await probeLocalMcpConflict('codex', results.codex, {
        configPath: paths.codexConfigPath,
        serverName: CODEX_LOCAL_MCP_SERVER_NAME,
        format: 'toml',
        fetchImpl,
        enabled: probe,
      });
      logWriter(log, 'codex', results.codex);
    } catch (error) {
      log(`[local-mcp] Partial Update: codex ${error.message}`);
      results.codex = { ok: false, changed: false, reason: 'write-failed' };
    }
  }
  if (!onlyAgent || onlyAgent === 'claude') {
    try {
      results.claude = await writeClaudeLocalMcpConfig({
        settingsPath: paths.claudeConfigPath,
        managedPath: paths.claudeManagedPath,
        legacySettingsPath: paths.claudeLegacySettingsPath,
        // The real CLI only ever edits the real ~/.claude.json.
        runClaudeCli: homedir === osHomedir() ? runClaudeCli : null,
        endpoint,
        credential,
        toolProfile: clientToolProfile(config, 'claude'),
      });
      results.claude = await probeLocalMcpConflict('claude', results.claude, {
        configPath: paths.claudeConfigPath,
        serverName: CLAUDE_LOCAL_MCP_SERVER_NAME,
        fetchImpl,
        enabled: probe,
      });
      logWriter(log, 'claude', results.claude);
    } catch (error) {
      log(`[local-mcp] Partial Update: claude ${error.message}`);
      results.claude = { ok: false, changed: false, reason: 'write-failed' };
    }
  }
  if (includeGemini && (!onlyAgent || onlyAgent === 'gemini')) {
    try {
      results.gemini = await writeGeminiLocalMcpConfig({
        configPath: paths.geminiConfigPath,
        managedPath: paths.geminiManagedPath,
        endpoint,
        credential,
        toolProfile: clientToolProfile(config, 'gemini'),
      });
      results.gemini = await probeLocalMcpConflict('gemini', results.gemini, {
        configPath: paths.geminiConfigPath,
        serverName: GEMINI_LOCAL_MCP_SERVER_NAME,
        fetchImpl,
        enabled: probe,
      });
      logWriter(log, 'gemini', results.gemini);
    } catch (error) {
      log(`[local-mcp] Partial Update: gemini ${error.message}`);
      results.gemini = { ok: false, changed: false, reason: 'write-failed' };
    }
  }

  return {
    ok: Object.values(results).some((result) => result?.ok),
    reason: 'sync-complete',
    endpoint,
    results,
    localMcp: getLocalMcpAutoConfigStatus(),
  };
}

async function readServerEntry(configPath, serverName, format) {
  try {
    const raw = await readFile(configPath, 'utf8');
    const parsed = format === 'toml' ? toml.parse(raw) : (raw.trim() ? JSON.parse(raw) : {});
    const servers = format === 'toml' ? parsed.mcp_servers : parsed.mcpServers;
    return { fileExists: true, entry: isPlainObject(servers) ? servers[serverName] : undefined, unreadable: false };
  } catch (error) {
    if (error?.code === 'ENOENT') return { fileExists: false, entry: undefined, unreadable: false };
    return { fileExists: true, entry: undefined, unreadable: true };
  }
}

/**
 * `orbit connect --dry-run` (#8617): what the writers above WOULD do, decided
 * from the same ownership rules, without minting a credential or writing a file.
 * Each client gets one action: add | update | conflict | skip | unreadable.
 */
export async function planLocalMcpAutoConfig({
  loadConfig = loadOrbitConfig,
  homedir = osHomedir(),
  includeGemini = true,
  orbitPort = null,
} = {}) {
  const config = typeof loadConfig === 'function' ? loadConfig() : loadConfig;
  const endpoint = resolveProjectOrbitMcpEndpoint(orbitPort ? { ...config, _port: orbitPort } : config);
  if (!endpoint) return { ok: false, reason: 'endpoint-unavailable', plan: {} };

  const paths = defaultPaths(homedir);
  const targets = [
    ['claude', paths.claudeConfigPath, paths.claudeManagedPath, CLAUDE_LOCAL_MCP_SERVER_NAME, 'json'],
    ['codex', paths.codexConfigPath, paths.codexManagedPath, CODEX_LOCAL_MCP_SERVER_NAME, 'toml'],
  ];
  if (includeGemini) {
    targets.push(['gemini', paths.geminiConfigPath, paths.geminiManagedPath, GEMINI_LOCAL_MCP_SERVER_NAME, 'json']);
  }

  const plan = {};
  for (const [key, configPath, managedPath, serverName, format] of targets) {
    const { fileExists, entry, unreadable } = await readServerEntry(configPath, serverName, format);
    const base = { configPath, serverName, endpoint };
    if (unreadable) { plan[key] = { ...base, action: 'unreadable' }; continue; }
    if (key === 'gemini' && !fileExists) { plan[key] = { ...base, action: 'skip', reason: 'gemini-config-missing' }; continue; }
    const marker = await readManagedState(managedPath);
    const replaceable = format === 'toml'
      ? !entry || markerOwnsCodexLocalEntry(marker, entry) || isBrokenOrbitAutoEntry(entry)
      : canReplaceManagedEntry(marker, entry, serverName, { requireTypeUrl: key === 'claude' });
    plan[key] = {
      ...base,
      action: !replaceable ? 'conflict' : (entry ? 'update' : 'add'),
      reason: !replaceable ? 'user-authored-orbit-entry' : undefined,
    };
  }
  return { ok: true, endpoint, plan };
}
