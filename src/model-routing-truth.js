import { validatePromptHeader } from './prompt-contract.js';

const ROUTING_COMPLEXITIES = new Set(['low', 'medium', 'high', 'ludicrous', 'local']);

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function inspectPromptRoutingTags(content) {
  const lines = String(content || '').split(/\r?\n/).slice(0, 10);
  let complexity = null;
  let model = null;
  for (const line of lines) {
    const trimmed = String(line || '').trim();
    if (!complexity) {
      const match = trimmed.match(/^complexity\s*:\s*(\S+)/i);
      if (match) complexity = match[1].trim().toLowerCase();
    }
    if (!model) {
      const match = trimmed.match(/^model\s*:\s*(\S+)/i);
      if (match && !['auto', 'default'].includes(match[1].trim().toLowerCase())) {
        model = match[1].trim();
      }
    }
  }
  return { complexity, model };
}

/**
 * Preserve the operator's prompt while turning the structured request and
 * inline routing tags into one unambiguous enqueue record. Conflicting inputs
 * fail closed instead of rewriting the prompt or silently choosing a winner.
 */
export function normalizeQueueRoutingRequest({
  content,
  complexity = null,
  model = null,
} = {}) {
  const originalContent = String(content || '');
  const header = validatePromptHeader(originalContent);
  if (!header.valid) return { ok: false, code: 'INVALID_PROMPT_HEADER', error: header.error, missing: header.missing, exampleHeader: header.exampleHeader };
  const tags = inspectPromptRoutingTags(originalContent);
  const bodyComplexity = optionalString(complexity)?.toLowerCase() || null;
  const bodyModel = optionalString(model);

  for (const [source, value] of [['body', bodyComplexity], ['content', tags.complexity]]) {
    if (value && !ROUTING_COMPLEXITIES.has(value)) {
      return {
        ok: false,
        code: 'INVALID_ROUTING_COMPLEXITY',
        error: `Unsupported ${source} complexity "${value}". Expected low, medium, high, ludicrous, or local.`,
      };
    }
  }
  if (bodyComplexity && tags.complexity && bodyComplexity !== tags.complexity) {
    return {
      ok: false,
      code: 'ROUTING_COMPLEXITY_CONFLICT',
      error: `Structured complexity "${bodyComplexity}" conflicts with inline complexity "${tags.complexity}".`,
    };
  }
  if (bodyModel && tags.model && bodyModel.toLowerCase() !== tags.model.toLowerCase()) {
    return {
      ok: false,
      code: 'ROUTING_MODEL_CONFLICT',
      error: `Structured model "${bodyModel}" conflicts with inline model "${tags.model}".`,
    };
  }

  const requestedComplexity = bodyComplexity || tags.complexity;
  const requestedModel = bodyModel || tags.model || null;

  return {
    ok: true,
    content: originalContent,
    requestedComplexity,
    requestedModel,
    routingRequest: {
      requestedComplexity,
      requestedModel,
      complexitySource: bodyComplexity ? 'structured-body' : 'content-tag',
      modelSource: bodyModel ? 'structured-body' : (tags.model ? 'content-tag' : 'tier'),
      contentComplexity: tags.complexity,
      contentModel: tags.model,
    },
  };
}
