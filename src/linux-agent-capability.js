import { spawnSync } from './instrumented-child-process.js';
import {
  resolveAgy,
  resolveClaudeCli,
  resolveCodexBin,
} from './agent-detection.js';
import { getCodexAuthStatus } from './codex-auth-status.js';

function probeClaudeAuth(command) {
  if (!command) return false;
  try {
    const result = spawnSync(command, ['auth', 'status'], {
      encoding: 'utf8',
      timeout: 4_000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) return false;
    try {
      const payload = JSON.parse(String(result.stdout || ''));
      return payload?.loggedIn === true || payload?.authenticated === true;
    } catch {
      const text = `${result.stdout || ''}\n${result.stderr || ''}`;
      return /\b(?:logged in|authenticated|signed in)\b/i.test(text)
        && !/\bnot logged in\b/i.test(text);
    }
  } catch {
    return false;
  }
}

function state(installed, authenticated) {
  if (!installed) return 'not_installed';
  if (authenticated === true) return 'ready';
  if (authenticated === false) return 'sign_in_required';
  return 'unavailable';
}

export function buildLinuxAgentCliStates({
  platform = process.platform,
  environment = null,
  resolveClaude = resolveClaudeCli,
  resolveCodex = resolveCodexBin,
  resolveAntigravity = resolveAgy,
  codexAuth = getCodexAuthStatus,
  claudeAuth = probeClaudeAuth,
} = {}) {
  if (platform !== 'linux' || environment !== 'wsl2') return Object.freeze([]);
  const claude = resolveClaude();
  const codex = resolveCodex();
  const antigravity = resolveAntigravity()?.cliPath || null;
  const codexStatus = codex ? codexAuth({ resolveBinary: () => codex }) : null;
  return Object.freeze([
    Object.freeze({ id: 'claude', label: 'Claude Code', state: state(Boolean(claude), claude ? claudeAuth(claude) : null) }),
    Object.freeze({ id: 'codex', label: 'Codex', state: state(Boolean(codex), codex ? codexStatus?.authenticated === true : null) }),
    Object.freeze({ id: 'antigravity', label: 'Antigravity', state: state(Boolean(antigravity), null) }),
  ]);
}
