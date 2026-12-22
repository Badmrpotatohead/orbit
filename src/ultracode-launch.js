import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareVersions, parseHarnessVersion } from './agent-harness-runtime.js';
import { isUltracodeCapable } from './model-registry.js';

// Read only the settings the child will see; never enable workflows on disk.
export async function resolveUltracodeLaunch({ requested, provider, model, claudeVersion, env = {}, cwd, home = homedir() }) {
  const result = { requested: requested === true, applied: false, skipReason: null };
  const skip = reason => ({ ...result, skipReason: reason });
  if (!result.requested) return result;
  if (!isUltracodeCapable(provider, model)) return skip('Ultracode skipped: requires an Anthropic model supporting xhigh.');
  const version = parseHarnessVersion(claudeVersion);
  if (!version || compareVersions(version, '2.1.284') < 0) {
    return skip(`Ultracode skipped: Claude Code >= 2.1.284 is required; version ${version || 'unknown'}.`);
  }
  const disabled = String(env.CLAUDE_CODE_DISABLE_WORKFLOWS || '').trim().toLowerCase();
  if (disabled && !['0', 'false', 'no', 'off'].includes(disabled)) {
    return skip('Ultracode skipped: CLAUDE_CODE_DISABLE_WORKFLOWS disables workflows in the child environment.');
  }
  const configDir = env.CLAUDE_CONFIG_DIR ? resolve(cwd, env.CLAUDE_CONFIG_DIR) : join(home, '.claude');
  const files = [join(configDir, 'settings.json'), join(cwd, '.claude', 'settings.json'), join(cwd, '.claude', 'settings.local.json')];
  for (const file of new Set(files)) {
    try {
      const settings = JSON.parse(await readFile(file, 'utf8'));
      if (settings.disableWorkflows === true || settings.enableWorkflows === false) {
        return skip(`Ultracode skipped: workflows disabled by ${file}.`);
      }
    } catch (error) {
      if (error.code !== 'ENOENT') return skip(`Ultracode skipped: workflow settings could not be checked at ${file} (${error.code || 'invalid JSON'}).`);
    }
  }
  return { ...result, applied: true };
}
