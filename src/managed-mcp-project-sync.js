import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const MANAGED_MCP_CONFIG_FILENAME = '.mcp.json';
export const MANAGED_MCP_PROJECTION_FILENAME = join('.orbit', 'managed-mcp-project.json');
const LEGACY_MANAGED_NAMES_FILENAME = join('.orbit', 'claude-code-mcp-managed.json');

const RESERVED_PROJECT_NAMES = new Set(['orbit', 'memtrace']);
let projectionQueue = Promise.resolve();

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function normalizeName(value) {
  const name = String(value || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)) {
    throw new Error('Managed MCP server name must be a lowercase slug.');
  }
  return name;
}

function normalizeString(value, label, { required = false, max = 2_000 } = {}) {
  const normalized = String(value ?? '').trim();
  if (!normalized && required) throw new Error(`${label} is required.`);
  if (normalized.length > max || /[\u0000-\u001F\u007F]/.test(normalized)) {
    throw new Error(`${label} is invalid.`);
  }
  return normalized;
}

function vaultPlaceholder(value, label) {
  const raw = normalizeString(value, label, { required: true, max: 200 });
  const match = raw.match(/^\[VAULT:([^\]]+)\]$/) || raw.match(/^\{vault:([^}]+)\}$/i);
  if (!match) {
    throw new Error(`${label} must use a [VAULT:service] placeholder; resolved values are never projected.`);
  }
  const service = normalizeString(match[1], `${label} service`, { required: true, max: 160 });
  return `[VAULT:${service}]`;
}

function normalizeArgs(args) {
  if (args === undefined || args === null) return [];
  if (!Array.isArray(args)) throw new Error('Managed MCP server args must be an array.');
  return args.map((value) => normalizeString(value, 'Managed MCP server argument', { max: 2_000 }));
}

function projectEnv(env) {
  if (env === undefined || env === null) return {};
  if (!isPlainObject(env)) throw new Error('Managed MCP server env must be an object.');
  const projected = {};
  for (const [rawKey, rawValue] of Object.entries(env)) {
    const key = normalizeString(rawKey, 'Managed MCP environment variable name', { required: true, max: 120 });
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error('Managed MCP environment variable name is invalid.');
    }
    projected[key] = vaultPlaceholder(rawValue, `Managed MCP environment variable ${key}`);
  }
  return projected;
}

export function projectManagedMcpServer(server) {
  if (!isPlainObject(server) || server.managedBy !== 'orbit') {
    throw new Error('Managed MCP projection accepts only managedBy: "orbit" servers.');
  }
  const name = normalizeName(server.name);
  if (RESERVED_PROJECT_NAMES.has(name)) return null;

  const type = String(server.type || 'stdio').trim().toLowerCase();
  if (type === 'stdio') {
    const entry = {
      type: 'stdio',
      command: normalizeString(server.command, 'Managed MCP server command', { required: true, max: 500 }),
      args: normalizeArgs(server.args),
    };
    const env = projectEnv(server.env);
    if (Object.keys(env).length > 0) entry.env = env;
    return { name, entry };
  }

  if (type !== 'http') throw new Error(`Managed MCP server "${name}" has an unsupported type.`);
  const parsedUrl = new URL(normalizeString(server.url, 'Managed MCP server URL', { required: true }));
  if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
    throw new Error('Managed MCP server URL must use HTTP or HTTPS.');
  }
  const entry = { type: 'http', url: parsedUrl.href };
  const authType = String(server.authType || 'none').trim().toLowerCase();
  if (authType === 'bearer') {
    const vaultKey = normalizeString(server.vaultKey, 'Managed MCP bearer credential', { required: true, max: 160 });
    entry.headers = { Authorization: `Bearer ${vaultPlaceholder(`[VAULT:${vaultKey}]`, 'Managed MCP bearer credential')}` };
  } else if (authType === 'header') {
    const headerName = normalizeString(server.headerName, 'Managed MCP header name', { required: true, max: 80 });
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(headerName)) throw new Error('Managed MCP header name is invalid.');
    const vaultKey = normalizeString(server.vaultKey, 'Managed MCP header credential', { required: true, max: 160 });
    entry.headers = { [headerName]: vaultPlaceholder(`[VAULT:${vaultKey}]`, 'Managed MCP header credential') };
  } else if (authType !== 'none') {
    throw new Error(`Managed MCP server "${name}" has an unsupported auth type.`);
  }
  return { name, entry };
}

async function readJsonObject(filePath, label) {
  if (!existsSync(filePath)) return { exists: false, value: {} };
  const raw = await readFile(filePath, 'utf8');
  try {
    const value = raw.trim() ? JSON.parse(raw) : {};
    if (!isPlainObject(value)) throw new Error(`${label} must contain a JSON object.`);
    return { exists: true, value };
  } catch (error) {
    if (error.message === `${label} must contain a JSON object.`) throw error;
    throw new Error(`${label} contains invalid JSON: ${error.message}`);
  }
}

async function writeJsonAtomic(filePath, value) {
  const targetDir = dirname(filePath);
  const tmpPath = join(targetDir, `${basename(filePath)}.orbit-${process.pid}-${Date.now()}.tmp`);
  await mkdir(targetDir, { recursive: true });
  try {
    await writeFile(tmpPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(tmpPath, filePath);
  } catch (error) {
    try { await unlink(tmpPath); } catch { /* best-effort cleanup */ }
    throw error;
  }
}

function readClaims(marker) {
  if (marker?.managedBy !== 'orbit' || !Array.isArray(marker.names) || !isPlainObject(marker.fingerprints)) {
    return new Map();
  }
  return new Map(marker.names.flatMap((name) => {
    try {
      const normalized = normalizeName(name);
      const claimedFingerprint = marker.fingerprints[normalized];
      return typeof claimedFingerprint === 'string' ? [[normalized, claimedFingerprint]] : [];
    } catch {
      return [];
    }
  }));
}

function readLegacyNames(marker) {
  if (marker?.managedBy !== 'orbit' || !Array.isArray(marker.names)) return new Set();
  return new Set(marker.names.flatMap((name) => {
    try { return [normalizeName(name)]; } catch { return []; }
  }));
}

async function syncProject(projectRoot, servers) {
  const root = resolve(projectRoot || '');
  const rootStat = await stat(root).catch(() => null);
  if (!rootStat?.isDirectory()) throw new Error(`Registered project path does not exist: ${root}`);

  const configPath = join(root, MANAGED_MCP_CONFIG_FILENAME);
  const markerPath = join(root, MANAGED_MCP_PROJECTION_FILENAME);
  const legacyMarkerPath = join(root, LEGACY_MANAGED_NAMES_FILENAME);
  const configState = await readJsonObject(configPath, 'Claude Code project MCP config');
  if (configState.value.mcpServers !== undefined && !isPlainObject(configState.value.mcpServers)) {
    throw new Error('Claude Code project MCP config mcpServers must be an object map.');
  }
  const markerState = await readJsonObject(markerPath, 'Managed MCP projection marker');
  const legacyMarkerState = await readJsonObject(legacyMarkerPath, 'Legacy Claude Code MCP marker').catch(() => ({ exists: false, value: {} }));
  const previousClaims = readClaims(markerState.value);
  const legacyNames = readLegacyNames(legacyMarkerState.value);
  const existingServers = isPlainObject(configState.value.mcpServers) ? configState.value.mcpServers : {};
  const nextServers = { ...existingServers };
  const desired = new Map();
  const disabled = new Map();

  for (const server of Array.isArray(servers) ? servers : []) {
    if (server?.managedBy !== 'orbit') continue;
    const name = normalizeName(server.name);
    if (RESERVED_PROJECT_NAMES.has(name)) continue;
    if (desired.has(name) || disabled.has(name)) throw new Error(`Duplicate managed MCP server "${name}".`);
    if (server.enabled === false) disabled.set(name, projectManagedMcpServer(server).entry);
    else {
      const projected = projectManagedMcpServer(server);
      desired.set(projected.name, projected.entry);
    }
  }

  const nextClaims = new Map();
  const conflicts = [];
  for (const [name, oldFingerprint] of previousClaims) {
    const current = nextServers[name];
    const stillOwned = current !== undefined && fingerprint(current) === oldFingerprint;
    if (!desired.has(name) && stillOwned) delete nextServers[name];
  }

  for (const [name, disabledEntry] of disabled) {
    const current = nextServers[name];
    if (!previousClaims.has(name) && legacyNames.has(name) && isDeepStrictEqual(current, disabledEntry)) {
      delete nextServers[name];
    }
  }

  for (const name of [...desired.keys()].sort()) {
    const entry = desired.get(name);
    const current = nextServers[name];
    const oldFingerprint = previousClaims.get(name);
    const owned = current !== undefined && oldFingerprint && fingerprint(current) === oldFingerprint;
    const legacyOwned = current !== undefined && !oldFingerprint && legacyNames.has(name) && isDeepStrictEqual(current, entry);
    if (current === undefined || owned || legacyOwned) {
      nextServers[name] = entry;
      nextClaims.set(name, fingerprint(entry));
    } else {
      conflicts.push(name);
    }
  }

  const nextConfig = { ...configState.value };
  if (Object.keys(nextServers).length > 0 || Object.prototype.hasOwnProperty.call(configState.value, 'mcpServers')) {
    nextConfig.mcpServers = nextServers;
  }
  const nextMarker = {
    version: 1,
    managedBy: 'orbit',
    target: MANAGED_MCP_CONFIG_FILENAME,
    names: [...nextClaims.keys()].sort(),
    fingerprints: Object.fromEntries([...nextClaims.entries()].sort(([a], [b]) => a.localeCompare(b))),
  };

  let changed = false;
  if (!isDeepStrictEqual(configState.value, nextConfig)) {
    await writeJsonAtomic(configPath, nextConfig);
    changed = true;
  }
  if (nextClaims.size === 0) {
    if (markerState.exists) {
      await unlink(markerPath);
      changed = true;
    }
  } else if (!isDeepStrictEqual(markerState.value, nextMarker)) {
    await writeJsonAtomic(markerPath, nextMarker);
    changed = true;
  }

  return { projectRoot: root, configPath, markerPath, changed, conflicts };
}

export function syncManagedMcpServersForProject(projectRoot, servers) {
  const operation = projectionQueue.then(() => syncProject(projectRoot, servers));
  projectionQueue = operation.catch(() => {});
  return operation;
}

export async function syncManagedMcpServersForConfiguredProjects(config) {
  const projects = isPlainObject(config?.projects) ? config.projects : {};
  const servers = Array.isArray(config?.mcpServers) ? config.mcpServers : [];
  const targets = [];
  for (const [slug, project] of Object.entries(projects)) {
    if (!project?.path) continue;
    try {
      const result = await syncManagedMcpServersForProject(project.path, servers);
      targets.push({ slug, ...result });
    } catch (error) {
      targets.push({ slug, error: error.message });
    }
  }
  return { targets };
}
