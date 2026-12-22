// ============================================================================
// #8670 — Which OpenCode credential entry a model uses, in plain English.
// ----------------------------------------------------------------------------
// `opencode auth login` stores one entry per provider in
// <data dir>/auth.json (data dir from `opencode debug paths`: XDG_DATA_HOME/
// opencode, else ~/.local/share/opencode, on Windows too). Choosing "OpenCode"
// writes the "opencode" entry, but a model named opencode-go/... reads the
// "opencode-go" entry, so signing in again under "OpenCode" leaves an expired
// OpenCode Go key in place (benchmark jobs 131 and 133).
//
// Only provider ids leave this module. Key values are parsed in memory to list
// the ids and are never returned, logged or stored.
// ============================================================================

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROVIDER_LABELS = Object.freeze({
  'opencode-go': 'OpenCode Go',
  opencode: 'OpenCode',
  openrouter: 'OpenRouter',
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  xai: 'xAI',
});

export function openCodeDataDir(env = process.env) {
  return env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, 'opencode') : join(env.USERPROFILE || env.HOME || homedir(), '.local', 'share', 'opencode');
}

export function openCodeAuthPath(env = process.env) {
  return join(openCodeDataDir(env), 'auth.json');
}

/** The auth.json entry a model id such as "opencode-go/glm-5.1" reads. */
export function openCodeProviderForModel(model) {
  const text = String(model || '').trim();
  return text.includes('/') ? text.split('/')[0] : null;
}

export function openCodeProviderLabel(provider) {
  return PROVIDER_LABELS[provider] || provider;
}

/** { path, providers: string[] | null, error: string | null }. Never returns values. */
export function readOpenCodeAuthProviders({ env = process.env, readFile = readFileSync } = {}) {
  const path = openCodeAuthPath(env);
  try {
    const parsed = JSON.parse(String(readFile(path, 'utf8')));
    const providers = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? Object.keys(parsed).sort() : [];
    return { path, providers, error: null };
  } catch (error) {
    return { path, providers: null, error: error?.code === 'ENOENT' ? 'missing' : 'unreadable' };
  }
}

/**
 * Plain-English explanation of an expired or invalid OpenCode key for one
 * model: which entry is used, whether it exists, and how to replace it.
 */
export function describeOpenCodeKeyProblem(model, { auth = null, env = process.env } = {}) {
  const provider = openCodeProviderForModel(model);
  const info = auth || readOpenCodeAuthProviders({ env });
  if (!provider) {
    return `OpenCode's key for ${model || 'this model'} is expired or invalid. Run \`opencode auth login\` and sign in to the model's provider again.`;
  }
  const label = openCodeProviderLabel(provider);
  const present = Array.isArray(info.providers) ? info.providers.includes(provider) : null;
  const where = info.providers === null
    ? `Orbit could not read OpenCode's sign-in file (${info.error === 'missing' ? 'it does not exist' : 'it is unreadable'}).`
    : present
      ? `OpenCode's sign-in file has a "${provider}" entry, and that key is the one that failed.`
      : `OpenCode's sign-in file has no "${provider}" entry (it has: ${info.providers.join(', ') || 'none'}).`;
  const sibling = provider === 'opencode-go'
    ? ' Signing in under "OpenCode" updates the "opencode" entry, not "opencode-go".'
    : provider === 'opencode' ? ' Signing in under "OpenCode Go" updates the "opencode-go" entry, not "opencode".' : '';
  return `${model} uses OpenCode's "${provider}" key. ${where} Fix: run \`opencode auth login\`, choose "${label}", and paste a new key.${sibling}`;
}
