// #8509 — Setup status: what is set up on this computer and what is missing.
//
// One implementation behind two doors: the `orbit doctor` CLI command and the
// `orbit_setup_status` MCP tool. Strictly read-only: it reads files and asks
// local HTTP endpoints questions. It never writes config, never mints or
// rotates a token, never signs in and never starts a process other than the
// read-only `--version`/`where` lookups the harness detectors already use.
// A Sivants account is never required; its state is informational only.
//
// Every status is something this module actually read. When a fact cannot be
// read honestly it is reported as `unknown`, never guessed.
import { existsSync, readFileSync as readFileSyncDefault } from 'node:fs';
import { readFile as fsReadFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { join } from 'node:path';
import toml from '@iarna/toml';

import {
  CLAUDE_LOCAL_MCP_SERVER_NAME,
  CODEX_LOCAL_MCP_SERVER_NAME,
  GEMINI_LOCAL_MCP_SERVER_NAME,
  LOCAL_MCP_TOKEN_SCOPE,
  probeLocalMcpEntry,
  resolveLocalMcpConfigPaths,
} from './local-mcp-auto-config.js';
import { isTokenEntryActive } from './auth-token-store.js';
import { DEFAULT_ORBIT_PORT } from './orbit-port.js';
import { resolveBetterSqlite3NativeBinding } from './db-driver.js';
import { resolveProjectOrbitMcpEndpoint } from './orbit-session-bootstrap.js';

export const SETUP_STATUS_VALUES = Object.freeze(['ok', 'missing', 'warn', 'info', 'unknown']);
export const MEMTRACE_REPOS_URL = 'http://127.0.0.1:3030/api/repos';
const MAX_LISTED_PROJECT_PROBLEMS = 8;

const HARNESSES = Object.freeze([
  { key: 'claude', label: 'Claude Code', format: 'json', serverName: CLAUDE_LOCAL_MCP_SERVER_NAME, configKey: 'claudeConfigPath' },
  { key: 'codex', label: 'Codex', format: 'toml', serverName: CODEX_LOCAL_MCP_SERVER_NAME, configKey: 'codexConfigPath' },
  { key: 'gemini', label: 'Gemini (Antigravity CLI)', format: 'json', serverName: GEMINI_LOCAL_MCP_SERVER_NAME, configKey: 'geminiConfigPath' },
]);

function check(id, label, status, detail, fix = null, extra = {}) {
  return { id, label, status, detail, fix: fix || null, ...extra };
}

async function fetchWithTimeout(fetchImpl, url, init = {}, timeoutMs = 3000) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    return await fetchImpl(url, { ...init, ...(controller ? { signal: controller.signal } : {}) });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parsedUrl(urlText) {
  const text = String(urlText || '').trim();
  return text && URL.canParse(text) ? new URL(text) : undefined;
}

function loopbackPort(url) {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return 0;
  return Number(url.port || (url.protocol === 'https:' ? 443 : 80));
}

function entryUrl(entry) {
  return String(
    entry?.url
      || entry?.serverUrl
      || entry?.httpUrl
      || (Array.isArray(entry?.args) ? entry.args.find((arg) => /^https?:\/\//i.test(String(arg))) : '')
      || '',
  ).trim();
}

function entryHasBearer(entry) {
  const headers = entry?.headers || entry?.http_headers || {};
  const value = headers.Authorization || headers.authorization || entry?.env?.ORBIT_MCP_BEARER_TOKEN || '';
  return /\S/.test(String(value).replace(/^Bearer\s*/i, ''));
}

function normalizedMcpUrl(url) {
  const copy = new URL(url.href);
  if (copy.hostname === 'localhost' || copy.hostname === '[::1]') copy.hostname = '127.0.0.1';
  return copy.href.replace(/\/+$/, '');
}

/** True when `urlText` is this server's MCP endpoint: the expected URL or loopback on the same port. */
export function mcpUrlPointsAtServer(urlText, { port, expectedEndpoint = null } = {}) {
  const url = parsedUrl(urlText);
  if (!url) return false;
  const expected = parsedUrl(expectedEndpoint);
  if (expected && normalizedMcpUrl(url) === normalizedMcpUrl(expected)) return true;
  return loopbackPort(url) === Number(port) && /\/mcp-v2\/?$/.test(url.pathname);
}

async function readHarnessEntry(harness, configPath, readFile) {
  let raw;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return { state: 'no-config' };
    return { state: 'unreadable' };
  }
  try {
    const parsed = harness.format === 'toml' ? toml.parse(raw) : JSON.parse(raw);
    const servers = harness.format === 'toml' ? parsed?.mcp_servers : parsed?.mcpServers;
    const entry = servers && typeof servers === 'object' ? servers[harness.serverName] : undefined;
    return entry ? { state: 'entry', entry } : { state: 'no-entry' };
  } catch {
    return { state: 'unreadable' };
  }
}

async function checkHarness(harness, { paths, readFile, resolveCli, port, expectedEndpoint, serverUp, fetchImpl }) {
  const id = `harness-${harness.key}`;
  const configPath = paths[harness.configKey];
  let cliPath = null;
  let cliKnown = true;
  try {
    cliPath = typeof resolveCli === 'function' ? (await resolveCli()) || null : null;
    if (typeof resolveCli !== 'function') cliKnown = false;
  } catch {
    cliKnown = false;
  }
  const read = await readHarnessEntry(harness, configPath, readFile);
  const cliText = cliPath ? 'installed' : (cliKnown ? 'not found on this computer' : 'install state unknown');
  const base = { harness: harness.key, cliInstalled: cliKnown ? Boolean(cliPath) : null, configPath };

  if (read.state === 'unreadable') {
    return check(id, harness.label, 'warn', `CLI ${cliText}; ${configPath} could not be read as ${harness.format.toUpperCase()}.`, `Fix the syntax in ${configPath}, then run \`orbit connect\`.`, base);
  }
  if (read.state !== 'entry') {
    if (!cliPath) {
      return check(id, harness.label, cliKnown ? 'info' : 'unknown', `CLI ${cliText}; no Orbit entry. Optional.`, null, base);
    }
    return check(id, harness.label, 'missing', `CLI installed, but ${configPath} has no "${harness.serverName}" MCP entry.`, 'Run `orbit connect`.', base);
  }

  const url = entryUrl(read.entry);
  if (!mcpUrlPointsAtServer(url, { port, expectedEndpoint })) {
    return check(id, harness.label, 'warn', `CLI ${cliText}; the "${harness.serverName}" entry points somewhere other than this Orbit server (${url || 'no URL'}).`, 'Run `orbit connect` to point it at this server.', { ...base, entryUrl: url || null });
  }
  if (!entryHasBearer(read.entry)) {
    return check(id, harness.label, 'missing', `CLI ${cliText}; the Orbit entry has no access token.`, 'Run `orbit connect`.', { ...base, entryUrl: url });
  }
  if (!serverUp) {
    return check(id, harness.label, 'unknown', `CLI ${cliText}; Orbit entry points at this server, but the server is not answering so the token could not be checked.`, 'Start Orbit, then run `orbit doctor` again.', { ...base, entryUrl: url });
  }
  let probe;
  try { probe = await probeLocalMcpEntry(read.entry, { fetchImpl }); } catch { probe = { status: 0, ok: false }; }
  const extra = { ...base, entryUrl: url, probeStatus: Number(probe?.status) || 0 };
  if (probe?.status === 401 || probe?.status === 403) {
    return check(id, harness.label, 'missing', `CLI ${cliText}; Orbit rejected the token in this entry (HTTP ${probe.status}).`, 'Run `orbit connect` to refresh the token.', extra);
  }
  if (!probe?.ok) {
    return check(id, harness.label, 'unknown', `CLI ${cliText}; Orbit entry found but the MCP endpoint did not answer the check (${probe?.status ? `HTTP ${probe.status}` : 'no response'}).`, 'Run `orbit doctor` again once Orbit is fully started.', extra);
  }
  if (!cliPath) {
    return check(id, harness.label, 'warn', `Connected, but the ${harness.label} CLI was ${cliKnown ? 'not found on this computer' : 'not detectable'}.`, `Install ${harness.label}, or ignore this if you use it elsewhere.`, { ...extra, connected: true });
  }
  return check(id, harness.label, 'ok', 'CLI installed; Orbit entry points at this server and its token is accepted.', null, { ...extra, connected: true });
}

function readConfigSafely(loadConfig) {
  try {
    const config = typeof loadConfig === 'function' ? loadConfig() : loadConfig;
    return { config: config && typeof config === 'object' ? config : null, readError: '' };
  } catch (error) {
    return { config: null, readError: String(error?.message || error || 'unreadable') };
  }
}

function checkProjects(config, { pathExists }) {
  const projects = Object.entries(config?.projects || {}).filter(([, project]) => project && typeof project === 'object');
  if (projects.length === 0) {
    return [
      check('projects', 'Projects registered', 'missing', 'No projects are registered with Orbit.', 'Add one in the Orbit app, or run `orbit add <slug> --path <folder>`.', { count: 0 }),
    ];
  }
  const problems = [];
  const items = [];
  for (const [slug, project] of projects) {
    const path = String(project.path || '').trim();
    const exists = path ? pathExists(path) : false;
    const git = exists ? pathExists(join(path, '.git')) : false;
    items.push({ slug, path: path || null, exists, git });
    if (!path) problems.push(`${slug}: no folder set`);
    else if (!exists) problems.push(`${slug}: folder not found (${path})`);
    else if (!git) problems.push(`${slug}: not a git repository (${path})`);
  }
  const out = [check('projects', 'Projects registered', 'ok', `${projects.length} project${projects.length === 1 ? '' : 's'} registered.`, null, { count: projects.length })];
  if (problems.length === 0) {
    out.push(check('project-paths', 'Project folders', 'ok', 'Every registered project folder exists and is a git repository.', null, { projects: items }));
  } else {
    const listed = problems.slice(0, MAX_LISTED_PROJECT_PROBLEMS).join('; ');
    const more = problems.length > MAX_LISTED_PROJECT_PROBLEMS ? `; and ${problems.length - MAX_LISTED_PROJECT_PROBLEMS} more` : '';
    out.push(check('project-paths', 'Project folders', 'warn', `${problems.length} of ${projects.length} need attention: ${listed}${more}.`, 'Fix the folder in project settings, or remove the project with `orbit remove <slug>`.', { projects: items }));
  }
  return out;
}

async function defaultReadSignedIn() {
  // Read-only: peekSecret never touches disk and never updates lastAccessed.
  // No vault file at all means no saved session. isVaultInitialized() is not
  // used: it is false outside the app when the key lives in the OS keychain.
  const { vaultPath } = await import('./paths.js');
  if (!existsSync(vaultPath)) return { state: 'local-only' };
  const vault = await import('./vault.js');
  const token = vault.peekSecret('sivants-jwt');
  if (token) {
    const { isJwtUsableForStartup } = await import('./startup-auth.js');
    return { state: isJwtUsableForStartup(token) ? 'signed-in' : 'expired' };
  }
  return { state: vault.hasWarmVaultCache() ? 'local-only' : 'unknown' };
}

async function checkSignedIn(readSignedIn) {
  let state = 'unknown';
  try { state = (await readSignedIn())?.state || 'unknown'; } catch { state = 'unknown'; }
  const label = 'Sivants account';
  if (state === 'signed-in') return check('sivants-account', label, 'info', 'Signed in. Not needed to use Orbit on this computer.');
  if (state === 'expired') return check('sivants-account', label, 'info', 'A saved sign-in has expired. Orbit keeps working locally; sign in again only for account features.');
  if (state === 'local-only') return check('sivants-account', label, 'info', 'Not signed in: local only. Nothing on this computer needs an account.');
  return check('sivants-account', label, 'unknown', 'Sign-in state cannot be read from here without unlocking the vault. Not needed to use Orbit.');
}

async function checkMemtrace(fetchImpl, url) {
  try {
    const response = await fetchWithTimeout(fetchImpl, url, { headers: { Accept: 'application/json' } }, 2000);
    if (!response?.ok) return check('memtrace', 'Memtrace (code index)', 'info', `Memtrace answered HTTP ${response?.status || 0}. Optional.`);
    let count = null;
    try {
      const body = await response.json();
      const repos = Array.isArray(body) ? body : (Array.isArray(body?.repos) ? body.repos : null);
      count = repos ? repos.length : null;
    } catch { /* body shape is informational only */ }
    return check('memtrace', 'Memtrace (code index)', 'ok', count === null ? 'Running.' : `Running, ${count} repo${count === 1 ? '' : 's'} indexed.`);
  } catch {
    return check('memtrace', 'Memtrace (code index)', 'info', 'Not running. Optional: code search works better with it.');
  }
}

// #8516 — optional, and only under plain Node: is a plain-Node copy of the
// better-sqlite3 addon in place? Under Electron no check is added at all.
export function checkPlainNodeSqlite({ versions = process.versions, resolveBinding = resolveBetterSqlite3NativeBinding } = {}) {
  if (versions?.electron) return null;
  const label = 'SQLite addon for plain Node';
  let resolution;
  try {
    resolution = resolveBinding({ versions });
  } catch (error) {
    return check('plain-node-sqlite', label, 'warn', error?.message || String(error), 'Fix ORBIT_BETTER_SQLITE3_BINDING, or unset it.');
  }
  if (resolution?.source === 'node-per-abi' || resolution?.source === 'env-override') {
    return check('plain-node-sqlite', label, 'ok', `Present for module ABI ${versions?.modules}: ${resolution.nativeBinding}.`);
  }
  return check('plain-node-sqlite', label, 'info',
    `No plain-Node copy for module ABI ${versions?.modules}. Only needed to run Orbit's server without the desktop app.`,
    'Run `npm run sqlite:plain-node` with this node.');
}

/**
 * Collect the setup status of this computer.
 * Every dependency is injectable so tests never touch the network or home directory.
 */
export async function collectSetupStatus({
  loadConfig,
  configPath = null,
  port = null,
  expectedEndpoint = null,
  fetchImpl = fetch,
  homedir = osHomedir(),
  readFile = fsReadFile,
  pathExists = existsSync,
  resolveClis = null,
  readSignedIn = defaultReadSignedIn,
  memtraceUrl = MEMTRACE_REPOS_URL,
  probeMemtrace = true,
  now = () => new Date(),
  plainNodeSqlite = checkPlainNodeSqlite,
} = {}) {
  const checks = [];
  const { config, readError } = readConfigSafely(loadConfig);
  const configFound = configPath ? pathExists(configPath) : config !== null;

  if (!configFound || !config) {
    checks.push(check('config', 'Orbit config', 'missing', configFound ? `The Orbit config at ${configPath} could not be read${readError ? ` (${readError})` : ''}.` : 'No Orbit config on this computer.', 'Run `orbit init`, or open the Orbit app once.', { required: true }));
  } else {
    checks.push(check('config', 'Orbit config', 'ok', configPath ? `Found at ${configPath}.` : 'Loaded.', null, { required: true }));
  }

  const serverPort = Number(port) || Number(config?.port) || DEFAULT_ORBIT_PORT;
  const base = `http://127.0.0.1:${serverPort}`;
  // Probe the loopback endpoint; match harness entries against what `orbit connect` writes.
  const endpoint = `${base}/mcp-v2`;

  let serverUp = false;
  let version = null;
  try {
    const response = await fetchWithTimeout(fetchImpl, `${base}/version`, { headers: { Accept: 'application/json' } });
    serverUp = Number(response?.status) > 0;
    if (response?.ok) {
      try {
        const body = await response.json();
        version = String(body?.running || body?.version || '').trim() || null;
      } catch { /* version is optional detail */ }
    }
  } catch {
    serverUp = false;
  }
  checks.push(serverUp
    ? check('server', 'Orbit server', 'ok', `Answering on port ${serverPort}${version ? `, version ${version}` : ' (version not reported)'}.`, null, { required: true, port: serverPort, version })
    : check('server', 'Orbit server', 'missing', `Nothing is answering on port ${serverPort}.`, 'Open the Orbit app (or run `orbit start`).', { required: true, port: serverPort, version: null }));

  if (config) {
    const tokens = Array.isArray(config.tokens) ? config.tokens : [];
    const local = tokens.filter((entry) => entry?.scope === LOCAL_MCP_TOKEN_SCOPE);
    const active = local.filter((entry) => isTokenEntryActive(entry));
    if (active.length > 0) {
      checks.push(check('mcp-token', 'Local MCP token', 'ok', 'A local access token for agents exists.', null, { required: true }));
    } else {
      checks.push(check('mcp-token', 'Local MCP token', 'missing', local.length ? 'The local access token has expired or was revoked.' : 'No local access token for agents yet.', 'Run `orbit connect`.', { required: true }));
    }
  } else {
    checks.push(check('mcp-token', 'Local MCP token', 'unknown', 'Cannot be read without an Orbit config.', 'Run `orbit init`.', { required: true }));
  }

  if (serverUp) {
    let status = 0;
    try {
      const response = await fetchWithTimeout(fetchImpl, endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      status = Number(response?.status) || 0;
    } catch { status = 0; }
    checks.push(status > 0 && status < 500
      ? check('mcp-endpoint', 'MCP endpoint', 'ok', `${endpoint} answers (HTTP ${status}).`, null, { required: true, endpoint })
      : check('mcp-endpoint', 'MCP endpoint', 'missing', `${endpoint} did not answer${status ? ` (HTTP ${status})` : ''}.`, 'Restart the Orbit app, then run `orbit doctor` again.', { required: true, endpoint }));
  } else {
    checks.push(check('mcp-endpoint', 'MCP endpoint', 'missing', `${endpoint} cannot answer while the server is down.`, 'Open the Orbit app (or run `orbit start`).', { required: true, endpoint }));
  }

  const paths = resolveLocalMcpConfigPaths(homedir);
  const clis = resolveClis || defaultResolveClis();
  const harnessChecks = [];
  for (const harness of HARNESSES) {
    harnessChecks.push(await checkHarness(harness, {
      paths, readFile, resolveCli: clis[harness.key], port: serverPort, expectedEndpoint: expectedEndpoint || endpoint, serverUp, fetchImpl,
    }));
  }
  checks.push(...harnessChecks);
  const connected = harnessChecks.filter((item) => item.connected);
  checks.push(connected.length > 0
    ? check('agent-connected', 'At least one agent connected', 'ok', `${connected.map((item) => item.label).join(', ')} can call Orbit tools.`, null, { required: true })
    : check('agent-connected', 'At least one agent connected', serverUp ? 'missing' : 'unknown', 'No coding agent on this computer is connected to Orbit yet.', 'Run `orbit connect`, then restart your agent.', { required: true }));

  checks.push(...(config ? checkProjects(config, { pathExists }) : [check('projects', 'Projects registered', 'unknown', 'Cannot be read without an Orbit config.', 'Run `orbit init`.')]));
  checks.push(await checkSignedIn(readSignedIn));
  if (probeMemtrace) checks.push(await checkMemtrace(fetchImpl, memtraceUrl));
  const sqliteCheck = typeof plainNodeSqlite === 'function' ? plainNodeSqlite() : null;
  if (sqliteCheck) checks.push(sqliteCheck);

  const requiredMissing = checks.filter((item) => item.required && item.status === 'missing').map((item) => item.id);
  return {
    ok: requiredMissing.length === 0,
    requiredMissing,
    generatedAt: now().toISOString(),
    checks: checks.map(({ required, ...rest }) => ({ ...rest, required: Boolean(required) })),
  };
}

function defaultResolveClis() {
  let detection = null;
  const load = async () => (detection ||= await import('./agent-detection.js'));
  return {
    claude: async () => (await load()).resolveClaudeCli(),
    codex: async () => (await load()).resolveCodexBin(),
    gemini: async () => {
      const mod = await load();
      return mod.resolveAgy() || mod.resolveGeminiCli();
    },
  };
}

const MARKS = Object.freeze({ ok: '✓', missing: '✗', warn: '!', info: '-', unknown: '?' });

/** Short human-readable rendering for `orbit doctor`. Never prints credential material. */
export function formatSetupStatusReport(result) {
  const lines = [];
  for (const item of result?.checks || []) {
    lines.push(`${MARKS[item.status] || '?'} ${item.label}: ${item.detail}`);
    if (item.fix && item.status !== 'ok') lines.push(`    Fix: ${item.fix}`);
  }
  lines.push('');
  lines.push(result?.ok
    ? 'Agents can reach Orbit on this computer.'
    : `Agents cannot call Orbit tools yet. Missing: ${(result?.requiredMissing || []).join(', ')}.`);
  return lines;
}

/** Collect and render; `orbit doctor` exits non-zero when `ok` is false. */
export async function runDoctor({ collect = collectSetupStatus, ...options } = {}) {
  const result = await collect(options);
  return { ok: result.ok, result, lines: formatSetupStatusReport(result) };
}

/** Read the Orbit config file as-is. loadConfig() may migrate and save; doctor never writes. */
export function readRawOrbitConfig(configPath, { pathExists = existsSync, readFileSync = null } = {}) {
  if (!configPath || !pathExists(configPath)) return null;
  const read = readFileSync || ((path) => readFileSyncDefault(path, 'utf8'));
  return JSON.parse(read(configPath));
}

/** `orbit doctor`: resolve the port and expected endpoint the way `orbit connect` does, then collect. */
export async function runDoctorCli({
  configPath,
  portOption = null,
  pidInfo = null,
  isProcessAlive = () => false,
  readConfig = readRawOrbitConfig,
  ...options
} = {}) {
  let rawConfig = null;
  let readFailure = null;
  try { rawConfig = readConfig(configPath); } catch (error) { readFailure = error; }
  const serverRunning = Boolean(pidInfo?.pid && isProcessAlive(pidInfo.pid));
  const port = parseInt(portOption, 10)
    || (serverRunning ? Number(pidInfo.port) : null)
    || Number(rawConfig?.port)
    || DEFAULT_ORBIT_PORT;
  // resolveProjectOrbitMcpEndpoint returns null for anything it cannot parse.
  const expectedEndpoint = rawConfig ? resolveProjectOrbitMcpEndpoint({ ...rawConfig, _port: port }) : undefined;
  const loadConfig = () => {
    if (readFailure) throw readFailure;
    return rawConfig;
  };
  return runDoctor({ ...options, loadConfig, configPath, port, expectedEndpoint });
}
