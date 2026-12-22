export const REVIEW_RESULT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    reviewedContentHash: { type: 'string' },
    verdict: { type: 'string', enum: ['READY', 'NEEDS_CHANGES'] },
    findings: { type: 'array', items: { type: 'object', additionalProperties: false,
      properties: { id: { type: 'string' }, message: { type: 'string' }, evidence: { type: 'string' }, correction: { type: 'string' } },
      required: ['id', 'message', 'evidence', 'correction'] } },
  }, required: ['reviewedContentHash', 'verdict', 'findings'],
};
export const INTEGRATION_RESULT_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    baseContentHash: { type: 'string' }, integrationNonce: { type: 'string' }, finalPrompt: { type: 'string' },
    integratedFindingIds: { type: 'array', items: { type: 'string' } },
    unresolvedFindingIds: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' },
  }, required: ['baseContentHash', 'integrationNonce', 'finalPrompt', 'integratedFindingIds', 'unresolvedFindingIds', 'summary'],
};

// Validate the deliberately small schema vocabulary used by both review phases.
// Provider schema support is not a substitute for checking untrusted output.
export function matchesReviewSchema(value, schema) {
  if (schema.type === 'string') return typeof value === 'string' && value.length <= 1024 * 1024
    && (!schema.enum || schema.enum.includes(value));
  if (schema.type === 'array') return Array.isArray(value) && value.length <= 100
    && value.every(item => matchesReviewSchema(item, schema.items));
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return schema.required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => Object.hasOwn(schema.properties, key) && matchesReviewSchema(value[key], schema.properties[key]));
}

