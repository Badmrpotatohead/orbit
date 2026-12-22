// Shared plugin-vault conventions. Keep the panel, loader, and plugin-specific
// APIs on this one lookup order so a project-scoped secret is never invisible
// to the plugin that owns it.

export function pluginProjectScope(pluginId, configuredScope = null) {
  if (configuredScope) return String(configuredScope);
  const [owner] = String(pluginId || '').split('-');
  return owner || null;
}

export function getPluginSecret(getSecret, pluginId, key, configuredScope = null) {
  if (typeof getSecret !== 'function') return null;
  const service = `${pluginId}.${key}`;
  const scopes = [String(pluginId), pluginProjectScope(pluginId, configuredScope), null]
    .filter((scope, index, values) => scope === null || values.indexOf(scope) === index);

  const readAtScopes = (serviceName) => {
    for (const scope of scopes) {
      try {
        const value = scope === null ? getSecret(serviceName) : getSecret(serviceName, scope);
        if (value !== null && value !== undefined) return { found: true, value };
      } catch {
        // A locked or unavailable vault has the same safe caller contract as a
        // missing secret. Do not try an alias after a vault read failure.
        return { error: true };
      }
    }
    return { found: false };
  };

  // Keep canonical plugin secrets authoritative across every existing scope.
  // In particular, an empty canonical value is an explicit clear and must not
  // resurrect a legacy alias.
  const canonical = readAtScopes(service);
  if (canonical.error) return null;
  if (canonical.found) return canonical.value;

  // This is the user's established Recall API-key service name. Limit the
  // compatibility lookup to this plugin/key; it is not a general alias path.
  if (String(pluginId) === 'orbit-apollo-live' && String(key) === 'RECALL_API_KEY') {
    const legacyRecall = readAtScopes('orbit meeting bot recall');
    if (legacyRecall.error) return null;
    if (legacyRecall.found) return legacyRecall.value;
  }
  return null;
}

export function setPluginSecret(setSecret, pluginId, key, value, label, configuredScope = null) {
  if (typeof setSecret !== 'function') return null;
  const scope = pluginProjectScope(pluginId, configuredScope);
  return setSecret(`${pluginId}.${key}`, value, label, scope);
}

/**
 * Retry an activation that depends on a decrypted vault without making startup
 * order a requirement. Kept injectable so the locked-then-ready transition is
 * covered without timers in unit tests.
 */
export function activateWhenVaultReady({
  isVaultReady,
  activate,
  onExhausted = () => {},
  retryDelayMs = 1000,
  maxAttempts = 60,
  setTimeoutFn = setTimeout,
} = {}) {
  let attempts = 0;
  const attempt = () => {
    attempts += 1;
    if (typeof isVaultReady === 'function' && isVaultReady()) return activate();
    if (attempts >= maxAttempts) return onExhausted();
    const timer = setTimeoutFn(attempt, retryDelayMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return null;
  };
  return attempt();
}
