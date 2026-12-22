// ============================================================
// Orbit — recover the user's PATH for a GUI launch (macOS, Linux)
// ============================================================
// Apps started from Finder/Dock (macOS) or from a .desktop launcher / app grid
// (Linux) inherit the display session's environment, not the login shell's.
// Tools such as `claude`, `codex` and `agy` usually live in directories only
// the shell profile adds (Homebrew, ~/.local/bin, nvm, ~/.npm-global/bin), so
// PATH lookups against the bare session PATH miss them.

import { existsSync, readdirSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { posix } from 'node:path';

// Linux-only paths: always '/' separated, even when unit tests run on Windows.
const { join } = posix;

const MARK = '__ORBIT_LOGIN_PATH__';

/** The user's login shell: $SHELL, then the passwd entry, then a platform default. */
export function resolveLoginShell({ env = process.env, platform = process.platform, userInfoImpl = userInfo } = {}) {
  if (env.SHELL && env.SHELL.startsWith('/')) return env.SHELL;
  try {
    const shell = userInfoImpl().shell;
    if (shell && shell.startsWith('/')) return shell;
  } catch { /* no passwd entry (some containers) */ }
  return platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
}

/**
 * Arguments that make the shell print only PATH between markers. Interactive
 * profiles often print banners, nvm notices or prompt escapes to stdout; the
 * markers keep that noise out of the parsed value.
 */
export function loginShellPathArgs() {
  return ['-ilc', `printf '%s%s%s' '${MARK}' "$PATH" '${MARK}'`];
}

export function parseLoginShellPathOutput(stdout) {
  const text = String(stdout || '');
  const start = text.indexOf(MARK);
  if (start < 0) return '';
  const end = text.indexOf(MARK, start + MARK.length);
  if (end < 0) return '';
  return text.slice(start + MARK.length, end).trim();
}

/**
 * Per-user install locations Linux CLIs commonly use. Only directories that
 * exist are returned, newest nvm Node first, so a launcher that never sourced
 * the user's profile still finds `claude` (native installer: ~/.local/bin) and
 * npm-global `codex`.
 */
export function linuxUserBinDirs({ env = process.env, home = homedir(), exists = existsSync, readdir = readdirSync } = {}) {
  const dirs = [
    join(home, '.local', 'bin'),
    join(home, 'bin'),
    join(home, '.npm-global', 'bin'),
    join(home, '.local', 'share', 'npm', 'bin'),
    join(home, '.claude', 'local'),
    join(home, '.bun', 'bin'),
    join(home, '.volta', 'bin'),
    join(home, '.cargo', 'bin'),
    join(home, '.local', 'share', 'pnpm'),
    '/usr/local/bin',
    '/snap/bin',
    '/home/linuxbrew/.linuxbrew/bin',
  ];
  const nvmDir = env.NVM_DIR || join(home, '.nvm');
  try {
    const versions = readdir(join(nvmDir, 'versions', 'node'))
      .filter(v => /^v\d+/.test(v))
      .sort((a, b) => compareVersions(b, a));
    if (versions.length) dirs.splice(1, 0, join(nvmDir, 'versions', 'node', versions[0], 'bin'));
  } catch { /* nvm not installed */ }
  return dirs.filter(dir => { try { return exists(dir); } catch { return false; } });
}

function compareVersions(a, b) {
  const pa = a.replace(/^v/, '').split('.').map(Number);
  const pb = b.replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

export function mergePathLists(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const entry of (Array.isArray(list) ? list : String(list || '').split(':'))) {
      if (entry && !seen.has(entry)) { seen.add(entry); out.push(entry); }
    }
  }
  return out.join(':');
}
