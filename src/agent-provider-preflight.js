/**
 * The queue runner historically resolved Claude before it resolved the row's
 * selected provider. A recognized non-Anthropic model must not require an
 * unrelated Claude installation before its own runner can be discovered.
 */
export function requiresClaudeCliForEarlyProvider(provider, {
  deterministicServerRun = false,
} = {}) {
  if (deterministicServerRun) return false;
  const normalized = String(provider || '').trim().toLowerCase();
  return normalized === '' || normalized === 'anthropic';
}
