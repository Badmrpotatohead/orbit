// Aider/LiteLLM credential conventions. Add providers here rather than adding
// execution-path conditionals; the direct-command adapter only consumes this
// registry.
export const AIDER_PROVIDER_REGISTRY = Object.freeze([
  Object.freeze({
    id: 'anthropic',
    prefixes: Object.freeze(['anthropic', 'claude']),
    vaultService: 'anthropic',
  }),
  Object.freeze({
    id: 'openai',
    prefixes: Object.freeze(['openai']),
    vaultService: 'openai',
  }),
  Object.freeze({
    id: 'google',
    prefixes: Object.freeze(['google', 'gemini']),
    environmentPrefix: 'GEMINI',
    vaultService: 'sivants-google-api-key',
  }),
  Object.freeze({
    id: 'deepseek',
    prefixes: Object.freeze(['deepseek']),
    vaultService: 'deepseek_api_key',
  }),
  Object.freeze({
    id: 'openrouter',
    prefixes: Object.freeze(['openrouter']),
    vaultService: 'openrouter_api_key',
  }),
  Object.freeze({
    id: 'xai',
    prefixes: Object.freeze(['xai', 'grok']),
    vaultService: 'xai',
  }),
  Object.freeze({
    id: 'minimax',
    prefixes: Object.freeze(['minimax']),
    vaultService: 'minimax',
  }),
  Object.freeze({
    id: 'zhipu',
    prefixes: Object.freeze(['zhipu', 'bigmodel']),
    vaultService: 'zhipu',
  }),
]);

function selectedModel(args) {
  for (let index = 0; index < args.length; index += 1) {
    const argument = String(args[index] || '');
    if (argument === '--model' || argument === '-m') return String(args[index + 1] || '');
    if (argument.startsWith('--model=')) return argument.slice('--model='.length);
  }
  return '';
}

function environmentVariableName(provider) {
  const prefix = provider.environmentPrefix || provider.id;
  return `${prefix.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_API_KEY`;
}

/**
 * Return the provider credential for an Aider model, if its provider boundary
 * is known. Legacy bare DeepSeek names remain supported for compatibility.
 */
export function resolveAiderProviderCredential(args) {
  const model = selectedModel(args).trim().toLowerCase();
  if (!model) return null;

  const boundary = model.split('/', 1)[0];
  const provider = AIDER_PROVIDER_REGISTRY.find(entry => (
    entry.prefixes.includes(boundary)
    || (entry.id === 'deepseek' && entry.prefixes.some(prefix => model === prefix || model.startsWith(`${prefix}-`)))
  ));
  if (!provider) return null;

  return Object.freeze({
    environmentVariable: environmentVariableName(provider),
    vaultService: provider.vaultService,
  });
}
