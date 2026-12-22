import { getCuratedModelCandidatesForProvider } from './config.js';

// Apollo's fallback BYOK catalog. Keep model ids here so the catalog and no-catalog
// picker paths cannot drift apart.
export const ANTHROPIC_MODELS = [
  { id: 'claude-fable-5-2', displayName: 'Claude Fable 5.2' },
  { id: 'claude-fable-5', displayName: 'Claude Fable 5' },
  { id: 'claude-opus-5-6', displayName: 'Claude Opus 5.6' },
  { id: 'claude-opus-5-5', displayName: 'Claude Opus 5.5' },
  { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
  { id: 'claude-sonnet-5-6', displayName: 'Claude Sonnet 5.6' },
  { id: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5' },
  { id: 'claude-sonnet-5', displayName: 'Claude Sonnet 5' },
  { id: 'claude-haiku-5-5', displayName: 'Claude Haiku 5.5' },
  { id: 'claude-haiku-4-5', displayName: 'Claude Haiku 4.5' },
];

export const OPENAI_MODELS = [
  { id: 'gpt-6.3-astra', displayName: 'GPT-6.3 Astra' },
  { id: 'gpt-6.2-astra', displayName: 'GPT-6.2 Astra' },
  { id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' },
  { id: 'gpt-6-astra', displayName: 'GPT-6 Astra' },
  { id: 'gpt-6.1-terra', displayName: 'GPT-6.1 Terra' },
  { id: 'gpt-6.1-sol', displayName: 'GPT-6.1 Sol' },
  { id: 'gpt-6-sol', displayName: 'GPT-6 Sol' },
  { id: 'gpt-6-luna', displayName: 'GPT-6 Luna' },
  { id: 'gpt-5.2', displayName: 'GPT-5.2' },
  { id: 'gpt-5.1', displayName: 'GPT-5.1' },
  { id: 'gpt-5-mini', displayName: 'GPT-5 Mini' },
  { id: 'gpt-5-nano', displayName: 'GPT-5 Nano' },
];

export const GOOGLE_BYOK_MODELS = [
  { id: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.7-flash', displayName: 'Gemini 3.7 Flash' },
  { id: 'gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro (Preview)' },
  { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash (Preview)' },
  { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
];

export const APOLLO_BYOK_PLACEHOLDERS = Object.freeze({
  anthropic: { id: '__anthropic_byok', displayName: 'Anthropic models', group: 'Anthropic (BYOK)', requiresKey: true, keyAvailable: false, isPlaceholder: true, provider: 'anthropic' },
  openai: { id: '__openai_byok', displayName: 'OpenAI models', group: 'OpenAI (BYOK)', requiresKey: true, keyAvailable: false, isPlaceholder: true, provider: 'openai' },
  google: { id: '__google_byok', displayName: 'Google Gemini models', group: 'Google (BYOK)', requiresKey: true, keyAvailable: false, isPlaceholder: true, provider: 'google' },
});

export const GOOGLE_BYOK_PLACEHOLDER = APOLLO_BYOK_PLACEHOLDERS.google;

// The DEFAULT model for each vendor, named rather than inferred.
//
// Each list above is written strongest-first, so its head has always been the
// vendor's default in practice — but "the first entry of a list" is not a fact a
// renderer can rely on: the curated catalogue path re-sorts, and #7052's sheet
// preselected `claude-haiku-4-5` because that is the ALPHABETICAL first of the
// Anthropic list and the weakest model in it. Sort order presented as a
// recommendation is exactly the kind of invented fact this codebase refuses
// elsewhere, so the default is declared here and read by id.
export const VENDOR_DEFAULT_MODEL_IDS = Object.freeze({
  anthropic: ANTHROPIC_MODELS[0].id,
  openai: OPENAI_MODELS[0].id,
  google: GOOGLE_BYOK_MODELS[0].id,
});

export const APOLLO_BYOK_FALLBACK_MODELS = Object.freeze({
  anthropic: ANTHROPIC_MODELS,
  openai: OPENAI_MODELS,
  google: GOOGLE_BYOK_MODELS,
});

export function appendApolloByokModels(models, provider, group, candidates) {
  const subscriptionIds = new Set(models
    .filter((model) => model.provider === provider && model.requiresKey === false)
    .map((model) => model.id));
  models.push(...candidates
    .filter((model) => !subscriptionIds.has(model.id))
    .map((model) => ({
      id: model.id,
      displayName: model.displayName,
      provider,
      requiresKey: true,
      keyAvailable: true,
      group,
      isDefault: false,
    })));
}

export function appendApolloByokGroup(models, provider, keyAvailable, candidates) {
  if (!keyAvailable) {
    models.push({ ...APOLLO_BYOK_PLACEHOLDERS[provider] });
    return;
  }
  const providerLabel = provider === 'openai'
    ? 'OpenAI'
    : provider.charAt(0).toUpperCase() + provider.slice(1);
  appendApolloByokModels(models, provider, `${providerLabel} (BYOK)`, candidates);
}

// Re-read the current validated cache/live snapshot on every request.
export function curatedPickerModels(provider, builtIn = APOLLO_BYOK_FALLBACK_MODELS[provider] || []) {
  const known = new Map(builtIn.map(model => [model.id, model]));
  const accepted = provider === 'anthropic' ? /^claude-[a-z0-9.-]+$/
    : provider === 'openai' ? /^(?:gpt-[a-z0-9.-]+|o3|o4-[a-z0-9.-]+)$/ : null;
  const result = new Map();
  for (const model of [...getCuratedModelCandidatesForProvider(provider), ...builtIn]) {
    if (accepted && !accepted.test(model.id)) continue;
    if (result.has(model.id)) continue;
    result.set(model.id, {
      ...known.get(model.id),
      id: model.id,
      displayName: model.displayName || known.get(model.id)?.displayName || deriveModelDisplayName(model.id),
    });
  }
  return [...result.values()];
}

export function deriveModelDisplayName(id) {
  if (id.startsWith('claude-')) {
    return id.replace(/(\d)-(\d)/g, '$1.$2').split('-')
      .map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
  }
  return id.replace(/^gpt-/, 'GPT-').replace(/-(?=[a-z])/g, ' ')
    .replace(/\b[a-z]/g, letter => letter.toUpperCase());
}
