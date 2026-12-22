// ============================================================
// Orbit — Server Process Manager
// ============================================================
// Manages long-running dev server processes per project.
// PID tracking in memory. Logs to the canonical Orbit logs directory.
// Auto-restart with exponential backoff (1s→2s→4s…max 30s).
// Backoff resets after 60s stable uptime.

import { spawn } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { spawnAgent, validateCwd, buildChildEnv } from './spawn-helpers.js';
import { mkdirSync, createWriteStream, existsSync, readFileSync, readlinkSync, appendFileSync, writeFileSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join, dirname, resolve, isAbsolute } from 'node:path';
import { createServer } from 'node:net';
import { logsDir } from './paths.js';
import { loadConfig } from './config.js';
import {
  deleteDevServerRecord,
  inspectDevServerRecord,
  listDevServerRecords,
  reapDeadDevServerRecord,
  writeDevServerRecord,
} from './dev-server-registry.js';
import { redactOrbitLogText } from './feedback-log.js';
import { log } from './logger.js';
import { inspectWindowsProcess } from './windows-process-inspector-dispatch.js';
import {
  managedServerAuthority,
  managedServerCommandState,
  shellSpecToDirectSpec,
} from './managed-server-command.js';
import { startDirectCommand } from './direct-command-engine.js';
import { isWslNodeMode } from './runtime-mode.js';
import { managedServerEndpointAuthority } from './managed-server-endpoint-authority.js';
import { linkCanonicalDependenciesInWorker } from './worktree-linked-dependencies.js';

const LOG_DIR = logsDir;
const CRASH_TAIL_MAX_LINES = 100;
const CRASH_TAIL_MAX_BYTES = 16 * 1024;
const CRASH_STABILITY_THRESHOLD_MS = 60 * 1000;

// In-memory state: `${slug}:${name}` → entry object
const state = new Map();
const reconciledProjects = new Set();

// #2261 — optional SSE broadcaster, injected by server.js once broadcastDeployEvent
// is constructed. servers.js stays a standalone module; emitServerEvent is a no-op
// until wired, and a broadcast failure can never break the server lifecycle.
let _serverEventBroadcast = null;
export function setServerEventBroadcast(fn) {
  _serverEventBroadcast = typeof fn === 'function' ? fn : null;
}
export function emitServerEvent(event) {
  try { if (_serverEventBroadcast) _serverEventBroadcast(event); }
  catch { /* SSE broadcast must never throw into process management */ }
}

function key(slug, name) {
  return `${slug}:${name}`;
}

function resolveServerRuntimeConfig(serverConfig, projectPath = serverConfig?._projectPath) {
  const root = resolve(serverConfig?._authorityProjectRoot || projectPath || process.cwd());
  const authority = managedServerAuthority(root);
  const commandState = managedServerCommandState(serverConfig, { projectRoot: root, authority });
  const relativeCwd = commandState.record.commandSpec?.cwd?.relative ?? serverConfig?.cwd ?? '.';
  const cwd = resolve(root, relativeCwd);
  return {
    command: String(serverConfig?.command || serverConfig?.startCommand || ''),
    cwd,
    port: serverConfig?.port == null ? null : Number(serverConfig.port),
    authority,
    commandState,
  };
}

function ensureLogDir() {
  mkdirSync(LOG_DIR, { recursive: true });
}

export function getLogPath(slug, name) {
  return join(LOG_DIR, `${slug}-${name}.log`);
}

export function getCrashPath(slug, name) {
  return join(LOG_DIR, `${slug}-${name}.lastcrash.json`);
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => { srv.close(() => resolve(true)); });
    srv.listen(port, '127.0.0.1');
});
}

function opaqueProcessStartIdentity(identity) {
  if (!identity?.pid || !identity?.startMarker) return null;
  return createHash('sha256').update(`${identity.pid}\n${identity.startMarker}`).digest('hex');
}

function linuxProcessGroup(pid) {
  if (process.platform !== 'linux' || !pid) return null;
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    const fields = end >= 0 ? raw.slice(end + 1).trim().split(/\s+/) : [];
    return Number(fields[2]) || null;
  } catch {
    return null;
  }
}

async function listenerOwnership(entry, port) {
  const holderPid = await resolvePortHolderPid(port);
  if (!holderPid) return { state: 'missing' };
  const expectedGroup = entry.process?.pid || entry.pid;
  const owned = holderPid === expectedGroup
    || (process.platform === 'linux' && linuxProcessGroup(holderPid) === expectedGroup);
  if (!owned) return { state: 'mismatch' };
  const identity = localProcessIdentity(holderPid);
  if (!identity.startMarker) return { state: 'unverifiable' };
  return {
    state: 'verified',
    identity: `listener:${opaqueProcessStartIdentity(identity)}`,
  };
}

function beginReadinessCheck(entry, port) {
  if (!port) {
    entry.readiness = 'ready';
    return;
  }
  const deadline = Date.now() + 30_000;
  const check = async () => {
    if (entry.status !== 'running') return;
    const ownership = entry.endpoint
      ? await listenerOwnership(entry, port)
      : (!await isPortFree(port) ? { state: 'verified' } : { state: 'missing' });
    if (ownership.state === 'verified') {
      entry.readiness = 'ready';
      if (entry.endpoint) {
        entry.endpoint = managedServerEndpointAuthority.updateReadiness(entry.slug, entry.name, {
          endpointGeneration: entry.endpoint.endpointGeneration,
          readiness: 'ready',
          listenerIdentity: ownership.identity,
        });
      }
      emitServerEvent({ type: 'server-ready', project: entry.slug, serverName: entry.name, port });
      return;
    }
    if (entry.endpoint && ownership.state === 'mismatch') {
      entry.readiness = 'interrupted';
      entry.endpointFailure = {
        code: 'operation_interrupted',
        message: 'The authority listener does not belong to the managed-server process tree.',
      };
      entry.endpoint = managedServerEndpointAuthority.updateReadiness(entry.slug, entry.name, {
        endpointGeneration: entry.endpoint.endpointGeneration,
        readiness: 'interrupted',
        failure: entry.endpointFailure,
      });
      return;
    }
    if (Date.now() >= deadline) {
      entry.readiness = 'failed';
      if (entry.endpoint) {
        entry.endpointFailure = {
          code: 'server_unreachable',
          message: 'The managed server did not establish its authority listener.',
        };
        entry.endpoint = managedServerEndpointAuthority.updateReadiness(entry.slug, entry.name, {
          endpointGeneration: entry.endpoint.endpointGeneration,
          readiness: 'failed',
          failure: entry.endpointFailure,
        });
      }
      writeLog(entry, `Readiness failed: port ${port} did not become available.`);
      return;
    }
    entry.readinessTimer = setTimeout(check, 250);
    entry.readinessTimer.unref?.();
  };
  entry.readinessTimer = setTimeout(check, 25);
  entry.readinessTimer.unref?.();
}

function captureProcess(executable, args) {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(process.platform === 'win32' ? { windowsHide: true } : {}),
    });
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.once('error', () => resolve(''));
    child.once('close', () => resolve(stdout.trim()));
  });
}

function localProcessIdentity(pid) {
  if (process.platform !== 'linux') return { pid, startMarker: `started:${Date.now()}` };
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(')');
    const fields = end >= 0 ? raw.slice(end + 1).trim().split(/\s+/) : [];
    return { pid, startMarker: fields[19] || null };
  } catch {
    return { pid, startMarker: null };
  }
}

function localProcessIdentityMatches(expected) {
  if (!expected?.pid) return false;
  if (process.platform !== 'linux') {
    try { process.kill(expected.pid, 0); return true; } catch { return false; }
  }
  const current = localProcessIdentity(expected.pid);
  return current.startMarker != null && current.startMarker === expected.startMarker;
}

function signalCompatibilityTree(entry, force = false) {
  if (!entry?.process?.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill.exe', [
        ...(force ? ['/F'] : []),
        '/T',
        '/PID',
        String(entry.process.pid),
      ], { shell: false, windowsHide: true, stdio: 'ignore', timeout: 5000 });
    } catch {
      try { entry.process.kill(); } catch { /* already exited */ }
    }
    return;
  }
  try { process.kill(-entry.process.pid, force ? 'SIGKILL' : 'SIGTERM'); }
  catch {
    try { entry.process.kill(force ? 'SIGKILL' : 'SIGTERM'); } catch { /* already exited */ }
  }
}

function firstPositiveInteger(value) {
  const match = String(value || '').match(/(?:^|\s)(\d+)(?:\s|$)/);
  const parsed = match ? Number(match[1]) : null;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

async function resolvePortHolderPid(port) {
  if (process.platform === 'win32') {
    const output = await captureProcess('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `$c = Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { $c.OwningProcess }`,
    ]);
    return firstPositiveInteger(output);
  }

  const lsof = await captureProcess('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-t']);
  const lsofPid = firstPositiveInteger(lsof);
  if (lsofPid) return lsofPid;

  const ss = await captureProcess('ss', ['-ltnp', `sport = :${Number(port)}`]);
  const ssMatch = ss.match(/pid=(\d+)/);
  return ssMatch ? Number(ssMatch[1]) : null;
}

function resolvePortHolderPidSync(port) {
  if (process.platform === 'win32') return null;
  const lsof = spawnSync('lsof', ['-nP', `-iTCP:${Number(port)}`, '-sTCP:LISTEN', '-t'], {
    shell: false,
    encoding: 'utf8',
    timeout: 3000,
  });
  const lsofPid = firstPositiveInteger(lsof.stdout);
  if (lsofPid) return lsofPid;
  const ss = spawnSync('ss', ['-ltnp', `sport = :${Number(port)}`], {
    shell: false,
    encoding: 'utf8',
    timeout: 3000,
  });
  const match = String(ss.stdout || '').match(/pid=(\d+)/);
  return match ? Number(match[1]) : null;
}

function exactEndpointOwnerVerified(entry, record) {
  if (!entry?.endpoint || !record || record.registryVersion !== 3) return false;
  const endpoint = entry.endpoint;
  if (record.executionId !== endpoint.executionId
      || record.processStartIdentity !== endpoint.processStartIdentity
      || record.endpointGeneration !== endpoint.endpointGeneration
      || record.processTreeIdentity !== (process.platform === 'win32' ? `pid:${record.pid}` : `pgid:${record.pid}`)) {
    return false;
  }
  if (process.platform !== 'linux') return true;
  const listenerPid = resolvePortHolderPidSync(endpoint.authorityPort);
  return listenerPid === record.pid || linuxProcessGroup(listenerPid) === record.pid;
}

async function inspectPortHolder(pid) {
  if (!pid) return { pid: null };
  if (process.platform === 'win32') {
    try {
      const parsed = await inspectWindowsProcess(pid, { timeoutMs: 5_000 });
      return {
        pid,
        command: parsed?.commandLine ? redactServerOutput(parsed.commandLine).slice(0, 2048) : undefined,
        executable: parsed?.executablePath ? String(parsed.executablePath).slice(0, 1024) : undefined,
      };
    } catch {
      return { pid };
    }
  }

  const command = await captureProcess('ps', ['-p', String(pid), '-o', 'command=']);
  let cwd;
  try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch { /* unavailable outside Linux or without access */ }
  return {
    pid,
    command: command ? redactServerOutput(command).slice(0, 2048) : undefined,
    cwd: cwd ? String(cwd).slice(0, 1024) : undefined,
  };
}

function formatUptime(startTime) {
  if (!startTime) return null;
  const secs = Math.floor((Date.now() - startTime) / 1000);
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function writeLog(entry, msg) {
  try {
    entry.logStream?.write(`[${new Date().toISOString()}] ${redactServerOutput(msg)}\n`);
  } catch { /* ignore */ }
}

function redactServerOutput(value) {
  return stripAnsi(redactOrbitLogText(String(value ?? '')));
}

function appendTail(lines, text) {
  const clean = redactServerOutput(text);
  if (!clean) return;
  for (const line of clean.split(/\r?\n/)) {
    lines.push(line);
  }
  trimTail(lines);
}

function trimTail(lines) {
  while (lines.length > CRASH_TAIL_MAX_LINES) lines.shift();
  while (Buffer.byteLength(lines.join('\n'), 'utf8') > CRASH_TAIL_MAX_BYTES && lines.length > 1) {
    lines.shift();
  }
}

function tailText(lines) {
  const copy = [...(Array.isArray(lines) ? lines : [])];
  trimTail(copy);
  return copy.join('\n').trimEnd();
}

function readLastCrash(slug, name) {
  try {
    const raw = readFileSync(getCrashPath(slug, name), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function dismissLastCrash(slug, name) {
  const crash = readLastCrash(slug, name);
  if (!crash) return { ok: false, status: 404, error: 'Crash record not found.' };
  if (crash.current === true) {
    return { ok: false, status: 409, error: 'The current crash cannot be dismissed.' };
  }

  const record = { ...crash, dismissed: true };
  try {
    ensureLogDir();
    writeFileSync(getCrashPath(slug, name), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    const entry = state.get(key(slug, name));
    if (entry) entry.lastCrash = record;
    return { ok: true, record };
  } catch (err) {
    return { ok: false, status: 500, error: err.message || 'Failed to dismiss crash record.' };
  }
}

function writeCrashRecord(entry, result, effectiveCwd, command) {
  const record = {
    current: true,
    exitCode: (result && typeof result.code === 'number') ? result.code : null,
    signal: result?.signal || null,
    durationMs: entry.startTime ? Math.max(0, Date.now() - entry.startTime) : null,
    stderrTail: tailText(entry.stderrTail),
    stdoutTail: tailText(entry.stdoutTail),
    timestamp: new Date().toISOString(),
    command: redactServerOutput(command),
    cwd: effectiveCwd,
  };
  try {
    ensureLogDir();
    writeFileSync(getCrashPath(entry.slug, entry.name), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    entry.lastCrash = record;
  } catch { /* ignore sidecar write failures */ }
  writeLog(entry, [
    'Crash details:',
    `  exitCode: ${record.exitCode ?? 'null'}`,
    `  signal: ${record.signal || 'null'}`,
    `  durationMs: ${record.durationMs ?? 'null'}`,
    `  command: ${record.command}`,
    `  cwd: ${record.cwd}`,
    '  stderrTail:',
    record.stderrTail || '    (empty)',
    '  stdoutTail:',
    record.stdoutTail || '    (empty)',
  ].join('\n'));
  return record;
}

function supersedeLastCrash(entry) {
  const lastCrash = entry.lastCrash || readLastCrash(entry.slug, entry.name);
  if (!lastCrash || lastCrash.current === false) return;

  const record = {
    ...lastCrash,
    current: false,
    supersededAt: new Date().toISOString(),
  };
  try {
    ensureLogDir();
    writeFileSync(getCrashPath(entry.slug, entry.name), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    entry.lastCrash = record;
    writeLog(entry, 'Previous crash superseded after stable uptime.');
  } catch { /* ignore sidecar update failures */ }
}

export function classifyHostPlatform(hostPlatform = process.platform) {
  if (hostPlatform === 'win32') return 'windows';
  if (hostPlatform === 'darwin') return 'posix-mac';
  if (hostPlatform === 'linux') return 'posix-linux';
  return 'unknown';
}

export function classifyVenvHomePlatform(home) {
  const value = String(home || '').trim();
  if (!value) return 'unknown';
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value)) return 'windows';
  if (/^\/(?:Library|Applications|Users|System|opt\/homebrew)(?:\/|$)/.test(value)) return 'posix-mac';
  if (/^\/(?:usr|home|opt)(?:\/|$)/.test(value)) {
    return value.startsWith('/opt/homebrew') ? 'posix-mac' : 'posix-linux';
  }
  return 'unknown';
}

function isVenvPathToken(token) {
  return /(^|[\\/])(?:\.venv|venv|\.venv-win)(?=[\\/]|$)/i.test(String(token || ''));
}

function isPathLikeToken(token) {
  const value = String(token || '').trim();
  return isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value) || /[\\/]/.test(value);
}

function stripCommandToken(token) {
  return String(token || '').trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
}

function findPyVenvCfgPath(startPath) {
  let current = dirname(startPath);
  let prev = null;
  while (current && current !== prev) {
    const cfg = join(current, 'pyvenv.cfg');
    if (existsSync(cfg)) return cfg;
    prev = current;
    current = dirname(current);
  }
  return null;
}

function readPyVenvCfgHome(cfgPath) {
  try {
    const raw = readFileSync(cfgPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\s*home\s*=\s*(.*?)\s*$/i);
      if (match) return match[1].trim();
    }
  } catch { /* ignore */ }
  return null;
}

export function inspectVenvSpawnPreflight(command, cwd, hostPlatform = process.platform) {
  const parts = String(command || '').split(/\s+/).map(stripCommandToken).filter(Boolean);
  const cwdBase = cwd || process.cwd();
  const interpreterToken = parts.find((part) => isPathLikeToken(part) && isVenvPathToken(part));
  if (!interpreterToken) return null;

  const interpreterPath = resolve(cwdBase, interpreterToken);
  const cfgPath = findPyVenvCfgPath(interpreterPath);
  if (!cfgPath) return null;

  const venvPath = dirname(cfgPath);
  const home = readPyVenvCfgHome(cfgPath);
  const homePlatform = classifyVenvHomePlatform(home);
  const hostPlatformClass = classifyHostPlatform(hostPlatform);
  const blocked = homePlatform !== 'unknown' && hostPlatformClass !== 'unknown' && homePlatform !== hostPlatformClass;
  const blockedReason = blocked
    ? `This virtual environment appears to have been built on another operating system and won't run here. Rebuild it locally with: python -m venv ${venvPath}`
    : null;
  const warning = !blocked && homePlatform === 'unknown'
    ? `Venv preflight could not classify the build host from pyvenv.cfg home: ${home || '(empty)'}. Spawn was allowed.`
    : null;

  return {
    interpreterPath,
    cfgPath,
    venvPath,
    home,
    homePlatform,
    hostPlatformClass,
    blocked,
    blockedReason,
    warning,
  };
}

export function augmentServerStatus(status) {
  if (!status || typeof status !== 'object') return status;
  const lastCrash = status.lastCrash || readLastCrash(status.slug, status.name);
  let commandState = null;
  try {
    const project = loadConfig().projects?.[status.slug];
    const configured = project?.servers?.find?.(server => server?.name === status.name);
    if (configured && project?.path) {
      const authority = managedServerAuthority(project.path);
      commandState = managedServerCommandState(configured, { projectRoot: project.path, authority });
    }
  } catch { /* status reads remain available for invalid legacy records */ }
  return {
    ...status,
    log_path: status.log_path || getLogPath(status.slug, status.name),
    lastCrash: lastCrash && typeof lastCrash.current === 'boolean'
      ? lastCrash
      : lastCrash ? { ...lastCrash, current: true } : null,
    commandMode: status.commandMode || commandState?.commandMode || 'legacy',
    migrationState: status.migrationState || commandState?.migrationState || null,
    approvalRequired: status.approvalRequired ?? commandState?.approvalRequired ?? false,
    platformBinding: status.platformBinding || commandState?.platformBinding || null,
    disabledReason: status.disabledReason || commandState?.disabledReason || null,
    lastTypedResult: status.lastTypedResult || null,
  };
}

function spawnLegacyDesktopCompatibility({ command, cwd, env, label, onSpawn, onStdout, onStderr, timeoutMs }) {
  if (isWslNodeMode()) {
    const error = new Error('Legacy command execution is forbidden on a WSL authority node.');
    error.code = 'command_migration_required';
    throw error;
  }
  const shell = process.platform === 'win32'
    ? { executable: 'cmd.exe', args: ['/d', '/s', '/c', `"${command}"`] }
    : { executable: '/bin/sh', args: ['-c', command] };
  log(`[devserver-compatibility] ${label} starting deprecated legacy command`);
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let timer = null;
    let child;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };

    try {
      child = spawn(shell.executable, shell.args, {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        windowsVerbatimArguments: process.platform === 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
      });
    } catch (err) {
      finish(new Error(`[devserver] ${label} spawn threw: ${err.message}`));
      return;
    }

    try {
      if (typeof onSpawn === 'function') onSpawn(child);
    } catch (err) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(err);
      return;
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        try { if (!exited) child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(null, { stdout: '', stderr: '', code: null, signal: 'SIGKILL' });
      }, timeoutMs);
      timer.unref?.();
    }

    child.stdout?.on('data', (chunk) => {
      try { if (typeof onStdout === 'function') onStdout(chunk); } catch (err) { log(`[devserver] ${label} stdout callback failed: ${err.message}`); }
    });
    child.stderr?.on('data', (chunk) => {
      try { if (typeof onStderr === 'function') onStderr(chunk); } catch (err) { log(`[devserver] ${label} stderr callback failed: ${err.message}`); }
    });
    child.once('error', (err) => {
      finish(new Error(`[devserver] ${label} process error: ${err.message}`));
    });
    child.once('close', (code, signal) => {
      exited = true;
      finish(null, { stdout: '', stderr: '', code, signal });
    });
  });
}

async function resolveManagedSecret(project, descriptor) {
  const { getSecret, getSecretRecord } = await import('./vault.js');
  if (descriptor.field) {
    const record = getSecretRecord(descriptor.service, project);
    const value = record?.[descriptor.field];
    return typeof value === 'string' ? value : null;
  }
  return getSecret(descriptor.service, project);
}

async function spawnDevServerCommand({
  serverConfig,
  project,
  runtimeConfig,
  label,
  onSpawn,
  onStdout,
  onStderr,
  timeoutMs,
}) {
  const { authority, commandState } = runtimeConfig;
  const record = commandState.record;
  if (record.commandMigration?.state === 'migrated_exec_active' && record.commandSpec) {
    const spec = record.commandSpec.mode === 'shell'
      ? shellSpecToDirectSpec(record.commandSpec, authority)
      : record.commandSpec;
    const requestKey = `managed-server:${project}:${serverConfig.name || label}:${randomUUID()}`;
    const audit = evidence => log(`[typed-command-audit] ${JSON.stringify({
      ...evidence,
      managedCommandMode: record.commandSpec.mode,
      shellFamily: record.commandSpec.mode === 'shell' ? record.commandSpec.shell.family : null,
      approvedCommandDigest: record.commandSpec.mode === 'shell'
        ? record.commandSpec.approval?.confirmedDigest || null
        : null,
    })}`);
    const handle = await startDirectCommand({
      spec,
      authority,
      requestKey,
      site: 'managed-server',
      project,
      audit,
      resolveSecret: descriptor => resolveManagedSecret(project, descriptor),
      onStdout,
      onStderr,
    });
    if (handle.child) onSpawn?.(handle.child, handle);
    return {
      handle,
      promise: handle.result.then(result => ({
        stdout: result.stdout,
        stderr: result.stderr,
        code: result.exitCode,
        signal: result.signal,
        typedResult: {
          ...result,
          commandMode: record.commandSpec.mode,
          shellFamily: record.commandSpec.mode === 'shell' ? record.commandSpec.shell.family : null,
        },
      })),
    };
  }

  if (record.commandMigration?.compatibilityAllowed === true && authority.nodeKind === 'desktop') {
    const promise = spawnLegacyDesktopCompatibility({
      command: runtimeConfig.command,
      cwd: runtimeConfig.cwd,
      env: buildChildEnv(serverConfig.env),
      label,
      onSpawn,
      onStdout,
      onStderr,
      timeoutMs,
    });
    return { handle: null, promise };
  }

  const error = new Error('Managed-server command requires classification, editing, or approval before execution.');
  error.code = record.commandMigration?.state === 'shell_confirmation_required'
    ? 'command_approval_required'
    : 'command_migration_required';
  error.commandState = commandState;
  throw error;
}

/**
 * Start a managed server process.
 * @param {string} slug - project slug
 * @param {string} name - server name from config
 * @param {object} serverConfig - { command, port, cwd, autostart }
 * @returns {Promise<{ok: boolean, pid?: number, adopted?: boolean, code?: string, error?: string}>}
 */
export async function startServer(slug, name, serverConfig) {
  let runtimeConfig = resolveServerRuntimeConfig(serverConfig);
  let { commandState } = runtimeConfig;
  const endpointAuthority = serverConfig?._endpointAuthority || null;
  if (isWslNodeMode() && !endpointAuthority?.authenticated) {
    return {
      ok: false,
      code: 'authentication_failed',
      error: 'WSL managed servers require an authenticated authority operation.',
    };
  }
  const activeTyped = commandState.migrationState === 'migrated_exec_active' && !!commandState.record.commandSpec;
  const desktopCompatibility = commandState.record.commandMigration?.compatibilityAllowed === true
    && runtimeConfig.authority.nodeKind === 'desktop';
  if (!activeTyped && !desktopCompatibility) {
    return {
      ok: false,
      code: commandState.approvalRequired ? 'command_approval_required' : 'command_migration_required',
      error: commandState.approvalRequired
        ? 'This shell command requires explicit approval before it can run.'
        : 'This managed-server command must be classified or edited before it can run.',
      commandState,
    };
  }
  reconcileDurableServerRecords(slug, [serverConfig]);
  refreshDurableServerEntries(slug);
  const k = key(slug, name);
  const existing = state.get(k);
  if (existing?.status === 'running') {
    const existingDigest = existing.commandState?.record?.commandMigration?.sourceDigest;
    const requestedDigest = commandState.record.commandMigration?.sourceDigest;
    if (existingDigest && requestedDigest && existingDigest !== requestedDigest) {
      return {
        ok: false,
        code: 'command_config_changed',
        error: `Server '${name}' is running with a different typed command revision.`,
      };
    }
    if (existing.adopted) {
      return { ok: true, pid: existing.pid, adopted: true, status: 'running', endpoint: existing.endpoint || null };
    }
    return {
      ok: true,
      pid: existing.pid,
      executionId: existing.executionId || null,
      alreadyRunning: true,
      status: 'running',
      endpoint: existing.endpoint || null,
    };
  }
  if (existing?.status === 'orphaned') {
    return {
      ok: false,
      code: 'port_in_use_orbit_orphan',
      error: `Port ${existing.durableRecord?.port ?? serverConfig.port} is held by an Orbit server whose saved configuration no longer matches`,
      port: existing.durableRecord?.port ?? Number(serverConfig.port),
      pid: existing.pid,
      holder: {
        pid: existing.pid,
        command: existing.durableRecord?.command,
        cwd: existing.durableRecord?.cwd,
      },
    };
  }

  // Reset crash-loop state on manual restart
  if (existing?.crashLooped) {
    existing.crashTimes = [];
    existing.crashLooped = false;
  }

  const prev = state.get(k);
  let endpointReservation = null;
  if (endpointAuthority) {
    try {
      endpointReservation = await managedServerEndpointAuthority.reserve({
        slug,
        name,
        authorityNodeId: endpointAuthority.authorityNodeId,
        networkNamespaceId: endpointAuthority.networkNamespaceId || null,
        nodeLanEnabled: endpointAuthority.nodeLanEnabled === true,
        request: endpointAuthority.request || {},
      });
      const typedSpec = commandState.record.commandSpec;
      const endpointCommandSpec = typedSpec?.mode === 'exec'
        ? {
            ...typedSpec,
            environment: {
              ...typedSpec.environment,
              set: {
                ...typedSpec.environment?.set,
                PORT: { kind: 'literal', value: String(endpointReservation.authorityPort) },
                HOST: { kind: 'literal', value: endpointReservation.host },
              },
            },
          }
        : typedSpec;
      runtimeConfig = resolveServerRuntimeConfig({
        ...serverConfig,
        port: endpointReservation.authorityPort,
        ...(endpointCommandSpec ? { commandSpec: endpointCommandSpec } : {}),
      });
      commandState = runtimeConfig.commandState;
    } catch (error) {
      return {
        ok: false,
        code: error.code || 'server_unreachable',
        error: error.message,
        authorityPort: error.authorityPort || null,
      };
    }
  }

  ensureLogDir();
  const lp = getLogPath(slug, name);
  const logStream = createWriteStream(lp, { flags: 'a' });

  // Resolve the canonical runtime values used both for spawning and durable
  // record matching after an Orbit restart.
  const { command, cwd: effectiveCwd } = runtimeConfig;
  const commandEvidence = activeTyped
    ? `${commandState.record.commandSpec.mode}:${commandState.record.commandSpec.mode === 'exec'
      ? commandState.record.commandSpec.executable
      : commandState.record.commandSpec.shell.family}`
    : 'legacy-desktop-compatibility';
  const venvProbe = activeTyped && commandState.record.commandSpec.mode === 'exec'
    ? commandState.record.commandSpec.executable
    : command;
  const venvPreflight = inspectVenvSpawnPreflight(venvProbe, effectiveCwd, process.platform);

  logStream.write(`\n[${new Date().toISOString()}] Starting: ${commandEvidence}\n`);
  logStream.write(`[${new Date().toISOString()}] [server] ${slug}: serving from ${effectiveCwd}\n`);

  if (venvPreflight?.blocked) {
    endpointReservation?.release();
    logStream.write(`[${new Date().toISOString()}] [server] ${slug}: blocked before spawn — ${venvPreflight.blockedReason}\n`);
    try { logStream.end(); } catch { /* ignore */ }
    state.set(k, {
      status: 'blocked',
      pid: null,
      startTime: null,
      process: null,
      logStream: null,
      config: serverConfig,
      backoff: 1000,
      restartTimer: null,
      slug,
      name,
      crashTimes: prev?.crashTimes || [],
      crashLooped: false,
      stdoutTail: [],
      stderrTail: [],
      lastCrash: prev?.lastCrash || readLastCrash(slug, name),
      blockedReason: venvPreflight.blockedReason,
      blockedHome: venvPreflight.home,
      blockedVenvPath: venvPreflight.venvPath,
      venvWarning: null,
      venvPreflight,
    });
    emitServerEvent({
      type: 'server-blocked',
      project: slug,
      serverName: name,
      reason: venvPreflight.blockedReason,
    });
    return {
      ok: false,
      error: venvPreflight.blockedReason,
      status: 'blocked',
      blockedReason: venvPreflight.blockedReason,
      blockedHome: venvPreflight.home,
      blockedVenvPath: venvPreflight.venvPath,
      venvPreflight,
    };
  }

  // Port conflict check
  if (serverConfig.port && !endpointReservation) {
    const free = await isPortFree(serverConfig.port);
    if (!free) {
      const port = Number(serverConfig.port);
      const pid = await resolvePortHolderPid(port);
      const holder = await inspectPortHolder(pid);
      const registryHolder = listDevServerRecords().find(inspected => (
        inspected.state === 'live'
        && inspected.verified
        && inspected.record?.pid === pid
      ));

      if (registryHolder) {
        const record = registryHolder.record;
        holder.command ||= record.command;
        holder.cwd ||= record.cwd;
        if (registryHolder.slug === String(slug)
          && registryHolder.name === String(name)
          && recordMatchesConfig(record, serverConfig, serverConfig._projectPath)) {
          reconciledProjects.delete(String(slug));
          reconcileDurableServerRecords(slug, [serverConfig]);
          refreshDurableServerEntries(slug);
          const adopted = state.get(k);
          try { logStream.end(); } catch { /* ignore */ }
          if (adopted?.adopted && adopted.pid === pid) {
            return { ok: true, pid, adopted: true, status: 'running' };
          }
        }

        try { logStream.end(); } catch { /* ignore */ }
        return {
          ok: false,
          code: 'port_in_use_orbit_orphan',
          error: `Port ${port} is held by an Orbit server whose saved configuration no longer matches`,
          port,
          pid,
          holder,
        };
      }

      try { logStream.end(); } catch { /* ignore */ }
      return {
        ok: false,
        code: 'port_in_use_foreign',
        error: `Port ${port} is held by a process outside Orbit's dev-server registry`,
        port,
        pid,
        holder,
      };
    }
  }

  // Pre-validate cwd exists before creating state entry
  try {
    validateCwd(effectiveCwd, effectiveCwd);
  } catch (err) {
    endpointReservation?.release();
    logStream.write(`[${new Date().toISOString()}] Spawn failed: ${err.message}\n`);
    return { ok: false, error: `Spawn failed: ${err.message}` };
  }

  const entry = {
    status: 'running',
    readiness: 'starting',
    pid: null,       // set synchronously by onSpawn before spawnAgent returns
    startTime: Date.now(),
    process: null,   // set synchronously by onSpawn before spawnAgent returns
    logStream,
    config: serverConfig,
    backoff: 1000,
    restartTimer: null,
    slug,
    name,
    crashTimes: prev?.crashTimes || [],
    crashLooped: false,
    stdoutTail: [],
    stderrTail: [],
    lastCrash: prev?.lastCrash || readLastCrash(slug, name),
    blockedReason: null,
    blockedHome: null,
    blockedVenvPath: null,
    venvWarning: venvPreflight?.warning || null,
    venvPreflight: venvPreflight ? { ...venvPreflight, blocked: false } : null,
    effectiveCwd,
    commandState,
    commandHandle: null,
    executionId: null,
    processIdentity: null,
    lastTypedResult: null,
    endpoint: null,
    endpointFailure: null,
  };
  state.set(k, entry);

  let spawned;
  try {
    // The authority selected the port with a live native bind. Release the
    // reservation only at the process handoff; endpoint identity never comes
    // from command output or controller state.
    endpointReservation?.release();
    spawned = await spawnDevServerCommand({
      serverConfig: { ...serverConfig, name },
      project: slug,
      runtimeConfig,
      timeoutMs: 24 * 60 * 60 * 1000,
      label: `devserver-${name}:${slug}`,
      onSpawn: (child, handle) => {
        entry.process = child;
        entry.commandHandle = handle || null;
        entry.executionId = handle?.executionId || randomUUID();
        entry.processIdentity = handle?.processIdentity || localProcessIdentity(child.pid);
        entry.pid = child.pid;
      },
      onStdout: (chunk) => {
        const clean = redactServerOutput(chunk);
        appendTail(entry.stdoutTail, clean);
        try { logStream.write(clean); } catch { /* stream closed */ }
      },
      onStderr: (chunk) => {
        const clean = redactServerOutput(chunk);
        appendTail(entry.stderrTail, clean);
        try { logStream.write(clean); } catch { /* stream closed */ }
      },
    });
  } catch (err) {
    endpointReservation?.release();
    state.delete(k);
    try { logStream.end(); } catch { /* ignore */ }
    return {
      ok: false,
      code: err.code || 'failed_to_spawn',
      error: err.message,
      commandState: err.commandState || commandState,
    };
  }
  const agentPromise = spawned.promise;

  // onSpawn fires synchronously inside spawnDevServerCommand's Promise constructor,
  // so entry.pid is set by the time the assignment above completes.
  // If it's still null, the child could not be created before onSpawn.
  if (!entry.pid) {
    endpointReservation?.release();
    state.delete(k);
    const terminal = await agentPromise.catch(() => null);
    return {
      ok: false,
      code: terminal?.typedResult?.outcome || 'failed_to_spawn',
      error: terminal?.typedResult?.error?.message || 'Spawn failed',
      typedResult: terminal?.typedResult || null,
      commandState,
    };
  }

  if (endpointReservation) {
    try {
      entry.endpoint = managedServerEndpointAuthority.beginExecution(endpointReservation, {
        executionId: entry.executionId,
        processIdentity: entry.processIdentity,
        processTreeIdentity: process.platform === 'win32' ? `pid:${entry.pid}` : `pgid:${entry.pid}`,
      });
    } catch (error) {
      if (entry.commandHandle) void entry.commandHandle.cancel();
      else signalCompatibilityTree(entry, true);
      state.delete(k);
      agentPromise.catch(() => {});
      return {
        ok: false,
        code: error.code || 'operation_interrupted',
        error: error.message,
      };
    }
  }

  try {
    writeDevServerRecord(slug, name, {
      pid: entry.pid,
      command: commandEvidence,
      executionId: entry.executionId,
      processIdentity: entry.processIdentity,
      processTreeIdentity: process.platform === 'win32' ? `pid:${entry.pid}` : `pgid:${entry.pid}`,
      commandSpecDigest: commandState.record.commandMigration?.sourceDigest || null,
      commandMode: commandState.commandMode,
      cwd: effectiveCwd,
      port: runtimeConfig.port,
      startedAt: new Date(entry.startTime).toISOString(),
      logPath: lp,
      endpoint: entry.endpoint,
    });
  } catch (err) {
    if (entry.commandHandle) void entry.commandHandle.cancel();
    else {
      try { entry.process?.kill('SIGTERM'); } catch { /* ignore */ }
    }
    try { entry.logStream?.end(); } catch { /* ignore */ }
    state.delete(k);
    agentPromise.catch(() => {});
    return { ok: false, error: `Spawn registry failed: ${err.message}` };
  }

  agentPromise.then((result) => {
    const e = state.get(k);
    // A completed prior execution must never mutate, delete, or restart the
    // replacement generation now stored under the same logical server key.
    if (!e || e !== entry) return;

    writeLog(e, `Process exited: code=${result.code} signal=${result.signal}`);
    e.lastTypedResult = result.typedResult || null;

    if (e.status === 'stopping' || e.status === 'stopped') {
      deleteDevServerRecord(slug, name, e.pid);
      try { e.logStream?.end(); } catch { /* ignore */ }
      e.logStream = null;
      e.status = 'stopped';
      e.pid = null;
      e.process = null;
      e.startTime = null;
      return;
    }

    const nonRestartable = new Set([
      'failed_to_spawn',
      'node_unavailable',
      'command_protocol_unsupported',
      'command_platform_incompatible',
      'executable_missing',
      'unsafe_executable',
      'unsafe_cwd',
      'secret_unavailable',
      'node_lost',
    ]);
    if (nonRestartable.has(result.typedResult?.outcome)) {
      e.status = 'blocked';
      e.blockedReason = result.typedResult.error?.message || `Typed execution failed: ${result.typedResult.outcome}`;
      deleteDevServerRecord(slug, name, e.pid);
      e.pid = null;
      e.process = null;
      e.startTime = null;
      writeLog(e, `Auto-restart suppressed after ${result.typedResult.outcome}.`);
      return;
    }

    const now = Date.now();
    e.crashTimes.push(now);
    e.crashTimes = e.crashTimes.filter(t => now - t < 10000);

    e.status = 'crashed';
    deleteDevServerRecord(slug, name, e.pid);
    if (result.code !== 0 || result.signal) {
      writeCrashRecord(e, result, effectiveCwd, commandEvidence);
    }
    e.pid = null;
    e.process = null;
    e.startTime = null;

    // #2261 — unexpected exit → server-crash notification event
    emitServerEvent({
      type: 'server-crash',
      project: slug,
      serverName: name,
      exitCode: (result && typeof result.code === 'number') ? result.code : undefined,
    });

    if (e.crashTimes.length >= 3) {
      e.crashLooped = true;
      e.status = 'crash_loop';
      writeLog(e, 'Server crashed 3 times in a row. Stopping auto-restart.');
      return;
    }

    const backoffMs = e.backoff;
    const nextBackoff = Math.min(backoffMs * 2, 30000);

    writeLog(e, `Auto-restart in ${backoffMs / 1000}s…`);

    e.restartTimer = setTimeout(async () => {
      const current = state.get(k);
      if (!current || current.status !== 'crashed') return;
      current.backoff = nextBackoff;
      await startServer(slug, name, serverConfig);
    }, backoffMs);
  }).catch((err) => {
    const e = state.get(k);
    if (!e || e !== entry) return;

    writeLog(e, `Process error: ${err.message}`);

    if (e.status === 'stopping' || e.status === 'stopped') {
      deleteDevServerRecord(slug, name, e.pid);
      try { e.logStream?.end(); } catch { /* ignore */ }
      e.logStream = null;
      e.status = 'stopped';
      e.pid = null;
      e.process = null;
      e.startTime = null;
      return;
    }

    e.status = 'crashed';
    deleteDevServerRecord(slug, name, e.pid);
    writeCrashRecord(e, { code: null, signal: null }, effectiveCwd, commandEvidence);
    e.pid = null;
    e.process = null;
    e.startTime = null;

    // #2261 — spawn/process error → server-crash notification event
    emitServerEvent({ type: 'server-crash', project: slug, serverName: name });
  });

  // Reset backoff and crash counter after 10s stable uptime.
  setTimeout(() => {
    const e = state.get(k);
    if (e?.status === 'running') {
      e.backoff = 1000;
      e.crashTimes = [];
    }
  }, 10000);

  // Preserve crash history, but stop presenting the last crash as current once
  // this exact process has remained healthy for the full stability threshold.
  entry.stabilityTimer = setTimeout(() => {
    const e = state.get(k);
    if (e === entry && e.status === 'running') supersedeLastCrash(e);
  }, CRASH_STABILITY_THRESHOLD_MS);
  entry.stabilityTimer.unref?.();

  // #2261 — surface the lifecycle event to the SSE stream (Apollo notification cards)
  emitServerEvent({
    type: 'server-started',
    project: slug,
    serverName: name,
    port: serverConfig.port || undefined,
  });
  beginReadinessCheck(entry, runtimeConfig.port);

  return {
    ok: true,
    pid: entry.pid,
    executionId: entry.executionId,
    commandMode: commandState.commandMode,
    migrationState: commandState.migrationState,
    endpoint: entry.endpoint,
  };
}

export async function startServerFromWorktree(slug, name, serverConfig, worktreePath) {
  ensureLogDir();
  const lp = getLogPath(slug, name);
  const projectPath = serverConfig._projectPath;
  const worktreeNM = join(worktreePath, 'node_modules');
  const projectNM = projectPath ? join(projectPath, 'node_modules') : null;

  if (projectNM && existsSync(projectNM)) {
    const linked = await linkCanonicalDependenciesInWorker(projectPath, worktreePath);
    if (!linked.linked) {
      appendFileSync(lp, `[${new Date().toISOString()}] [sandbox] ${linked.error || 'linked dependencies refused'}\n`);
      return { ok: false, error: linked.error || 'linked dependencies refused' };
    }
  } else if (!existsSync(worktreeNM)) {
      appendFileSync(lp, `[${new Date().toISOString()}] [sandbox] node_modules missing in registered project; running npm install --prefer-offline\n`);
      const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm';
      const args = process.platform === 'win32' ? ['/c', 'npm', 'install', '--prefer-offline'] : ['install', '--prefer-offline'];
      const install = await spawnAgent({
        cmd,
        args,
        cwd: worktreePath,
        projectRoot: worktreePath,
        env: buildChildEnv(serverConfig.env),
        timeoutMs: 10 * 60 * 1000,
        label: `sandbox-preview-install-${name}:${slug}`,
        onStdout: (chunk) => appendFileSync(lp, chunk),
        onStderr: (chunk) => appendFileSync(lp, chunk),
      });
      if (install.code !== 0) {
        return { ok: false, error: `npm install failed with code ${install.code}` };
      }
  }

  const port = serverConfig.port;
  const worktreeCommandSpec = serverConfig.commandSpec?.mode === 'exec' && port
    ? {
        ...serverConfig.commandSpec,
        cwd: { base: 'project', relative: serverConfig.commandSpec.cwd?.relative || '.' },
        environment: {
          ...serverConfig.commandSpec.environment,
          set: {
            ...serverConfig.commandSpec.environment?.set,
            PORT: { kind: 'literal', value: String(port) },
          },
        },
      }
    : serverConfig.commandSpec;
  const result = await startServer(slug, name, {
    ...serverConfig,
    commandSpec: worktreeCommandSpec,
    cwd: serverConfig.commandSpec?.cwd?.relative || '.',
    _authorityProjectRoot: worktreePath,
    env: {
      ...(serverConfig.env || {}),
      ...(port ? { PORT: String(port) } : {}),
    },
  });
  if (!result.ok) return result;
  const entry = state.get(key(slug, name));
  return { ...result, process: entry?.process || null };
}

/**
 * Stop a managed server process.
 */
export function stopServer(slug, name, control = null) {
  const k = key(slug, name);
  const entry = state.get(k);
  if (entry?.status === 'stopped') {
    return { ok: true, alreadyStopped: true };
  }
  if (!entry) {
    return { ok: false, error: `Server '${name}' is not running` };
  }
  if (entry.orphaned) {
    return { ok: false, error: `Server '${name}' is orphaned because its durable record does not match current config` };
  }

  let endpointControl = null;
  if (entry.endpoint) {
    if (!control?.authenticated) {
      return { ok: false, code: 'authentication_failed', error: 'An authenticated exact-stop request is required.' };
    }
    try {
      endpointControl = managedServerEndpointAuthority.assertLiveControl(slug, name, control);
    } catch (error) {
      return { ok: false, code: error.code || 'operation_interrupted', error: error.message };
    }
    const inspected = inspectDevServerRecord(slug, name);
    if (inspected.state !== 'live'
        || !inspected.verified
        || !exactEndpointOwnerVerified(entry, inspected.record)
        || inspected.record.serverId !== endpointControl.serverId) {
      entry.status = 'interrupted';
      entry.endpointFailure = {
        code: 'operation_interrupted',
        message: 'Exact process, tree, listener, namespace, and generation ownership could not be verified.',
      };
      return { ok: false, code: 'operation_interrupted', error: entry.endpointFailure.message };
    }
  } else if (isWslNodeMode()) {
    return { ok: false, code: 'authentication_failed', error: 'WSL managed servers require an authenticated endpoint owner.' };
  }

  if (entry.restartTimer) {
    clearTimeout(entry.restartTimer);
    entry.restartTimer = null;
  }
  if (entry.readinessTimer) {
    clearTimeout(entry.readinessTimer);
    entry.readinessTimer = null;
  }

  entry.status = 'stopping';

  try {
    if (entry.commandHandle) {
      void entry.commandHandle.cancel();
    } else if (entry.process && !entry.process.killed) {
      const compatibilityProcess = entry.process;
      signalCompatibilityTree({ process: compatibilityProcess }, true);
    } else if (entry.adopted && entry.pid) {
      const inspected = inspectDevServerRecord(slug, name);
      if (inspected.state !== 'live' || !inspected.verified || inspected.record?.pid !== entry.pid) {
        entry.status = 'running';
        return { ok: false, error: `Server '${name}' PID record is no longer valid` };
      }
      if (process.platform === 'win32') process.kill(entry.pid, 'SIGTERM');
      else process.kill(-entry.pid, 'SIGTERM');
      const adoptedPid = entry.pid;
      const adoptedIdentity = inspected.record.processIdentity;
      setTimeout(() => {
        if (localProcessIdentityMatches(adoptedIdentity)) {
          try {
            if (process.platform === 'win32') process.kill(adoptedPid, 'SIGKILL');
            else process.kill(-adoptedPid, 'SIGKILL');
          } catch { /* already exited */ }
        }
      }, 5000).unref?.();
    }
    deleteDevServerRecord(slug, name, entry.endpoint ? {
      pid: entry.pid,
      executionId: entry.endpoint.executionId,
      processStartIdentity: entry.endpoint.processStartIdentity,
      endpointGeneration: entry.endpoint.endpointGeneration,
    } : entry.pid);
    entry.status = 'stopped';
    entry.pid = null;
    entry.process = null;
    entry.startTime = null;
    entry.crashTimes = [];
    entry.crashLooped = false;
    writeLog(entry, 'Stopped by Orbit.');
    try { entry.logStream?.end(); } catch { /* ignore */ }
    entry.logStream = null;
    if (entry.endpoint) {
      const terminal = managedServerEndpointAuthority.completeStop(slug, name, control);
      entry.endpoint = managedServerEndpointAuthority.status(slug, name)?.endpoint || entry.endpoint;
      return { ok: true, terminal, endpoint: entry.endpoint };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Remove a server entry from in-memory state (used when deleting from config).
 * Stops the process first if it's running.
 */
export function removeServerFromState(slug, name) {
  const k = key(slug, name);
  const entry = state.get(k);
  if (!entry) return;
  if (entry.restartTimer) { clearTimeout(entry.restartTimer); entry.restartTimer = null; }
  if (entry.readinessTimer) { clearTimeout(entry.readinessTimer); entry.readinessTimer = null; }
  try {
    if (entry.process && !entry.process.killed) entry.process.kill('SIGTERM');
  } catch { /* ignore */ }
  if (entry.process) deleteDevServerRecord(slug, name, entry.pid);
  state.delete(k);
}

/**
 * Restart a managed server process.
 */
export async function restartServer(slug, name, serverConfig, control = null) {
  const k = key(slug, name);
  const existing = state.get(k);
  if (existing?.status === 'running') {
    const terminal = existing.commandHandle?.result || null;
    const stopped = stopServer(slug, name, control);
    if (!stopped.ok) return stopped;
    if (terminal) {
      await Promise.race([
        terminal.catch(() => null),
        new Promise(resolveWait => setTimeout(resolveWait, 7000)),
      ]);
    } else {
      await new Promise(resolveWait => setTimeout(resolveWait, 500));
    }
  }
  return startServer(slug, name, serverConfig);
}

/**
 * Get current status of all managed servers (or one project's servers).
 * @param {string} [slug] - filter by project slug (optional)
 */
function currentServerConfigs(slug, configuredServers) {
  if (Array.isArray(configuredServers)) {
    return new Map([[String(slug), { path: configuredServers[0]?._projectPath || null, servers: configuredServers }]]);
  }
  let projects;
  try {
    projects = loadConfig().projects || {};
  } catch (error) {
    const entries = [...state.values()].filter(entry => (
      entry.config && (slug == null || entry.slug === String(slug))
    ));
    if (!entries.length) throw error;
    projects = {};
    for (const entry of entries) {
      if (!projects[entry.slug]) {
        projects[entry.slug] = {
          path: entry.config._projectPath || null,
          servers: [],
        };
      }
      projects[entry.slug].servers.push(entry.config);
    }
  }
  if (slug == null) return new Map(Object.entries(projects));
  return new Map([[String(slug), projects[String(slug)] || { servers: [] }]]);
}

function recordMatchesConfig(record, serverConfig, projectPath) {
  if (!serverConfig) return false;
  const expected = resolveServerRuntimeConfig(serverConfig, projectPath);
  const executable = expected.commandState.migrationState === 'migrated_exec_active'
    || (expected.commandState.record.commandMigration?.compatibilityAllowed === true
      && expected.authority.nodeKind === 'desktop');
  if (!executable) return false;
  const typed = expected.commandState.record.commandSpec;
  const commandIdentity = typed
    ? `${typed.mode}:${typed.mode === 'exec' ? typed.executable : typed.shell.family}`
    : expected.command;
  if (record.registryVersion === 3) {
    return (record.command === commandIdentity)
      && record.commandMode === expected.commandState.commandMode
      && resolve(record.cwd) === expected.cwd
      && record.port === record.authorityPort
      && record.reservationClass === 'managed_server';
  }
  return record.registryVersion === 2
    && (record.command === commandIdentity
      || (record.commandMode === 'legacy' && record.command === 'legacy-desktop-compatibility')
      || (record.commandMode === 'legacy' && record.command === expected.command))
    && (record.commandMode === expected.commandState.commandMode || record.commandMode === 'legacy')
    && (record.commandSpecDigest === expected.commandState.record.commandMigration?.sourceDigest
      || record.commandMode === 'legacy')
    && resolve(record.cwd) === expected.cwd
    && record.port === expected.port;
}

function reconcileDurableServerRecords(slug, configuredServers) {
  if (slug != null && reconciledProjects.has(String(slug))) return;
  const projects = currentServerConfigs(slug, configuredServers);
  const projectSlugs = slug == null
    ? new Set([...projects.keys(), ...listDevServerRecords().map(item => item.slug)])
    : new Set([String(slug)]);

  for (const projectSlug of projectSlugs) {
    if (reconciledProjects.has(projectSlug)) continue;
    const project = projects.get(projectSlug) || { servers: [] };
    const configs = new Map((project.servers || []).map(config => [config.name, config]));

    for (const inspected of listDevServerRecords(projectSlug)) {
      if (inspected.state === 'stale') {
        reapDeadDevServerRecord(inspected.slug, inspected.name, inspected);
        continue;
      }
      if (inspected.state !== 'live' || !inspected.verified) continue;

      const record = inspected.record;
      const serverConfig = configs.get(inspected.name);
      const k = key(inspected.slug, inspected.name);
      if (state.has(k)) continue;

      const matched = recordMatchesConfig(record, serverConfig, project.path);
      let endpointReconciliation = null;
      if (record.registryVersion === 3) {
        const listenerPid = resolvePortHolderPidSync(record.authorityPort);
        const listenerOwned = listenerPid === record.pid || linuxProcessGroup(listenerPid) === record.pid;
        endpointReconciliation = managedServerEndpointAuthority.reconcile(inspected.slug, inspected.name, {
          owner: matched && listenerOwned ? 'verified' : 'unverifiable',
          executionId: record.executionId,
          processStartIdentity: record.processStartIdentity,
          processTreeIdentity: record.processTreeIdentity,
          listenerIdentity: listenerOwned
            ? `listener:${opaqueProcessStartIdentity(localProcessIdentity(listenerPid))}`
            : null,
          networkNamespaceId: record.networkNamespaceId,
          endpointGeneration: record.endpointGeneration,
        });
      }
      const authorityOwned = matched
        && (record.registryVersion !== 3 || endpointReconciliation?.state === 'preserved');
      const authorityRoot = serverConfig?._authorityProjectRoot || project.path || record.cwd;
      const commandState = serverConfig
        ? managedServerCommandState(serverConfig, {
            projectRoot: authorityRoot,
            authority: managedServerAuthority(authorityRoot),
          })
        : null;
      const config = serverConfig
        ? { ...serverConfig, _projectPath: project.path }
        : { command: record.command, cwd: record.cwd, port: record.port };
      state.set(k, {
        status: authorityOwned ? 'running' : (record.registryVersion === 3 ? 'interrupted' : 'orphaned'),
        pid: record.pid,
        startTime: Date.parse(record.startedAt) || null,
        process: null,
        logStream: null,
        config,
        backoff: 1000,
        restartTimer: null,
        slug: inspected.slug,
        name: inspected.name,
        crashTimes: [],
        crashLooped: false,
        stdoutTail: [],
        stderrTail: [],
        lastCrash: readLastCrash(inspected.slug, inspected.name),
        blockedReason: null,
        blockedHome: null,
        blockedVenvPath: null,
        venvWarning: null,
        venvPreflight: null,
        effectiveCwd: record.cwd,
        commandState,
        commandHandle: null,
        executionId: record.executionId || null,
        processIdentity: record.processIdentity || null,
        lastTypedResult: null,
        readiness: authorityOwned ? 'ready' : (record.registryVersion === 3 ? 'interrupted' : null),
        endpoint: endpointReconciliation?.endpoint || null,
        endpointFailure: endpointReconciliation?.state === 'interrupted'
          ? { code: 'operation_interrupted', message: 'Durable server ownership could not be fully verified.' }
          : null,
        adopted: authorityOwned,
        orphaned: !authorityOwned && record.registryVersion !== 3,
        durableRecord: record,
      });
    }
    reconciledProjects.add(projectSlug);
  }
}

function refreshDurableServerEntries(slug) {
  for (const [k, entry] of state) {
    if (slug != null && entry.slug !== String(slug)) continue;
    if (!entry.adopted && !entry.orphaned) continue;
    const inspected = inspectDevServerRecord(entry.slug, entry.name);
    if (inspected.state === 'live' && inspected.verified && inspected.record?.pid === entry.pid) continue;
    if (inspected.state === 'stale') reapDeadDevServerRecord(entry.slug, entry.name, inspected);
    state.delete(k);
  }
}

export function getServerStatuses(slug, configuredServers = null) {
  reconcileDurableServerRecords(slug, configuredServers);
  refreshDurableServerEntries(slug);
  const results = [];
  for (const [k, entry] of state) {
    if (slug && entry.slug !== slug) continue;
    const orphanDetails = entry.orphaned ? {
      pid: entry.durableRecord.pid,
      command: entry.durableRecord.command,
      cwd: entry.durableRecord.cwd,
      port: entry.durableRecord.port,
      startedAt: entry.durableRecord.startedAt,
      logPath: entry.durableRecord.logPath,
    } : undefined;
    results.push({
      slug: entry.slug,
      name: entry.name,
      status: entry.status,
      pid: entry.pid,
      port: entry.endpoint?.authorityPort ?? entry.durableRecord?.port ?? entry.config.port ?? null,
      uptime: entry.startTime ? formatUptime(entry.startTime) : null,
      command: entry.durableRecord?.command || entry.config.command,
      commandMode: entry.commandState?.commandMode || entry.durableRecord?.commandMode || 'legacy',
      migrationState: entry.commandState?.migrationState || entry.config.commandMigration?.state || null,
      approvalRequired: entry.commandState?.approvalRequired || false,
      platformBinding: entry.commandState?.platformBinding || entry.config.commandSpec?.owner?.platform || null,
      disabledReason: entry.commandState?.disabledReason || null,
      executionId: entry.executionId || entry.durableRecord?.executionId || null,
      lastTypedResult: entry.lastTypedResult || null,
      readiness: entry.readiness || null,
      endpoint: entry.endpoint || null,
      endpointFailure: entry.endpointFailure || null,
      authorityNodeId: entry.endpoint?.authorityNodeId || null,
      authorityPort: entry.endpoint?.authorityPort || null,
      bindClass: entry.endpoint?.bindClass || null,
      endpointGeneration: entry.endpoint?.endpointGeneration || null,
      cwd: entry.durableRecord?.cwd || entry.effectiveCwd || null,
      log_path: entry.durableRecord?.logPath || getLogPath(entry.slug, entry.name),
      adopted: entry.adopted || false,
      orphaned: entry.orphaned || false,
      processState: entry.orphaned ? 'orphaned' : entry.adopted ? 'adopted' : entry.status,
      orphanDetails,
      crashLooped: entry.crashLooped || false,
      lastCrash: entry.lastCrash || readLastCrash(entry.slug, entry.name),
      blockedReason: entry.blockedReason || null,
      blockedHome: entry.blockedHome || null,
      blockedVenvPath: entry.blockedVenvPath || null,
      venvWarning: entry.venvWarning || null,
      venvPreflight: entry.venvPreflight || null,
    });
  }
  return results;
}

/**
 * Tail the log file for a server.
 * @param {string} slug
 * @param {string} name
 * @param {number} [lines=50]
 */
function stripAnsi(str) {
  return str
    .replace(/\x1B\[[0-9;]*[mGKHFABCDEFsuJr]/g, '')
    .replace(/\x1B\[[?][0-9;]*[lh]/g, '')
    .replace(/\x1B[@-Z\\-_]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

export function getServerLogs(slug, name, lines = 50) {
  const lp = getLogPath(slug, name);
  if (!existsSync(lp)) return [];
  try {
    // Server logs are untrusted in size: a previous 762 MB log made a full
    // read exceed V8's single-allocation limit. A 256 KiB suffix covers far
    // more than the UI's default 50 lines while placing a hard memory bound on
    // this hot path.
    const tailWindowBytes = 256 * 1024;
    const size = statSync(lp).size;
    const bytesToRead = Math.min(size, tailWindowBytes);
    const start = size - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    const fd = openSync(lp, 'r');
    let bytesRead;
    try {
      bytesRead = readSync(fd, buffer, 0, bytesToRead, start);
    } finally {
      closeSync(fd);
    }
    let content = buffer.subarray(0, bytesRead).toString('utf8');
    // A suffix can start halfway through a line. It was never a complete log
    // entry, so discard it rather than returning a misleading fragment.
    if (start > 0) {
      const firstNewline = content.indexOf('\n');
      content = firstNewline === -1 ? '' : content.slice(firstNewline + 1);
    }
    return content.split('\n').slice(-Math.max(lines, 1)).map(stripAnsi);
  } catch {
    return [];
  }
}

/**
 * Stop all managed processes — call on Orbit shutdown.
 */
export function stopAll() {
  for (const entry of state.values()) {
    if (entry.status === 'running' && entry.process) {
      if (entry.commandHandle) void entry.commandHandle.cancel();
      else signalCompatibilityTree(entry, false);
      deleteDevServerRecord(entry.slug, entry.name, entry.pid);
    }
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    if (entry.readinessTimer) clearTimeout(entry.readinessTimer);
  }
  state.clear();
}

export function _resetServerStateForTests() {
  for (const entry of state.values()) {
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    if (entry.readinessTimer) clearTimeout(entry.readinessTimer);
    if (entry.commandHandle) void entry.commandHandle.cancel();
    else {
      try { signalCompatibilityTree(entry, true); } catch { /* ignore */ }
    }
    try { entry.logStream?.end?.(); } catch { /* ignore */ }
    if (!entry.orphaned) deleteDevServerRecord(entry.slug, entry.name, entry.pid);
  }
  state.clear();
  reconciledProjects.clear();
}

// Simulates an abrupt Orbit restart without signaling surviving children.
export function _clearServerStateForTests() {
  for (const entry of state.values()) {
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    if (entry.readinessTimer) clearTimeout(entry.readinessTimer);
    try { entry.logStream?.end?.(); } catch { /* ignore */ }
  }
  state.clear();
  reconciledProjects.clear();
}
