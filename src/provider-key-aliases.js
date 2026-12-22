// Canonical provider-to-vault-key aliases. Keep provider matching tolerant of
// case and separator differences while preserving legacy service names.

export function normalizeProviderKeyName(value) {
  return String(value || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

export const PROVIDER_KEY_ALIASES = Object.freeze({
  anthropic: Object.freeze(['anthropic', 'anthropic-api', 'anthropic-api-key', 'ANTHROPIC_API_KEY']),
  google: Object.freeze(['sivants-google-api-key', 'google', 'gemini', 'google-api', 'google-api-key', 'gemini-api', 'gemini-api-key', 'google_api_key', 'GOOGLE_API_KEY', 'GEMINI_API_KEY']),
  openai: Object.freeze(['openai', 'openai-api', 'openai-api-key', 'openai_api_key', 'OPENAI_API_KEY']),
  deepseek: Object.freeze(['deepseek', 'deepseek_api_key', 'deepseek-api', 'deepseek-api-key', 'DEEPSEEK_API_KEY']),
  openrouter: Object.freeze(['openrouter', 'openrouter_api_key', 'openrouter-api', 'openrouter-api-key', 'OPENROUTER_API_KEY']),
  minimax: Object.freeze(['minimax', 'minimax_api_key', 'minimax-api', 'minimax-api-key', 'MINIMAX_API_KEY']),
  xai: Object.freeze(['xai', 'xai_api_key', 'xai-api', 'xai-api-key', 'grok', 'grok-api-key', 'XAI_API_KEY', 'grok_api_key']),
  zhipu: Object.freeze(['zhipu', 'zhipu_api_key', 'zhipu-api', 'zhipu-api-key', 'bigmodel', 'bigmodel-api-key', 'ZHIPU_API_KEY', 'bigmodel_api_key']),
});

const PROVIDER_BY_ALIAS = new Map();
for (const [provider, aliases] of Object.entries(PROVIDER_KEY_ALIASES)) {
  PROVIDER_BY_ALIAS.set(normalizeProviderKeyName(provider), provider);
  for (const alias of aliases) PROVIDER_BY_ALIAS.set(normalizeProviderKeyName(alias), provider);
}

export function getCanonicalProviderName(value) {
  return PROVIDER_BY_ALIAS.get(normalizeProviderKeyName(value)) || null;
}

export function getProviderKeyAliases(provider) {
  const canonical = getCanonicalProviderName(provider);
  return canonical ? [...PROVIDER_KEY_ALIASES[canonical]] : [String(provider || '').trim()];
}

export function getProviderApiKey(getSecret, provider, projectSlug = null) {
  if (typeof getSecret !== 'function') return null;
  for (const alias of getProviderKeyAliases(provider)) {
    const value = getSecret(alias, projectSlug);
    if (value) return value;
  }
  return null;
}

export async function getProviderApiKeyAsync(getSecret, provider, projectSlug = null) {
  if (typeof getSecret !== 'function') return null;
  for (const alias of getProviderKeyAliases(provider)) {
    const value = await getSecret(alias, projectSlug);
    if (value) return value;
  }
  return null;
}
