// ============================================================
// Orbit — PTY Manager (Main Process)
// ============================================================
// Manages terminal sessions via node-pty (PowerShell on Windows,
// default shell on macOS/Linux).
// Each session is identified by a UUID tabId from the renderer.
// IPC bridges data between xterm.js (renderer) and node-pty (main).
//
// node-pty is Orbit's single canonical PTY implementation. Its Electron-ABI
// native binary is rebuilt by the scoped postinstall and unpacked from ASAR.

const path = require('path');
const fs = require('fs');
const os = require('os');

let Sentry = null;
try { Sentry = require('@sentry/electron/main'); } catch { Sentry = null; }

function captureException(err, context = {}) {
  try {
    if (!Sentry || typeof Sentry.captureException !== 'function') return;
    Sentry.withScope((scope) => {
      scope.setContext('orbit', context);
      Sentry.captureException(err instanceof Error ? err : new Error(String(err)));
    });
  } catch { /* ignore */ }
}

let pty = null;
let ptyLoadError = null;

try {
  pty = require('node-pty');
} catch (err) {
  ptyLoadError = err.message || 'node-pty failed to load';
  console.error(`[pty-manager] node-pty load failed: ${ptyLoadError}`);
  captureException(err, { surface: 'pty-load' });
}

const sessions = new Map();
let sessionWorktreeModulePromise = null;
let onSessionActivityChange = null;

function notifySessionActivityChange() {
  try { onSessionActivityChange?.(sessions.size); } catch (error) {
    console.debug('[pty-manager] session activity callback failed', error);
  }
}

function getSessionWorktreeModule() {
  if (!sessionWorktreeModulePromise) {
    sessionWorktreeModulePromise = import('../src/session-worktree-isolation.js');
  }
  return sessionWorktreeModulePromise;
}

// Orbit's embedded terminal is unconditionally dark (TERMINAL_THEME in
// dashboard.html paints on #2a2520). A Claude Code session inherits the user's
// GLOBAL theme from ~/.claude/settings.json, so a user who runs light in their
// own terminal gets syntax highlighting chosen for a WHITE background rendered
// on our dark panel — dark navy / slate on near-black, effectively unreadable.
// Only the structural chrome stays legible, because that goes through the ANSI
// palette we control while highlighting does not.
//
// Force dark for ORBIT-SPAWNED sessions only, via --settings (additive, so
// everything else in the user's settings still applies). Their own terminal
// preference is left untouched.
//
// A FILE rather than inline JSON: the launch line below is joined into a string
// and handed to zsh / PowerShell / cmd, and `{"theme":"dark"}` needs different
// quoting in each. A path avoids the whole problem.
function claudeForcedThemeArgs() {
  try {
    const dir = process.env.ORBIT_CONFIG_DIR || path.join(os.homedir(), '.orbit');
    const file = path.join(dir, 'claude-cli-settings.json');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`, 'utf8');
    return ['--settings', file.includes(' ') ? `"${file}"` : file];
  } catch (err) {
    // Theming must never be the reason a terminal fails to open.
    console.error(`[pty-manager] could not write forced-theme settings: ${err?.message || err}`);
    return [];
  }
}
const exitBuffer = new Map(); // Buffers exit events for tabs not yet ready

function init(ipcMain, { onSessionActivityChange: onActivityChange } = {}) {
  onSessionActivityChange = typeof onActivityChange === 'function' ? onActivityChange : null;
  notifySessionActivityChange();
  if (!pty) {
    console.warn(`[pty-manager] Skipping IPC handler registration — node-pty unavailable: ${ptyLoadError}`);
    return;
  }

  ipcMain.handle('pty:create', async (e, { tabId, cwd, cols, rows, command, args: cmdArgs }) => {
    return createSession(tabId, cwd, cols, rows, e.sender, command, cmdArgs);
  });

  ipcMain.on('pty:write', (e, { tabId, data }) => {
    writeToSession(tabId, data);
  });

  ipcMain.on('pty:resize', (e, { tabId, cols, rows }) => {
    resizeSession(tabId, cols, rows);
  });

  ipcMain.on('pty:kill', (e, { tabId }) => {
    killSession(tabId);
  });

  ipcMain.on('pty:ready', (e, { tabId }) => {
    // If the process already exited before renderer was ready, send the buffered exit
    if (exitBuffer.has(tabId)) {
      e.sender.send(`pty:exit:${tabId}`);
      exitBuffer.delete(tabId);
    }
  });

  console.log('[pty-manager] Initialized — node-pty available');
}

/**
 * Resolve the best shell for the current platform.
 * Windows: prefer pwsh.exe (PowerShell 7+) over powershell.exe (5.1), fallback to cmd.exe.
 * macOS/Linux: use $SHELL or fallback to /bin/bash.
 */
function resolveShell() {
  if (process.platform === 'win32') {
    const candidates = ['pwsh.exe', 'powershell.exe'];
    for (const s of candidates) {
      try {
        require('../src/managed-child-process.cjs').execSync(`where ${s}`, { stdio: 'ignore', windowsHide: true });
        return s;
      } catch { /* not found, try next */ }
    }
    return 'cmd.exe';
  }
  // macOS / Linux — use the user's default shell
  return process.env.SHELL || '/bin/bash';
}

/**
 * Resolve the full path to the Claude CLI executable.
 * Returns null if not found.
 */
function resolveClaudeCli() {
  if (process.platform === 'win32') {
    try {
      const out = require('../src/managed-child-process.cjs').execSync('where claude', { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const first = (out || '').trim().split('\n')[0].trim();
      if (first) return first;
    } catch { /* not found */ }
  } else {
    try {
      const out = require('../src/managed-child-process.cjs').execSync('which claude', { encoding: 'utf8', timeout: 5000 });
      const first = (out || '').trim().split('\n')[0].trim();
      if (first) return first;
    } catch { /* not found */ }
    const candidates = [
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      path.join(os.homedir(), '.local', 'bin', 'claude'),
    ];
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch { /* skip */ }
    }
  }
  return null;
}

/**
 * Create a new PTY session for a tab.
 * @param {string} tabId - UUID identifying the terminal tab
 * @param {string|null} cwd - Working directory (project path or null for home)
 * @param {number} cols - Terminal columns
 * @param {number} rows - Terminal rows
 * @param {Electron.WebContents} webContents - Renderer to send data to
 * @param {string} [command] - Optional command to spawn instead of a shell (e.g. 'claude')
 * @param {string[]} [cmdArgs] - Optional args for the custom command
 */
async function createSession(tabId, cwd, cols = 80, rows = 24, webContents, command, cmdArgs) {
  if (!pty) {
    return {
      success: false,
      error: `Terminal unavailable \u2014 ${ptyLoadError}. Run \`npm run rebuild\`${process.platform === 'win32' ? ' after installing Visual Studio Build Tools' : ''}.`,
    };
  }

  // Validate cwd
  let resolvedCwd = os.homedir();
  let projectCwd = null;
  if (cwd) {
    try {
      if (fs.existsSync(cwd) && fs.statSync(cwd).isDirectory()) {
        resolvedCwd = cwd;
        projectCwd = cwd;
      }
    } catch { /* fall back to homedir */ }
  }

  // A renderer that re-creates the SAME tabId (reconnect, hot reload, a retried
  // create) used to overwrite sessions.set(tabId, ...) on top of a live session.
  // The previous pty — and on Windows the console host under it — was then
  // unreachable: no map entry, so killSession/destroyAll could never find it, and
  // it survived until the machine was rebooted. Reap the session's OWN previous
  // process before the replacement is spawned.
  const previous = sessions.get(tabId);
  if (previous) {
    console.warn(`[pty-manager] tab ${tabId} re-created over a live session — reaping previous PTY pid=${previous.proc?.pid ?? 'n/a'}`);
    // Disown FIRST. The session worktree is keyed by tabId, so the replacement is
    // about to provision the same path; letting the dying session's exit handler
    // run endSessionWorktree would tear the new session's worktree out from under
    // it. Only the process is reaped here — the worktree stays with the tab.
    try { previous.disown?.(); } catch { /* disown is bookkeeping only */ }
    try { previous.proc.kill(); } catch { /* already dead */ }
    sessions.delete(tabId);
    notifySessionActivityChange();
  }

  let sessionWorktree = null;
  try {
    if (projectCwd) {
      try {
        const isolation = await getSessionWorktreeModule();
        sessionWorktree = await isolation.provisionSessionWorktree({
          projectRoot: projectCwd,
          sessionId: tabId,
          kind: command ? 'external-agent' : 'desktop',
        });
        resolvedCwd = sessionWorktree.worktreePath;
      } catch (error) {
        return { success: false, error: `Session worktree provisioning failed: ${error?.message || error}` };
      }
    }

    let spawnCommand, spawnArgs, initialCommand = null;

    if (command === 'claude') {
      // Resolve the Claude CLI path
      const claudePath = resolveClaudeCli();
      if (!claudePath) {
        if (sessionWorktree) {
          void getSessionWorktreeModule().then(isolation => isolation.endSessionWorktree({
            projectRoot: sessionWorktree.projectRoot,
            sessionId: tabId,
            kind: 'external-agent',
          })).catch(() => {});
        }
        return { success: false, error: 'Claude CLI not found. Ensure `claude` is installed and on PATH.' };
      }
      
      const shell = resolveShell();
      spawnCommand = shell;
      if (process.platform === 'win32' && /powershell|pwsh/i.test(spawnCommand)) {
        spawnArgs = ['-ExecutionPolicy', 'Bypass'];
      } else {
        spawnArgs = [];
      }

      const cPath = claudePath;
      const cArgs = [...(cmdArgs || ['--dangerously-skip-permissions']), ...claudeForcedThemeArgs()];
      const quotedPath = cPath.includes(' ') ? `"${cPath}"` : cPath;
      
      // On Windows cmd.exe, use 'call' for batch files. For others, just run.
      const isCmd = process.platform === 'win32' && /cmd\.exe/i.test(spawnCommand);
      const prefix = isCmd ? 'call ' : '';
      initialCommand = prefix + [quotedPath, ...cArgs].join(' ');
    } else if (command) {
      // Generic custom command
      spawnCommand = command;
      spawnArgs = cmdArgs || [];
    } else {
      // Default: spawn a shell
      spawnCommand = resolveShell();
      // PowerShell needs -ExecutionPolicy Bypass; other shells need no special args
      if (process.platform === 'win32' && /powershell|pwsh/i.test(spawnCommand)) {
        spawnArgs = ['-ExecutionPolicy', 'Bypass'];
      } else {
        spawnArgs = [];
      }
    }

    const proc = pty.spawn(spawnCommand, spawnArgs, {
      // xterm.js renders the full 256-colour cube; 'xterm-color' is the 8-colour
      // terminfo entry and understates what the renderer can actually show.
      name: 'xterm-256color',
      cols,
      rows,
      cwd: resolvedCwd,
      env: { ...process.env, TERM: 'xterm-256color' },
    });

    // If we have an initial command (like Claude), write it to the shell's stdin
    if (initialCommand) {
      setTimeout(() => {
        try { proc.write(initialCommand + '\r\n'); } catch { /* ignore */ }
      }, 250);
    }

    proc.onData((data) => {
      if (!webContents.isDestroyed()) {
        webContents.send(`pty:data:${tabId}`, data);
      }
    });

    let cleanupStarted = false;
    // Set when this session has been replaced by a newer PTY on the SAME tabId.
    // A disowned session must never touch the tab's shared worktree.
    let disowned = false;
    const cleanupSessionWorktree = () => {
      if (!sessionWorktree || cleanupStarted || disowned) return Promise.resolve(null);
      cleanupStarted = true;
      return getSessionWorktreeModule()
        .then(isolation => isolation.endSessionWorktree({
          projectRoot: sessionWorktree.projectRoot,
          sessionId: tabId,
          kind: command ? 'external-agent' : 'desktop',
        }))
        .then((result) => {
          if (!result.ok) console.warn(`[pty-manager] session worktree retained: ${result.worktreePath || sessionWorktree.worktreePath} (${result.reason})`);
          else if (result.parked?.refName) console.warn(`[pty-manager] session work parked at ${result.parked.refName}`);
        })
        .catch(error => console.warn(`[pty-manager] session worktree cleanup failed: ${error?.message || error}`));
    };

    proc.onExit(() => {
      cleanupSessionWorktree();
      // A disowned session no longer owns the tab: deleting here would evict the
      // REPLACEMENT session from the map and orphan it exactly the way this fix
      // exists to prevent.
      if (!disowned && sessions.get(tabId)?.proc === proc) sessions.delete(tabId);
      if (!disowned) notifySessionActivityChange();
      if (disowned) return;
      if (!webContents.isDestroyed()) {
        webContents.send(`pty:exit:${tabId}`);
      } else {
        // Buffer the exit for when renderer reconnects via pty:ready
        exitBuffer.set(tabId, true);
      }
    });

    sessions.set(tabId, { proc, webContents, cleanupSessionWorktree, disown: () => { disowned = true; } });
    notifySessionActivityChange();
    return {
      success: true,
      tabId,
      cwd: resolvedCwd,
      shell: spawnCommand,
      worktree: sessionWorktree ? {
        path: sessionWorktree.worktreePath,
        branch: sessionWorktree.branch,
        canonicalWarning: sessionWorktree.canonicalWarning,
      } : null,
    };
  } catch (err) {
    if (sessionWorktree) {
      void getSessionWorktreeModule().then(isolation => isolation.endSessionWorktree({
        projectRoot: sessionWorktree.projectRoot,
        sessionId: tabId,
        kind: command ? 'external-agent' : 'desktop',
      })).catch(cleanupError => console.warn(`[pty-manager] failed to clean up rejected session worktree: ${cleanupError?.message || cleanupError}`));
    }
    captureException(err, { surface: 'pty-spawn', tabId, command: command || 'shell' });
    return { success: false, error: err.message };
  }
}

function writeToSession(tabId, data) {
  const session = sessions.get(tabId);
  if (session) session.proc.write(data);
}

function resizeSession(tabId, cols, rows) {
  const session = sessions.get(tabId);
  if (session) {
    try { session.proc.resize(cols, rows); } catch { /* ignore resize errors */ }
  }
}

function killSession(tabId) {
  const session = sessions.get(tabId);
  if (session) {
    try { session.proc.kill(); } catch { /* already dead */ }
    setTimeout(() => session.cleanupSessionWorktree?.(), 250).unref?.();
    sessions.delete(tabId);
    notifySessionActivityChange();
  }
  exitBuffer.delete(tabId);
}

/** Kill all sessions — called on app quit */
async function destroyAll() {
  const pendingCleanup = [];
  for (const [tabId, session] of sessions) {
    try { session.proc.kill(); } catch { /* ignore */ }
    pendingCleanup.push(new Promise((resolveCleanup) => {
      setTimeout(() => {
        Promise.resolve(session.cleanupSessionWorktree?.()).finally(resolveCleanup);
      }, 250);
    }));
  }
  sessions.clear();
  notifySessionActivityChange();
  exitBuffer.clear();
  await Promise.allSettled(pendingCleanup);
}

module.exports = { init, destroyAll, _getPtyModuleForTests: () => pty, _getPtyLoadErrorForTests: () => ptyLoadError };
