import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import toml from '@iarna/toml';

export const MEMTRACE_AGENT_MANAGED_BY = 'orbit-memtrace-owner';
export const CODEX_MEMTRACE_MANAGED_FILENAME = 'orbit-memtrace-managed.json';
export const CLAUDE_MEMTRACE_MANAGED_FILENAME = 'orbit-memtrace-managed.json';
export const GEMINI_MEMTRACE_MANAGED_FILENAME = 'orbit-memtrace-managed.json';
export const CODEX_MEMTRACE_STARTUP_TIMEOUT_SEC = 60;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalize(value[key])]));
}

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

function cleanString(value, label) {
  const result = String(value || '').trim();
  if (!result) throw new Error(`${label} is required.`);
  if (/[\u0000-\u001F\u007F]/.test(result)) throw new Error(`${label} contains control characters.`);
  return result;
}

function normalizeArgs(args) {
  if (!Array.isArray(args)) return [];
  return args.map(arg => cleanString(arg, 'Memtrace argument'));
}

function workspaceArgs({ workspaceMode, workspaceName, workspacePath }) {
  if (workspaceMode === 'named') {
    return ['--workspace', cleanString(workspaceName, 'Memtrace workspace name')];
  }
  const path = String(workspacePath || '').trim();
  return path ? ['--workspace', path] : [];
}

export function buildMemtraceAgentMcpEntry({
  command,
  commandArgs = [],
  installationSource,
  workspaceMode = 'single',
  workspaceName = null,
  workspacePath = null,
  extraEnv = {},
} = {}) {
  if (installationSource !== 'orbit-local') {
    throw new Error('Agent Memtrace configuration requires Orbit’s packaged installation.');
  }
  const executable = cleanString(command, 'Orbit Memtrace executable');
  if (!isAbsolute(executable)) throw new Error('Orbit Memtrace executable must be an absolute path.');
  const env = isPlainObject(extraEnv) ? { ...extraEnv } : {};
  delete env.MEMTRACE_ALLOW_FOREIGN_INSTALL_WRITES;
  env.MEMTRACE_OWNER_ATTACH = '1';
  env.MEMTRACE_MCP_ATTACH_ONLY = '1';
  return {
    command: executable,
    args: [
      ...normalizeArgs(commandArgs),
      'mcp',
      ...workspaceArgs({ workspaceMode, workspaceName, workspacePath }),
      '--attach-only',
    ],
    env,
  };
}

function markerOwnsEntry(marker, entry) {
  return marker?.managedBy === MEMTRACE_AGENT_MANAGED_BY
    && marker?.name === 'memtrace'
    && marker?.entryFingerprint === fingerprint(entry);
}

function legacyMemtraceEntry(entry) {
  if (!isPlainObject(entry)) return false;
  const command = String(entry.command || '').trim().replace(/\\/g, '/').toLowerCase();
  const args = Array.isArray(entry.args) ? entry.args.map(value => String(value).trim().toLowerCase()) : [];
  const isExactLegacyArgs = (args.length === 1 && args[0] === 'mcp')
    || (args.length === 3 && args[0] === 'mcp' && args[1] === '--workspace' && !!args[2]);
  if (!isExactLegacyArgs) return false;
  if (['memtrace', 'memtrace.cmd', 'memtrace.exe'].includes(command)) return true;
  return /\/node_modules\/memtrace\/(?:node_modules\/)?@memtrace\/.+\/memtrace(?:\.exe)?$/.test(command);
}

function canReplaceEntry(marker, entry) {
  if (!entry) return true;
  return markerOwnsEntry(marker, entry) || legacyMemtraceEntry(entry);
}

async function readJsonObject(filePath, label) {
  try {
    const raw = await readFile(filePath, 'utf8');
    const value = raw.trim() ? JSON.parse(raw) : {};
    if (!isPlainObject(value)) throw new Error(`${label} must contain a JSON object.`);
    return { exists: true, raw, value };
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, raw: '', value: {} };
    if (error instanceof SyntaxError) throw new Error(`${label} contains invalid JSON: ${error.message}`);
    throw error;
  }
}

async function readManagedState(filePath) {
  try {
    const result = await readJsonObject(filePath, 'Orbit Memtrace managed-state file');
    return result.exists ? result.value : null;
  } catch {
    return null;
  }
}

async function writeTextAtomic(filePath, body) {
  const tempPath = join(dirname(filePath), `.${basename(filePath)}.${process.pid}.${Date.now()}.tmp`);
  await mkdir(dirname(filePath), { recursive: true });
  try {
    await writeFile(tempPath, body, { encoding: 'utf8', flag: 'wx' });
    await rename(tempPath, filePath);
  } catch (error) {
    try { await unlink(tempPath); } catch { /* best effort */ }
    throw error;
  }
  try { await chmod(filePath, 0o600); } catch { /* Windows / non-posix best effort */ }
}

async function writeJsonAtomic(filePath, value, writeTextAtomicImpl = writeTextAtomic) {
  await writeTextAtomicImpl(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function normalizeTomlDocument(raw) {
  const text = String(raw || '');
  return text.endsWith('\n') ? text : `${text}\n`;
}

function buildCodexMemtraceTomlSection(entry) {
  return normalizeTomlDocument(toml.stringify({ mcp_servers: { memtrace: entry } }));
}

function replaceCodexMemtraceTomlSection(raw, sectionText) {
  const source = normalizeTomlDocument(raw);
  const lines = source.match(/^.*(?:\r?\n|$)/gm).filter(line => line.length > 0);
  const isMemtraceHeader = line => /^\s*\[\s*mcp_servers\.memtrace\s*\]\s*(?:#.*)?$/.test(line);
  const isMemtraceChildHeader = line => /^\s*\[\s*mcp_servers\.memtrace\.[^\]]+\]\s*(?:#.*)?$/.test(line);
  const isAnyHeader = line => /^\s*\[/.test(line);
  const start = lines.findIndex(isMemtraceHeader);
  if (start === -1) {
    const prefix = source.trim() ? source.replace(/\s*$/, '\n\n') : '';
    return `${prefix}${sectionText}`;
  }
  let end = start + 1;
  while (end < lines.length) {
    if (isAnyHeader(lines[end]) && !isMemtraceHeader(lines[end]) && !isMemtraceChildHeader(lines[end])) break;
    end += 1;
  }
  return [...lines.slice(0, start), sectionText, ...lines.slice(end)].join('');
}

function writerResult({ ok, changed, configPath, managedPath, reason, conflict = false }) {
  return { ok, changed, configPath, managedPath, reason, conflict };
}

export async function writeCodexMemtraceMcpConfig({ configPath, managedPath, entry, writeTextAtomicImpl = writeTextAtomic } = {}) {
  let raw = '';
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const parsed = raw.trim() ? toml.parse(raw) : {};
  if (parsed.mcp_servers !== undefined && !isPlainObject(parsed.mcp_servers)) {
    throw new Error('Codex config.toml mcp_servers must be a table.');
  }
  const codexEntry = { ...entry, startup_timeout_sec: CODEX_MEMTRACE_STARTUP_TIMEOUT_SEC };
  const existing = parsed?.mcp_servers?.memtrace;
  const marker = await readManagedState(managedPath);
  if (!canReplaceEntry(marker, existing)) {
    return writerResult({ ok: false, changed: false, configPath, managedPath, reason: 'user-authored-memtrace-entry', conflict: true });
  }
  if (existing && isDeepStrictEqual(existing, codexEntry) && markerOwnsEntry(marker, existing)) {
    return writerResult({ ok: true, changed: false, configPath, managedPath, reason: 'codex-state-current' });
  }
  const nextRaw = replaceCodexMemtraceTomlSection(raw, buildCodexMemtraceTomlSection(codexEntry));
  toml.parse(nextRaw);
  await writeTextAtomicImpl(configPath, nextRaw);
  await writeJsonAtomic(managedPath, {
    version: 1,
    managedBy: MEMTRACE_AGENT_MANAGED_BY,
    name: 'memtrace',
    target: basename(configPath),
    entryFingerprint: fingerprint(codexEntry),
  }, writeTextAtomicImpl);
  return writerResult({ ok: true, changed: true, configPath, managedPath, reason: 'codex-state-updated' });
}

export async function writeJsonMemtraceMcpConfig({ configPath, managedPath, entry, target, writeTextAtomicImpl = writeTextAtomic } = {}) {
  const state = await readJsonObject(configPath, `${target} MCP config`);
  const existingServers = isPlainObject(state.value.mcpServers) ? state.value.mcpServers : {};
  const existing = existingServers.memtrace;
  const marker = await readManagedState(managedPath);
  if (!canReplaceEntry(marker, existing)) {
    return writerResult({ ok: false, changed: false, configPath, managedPath, reason: 'user-authored-memtrace-entry', conflict: true });
  }
  if (existing && isDeepStrictEqual(existing, entry) && markerOwnsEntry(marker, existing)) {
    return writerResult({ ok: true, changed: false, configPath, managedPath, reason: `${target}-state-current` });
  }
  const next = {
    ...state.value,
    mcpServers: {
      ...existingServers,
      memtrace: entry,
    },
  };
  await writeJsonAtomic(configPath, next, writeTextAtomicImpl);
  await writeJsonAtomic(managedPath, {
    version: 1,
    managedBy: MEMTRACE_AGENT_MANAGED_BY,
    name: 'memtrace',
    target: basename(configPath),
    entryFingerprint: fingerprint(entry),
  }, writeTextAtomicImpl);
  return writerResult({ ok: true, changed: true, configPath, managedPath, reason: `${target}-state-updated` });
}

function defaultPaths(home) {
  return {
    codexConfigPath: join(home, '.codex', 'config.toml'),
    codexManagedPath: join(home, '.codex', CODEX_MEMTRACE_MANAGED_FILENAME),
    claudeConfigPath: join(home, '.claude', 'settings.json'),
    claudeManagedPath: join(home, '.claude', CLAUDE_MEMTRACE_MANAGED_FILENAME),
    geminiConfigPath: join(home, '.gemini', 'antigravity-cli', 'mcp_config.json'),
    geminiManagedPath: join(home, '.gemini', 'antigravity-cli', GEMINI_MEMTRACE_MANAGED_FILENAME),
  };
}

export async function syncMemtraceAgentMcpConfigs({
  homedir = osHomedir(),
  command,
  commandArgs = [],
  installationSource,
  workspaceMode,
  workspaceName,
  workspacePath,
  extraEnv = {},
  logger = null,
  paths = {},
  writeTextAtomicImpl = writeTextAtomic,
} = {}) {
  const resolvedPaths = { ...defaultPaths(homedir), ...paths };
  const entry = buildMemtraceAgentMcpEntry({
    command,
    commandArgs,
    installationSource,
    workspaceMode,
    workspaceName,
    workspacePath,
    extraEnv,
  });
  const operations = [];
  if (existsSync(resolvedPaths.codexConfigPath)) {
    operations.push(['codex', writeCodexMemtraceMcpConfig({
      configPath: resolvedPaths.codexConfigPath,
      managedPath: resolvedPaths.codexManagedPath,
      entry,
      writeTextAtomicImpl,
    })]);
  }
  if (existsSync(resolvedPaths.claudeConfigPath)) {
    operations.push(['claude', writeJsonMemtraceMcpConfig({
      configPath: resolvedPaths.claudeConfigPath,
      managedPath: resolvedPaths.claudeManagedPath,
      entry,
      target: 'claude',
      writeTextAtomicImpl,
    })]);
  }
  if (existsSync(resolvedPaths.geminiConfigPath)) {
    operations.push(['gemini', writeJsonMemtraceMcpConfig({
      configPath: resolvedPaths.geminiConfigPath,
      managedPath: resolvedPaths.geminiManagedPath,
      entry,
      target: 'gemini',
      writeTextAtomicImpl,
    })]);
  }
  const results = {};
  for (const [target, operation] of operations) {
    const operationResult = await operation;
    results[target] = operationResult;
    if (typeof logger === 'function' && operationResult.changed) {
      logger(`[memtrace-agent] updated ${target} to use Orbit’s packaged workspace owner`);
    } else if (typeof logger === 'function' && operationResult.conflict) {
      logger(`[memtrace-agent] ${target}: left user-authored Memtrace entry untouched`);
    }
  }
  return {
    ok: Object.values(results).every(operationResult => operationResult.ok),
    changed: Object.values(results).some(operationResult => operationResult.changed),
    entry,
    results,
  };
}
