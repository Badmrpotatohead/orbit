// Benchmark reasoning-effort capability registry.
//
// This module is intentionally data-only. Request construction belongs to the
// provider adapters; Part 2 can consume this frozen mapping without inferring
// provider contracts or reinterpreting legacy benchmark fields.

export const BENCHMARK_EFFORT_MAPPING_VERSION = '2026-07-25';

export const BENCHMARK_CANONICAL_EFFORT_TIERS = Object.freeze([
  'default',
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

const EXPLICIT_CANONICAL_TIERS = new Set(
  BENCHMARK_CANONICAL_EFFORT_TIERS.filter((tier) => tier !== 'default'),
);

const ANTHROPIC_EFFORT_SOURCE = 'https://platform.claude.com/docs/en/build-with-claude/effort';
const OPENAI_CHAT_SOURCE = 'https://developers.openai.com/api/reference/resources/chat';
const OPENAI_CHAT_SDK_SOURCE = 'https://github.com/openai/openai-python/blob/main/src/openai/resources/chat/completions/completions.py';
const OPENAI_55_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-5.5';
const OPENAI_56_SOURCE = 'https://developers.openai.com/api/docs/models';
const OPENAI_6_ASTRA_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-6-astra';
const OPENAI_61_TERRA_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-6.1-terra';
const OPENAI_61_SOL_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-6.1-sol';
const OPENAI_6_SOL_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-6-sol';
const OPENAI_6_LUNA_SOURCE = 'https://developers.openai.com/api/docs/models/gpt-6-luna';
const GEMINI_THINKING_SOURCE = 'https://ai.google.dev/gemini-api/docs/generate-content/thinking';
const XAI_REASONING_SOURCE = 'https://docs.x.ai/developers/model-capabilities/text/reasoning';
const DEEPSEEK_THINKING_SOURCE = 'https://api-docs.deepseek.com/guides/thinking_mode/';

const anthropic = (acceptedNativeValues, {
  reasoningDisableSupport = 'unknown',
  disableParameter = null,
  notes,
}) => ({
  effortSupport: 'anthropic_output_config_effort',
  requestParameter: 'output_config.effort',
  acceptedCanonicalTiers: reasoningDisableSupport === 'supported' ? ['none', 'low', 'medium', 'high'] : ['low', 'medium', 'high'],
  acceptedNativeValues,
  canonicalToNative: { low: 'low', medium: 'medium', high: 'high' },
  reasoningDisableSupport,
  disableParameter,
  sources: [ANTHROPIC_EFFORT_SOURCE],
  notes,
});

const openai = (acceptedNativeValues, source, notes, {
  acceptedCanonicalTiers = null,
  reasoningDisableSupport = 'supported',
  disableParameter = 'reasoning_effort=none',
} = {}) => {
  const tiers = acceptedCanonicalTiers || (reasoningDisableSupport === 'supported' ? ['none', 'low', 'medium', 'high'] : ['low', 'medium', 'high']);
  return {
    effortSupport: 'openai_reasoning_effort',
    requestParameter: 'reasoning_effort',
    alternateRequestParameter: 'reasoning.effort (Responses API)',
    acceptedCanonicalTiers: tiers,
    acceptedNativeValues,
    canonicalToNative: Object.fromEntries(tiers.filter((tier) => tier !== 'none').map((tier) => [tier, tier])),
    reasoningDisableSupport,
    disableParameter,
    sources: [source, OPENAI_CHAT_SOURCE, OPENAI_CHAT_SDK_SOURCE],
    notes,
  };
};

const geminiLevel = (acceptedNativeValues, notes) => ({
  effortSupport: 'gemini_thinking_level',
  requestParameter: 'generationConfig.thinkingConfig.thinkingLevel',
  acceptedCanonicalTiers: ['low', 'medium', 'high'],
  acceptedNativeValues,
  canonicalToNative: { low: 'low', medium: 'medium', high: 'high' },
  reasoningDisableSupport: 'unsupported',
  disableParameter: null,
  sources: [GEMINI_THINKING_SOURCE],
  notes,
});

const capabilities = {
  'anthropic:claude-sonnet-4-6': anthropic(
    ['low', 'medium', 'high', 'max'],
    {
      notes: 'Effort is output_config.effort. Adaptive thinking is recommended. Official docs do not confirm an explicit disabled value for this exact model.',
    },
  ),
  'anthropic:claude-opus-4-7': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      notes: 'Effort is output_config.effort. Adaptive thinking is the supported thinking mode; manual budget_tokens is not supported. No explicit disabled value is confirmed for this exact model.',
    },
  ),
  'anthropic:claude-sonnet-5': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'supported',
      disableParameter: 'thinking.type=disabled',
      notes: 'Effort is output_config.effort. Thinking is on by default and can be explicitly disabled with thinking.type=disabled; disable is recorded separately and is not a canonical tier in this mapping.',
    },
  ),
  'anthropic:claude-sonnet-5-6': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    { notes: 'Adaptive thinking is always on. Effort uses output_config.effort.' },
  ),
  'anthropic:claude-opus-5-6': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    { notes: 'Adaptive thinking is always on. Effort uses output_config.effort.' },
  ),
  'anthropic:claude-sonnet-5-5': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'supported',
      disableParameter: 'thinking.type=between_tools',
      notes: 'Effort is output_config.effort. Benchmark none uses thinking.type=between_tools; thinking.type=disabled is rejected for this model. Disable is recorded separately and is not a canonical tier in this mapping.',
    },
  ),
  'anthropic:claude-opus-5-5': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'supported',
      disableParameter: 'thinking.type=between_tools',
      notes: 'Effort is output_config.effort. Benchmark none uses thinking.type=between_tools; thinking.type=disabled is rejected for this model. Disable is recorded separately and is not a canonical tier in this mapping.',
    },
  ),
  'anthropic:claude-haiku-5-5': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'supported',
      disableParameter: 'thinking.type=disabled',
      notes: 'Effort is output_config.effort. Medium is the API default; thinking is on by default and can be disabled at high effort or below. xhigh and max require adaptive thinking.',
    },
  ),
  'anthropic:claude-opus-5': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'supported',
      disableParameter: 'thinking.type=disabled',
      notes: 'Effort is output_config.effort. Thinking is on by default; disabling it is supported only at high effort or below. Provider-native xhigh and max remain available even though benchmark tiers stay canonical low/medium/high.',
    },
  ),
  'anthropic:claude-fable-5-2': anthropic(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    {
      reasoningDisableSupport: 'unsupported',
      disableParameter: null,
      notes: 'Claude Fable 5.2 supports all five documented effort levels. Adaptive thinking is always on and cannot be disabled; the API default is high. Per-message effort changes are beta-only and preserve the prompt cache.',
    },
  ),

  'openai:gpt-6-astra': openai(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_6_ASTRA_SOURCE,
    'GPT-6 Astra supports low through max. Chat Completions uses top-level reasoning_effort; Responses uses reasoning.effort. none is unsupported for this model.',
    { reasoningDisableSupport: 'unsupported', disableParameter: null },
  ),
  'openai:gpt-6.1-terra': openai(
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_61_TERRA_SOURCE,
    'GPT-6.1 Terra supports none through max. Tool calling requires the Responses API.',
    {
      acceptedCanonicalTiers: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      reasoningDisableSupport: 'supported',
    },
  ),
  'openai:gpt-6.1-sol': openai(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_61_SOL_SOURCE,
    'GPT-6.1 Sol supports low through max. none and minimal are unsupported. Chat Completions supports text/image requests without tool calling; tool calling requires the Responses API.',
    {
      acceptedCanonicalTiers: ['low', 'medium', 'high', 'xhigh', 'max'],
      reasoningDisableSupport: 'unsupported',
      disableParameter: null,
    },
  ),
  'openai:gpt-6-sol': openai(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_6_SOL_SOURCE,
    'GPT-6 Sol supports low through max. Chat Completions uses top-level reasoning_effort; Responses uses reasoning.effort. none is unsupported for this model.',
    { reasoningDisableSupport: 'unsupported', disableParameter: null },
  ),
  'openai:gpt-6-luna': openai(
    ['low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_6_LUNA_SOURCE,
    'GPT-6 Luna supports low through max. Chat Completions uses top-level reasoning_effort; Responses uses reasoning.effort. none is unsupported for this model.',
    { reasoningDisableSupport: 'unsupported', disableParameter: null },
  ),
  'openai:gpt-5.5': openai(
    ['none', 'low', 'medium', 'high', 'xhigh'],
    OPENAI_55_SOURCE,
    'Chat Completions uses top-level reasoning_effort; Responses uses reasoning.effort. The confirmed none value is recorded only as provider-native disable, not as a canonical tier.',
  ),
  'openai:gpt-5.6-sol': openai(
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_56_SOURCE,
    'GPT-5.6 Sol supports none through max. Chat Completions uses top-level reasoning_effort; none remains outside this pass canonical vocabulary.',
  ),
  'openai:gpt-5.6-terra': openai(
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_56_SOURCE,
    'GPT-5.6 Terra supports none through max. Chat Completions uses top-level reasoning_effort; none remains outside this pass canonical vocabulary.',
  ),
  'openai:gpt-5.6-luna': openai(
    ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    OPENAI_56_SOURCE,
    'GPT-5.6 Luna supports none through max. Chat Completions uses top-level reasoning_effort; none remains outside this pass canonical vocabulary.',
  ),

  'google:gemini-2.5-flash': {
    effortSupport: 'gemini_thinking_budget',
    requestParameter: 'generationConfig.thinkingConfig.thinkingBudget',
    acceptedCanonicalTiers: [],
    acceptedNativeValues: ['integer:0..24576', -1],
    canonicalToNative: {},
    reasoningDisableSupport: 'supported',
    disableParameter: 'generationConfig.thinkingConfig.thinkingBudget=0',
    sources: [GEMINI_THINKING_SOURCE],
    notes: 'GenerateContent accepts a numeric thinkingBudget from 0 through 24576; -1 selects dynamic thinking and 0 disables it. Official docs define no exact low/medium/high-to-budget mapping, so Part 2 must not send a canonical tier for this model.',
  },
  'google:gemini-3.1-pro-preview': geminiLevel(
    ['low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Minimal is not supported and thinking cannot be disabled.',
  ),
  'google:gemini-3.5-flash': geminiLevel(
    ['minimal', 'low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Minimal is provider-native but does not guarantee thinking is off, so it is not a canonical disable tier.',
  ),
  'google:gemini-3.5-flash-lite': geminiLevel(
    ['minimal', 'low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Minimal is provider-native but does not guarantee thinking is off, so it is not a canonical disable tier.',
  ),
  'google:gemini-3.6-flash': geminiLevel(
    ['minimal', 'low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Minimal is provider-native but does not guarantee thinking is off, so it is not a canonical disable tier.',
  ),
  'google:gemini-3.7-flash': geminiLevel(
    ['low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Google documents low, medium, and high; minimal is unsupported and returns an error.',
  ),
  'google:gemini-3.8-flash': geminiLevel(
    ['low', 'medium', 'high'],
    'GenerateContent uses generationConfig.thinkingConfig.thinkingLevel. Google documents low, medium, and high; minimal is unsupported and returns an error.',
  ),

  'xai:grok-4.6': {
    effortSupport: 'xai_reasoning_effort',
    requestParameter: 'reasoning_effort (Chat Completions) / reasoning.effort (Responses API)',
    acceptedCanonicalTiers: ['low', 'medium', 'high'],
    acceptedNativeValues: ['low', 'medium', 'high'],
    canonicalToNative: { low: 'low', medium: 'medium', high: 'high' },
    reasoningDisableSupport: 'unsupported',
    disableParameter: null,
    sources: [XAI_REASONING_SOURCE],
    notes: 'Grok 4.6 defaults to high and explicitly cannot disable reasoning.',
  },

  'xai:grok-4.7': {
    effortSupport: 'xai_reasoning_effort',
    requestParameter: 'reasoning_effort (Chat Completions) / reasoning.effort (Responses API)',
    acceptedCanonicalTiers: ['low', 'medium', 'high'],
    acceptedNativeValues: ['low', 'medium', 'high', 'xhigh'],
    canonicalToNative: { low: 'low', medium: 'medium', high: 'high' },
    reasoningDisableSupport: 'unsupported',
    disableParameter: null,
    sources: [XAI_REASONING_SOURCE, 'https://docs.x.ai/developers/models/grok-4.7'],
    notes: 'Grok 4.7 defaults to high and documents low, medium, high, and xhigh. The benchmark vocabulary currently exposes low through high; native xhigh remains available to direct request callers.',
  },

  'zhipu:glm-5.3-flash': {
    effortSupport: 'zhipu_reasoning_effort',
    requestParameter: 'reasoning_effort',
    acceptedCanonicalTiers: ['low', 'high'],
    acceptedNativeValues: ['low', 'high', 'max'],
    canonicalToNative: { low: 'low', high: 'high' },
    reasoningDisableSupport: 'unsupported',
    disableParameter: null,
    sources: ['https://docs.z.ai/guides/vlm/glm-5.3-flash', 'https://docs.z.ai/guides/llm/glm-5.3'],
    notes: 'GLM-5.3-Flash always reasons with thinking.type=enabled and documents low, high, and max native reasoning_effort values. Medium is not documented, so it is not mapped; benchmark high uses the exact high value.',
  },

  'deepseek:deepseek-v4-pro': {
    effortSupport: 'deepseek_reasoning_effort',
    requestParameter: 'reasoning_effort',
    acceptedCanonicalTiers: ['high'],
    acceptedNativeValues: ['high', 'max'],
    canonicalToNative: { high: 'high' },
    compatibilityAliases: { low: 'high', medium: 'high', xhigh: 'max' },
    reasoningDisableSupport: 'supported',
    disableParameter: 'thinking.type=disabled',
    sources: [DEEPSEEK_THINKING_SOURCE],
    notes: 'The native effort values are high and max. DeepSeek accepts low/medium only as compatibility aliases that execute at high, so they are not represented as distinct supported canonical tiers.',
  },
};

function validateCapabilities(entries) {
  const errors = [];
  for (const [modelKey, entry] of Object.entries(entries)) {
    if (!modelKey.includes(':')) errors.push(`${modelKey}: key must be exact provider:model`);
    if (typeof entry.effortSupport !== 'string' || !entry.effortSupport) {
      errors.push(`${modelKey}: effortSupport is required`);
    }
    if (!Array.isArray(entry.acceptedCanonicalTiers)) {
      errors.push(`${modelKey}: acceptedCanonicalTiers must be an array`);
    } else {
      for (const tier of entry.acceptedCanonicalTiers) {
        if (!EXPLICIT_CANONICAL_TIERS.has(tier)) {
          errors.push(`${modelKey}: unsupported canonical tier '${tier}'`);
        }
      }
      if (entry.acceptedCanonicalTiers.includes('none') && entry.reasoningDisableSupport !== 'supported') {
        errors.push(`${modelKey}: none requires reasoningDisableSupport=supported`);
      }
    }
    if (typeof entry.notes !== 'string' || !entry.notes.trim()) {
      errors.push(`${modelKey}: notes are required`);
    }
    if (!Array.isArray(entry.sources) || entry.sources.length === 0) {
      errors.push(`${modelKey}: at least one official source is required`);
    }
  }
  if (errors.length > 0) {
    throw new Error(`Invalid benchmark effort registry:\n${errors.join('\n')}`);
  }
}

validateCapabilities(capabilities);

export const BENCHMARK_EFFORT_REGISTRY = Object.freeze({
  mappingVersion: BENCHMARK_EFFORT_MAPPING_VERSION,
  canonicalTiers: BENCHMARK_CANONICAL_EFFORT_TIERS,
  defaultBehavior: Object.freeze({
    requestMutation: 'none',
    description: 'Omit every provider effort/thinking control so the serialized request body remains unchanged.',
    legacyDisplayPlaceholder: '—',
  }),
  capabilities: Object.freeze(
    Object.fromEntries(
      Object.entries(capabilities).map(([key, entry]) => [
        key,
        Object.freeze({
          ...entry,
          acceptedCanonicalTiers: Object.freeze([...entry.acceptedCanonicalTiers]),
          acceptedNativeValues: Object.freeze([...entry.acceptedNativeValues]),
          canonicalToNative: Object.freeze({ ...entry.canonicalToNative }),
          ...(entry.compatibilityAliases
            ? { compatibilityAliases: Object.freeze({ ...entry.compatibilityAliases }) }
            : {}),
          sources: Object.freeze([...entry.sources]),
        }),
      ]),
    ),
  ),
});

export function validateBenchmarkEffortRegistry() {
  validateCapabilities(BENCHMARK_EFFORT_REGISTRY.capabilities);
  return true;
}
