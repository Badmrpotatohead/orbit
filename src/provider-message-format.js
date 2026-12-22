/**
 * Dependency-free provider formatting shared by chat adapters and benchmark
 * wire-body regression tests.
 */
import {
  BENCHMARK_CANONICAL_EFFORT_TIERS,
  BENCHMARK_EFFORT_REGISTRY,
} from './benchmark-effort-registry.js';

export const OPENAI_COMPAT_MAP = Object.freeze({
  deepseek: 'deepseek',
  xai: 'xai',
  ollama: 'ollama',
});

export const BENCHMARK_EFFORT_SKIP_REASONS = Object.freeze([
  'unsupported_model',
  'unsupported_provider',
  'capability_unknown',
  'invalid_tier',
]);

const EFFORT_REGISTRY_PROVIDERS = new Set(
  Object.keys(BENCHMARK_EFFORT_REGISTRY.capabilities)
    .map((key) => key.split(':')[0]),
);

function normalizeEffortProvider(provider) {
  const normalized = String(provider || '').trim().toLowerCase();
  return normalized === 'gemini' ? 'google' : normalized;
}

function registryRequestPath(entry) {
  const path = String(entry?.requestParameter || '')
    .match(/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/)?.[0];
  return path || null;
}

function disableRequest(entry) {
  const match = String(entry?.disableParameter || '').match(/^([A-Za-z_][A-Za-z0-9_.]*)=([^=]+)$/);
  return match ? { requestPath: match[1], providerValue: match[2] } : null;
}

function setNestedRequestValue(body, path, value) {
  const segments = path.split('.');
  let target = body;
  for (const segment of segments.slice(0, -1)) {
    if (!target[segment] || typeof target[segment] !== 'object' || Array.isArray(target[segment])) {
      target[segment] = {};
    }
    target = target[segment];
  }
  target[segments.at(-1)] = value;
}

/**
 * Resolve a canonical benchmark effort tier against Part 1's verified registry.
 * This records only what Orbit can send; it never claims the provider/model
 * actually reasoned at the requested level.
 */
export function resolveBenchmarkEffortRequest(provider, {
  model,
  effort,
} = {}) {
  const requested = effort == null ? '' : String(effort).trim().toLowerCase();
  const metadata = { effortRequestApplied: false };
  if (!requested || requested === 'default' || requested === '—') return metadata;

  metadata.effortRequested = requested;
  if (!BENCHMARK_CANONICAL_EFFORT_TIERS.includes(requested) || requested === 'default') {
    metadata.effortSkipReason = 'invalid_tier';
    return metadata;
  }

  const normalizedProvider = normalizeEffortProvider(provider);
  if (!EFFORT_REGISTRY_PROVIDERS.has(normalizedProvider)) {
    metadata.effortSkipReason = 'unsupported_provider';
    return metadata;
  }

  const entry = BENCHMARK_EFFORT_REGISTRY.capabilities[`${normalizedProvider}:${model}`];
  if (!entry) {
    metadata.effortSkipReason = 'capability_unknown';
    return metadata;
  }
  if (requested === 'none') {
    const disabled = disableRequest(entry);
    if (entry.reasoningDisableSupport !== 'supported' || !disabled) {
      metadata.effortSkipReason = 'invalid_tier';
      return metadata;
    }
    return {
      effortRequested: requested,
      effortRequestApplied: true,
      effortRequestParams: {
        canonicalTier: requested,
        providerMode: 'reasoning_disabled',
        providerValue: disabled.providerValue,
      },
      requestPath: disabled.requestPath,
    };
  }
  if (entry.effortSupport === 'unsupported') {
    metadata.effortSkipReason = 'unsupported_model';
    return metadata;
  }
  if (entry.effortSupport === 'unknown') {
    metadata.effortSkipReason = 'capability_unknown';
    return metadata;
  }
  if (!entry.acceptedCanonicalTiers.includes(requested)) {
    metadata.effortSkipReason = 'invalid_tier';
    return metadata;
  }

  const providerValue = entry.canonicalToNative?.[requested];
  const requestPath = registryRequestPath(entry);
  if (providerValue == null || !requestPath) {
    metadata.effortSkipReason = 'capability_unknown';
    return metadata;
  }

  return {
    effortRequested: requested,
    effortRequestApplied: true,
    effortRequestParams: {
      canonicalTier: requested,
      providerMode: entry.effortSupport,
      providerValue,
    },
    requestPath,
  };
}

/**
 * Apply a verified effort mapping to an already-built request body. Omitted or
 * provider-default effort returns the exact same body object, unchanged.
 */
export function applyBenchmarkEffortToRequestBody(provider, options, requestBody) {
  const resolution = resolveBenchmarkEffortRequest(provider, options);
  const { requestPath, ...metadata } = resolution;
  if (metadata.effortRequestApplied) {
    setNestedRequestValue(requestBody, requestPath, metadata.effortRequestParams.providerValue);
  }
  return { requestBody, ...metadata };
}

export function getBenchmarkEffortRequestMetadata(provider, options) {
  const { requestPath: _requestPath, ...metadata } = resolveBenchmarkEffortRequest(provider, options);
  return metadata;
}

export function isOpenAICompatibleMessageProvider(provider) {
  return provider === 'openai'
    || Object.prototype.hasOwnProperty.call(OPENAI_COMPAT_MAP, provider);
}

// Text-only content parts (no image among them) that came in as an array —
// e.g. a warm-context preload part plus the task part — read back as plain
// text for any provider that doesn't do anything special with the split
// (everyone except Anthropic's cache_control breakpoint). Joining with '' is
// exactly how the parts were concatenated before per-part markers existed.
// Only arrays carrying the warm-preload marker qualify, so every ordinary
// (non-benchmark) request body is exactly what it was.
function isTextOnlyContentArray(content) {
  return Array.isArray(content) && content.length > 0
    && content.some((part) => part?.cacheBreakpoint === true)
    && content.every((part) => part && typeof part === 'object' && part.type !== 'image' && !part.inlineData);
}

function flattenTextParts(content) {
  return content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
}

function messageContainsImage(message) {
  return (Array.isArray(message?.content)
      && message.content.some((part) => part?.type === 'image'))
    || (Array.isArray(message?.parts)
      && message.parts.some((part) => part?.inlineData));
}

function normalizePortableMessageContent(message) {
  if (message?.content !== undefined && message.content !== null) return message.content;
  if (!Array.isArray(message?.parts)) return message?.text || '';

  const content = message.parts.flatMap((part) => {
    if (typeof part === 'string') return [{ type: 'text', text: part }];
    if (!part || typeof part !== 'object') return [];
    if (part.inlineData) {
      return [{
        type: 'image',
        data: part.inlineData.data,
        mimeType: part.inlineData.mimeType || 'image/png',
      }];
    }
    if (Object.prototype.hasOwnProperty.call(part, 'text')) {
      return [{ type: 'text', text: part.text || '' }];
    }
    return [];
  });

  if (content.every((part) => part.type === 'text')) {
    return content.map((part) => part.text).join('');
  }
  return content;
}

export function convertProviderMessages(provider, clientMessages) {
  const clean = (Array.isArray(clientMessages) ? clientMessages : []).filter((message) =>
    message && (message.role === 'user' || message.role === 'assistant' || message.role === 'model'));

  if (provider === 'google') {
    return clean.map((message) => {
      const parts = [];
      if (Array.isArray(message.parts)) {
        for (const part of message.parts) {
          if (part.inlineData) parts.push({ inlineData: part.inlineData });
          else parts.push({ text: part.text || '' });
        }
      } else if (isTextOnlyContentArray(message.content)) {
        // No cache_control equivalent handled here (Gemini has its own
        // implicit context caching) — a warm-context preload part plus the
        // task part just reads back as the one string it always was.
        parts.push({ text: flattenTextParts(message.content) });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content) {
          if (part.type === 'image' && part.data) {
            parts.push({ inlineData: { mimeType: part.mimeType || 'image/png', data: part.data } });
          } else if (part.type === 'image' && part.source?.data) {
            parts.push({ inlineData: { mimeType: part.source.media_type || 'image/png', data: part.source.data } });
          } else if (part.type === 'image') {
            parts.push({ text: '[image attachment — data not available]' });
          } else {
            parts.push({ text: part.text || '' });
          }
        }
      } else {
        parts.push({ text: message.content || '' });
      }
      return { role: (message.role === 'assistant' || message.role === 'model') ? 'model' : 'user', parts };
    });
  }

  if (provider === 'anthropic') {
    return clean.map((message) => {
      const role = message.role === 'model' ? 'assistant' : message.role;
      const portableContent = normalizePortableMessageContent(message);
      if (!Array.isArray(portableContent)) return { role, content: portableContent || '' };
      return {
        role,
        content: portableContent.map((part) => {
          if (part.type === 'image' && part.data) {
            return { type: 'image', source: { type: 'base64', media_type: part.mimeType || 'image/png', data: part.data } };
          }
          if (part.type === 'image' && part.source) return { type: 'image', source: part.source };
          if (part.type === 'image') return { type: 'text', text: '[image attachment — data not available]' };
          // A warm-context preload part (src/benchmark-warm-context.js) is
          // tagged `cacheBreakpoint: true`. Anthropic is the only provider
          // that understands the marker: translate it into a prompt-cache
          // breakpoint on this block only, so every run of the fan-out reuses
          // the cached prefix instead of paying full input price each time
          // (docs.claude.com/en/docs/build-with-claude/prompt-caching).
          const block = { type: 'text', text: part.text || '' };
          if (part.cacheBreakpoint) block.cache_control = { type: 'ephemeral' };
          return block;
        }),
      };
    });
  }

  if (!isOpenAICompatibleMessageProvider(provider) && clean.some(messageContainsImage)) {
    throw new Error(
      `Provider '${provider}' has no verified image message format; refusing to send an attached image as text-only`,
    );
  }

  return clean.map((message) => {
    // Apollo history can contain Google's assistant role (`model`) even after
    // the user switches providers. OpenAI-compatible APIs only accept
    // `assistant`, so normalize at the provider boundary without mutating the
    // persisted conversation or changing Google's wire format.
    const role = message.role === 'model' ? 'assistant' : message.role;
    const portableContent = normalizePortableMessageContent(message);
    if (!Array.isArray(portableContent)) return { role, content: portableContent || '' };
    // OpenAI and the OpenAI-compatible providers (deepseek/xai/ollama) have no
    // cache_control equivalent wired here — a warm-context preload part plus
    // the task part reads back as the single string it always was, so their
    // request bodies are unaffected by the Anthropic-only cache breakpoint.
    if (isTextOnlyContentArray(portableContent)) return { role, content: flattenTextParts(portableContent) };
    return {
      role,
      content: portableContent.map((part) => {
        if (part.type === 'image' && part.data) {
          return { type: 'image_url', image_url: { url: `data:${part.mimeType || 'image/png'};base64,${part.data}` } };
        }
        if (part.type === 'image' && part.source?.data) {
          return { type: 'image_url', image_url: { url: `data:${part.source.media_type || 'image/png'};base64,${part.source.data}` } };
        }
        if (part.type === 'image') return { type: 'text', text: '[image attachment — data not available]' };
        return { type: 'text', text: part.text || '' };
      }),
    };
  });
}

export function buildProviderRequestBody(provider, {
  model,
  providerMessages,
  systemPrompt = 'You are a helpful assistant.',
  stream = true,
  temperature,
  effort,
  maxTokens,
  outputSchema,
} = {}) {
  let body;
  if (provider === 'anthropic') {
    body = { model, max_tokens: maxTokens ?? 8096, stream, system: systemPrompt, messages: providerMessages };
    if (outputSchema) body.output_config = { format: { type: 'json_schema', schema: outputSchema } };
  } else if (provider === 'openai') {
    body = {
      model,
      stream,
      ...(maxTokens == null ? {} : { max_completion_tokens: maxTokens }),
      ...(stream ? {
        // OpenAI only includes usage in the terminal streamed chunk when asked.
        // chatOnce consumes that chunk after forwarding all text deltas.
        stream_options: { include_usage: true },
      } : {}),
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        ...providerMessages,
      ],
    };
    if (outputSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'benchmark_output', strict: true, schema: outputSchema } };
  } else if (isOpenAICompatibleMessageProvider(provider)) {
    body = {
      model,
      messages: [
        ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
        ...providerMessages,
      ],
      stream,
      ...(maxTokens == null ? {} : { max_tokens: maxTokens }),
      ...(temperature == null ? {} : { temperature }),
    };
    if (outputSchema) body.response_format = { type: 'json_schema', json_schema: { name: 'benchmark_output', strict: true, schema: outputSchema } };
  } else if (provider === 'google') {
    body = { contents: providerMessages };
    if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
    if (maxTokens != null || outputSchema) body.generationConfig = {
      ...(maxTokens == null ? {} : { maxOutputTokens: maxTokens }),
      ...(outputSchema ? { responseMimeType: 'application/json', responseJsonSchema: outputSchema } : {}),
    };
  } else {
    throw new Error(`Unsupported provider request body '${provider}'`);
  }

  return applyBenchmarkEffortToRequestBody(provider, { model, effort }, body).requestBody;
}
