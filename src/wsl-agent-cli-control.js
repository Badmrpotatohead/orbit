// ============================================================
// Orbit — agent CLI install and sign-in inside a WSL distro
// ============================================================
// Step 4 of the Linux setup guide. Each supported CLI gets three operations,
// all of them run as the OPERATOR'S OWN Linux user, never as root:
//
//   install  — the vendor's own installer, unmodified
//   check    — is it there, and which version
//   sign in  — the CLI's own login, in a terminal window Orbit opens, so the
//              browser step lands on the operator's account
//
// Orbit never reads, stores, forwards, or prints the resulting credentials.
// The only thing it learns is a yes/no from the CLI's own status command, and
// the parsers below deliberately discard everything else the CLI prints.
//
// PATH: the installers land in ~/.local/bin (Claude Code) and the npm user
// prefix (Codex). `bash -lc` reads ~/.profile, and non-interactive shells do
// not read ~/.bashrc, so the login-shell PATH must contain both. `PROFILE_PATH_LINE`
// is what Orbit appends to ~/.profile once, and `buildPathRepairCommand` is
// the command that does it.

import { execFile } from './managed-child-process.js';

export const PROFILE_PATH_LINE = 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:$PATH"';
export const PROFILE_MARKER = '# added by Orbit so Claude Code and Codex are found in every shell';

export const SUPPORTED_AGENT_CLIS = Object.freeze({
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    binary: 'claude',
    versionArgs: ['--version'],
    // The vendor's own installer script, unmodified.
    installCommand: 'curl -fsSL https://claude.ai/install.sh | bash',
    authStatusCommand: 'claude auth status',
    signInCommand: 'claude /login',
  }),
  codex: Object.freeze({
    id: 'codex',
    label: 'Codex',
    binary: 'codex',
    versionArgs: ['--version'],
    installCommand: 'npm install -g @openai/codex',
    authStatusCommand: 'codex login status',
    signInCommand: 'codex login',
  }),
  antigravity: Object.freeze({
    id: 'antigravity',
    label: 'Antigravity',
    binary: 'agy',
    versionArgs: ['--version'],
    // Antigravity ships a desktop download, not a scriptable Linux installer.
    installCommand: null,
    installHref: 'https://antigravity.google.com/download',
    authStatusCommand: null,
    signInCommand: null,
  }),
});

export const AGENT_CLI_IDS = Object.freeze(Object.keys(SUPPORTED_AGENT_CLIS));

function definition(id) {
  const entry = SUPPORTED_AGENT_CLIS[String(id || '')];
  if (!entry) {
    throw Object.assign(new Error(`Orbit does not manage a tool called ${String(id || 'nothing')}.`), {
      code: 'agent_cli_unsupported',
    });
  }
  return entry;
}

function distroName(value) {
  const text = String(value ?? '').trim();
  if (!text || /["'\n]/.test(text)) {
    throw Object.assign(new Error('Choose an Ubuntu installation first.'), { code: 'distro_required' });
  }
  return text;
}

/** A version string, or null. Never the surrounding chatter. */
export function parseCliVersion(output) {
  const text = String(output ?? '');
  const match = text.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match ? match[1] : null;
}

/**
 * `claude auth status` prints JSON on current builds and prose on older ones.
 * Unreadable output is `unknown`, never an optimistic "signed in".
 */
export function parseClaudeAuthStatus(stdout, stderr = '', status = 0) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
  if (/\b(?:command not found|No such file or directory)\b/i.test(text)) {
    return Object.freeze({ state: 'not_installed', signedIn: false });
  }
  try {
    const payload = JSON.parse(String(stdout ?? '').trim());
    if (payload && typeof payload === 'object') {
      const signedIn = payload.loggedIn === true || payload.authenticated === true;
      return Object.freeze({ state: signedIn ? 'ready' : 'sign_in_required', signedIn });
    }
  } catch { /* fall through to the prose form */ }
  if (/\bnot (?:logged in|signed in|authenticated)\b/i.test(text) || /\bplease (?:run )?\/?login\b/i.test(text)) {
    return Object.freeze({ state: 'sign_in_required', signedIn: false });
  }
  if (/\b(?:logged in|signed in|authenticated)\b/i.test(text)) {
    return Object.freeze({ state: 'ready', signedIn: true });
  }
  return Object.freeze({ state: Number(status) === 0 ? 'unknown' : 'sign_in_required', signedIn: false });
}

/** `codex login status` prints one line: "Logged in using ChatGPT", or not. */
export function parseCodexAuthStatus(stdout, stderr = '', status = 0) {
  const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`;
  if (/\b(?:command not found|No such file or directory)\b/i.test(text)) {
    return Object.freeze({ state: 'not_installed', signedIn: false });
  }
  if (/\bnot logged in\b/i.test(text)) {
    return Object.freeze({ state: 'sign_in_required', signedIn: false });
  }
  if (/\blogged in\b/i.test(text)) {
    return Object.freeze({ state: 'ready', signedIn: true });
  }
  return Object.freeze({ state: Number(status) === 0 ? 'unknown' : 'sign_in_required', signedIn: false });
}

export function parseAgentAuthStatus(id, stdout, stderr = '', status = 0) {
  if (id === 'claude') return parseClaudeAuthStatus(stdout, stderr, status);
  if (id === 'codex') return parseCodexAuthStatus(stdout, stderr, status);
  return Object.freeze({ state: 'unknown', signedIn: false });
}

function defaultRun(args, { timeoutMs = 20_000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile('wsl.exe', args, {
      encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolvePromise({
        status: error ? Number(error.code) || 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

/** Always a login shell, so ~/.profile PATH applies the way it will at run time. */
function loginShell(distro, command) {
  return ['-d', distroName(distro), '--', 'bash', '-lc', command];
}

/** One CLI's live state inside the distro: installed, version, signed in. */
export async function probeAgentCli(distro, id, { run = defaultRun } = {}) {
  const cli = definition(id);
  const version = await run(loginShell(distro, `command -v ${cli.binary} >/dev/null 2>&1 && ${cli.binary} ${cli.versionArgs.join(' ')} || echo ORBIT_NOT_INSTALLED`));
  if (version.status !== 0 || /ORBIT_NOT_INSTALLED/.test(version.stdout)) {
    return Object.freeze({ id: cli.id, label: cli.label, state: 'not_installed', version: null, signedIn: false });
  }
  const installedVersion = parseCliVersion(version.stdout);
  if (!cli.authStatusCommand) {
    // Nothing to ask, so nothing is claimed. Installed is all Orbit knows.
    return Object.freeze({ id: cli.id, label: cli.label, state: 'unavailable', version: installedVersion, signedIn: false });
  }
  const auth = await run(loginShell(distro, `${cli.authStatusCommand} 2>&1`));
  const parsed = parseAgentAuthStatus(cli.id, auth.stdout, auth.stderr, auth.status);
  return Object.freeze({
    id: cli.id,
    label: cli.label,
    state: parsed.state === 'unknown' ? 'unavailable' : parsed.state,
    version: installedVersion,
    signedIn: parsed.signedIn === true,
  });
}

export async function probeAgentClis(distro, { run = defaultRun, ids = AGENT_CLI_IDS } = {}) {
  const results = [];
  for (const id of ids) results.push(await probeAgentCli(distro, id, { run }));
  return Object.freeze(results);
}

/** Make the login-shell PATH find both installers' output, once, idempotently. */
export function buildPathRepairCommand() {
  return `grep -qF '${PROFILE_MARKER}' "$HOME/.profile" 2>/dev/null `
    + `|| printf '\\n%s\\n%s\\n' '${PROFILE_MARKER}' '${PROFILE_PATH_LINE}' >> "$HOME/.profile"`;
}

/**
 * Install one CLI as the operator's own user. No sudo: both installers write
 * into the home directory, and asking for root here would be wrong.
 */
export async function installAgentCli(distro, id, { run = defaultRun, timeoutMs = 10 * 60 * 1000 } = {}) {
  const cli = definition(id);
  if (!cli.installCommand) {
    return Object.freeze({
      ok: false,
      code: 'agent_cli_manual_install',
      id: cli.id,
      href: cli.installHref || null,
      error: `${cli.label} is installed from its own download page, not from Orbit.`,
    });
  }
  const command = `set -e; ${buildPathRepairCommand()}; ${cli.installCommand}`;
  const result = await run(loginShell(distro, command), { timeoutMs });
  if (result.status !== 0) {
    return Object.freeze({
      ok: false,
      code: 'agent_cli_install_failed',
      id: cli.id,
      failedCommand: cli.installCommand,
      error: `Installing ${cli.label} did not finish. The command that failed was: ${cli.installCommand}`,
    });
  }
  const probe = await probeAgentCli(distro, cli.id, { run });
  if (probe.state === 'not_installed') {
    return Object.freeze({
      ok: false,
      code: 'agent_cli_not_on_path',
      id: cli.id,
      failedCommand: `command -v ${cli.binary}`,
      error: `${cli.label} installed but Ubuntu still cannot find it. The command that failed was: command -v ${cli.binary}`,
    });
  }
  return Object.freeze({ ok: true, id: cli.id, version: probe.version, state: probe.state });
}

/**
 * The visible terminal Orbit opens for sign-in. The browser step has to happen
 * in front of the operator, on their own account, so this is a real console
 * window and not a captured child process.
 */
export function buildSignInLaunch(distro, id) {
  const cli = definition(id);
  const target = distroName(distro);
  if (!cli.signInCommand) {
    return Object.freeze({
      ok: false,
      code: 'agent_cli_manual_sign_in',
      id: cli.id,
      href: cli.installHref || null,
      error: `${cli.label} is signed in from inside its own application.`,
    });
  }
  return Object.freeze({
    ok: true,
    id: cli.id,
    label: cli.label,
    // cmd.exe /c start opens a real console the operator can see and type in.
    file: 'cmd.exe',
    args: Object.freeze(['/c', 'start', '', 'wsl.exe', '-d', target, '--', 'bash', '-lc', cli.signInCommand]),
    displayCommand: `wsl.exe -d ${target} -- bash -lc '${cli.signInCommand}'`,
  });
}
