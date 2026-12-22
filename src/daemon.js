// ============================================================
// Orbit — Daemon Management
// ============================================================
// Handles forking the server as a background process,
// writing/reading/cleaning the PID file, and killing the daemon.
// PID file lives at the canonical Orbit PID file (global, not per-project).

import { spawn } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { orbitDir, serverPid } from './paths.js';
import { isProcessAlive } from './utils/process-alive.js';

export { isProcessAlive } from './utils/process-alive.js';

function getDaemonExecPath() {
  if (process.versions.electron) {
    return process.execPath;
  }
  try {
    const __dirname = dirname(fileURLToPath(import.meta.url));
    const projectRoot = join(__dirname, '..');
    const electronDist = join(projectRoot, 'node_modules', 'electron', 'dist');
    if (process.platform === 'win32') {
      const winPath = join(electronDist, 'electron.exe');
      if (existsSync(winPath)) return winPath;
    } else if (process.platform === 'darwin') {
      const macPath = join(electronDist, 'Electron.app', 'Contents', 'MacOS', 'Electron');
      if (existsSync(macPath)) return macPath;
    } else {
      const linuxPath = join(electronDist, 'electron');
      if (existsSync(linuxPath)) return linuxPath;
    }
  } catch { /* fallback */ }
  return process.execPath;
}


function getOrbitDir() {
  return orbitDir;
}

// Escape a value for use inside a PowerShell single-quoted string.
function psq(val) {
  return String(val).replace(/'/g, "''");
}

function pidFilePath() {
  return serverPid;
}

/**
 * Write the PID file with process info.
 * @param {object} info — { pid, port }
 */
export function writePidFile(info) {
  mkdirSync(getOrbitDir(), { recursive: true });
  writeFileSync(pidFilePath(), JSON.stringify(info, null, 2), 'utf8');
}

/**
 * Read the PID file. Returns null if not found or invalid.
 * @returns {object|null}
 */
export function readPidFile() {
  try {
    const raw = readFileSync(pidFilePath(), 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Remove the PID file.
 */
export function cleanPidFile() {
  try {
    unlinkSync(pidFilePath());
  } catch { /* already gone */ }
}

/**
 * Kill a process by PID.
 * @param {number} pid
 * @returns {boolean} true if killed successfully
 */
export function killProcess(pid) {
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch {
    return false;
  }
}

/**
 * Fork the server as a detached background process.
 * The forked process reads project config from the canonical Orbit config file.
 * @param {object} config
 * @param {number} config.port
 * @param {string|null} config.token
 */
export function forkDaemon(config) {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const serverScript = join(__dirname, 'index.js');
  const workDir = homedir();
  const daemonExecPath = getDaemonExecPath();

  const args = [
    'start',
    '--foreground',
    '--port', String(config.port),
  ];

  if (config.token) {
    args.push('--token', config.token);
  }

  let child;

  if (process.platform === 'win32') {
    // On Windows, detached processes don't survive parent exit reliably.
    // Use PowerShell Start-Process via a unique temp .ps1 script (HIGH-006).
    // All values embedded in the script are escaped via psq() for PowerShell
    // single-quoted strings. The spawnSync call uses discrete args (shell: false).
    const orbitDir = getOrbitDir();
    mkdirSync(orbitDir, { recursive: true });
    const uniqueId = randomBytes(8).toString('hex');
    const ps1Path = join(orbitDir, `_start_${uniqueId}.ps1`);

    const ps1Lines = [
      `$env:ELECTRON_RUN_AS_NODE = '1'`,
      `$env:ORBIT_SERVER_MODE = '1'`,
      `$n = '${psq(daemonExecPath)}'`,
      `$s = '"${psq(serverScript)}"'`,
      `$w = '${psq(workDir)}'`,
      `$a = @($s, ${args.map(a => `'"${psq(a)}"'`).join(',')})`,
      `$p = Start-Process -FilePath $n -ArgumentList $a -WorkingDirectory $w -WindowStyle Hidden -PassThru`,
      `$p.Id`,
    ];
    writeFileSync(ps1Path, ps1Lines.join('\r\n'), 'utf8');

    try {
      const result = spawnSync(
        'powershell.exe',
        ['-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1Path],
        {
          encoding: 'utf8',
          cwd: workDir,
          shell: false,
          windowsHide: true,
        }
      );
      const pid = parseInt((result.stdout || '').trim(), 10);
      if (!isNaN(pid) && pid > 0) {
        writePidFile({ pid, port: config.port });
        return pid;
      }
    } finally {
      try { unlinkSync(ps1Path); } catch { /* */ }
    }

    // Fallback: write PID 0
    writePidFile({ pid: 0, port: config.port });
    return 0;
  }

  // Unix: standard fork+detach
  child = spawn(daemonExecPath, [serverScript, ...args], {
    detached: true,
    stdio: 'ignore',
    cwd: workDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORBIT_SERVER_MODE: '1' },
  });
  child.unref();

  writePidFile({ pid: child.pid, port: config.port });
  return child.pid;
}
