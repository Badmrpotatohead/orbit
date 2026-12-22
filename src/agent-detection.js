import { spawnSync, execSync } from './instrumented-child-process.js';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { detectCommandCodeCli } from './native-harness-runners.js';

const require = createRequire(import.meta.url);

let whichSync = null;
try {
  const which = require('which');
  whichSync = typeof which?.sync === 'function' ? which.sync : null;
} catch {
  whichSync = null;
}

let _codexBinCache = undefined;
let _geminiBinCache = undefined;
let _antigravityCliCache = undefined;
let _grokCliCache = undefined;
let _openCodeCliCache = undefined;
let _museCliCache = undefined;

export function _buildExpandedPath() {
  const base = process.env.PATH || '';
  const home = homedir();
  const extras = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    `${home}/.npm-global/bin`,
    `${home}/.local/bin`,
    `${home}/.local/share/npm/bin`,
    `${home}/bin`,
  ];
  const nvmDir = process.env.NVM_DIR || `${home}/.nvm`;
  try {
    const versions = readdirSync(`${nvmDir}/versions/node`).sort().reverse();
    if (versions.length > 0) {
      extras.unshift(`${nvmDir}/versions/node/${versions[0]}/bin`);
    }
  } catch {
    /* nvm not installed */
  }

  const all = [...new Set([...base.split(':'), ...extras].filter(Boolean))];
  return all.join(':');
}

export function resolveClaudeCli() {
  if (process.platform === 'win32') {
    try {
      const out = spawnSync('where', ['claude'], { encoding: 'utf8', timeout: 2000, windowsHide: true });
      const first = (out.stdout || '').trim().split('\n')[0].trim();
      if (first) return first;
    } catch {
      /* not found */
    }
  } else {
    const expandedEnv = { ...process.env, PATH: _buildExpandedPath() };
    try {
      const out = spawnSync('which', ['claude'], { encoding: 'utf8', timeout: 2000, env: expandedEnv });
      const first = (out.stdout || '').trim().split('\n')[0].trim();
      if (first) return first;
    } catch {
      /* not found */
    }

    const candidates = [
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
      `${homedir()}/.npm-global/bin/claude`,
      `${homedir()}/.local/bin/claude`,
      `${homedir()}/.local/share/npm/bin/claude`,
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }

    try {
      const prefix = execSync('npm config get prefix', {
        encoding: 'utf8',
        timeout: 2000,
        env: expandedEnv,
      }).trim();
      if (prefix && prefix !== 'undefined') {
        const npmBin = join(prefix, 'bin', 'claude');
        if (existsSync(npmBin)) return npmBin;
      }
    } catch {
      /* npm not available */
    }
  }
  return null;
}

export function resolveCodexBin() {
  if (_codexBinCache !== undefined) return _codexBinCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;
  const candidates = process.platform === 'win32'
    ? [
        process.env.APPDATA && join(process.env.APPDATA, 'npm', 'codex.cmd'),
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'npm', 'codex.cmd'),
        'codex.cmd',
        'codex.exe',
      ].filter(Boolean)
    : [
        '/usr/local/bin/codex',
        '/opt/homebrew/bin/codex',
        `${homedir()}/.npm-global/bin/codex`,
        `${homedir()}/.local/share/npm/bin/codex`,
      ];

  for (const candidate of candidates) {
    try {
      execSync(`"${candidate}" --version`, { stdio: 'pipe', timeout: 2000, shell: true, env: expandedEnv });
      _codexBinCache = candidate;
      return _codexBinCache;
    } catch {
      /* not found */
    }
  }

  if (process.platform !== 'win32') {
    try {
      const prefix = execSync('npm config get prefix', {
        encoding: 'utf8',
        timeout: 2000,
        env: expandedEnv,
      }).trim();
      if (prefix && prefix !== 'undefined') {
        const npmBin = join(prefix, 'bin', 'codex');
        if (existsSync(npmBin)) {
          _codexBinCache = npmBin;
          return _codexBinCache;
        }
      }
    } catch {
      /* npm not available */
    }
  }

  try {
    const cmd = process.platform === 'win32' ? 'where codex' : 'which codex';
    const found = execSync(cmd, { stdio: 'pipe', timeout: 2000, env: expandedEnv }).toString().trim().split('\n')[0];
    if (found) {
      _codexBinCache = found;
      return _codexBinCache;
    }
  } catch {
    /* not in PATH */
  }

  _codexBinCache = null;
  return null;
}

export function resolveGeminiCli() {
  if (_geminiBinCache !== undefined) return _geminiBinCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;
  const candidates = process.platform === 'win32'
    ? [
        process.env.APPDATA && join(process.env.APPDATA, 'npm', 'gemini.cmd'),
        process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'npm', 'gemini.cmd'),
        'gemini.cmd',
        'gemini.exe',
      ].filter(Boolean)
    : ['gemini'];
  for (const candidate of candidates) {
    try {
      const result = spawnSync(candidate, ['--version'], { encoding: 'utf8', timeout: 2000, windowsHide: true, shell: false, env: expandedEnv });
      if (!result.error && result.status === 0) {
        _geminiBinCache = candidate;
        return _geminiBinCache;
      }
    } catch {
      /* not found */
    }
  }
  _geminiBinCache = null;
  return null;
}

export function resolveAgy() {
  if (_antigravityCliCache !== undefined) return _antigravityCliCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;

  const candidates = [];
  if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe'));
    candidates.push('agy.exe', 'agy');
  } else {
    candidates.push('agy');
  }

  const seen = new Set();
  for (const candidate of candidates.filter(Boolean)) {
    const key = process.platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        shell: false,
        env: expandedEnv,
      });
      if (result.error || result.status !== 0) continue;
      _antigravityCliCache = { cliPath: candidate };
      return _antigravityCliCache;
    } catch {
      /* not found */
    }
  }

  if (process.platform !== 'win32') {
    try {
      const prefix = execSync('npm config get prefix', {
        encoding: 'utf8',
        timeout: 2000,
        env: expandedEnv,
      }).trim();
      if (prefix && prefix !== 'undefined') {
        const npmBin = join(prefix, 'bin', 'agy');
        if (existsSync(npmBin)) {
          _antigravityCliCache = { cliPath: npmBin };
          return _antigravityCliCache;
        }
      }
    } catch {
      /* npm not available */
    }
  }

  _antigravityCliCache = null;
  return null;
}

export function resolveGrokCli() {
  if (_grokCliCache !== undefined) return _grokCliCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;

  // Candidate list mirrors resolveGrokCli() in src/server.js, which is the
  // resolver Orbit's grok runner actually launches through. Detection that
  // looked in fewer places than the launcher would leave Orbit running an
  // agent it claims not to have found.
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(join(homedir(), '.grok', 'bin', 'grok.exe'));
    if (process.env.USERPROFILE) candidates.push(join(process.env.USERPROFILE, '.grok', 'bin', 'grok.exe'));
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'grok', 'bin', 'grok.exe'));
    candidates.push('grok.exe', 'grok');
  } else {
    candidates.push(join(homedir(), '.grok', 'bin', 'grok'), 'grok');
  }

  const seen = new Set();
  for (const candidate of candidates.filter(Boolean)) {
    const key = process.platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8', timeout: 2000, windowsHide: true, shell: false, env: expandedEnv,
      });
      if (result.error || result.status !== 0) continue;
      _grokCliCache = candidate;
      return _grokCliCache;
    } catch {
      /* not found */
    }
  }
  _grokCliCache = null;
  return null;
}

export function resolveOpenCodeCli() {
  if (_openCodeCliCache !== undefined) return _openCodeCliCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;

  // Same locations src/native-harness-runners.js probes for the opencode CLI.
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(join(process.env.USERPROFILE || homedir(), '.opencode', 'bin', 'opencode.exe'));
    candidates.push('opencode.exe', 'opencode');
  } else {
    candidates.push(join(homedir(), '.opencode', 'bin', 'opencode'), 'opencode');
  }

  const seen = new Set();
  for (const candidate of candidates.filter(Boolean)) {
    const key = process.platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8', timeout: 2000, windowsHide: true, shell: false, env: expandedEnv,
      });
      if (result.error || result.status !== 0) continue;
      _openCodeCliCache = candidate;
      return _openCodeCliCache;
    } catch {
      /* not found */
    }
  }
  _openCodeCliCache = null;
  return null;
}

export function resolveMuseCli() {
  if (_museCliCache !== undefined) return _museCliCache;
  const expandedEnv = process.platform !== 'win32'
    ? { ...process.env, PATH: _buildExpandedPath() }
    : undefined;
  const candidates = [];
  if (process.platform === 'win32') {
    const installDir = join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Programs', 'muse');
    try {
      candidates.push(...readdirSync(installDir)
        .filter((name) => /^muse-bin-.*\.exe$/i.test(name))
        .sort()
        .map((name) => join(installDir, name)));
    } catch { /* standard install directory is optional */ }
    candidates.push(join(installDir, 'muse.exe'), join(installDir, 'muse.cmd'), 'muse.exe', 'muse.cmd', 'muse');
  } else {
    candidates.push('muse');
  }
  const seen = new Set();
  for (const candidate of candidates.filter(Boolean)) {
    const key = process.platform === 'win32' ? String(candidate).toLowerCase() : String(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const result = spawnSync(candidate, ['--version'], {
        encoding: 'utf8', timeout: 2000, windowsHide: true, shell: false, env: expandedEnv,
      });
      if (result.error || result.status !== 0) continue;
      _museCliCache = candidate;
      return _museCliCache;
    } catch {
      /* not found */
    }
  }
  _museCliCache = null;
  return null;
}

// ── Onboarding agent catalog: ONE definition of who we detect and who dcg can
// hook ───────────────────────────────────────────────────────────────────────
// The list ['claude','codex','gemini','antigravity'] used to be written out by
// hand in three places -- here, _dcgExistingInstall and _runDcgOnboardingInstall
// in electron/main.js -- and Orbit grew runners (grok, opencode) that none of
// the three ever learned about. An agent Orbit can launch but never detects is
// an agent that never gets offered protection, so the list is defined once and
// imported everywhere else.
//
// `detected` and `dcgSupported` are DIFFERENT questions and are recorded
// separately on purpose. dcg 0.6.5 (the pinned DCG_ONBOARDING_VERSION) cannot
// hook every agent Orbit can find; the honest rendering is "found, not
// protectable here", never a silent omission from the found list and never a
// failure. Support was read off the pinned binary and the upstream installers,
// not assumed -- see `dcgConfigure` below for the per-agent evidence.
//
//   dcgConfigure.posix / .win32:
//     { via: 'dcg-cli', args: [...] }  first-class `dcg install` flag, verified
//                                      against the pinned 0.6.5 binary.
//     { via: 'installer' }             only the upstream install.sh / install.ps1
//                                      configure pass writes this hook; there is
//                                      no CLI route.
//     null                             dcg 0.6.5 cannot hook this agent on this
//                                      platform.
export const ONBOARDING_AGENT_CATALOG = Object.freeze([
  Object.freeze({
    id: 'claude', label: 'Claude Code', resolve: () => resolveClaudeCli(),
    // `dcg install` with no flag is the Claude Code path; install.ps1 exposes
    // Configure-ClaudeHook for the Windows dot-sourced route.
    dcgConfigure: Object.freeze({
      posix: Object.freeze({ via: 'dcg-cli', args: Object.freeze([]) }),
      win32: Object.freeze({ via: 'installer-fn', fn: 'Configure-ClaudeHook' }),
    }),
    hookFiles: Object.freeze([Object.freeze(['.claude', 'settings.json'])]),
  }),
  Object.freeze({
    id: 'codex', label: 'Codex', resolve: () => resolveCodexBin(),
    // dcg 0.6.5 `install --help` lists --grok and --agy and nothing else; there
    // is no --codex. Codex's hook is written only by install.sh's configure_codex
    // (POSIX) / install.ps1's Configure-CodexHook (Windows).
    dcgConfigure: Object.freeze({
      posix: Object.freeze({ via: 'installer' }),
      win32: Object.freeze({ via: 'installer-fn', fn: 'Configure-CodexHook' }),
    }),
    hookFiles: Object.freeze([Object.freeze(['.codex', 'hooks.json'])]),
  }),
  Object.freeze({
    id: 'gemini', label: 'Gemini CLI', resolve: () => resolveGeminiCli(),
    dcgConfigure: Object.freeze({
      posix: Object.freeze({ via: 'installer' }),
      win32: Object.freeze({ via: 'installer-fn', fn: 'Configure-GeminiHook' }),
    }),
    hookFiles: Object.freeze([
      Object.freeze(['.gemini', 'settings.json']),
      Object.freeze(['.gemini', 'config', 'hooks.json']),
    ]),
  }),
  Object.freeze({
    id: 'antigravity', label: 'Antigravity', resolve: () => resolveAgy()?.cliPath || null,
    dcgConfigure: Object.freeze({
      posix: Object.freeze({ via: 'dcg-cli', args: Object.freeze(['--agy']) }),
      win32: Object.freeze({ via: 'dcg-cli', args: Object.freeze(['--agy']) }),
    }),
    // `dcg install --agy` owns Antigravity's hook location, which varies by
    // version. The installer still configures it; do not report a false missing
    // hook solely because that location is not stable enough to inspect here.
    hookFiles: Object.freeze([]),
  }),
  Object.freeze({
    id: 'grok', label: 'Grok CLI', resolve: () => resolveGrokCli(),
    dcgConfigure: Object.freeze({
      posix: Object.freeze({ via: 'dcg-cli', args: Object.freeze(['--grok']) }),
      win32: Object.freeze({ via: 'dcg-cli', args: Object.freeze(['--grok']) }),
    }),
    // Two legitimate registrations: the native file `dcg install --grok` writes,
    // and ~/.claude/settings.json, which Grok reads through its Claude Code
    // compatibility layer (`dcg doctor` reports that as "OK (via Claude compat)").
    // Either one is real protection, so both count.
    hookFiles: Object.freeze([
      Object.freeze(['.grok', 'hooks', 'dcg.json']),
      Object.freeze(['.claude', 'settings.json']),
    ]),
  }),
  Object.freeze({
    id: 'opencode', label: 'OpenCode', resolve: () => resolveOpenCodeCli(),
    // OpenCode is hooked through a `tool.execute.before` plugin that only
    // `dcg install --opencode` can write. The pinned 0.6.5 binary rejects that
    // flag ("error: unexpected argument '--opencode' found"); it is a newer
    // upstream addition that install.sh on main already calls. Orbit therefore
    // detects OpenCode and says plainly that the pinned dcg cannot protect it,
    // rather than dropping it from the found list or reporting a failure.
    dcgConfigure: Object.freeze({ posix: null, win32: null }),
    hookFiles: Object.freeze([]),
  }),
  Object.freeze({
    id: 'muse', label: 'Muse Code (Meta)', resolve: () => resolveMuseCli(),
    dcgConfigure: Object.freeze({ posix: null, win32: null }),
    hookFiles: Object.freeze([]),
  }),
  Object.freeze({
    id: 'commandcode', label: 'Command Code', resolve: () => detectCommandCodeCli().executablePath,
    dcgConfigure: Object.freeze({ posix: null, win32: null }),
    hookFiles: Object.freeze([]),
  }),
]);

// Deliberately NOT in the catalog:
//   codewhale      - Orbit-managed pinned binary; dcg ships no CodeWhale hook.
//   deepseek-tui   - not a CLI of its own; server.js maps this runner id onto
//                    the codewhale runner, so detecting it would double-count.
//   fastlane       - the iOS release tool, not a coding agent.
// Each was checked for a real detection signal and a real dcg hook and has
// neither; speculative entries would recreate exactly the drift above.

export function onboardingAgentDefinition(id) {
  return ONBOARDING_AGENT_CATALOG.find((entry) => entry.id === id) || null;
}

// The dcg onboarding allowlist. Derived, never restated.
export const DCG_ONBOARDING_AGENT_IDS = Object.freeze(ONBOARDING_AGENT_CATALOG.map((entry) => entry.id));

export function dcgConfigureRouteFor(id, platform = process.platform) {
  const definition = onboardingAgentDefinition(id);
  if (!definition) return null;
  return definition.dcgConfigure?.[platform === 'win32' ? 'win32' : 'posix'] || null;
}

export function dcgSupportsAgent(id, platform = process.platform) {
  return dcgConfigureRouteFor(id, platform) !== null;
}

// Absolute hook-file paths dcg registers for this agent, or [] when the
// location is not stable enough to inspect (an unknown, not a missing hook).
export function dcgHookFilesFor(id, home = homedir()) {
  const definition = onboardingAgentDefinition(id);
  if (!definition) return [];
  return definition.hookFiles.map((segments) => join(home, ...segments));
}

function joinList(items) {
  if (items.length <= 1) return items[0] || '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

export function detectInstalledCodingAgents() {
  // Driven by ONBOARDING_AGENT_CATALOG so a runner added to the catalog is
  // detected here without a second edit. `dcgSupported` travels with each agent
  // because "Orbit found it" and "dcg can protect it" are separate facts and the
  // onboarding banner has to be able to say so.
  const agents = [];
  for (const definition of ONBOARDING_AGENT_CATALOG) {
    let path = null;
    try {
      path = definition.resolve();
    } catch {
      path = null;
    }
    if (!path) continue;
    agents.push({
      id: definition.id,
      label: definition.label,
      path,
      dcgSupported: dcgSupportsAgent(definition.id),
    });
  }

  const foundNames = agents.map((agent) => agent.label);
  return {
    agents,
    foundNames,
    found: agents.length > 0,
    pending: agents.length === 0,
    message: agents.length > 0
      ? `Found ${joinList(foundNames)} on your system - you're all set.`
      : `We didn't find a coding agent on your system yet - no problem, we'll set that up for you later. If you're interested in more advanced options like DeepSeek or local AI models, you can find those in Settings or just ask Apollo.`,
  };
}
