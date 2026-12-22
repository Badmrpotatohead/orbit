import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import toml from '@iarna/toml';
import { isDeepStrictEqual } from 'node:util';

export const AGENT_PTY_SHELL_FIX = 'Install PowerShell 7.3 or newer, then try again; Orbit will detect it without a restart.';

// Coalesce concurrent probes and keep only a positive PowerShell 7.3+ result. A
// missing pwsh or a successful 5.1 fallback is re-probed so a subsequently
// installed PowerShell 7 is still picked up.
export function createWindowsAgentPtyShellResolver({ run, pathExists = existsSync, env = process.env, log = () => {} }) {
  let inflight = null;
  async function probe() {
    async function* candidates() {
      yield win32.join(env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
      try {
        const found = await run('where.exe', ['pwsh.exe'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
        yield* String(found?.stdout || '').trim().split(/\r?\n/).filter(Boolean);
      } catch { /* PowerShell 7 is optional. */ }
    }
    const seen = new Set();
    for await (const path of candidates()) {
      if (seen.has(path)) continue;
      seen.add(path);
      if (!pathExists(path)) continue;
      try {
        const result = await run(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
          "$ErrorActionPreference='Stop'; $PSNativeCommandArgumentPassing='Standard'; $v=$PSVersionTable.PSVersion; \"$($v.Major).$($v.Minor)|$PSNativeCommandArgumentPassing\""],
        { encoding: 'utf8', timeout: 5000, windowsHide: true });
        const [version, mode] = String(result?.stdout || '').trim().split('|');
        const [major, minor] = String(version).split('.').map(Number);
        if ((major > 7 || (major === 7 && minor >= 3)) && mode === 'Standard') {
          log(`[agent-pty] using pwsh v${version} at ${path} with $PSNativeCommandArgumentPassing='Standard' for byte-safe prompt delivery`);
          return { path, transport: 'powershell-encoded', standardArgPassing: true, promptFileRequired: false };
        }
      } catch { /* Try the Windows inbox shell. */ }
    }
    const path = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    try {
      if (pathExists(path)) {
        const result = await run(path, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()'],
          { encoding: 'utf8', timeout: 5000, windowsHide: true });
        if (/^5\.1(?:\.|$)/.test(String(result?.stdout || '').trim())) {
          log('[agent-pty] using Windows PowerShell 5.1 prompt-file transport; validating quote-free native arguments');
          return { path, transport: 'powershell-encoded', standardArgPassing: false, promptFileRequired: true };
        }
      }
    } catch { /* Surface an actionable failure, never a paid fallback. */ }
    throw new Error(`Neither PowerShell 7.3+ nor Windows PowerShell 5.1 could be used. ${AGENT_PTY_SHELL_FIX}`);
  }
  // #8468 — a usable pwsh 7.3+ is kept until the server restarts instead of
  // re-running where.exe and one or two pwsh launches on every agent launch.
  let found = null;
  return () => {
    if (found) return Promise.resolve({ ...found });
    if (!inflight) {
      inflight = probe().then((shell) => {
        if (shell.standardArgPassing) found = shell;
        return shell;
      }).finally(() => { inflight = null; });
    }
    return inflight;
  };
}

export function assertLegacyAgentArguments(command, args) {
  for (const [index, value] of [command, ...args].entries()) {
    const label = index === 0 ? 'agent executable' : `agent argument ${index}`;
    if (typeof value !== 'string' || !value.length || /["\0\r\n]/.test(value)
      || (/\s/.test(value) && /\\$/.test(value))) {
      // Do not echo the value: arguments may contain credentials.
      throw new Error(`Windows PowerShell 5.1 cannot safely pass ${label} (empty text, quotes, line breaks, or a trailing backslash in spaced text). ${AGENT_PTY_SHELL_FIX}`);
    }
  }
}

// Orbit's normal Claude argv includes JSON --settings and Codex includes TOML
// -c overrides. Preserve their semantics before validating the final argv;
// otherwise even a fresh default installation would be refused on 5.1.
export function prepareLegacyAgentOptions(args, agentLabel, writeSettings) {
  const result = [...args];
  for (let i = 0; i < result.length - 1; i++) {
    if (agentLabel === 'claude' && result[i] === '--settings' && typeof result[i + 1] === 'string' && result[i + 1].trim().startsWith('{')) {
      try { JSON.parse(result[i + 1]); }
      catch { throw new Error(`Claude launch settings are invalid JSON. Check the agent settings and try again. ${AGENT_PTY_SHELL_FIX}`); }
      result[i + 1] = writeSettings(result[i + 1]);
      i++;
    } else if (agentLabel === 'codex' && ['-c', '--config'].includes(result[i])) {
      const original = result[i + 1];
      try {
        // TOML literal strings preserve backslashes and avoid native double
        // quotes. Only accept the rewrite when the TOML parser proves equality.
        const literal = original.replace(/"(?:\\.|[^"\\])*"/g, token => {
          const value = JSON.parse(token);
          return /['\r\n]/.test(value) ? token : `'${value}'`;
        });
        if (isDeepStrictEqual(toml.parse(original), toml.parse(literal))) result[i + 1] = literal;
      } catch { /* Leave it for the strict argument refusal below. */ }
      i++;
    }
  }
  return result;
}

export function agentPtyTransportHealth(shell) {
  return {
    available: true,
    transport: shell.transport === 'posix-argv' ? 'posix-argv' : shell.promptFileRequired ? 'windows-powershell-5.1-prompt-file' : 'pwsh-standard',
    message: shell.transport === 'posix-argv' ? 'Native POSIX argument transport.' : shell.promptFileRequired
      ? 'Windows PowerShell 5.1 with a UTF-8 prompt file; remaining arguments must be quote-free. PowerShell 7 is optional.'
      : 'PowerShell 7.3+ with Standard argument passing.',
  };
}
